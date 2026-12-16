import { randomBytes } from "node:crypto";
import { CampusError, toPublicError } from "../errors.js";
import type { WebCookie, WebSessionSnapshot } from "../web/session.js";
import type { WebTransport } from "../web/transport.js";
import { panelActionForReason, recoveryAction, trustState, type Check, type ConnectionReason, type DiagnosticReport, type RecoveryKind } from "./connection-contracts.js";
import type { ConnectionRecord, ConnectionStore } from "./connection-store.js";

/**
 * Autodiagnóstico de la conexión (ADR-141 remoto, ADR-142 local y recuperación guiada), el mismo
 * para el panel y para el MCP:
 * 1. persistencia: lectura NUEVA del registro (no el objeto que devolvió el CAS) y descifrado;
 * 2. API: verificación REST fresca (nunca `authenticated` ni una caché);
 * 3. sesión web: la publicada, en un transporte aislado y SIN login automático, contra la página de
 *    identidad (usuario esperado único y sesskey); no se consultan cursos ni datos de alumnos;
 * 4. confianza: cookie del usuario esperado con vencimiento futuro;
 * 5. cada componente registra CUÁNDO y CÓMO se comprobó;
 * 6. una rotación de cookies durante el probe se guarda sólo sobre la revisión observada;
 * 7. el informe se guarda sólo si sigue siendo de la generación observada.
 */

export const CHECK_METHODS = {
    persistence: "Lectura y descifrado del registro en almacén",
    api_token: "REST core_webservice_get_site_info",
    web_session: "Sesión web aislada (sin login automático)",
    identity: "Cruce de userid esperado contra REST y web",
    device_trust: "Cookie MFA_TOKEN del usuario esperado",
} as const;

export interface DiagnosticsContext {
    store: ConnectionStore;
    now: () => Date;
    expectedUserId: number;
    readActive: (rec: ConnectionRecord) => { snapshot: WebSessionSnapshot | null; trust: WebCookie[] };
    isolatedTransport: (seed: WebSessionSnapshot | null) => WebTransport;
    verifyApi: () => Promise<{ userid: number }>;
    saveRotation: (s: WebSessionSnapshot, baseRevision: string) => Promise<void>;
    nextAction: (rec: ConnectionRecord, freshChecks?: DiagnosticReport["checks"]) => ConnectionReason | null;
    /** Local sin login automático (cookie): la confianza del dispositivo no aplica (ADR-142). */
    trustRequired?: boolean;
    /** Tipo de acción de cada motivo (local o remoto). */
    actionKind?: (reason: ConnectionReason) => RecoveryKind;
}

const check = (state: Check["state"], at: Date | null, reason: string | null = null, method: string | null = null): Check => ({
    state,
    checked_at: at ? at.toISOString() : null,
    reason,
    ...(method ? { method } : {}),
});

/**
 * Clasifica un fallo de verifyApi() por allowlist: sólo rechazos explícitos de autenticación son
 * `api_token_invalid`; identidad distinta es `identity_mismatch`; fallo del almacén seguro es
 * `config_conflict`; cualquier otro fallo (red, timeout, error interno de Moodle) queda `unknown`
 * (`api_unreachable`) para nunca traducir «desconocido» a «inválido».
 */
export function classifyApiError(e: unknown): { state: "failed" | "unknown"; code: string; reason: "api_token_invalid" | "api_unreachable" | "identity_mismatch" | "config_conflict" } {
    const code = toPublicError(e).code;
    if (code === "IDENTITY_MISMATCH") return { state: "failed", code, reason: "identity_mismatch" };
    if (code === "AUTH_REQUIRED" || code === "AUTH_REJECTED") return { state: "failed", code, reason: "api_token_invalid" };
    if (code === "SECRET_STORE_UNAVAILABLE") return { state: "failed", code, reason: "config_conflict" };
    return { state: "unknown", code, reason: "api_unreachable" };
}

export async function runDiagnostics(c: DiagnosticsContext): Promise<DiagnosticReport> {
    const started = c.now();
    const id = `dg_${randomBytes(6).toString("base64url")}`;
    let rec: ConnectionRecord | null = null;
    let persistence: Check;
    let persistenceReason: ConnectionReason | null = null;
    let snapshot: WebSessionSnapshot | null = null;
    let trust: WebCookie[] = [];
    try {
        rec = await c.store.read();
        if (!rec) {
            persistenceReason = "config_incomplete";
            persistence = check("failed", c.now(), "sin_registro", CHECK_METHODS.persistence);
        } else {
            const a = c.readActive(rec);
            snapshot = a.snapshot;
            trust = a.trust;
            persistence = rec.active ? check("ok", c.now(), null, CHECK_METHODS.persistence) : check("failed", c.now(), "sin_conexion_adoptada", CHECK_METHODS.persistence);
        }
    } catch (e) {
        const detailReason = e instanceof CampusError && typeof e.details?.reason === "string" ? e.details.reason : null;
        persistenceReason = detailReason === "config_conflict" ? "config_conflict" : "kv_unavailable";
        persistence = check(e instanceof CampusError && e.code === "SERVICE_UNAVAILABLE" ? "failed" : "unknown", c.now(), detailReason ?? toPublicError(e).code, CHECK_METHODS.persistence);
    }

    // API REST: sólo rechazo explícito = falla de token; red/timeout/Moodle = desconocido (nunca inválido).
    let api: Check;
    let restUser: number | null = null;
    let identityFailed = false;
    try {
        restUser = (await c.verifyApi()).userid;
        if (restUser === c.expectedUserId) {
            api = check("ok", c.now(), null, CHECK_METHODS.api_token);
        } else {
            identityFailed = true;
            api = check("failed", c.now(), "identity_mismatch", CHECK_METHODS.api_token);
        }
    } catch (e) {
        const cls = classifyApiError(e);
        if (cls.reason === "identity_mismatch") identityFailed = true;
        api = check(cls.state, c.now(), cls.reason === "identity_mismatch" ? "identity_mismatch" : cls.reason === "config_conflict" ? "config_conflict" : cls.code, CHECK_METHODS.api_token);
    }

    // Sesión web publicada, aislada y sin login automático: una sesión vencida no dispara otro login.
    let web: Check;
    let webUser: number | null = null;
    if (!snapshot) web = check(rec ? "failed" : "unknown", c.now(), "sin_sesion_publicada", CHECK_METHODS.web_session);
    else {
        try {
            const t = c.isolatedTransport(snapshot);
            const op = await t.open();
            webUser = op.userId;
            web = check("ok", c.now(), null, CHECK_METHODS.web_session);
            if (op.rotated && op.userId !== null) await c.saveRotation(t.snapshotOf(op, c.now()), snapshot.revision).catch(() => undefined);
        } catch (e) {
            const code = toPublicError(e).code;
            if (code === "IDENTITY_MISMATCH") identityFailed = true;
            web = check(code === "AUTH_REQUIRED" || code === "IDENTITY_MISMATCH" ? "failed" : "unknown", c.now(), code, CHECK_METHODS.web_session);
        }
    }

    const identity = identityFailed
        ? check("failed", c.now(), "identity_mismatch", CHECK_METHODS.identity)
        : webUser !== null || restUser !== null
          ? check((webUser === null || webUser === c.expectedUserId) && (restUser === null || restUser === c.expectedUserId) ? "ok" : "failed", c.now(), null, CHECK_METHODS.identity)
          : check("unknown", c.now(), null, CHECK_METHODS.identity);

    const own = trust.find((x) => x.name === `MFA_TOKEN_${c.expectedUserId}`);
    const expiresAt = own?.expires ? new Date(own.expires * 1000).toISOString() : null;
    const ts = trust.length && !own ? "missing" : trustState(expiresAt, c.now());
    const trustRequired = c.trustRequired !== false;
    const deviceTrust = trustRequired
        ? { ...check(ts === "valid" || ts === "expiring" ? "ok" : ts === "unknown" ? "unknown" : "failed", c.now(), ts, CHECK_METHODS.device_trust), trust: ts, expires_at: expiresAt }
        : { ...check("not_applicable", c.now(), "sin_login_automatico", CHECK_METHODS.device_trust), trust: ts, expires_at: expiresAt };

    const checks: DiagnosticReport["checks"] = { persistence, api_token: api, web_session: web, identity, device_trust: deviceTrust };
    const required = trustRequired ? [persistence, api, web, identity, deviceTrust] : [persistence, api, web, identity];
    const result: DiagnosticReport["result"] = required.every((x) => x.state === "ok") ? "ready" : required.some((x) => x.state === "failed") ? (persistence.state === "ok" ? "partial" : "failed") : "partial";

    let primaryReason: ConnectionReason | null = null;
    if (rec) {
        primaryReason = c.nextAction(rec, checks);
    } else if (identity.state === "failed") {
        primaryReason = "identity_mismatch";
    } else if (api.state === "failed" && api.reason === "config_conflict") {
        primaryReason = "config_conflict";
    } else if (api.state === "failed") {
        primaryReason = "api_token_invalid";
    } else if (api.state === "unknown") {
        primaryReason = "api_unreachable";
    } else {
        primaryReason = persistenceReason ?? "kv_unavailable";
    }

    const report: DiagnosticReport = {
        diagnostic_id: id,
        renewal_id: rec?.active?.renewal_id ?? null,
        config_epoch: rec?.config_epoch ?? 0,
        auth_generation: rec?.auth_generation ?? 0,
        session_revision: snapshot?.revision ?? null,
        started_at: started.toISOString(),
        finished_at: c.now().toISOString(),
        result,
        checks,
        next_action: primaryReason ? (c.actionKind ? c.actionKind(primaryReason) : recoveryAction(primaryReason, null).kind) : null,
        primary_reason: primaryReason,
        panel_action: panelActionForReason(primaryReason),
    };
    // Un informe tardío no reemplaza el de una generación más nueva.
    if (rec) await c.store.update((r) => (r && r.auth_generation === report.auth_generation && r.config_epoch === report.config_epoch ? { ...r, last_diagnostic: report } : null)).catch(() => undefined);
    return report;
}
