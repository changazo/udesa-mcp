import { CampusError } from "../errors.js";
import { parseStoredLogin, parseTrust, type StoredLogin } from "../web/autologin.js";
import { TRUST_COOKIE } from "../web/login.js";
import { decodeSnapshot, type WebCookie, type WebSessionSnapshot } from "../web/session.js";

/**
 * Contratos de la conexión con el Campus (ADR-141 remoto, ADR-142 local y recuperación guiada):
 * motivos cerrados, precedencia compartida entre el panel, campus_get_status y errores de
 * autenticación, estados de la renovación, informe de diagnóstico por capas y sobre de
 * configuración (CAMPUS_WEB_BOOTSTRAP). Todo lo que sale al cliente MCP o al panel se arma desde
 * estos valores, nunca desde mensajes libres de errores, HTML de Moodle o datos cifrados.
 */

/** Motivos públicos (catálogo cerrado). */
export const CONNECTION_REASONS = [
    "trust_missing",
    "trust_expired",
    "trust_expiring",
    "session_expired",
    "renewal_in_progress",
    "credentials_rejected",
    "otp_rejected",
    "attempt_uncertain",
    "rate_limited",
    "kv_unavailable",
    "api_token_invalid",
    "api_unreachable",
    "identity_mismatch",
    "config_incomplete",
    "config_conflict",
    "stale_instance",
    "activation_pending",
    "manual_disable",
] as const;
export type ConnectionReason = (typeof CONNECTION_REASONS)[number];

export type RecoveryKind =
    | "renew_web_trust"
    | "activate_recovery"
    | "cli_recovery"
    | "wait"
    | "review_attempt"
    // MCP local (ADR-142): la conexión vive en esta PC; las acciones son comandos de la CLI.
    | "renew_local_trust"
    | "enable_local_autologin"
    | "import_web_cookie"
    | "renew_api_token";

/** Acción principal del panel según la tabla de precedencia (Parte I §1). */
export type PanelPrimaryAction =
    | "recover_api_token"
    | "recheck_connection"
    | "review_account"
    | "activate_recovery"
    | "resolve_config"
    | "renew_web_session"
    | "renew_trust_secondary"
    | "verify_connection";

/** Qué hace un humano ante cada motivo en el remoto (compatible con clientes existentes). */
const RECOVERY: Record<ConnectionReason, RecoveryKind> = {
    trust_missing: "renew_web_trust",
    trust_expired: "renew_web_trust",
    trust_expiring: "renew_web_trust",
    session_expired: "renew_web_trust",
    renewal_in_progress: "wait",
    credentials_rejected: "cli_recovery",
    otp_rejected: "renew_web_trust",
    attempt_uncertain: "review_attempt",
    rate_limited: "wait",
    kv_unavailable: "wait",
    api_token_invalid: "cli_recovery",
    api_unreachable: "wait",
    identity_mismatch: "cli_recovery",
    config_incomplete: "cli_recovery",
    config_conflict: "cli_recovery",
    stale_instance: "wait",
    activation_pending: "activate_recovery",
    manual_disable: "cli_recovery",
};

export interface RecoveryAction {
    kind: RecoveryKind;
    label: string;
    url: string | null;
    requires_human: true;
    /** Si es acción secundaria (p. ej. confianza por vencer con API y web operativas). */
    priority?: "primary" | "secondary";
    /** Motivo cerrado que originó esta acción. */
    reason?: ConnectionReason | "session_missing";
    /** Acción semántica del panel compartida entre panel, estado y errores. */
    panel_action?: PanelPrimaryAction;
    /** Local (ADR-142): comando exacto para la terminal del humano, con el perfil de esa entrada. */
    command?: string | null;
    /** Local: otro camino válido (p. ej. importar la cookie o login con Google). */
    alternatives?: { kind: RecoveryKind; label: string; command: string }[];
}

const LABEL: Record<RecoveryKind, string> = {
    renew_web_trust: "Renovar sesión web",
    activate_recovery: "Activar y verificar recuperación",
    cli_recovery: "Resolver la configuración desde la PC",
    wait: "Esperar y volver a comprobar",
    review_attempt: "Revisar el intento en el panel de conexión",
    renew_local_trust: "Renovar sesión web en esta PC (pide el código del correo)",
    enable_local_autologin: "Activar el login web automático en esta PC (método recomendado)",
    import_web_cookie: "Importar la cookie MoodleSession del navegador (respaldo)",
    renew_api_token: "Recuperar token de Moodle",
};

/** Etiqueta específica por motivo para el remoto (evita indicar autologin cuando falló el token REST). */
const REMOTE_REASON_LABEL: Partial<Record<ConnectionReason, string>> = {
    api_token_invalid: "Recuperar token de Moodle",
    api_unreachable: "Volver a comprobar",
    identity_mismatch: "Revisar la cuenta del Campus",
    trust_expiring: "Renovar confianza",
    trust_missing: "Renovar sesión web",
    trust_expired: "Renovar sesión web",
    session_expired: "Renovar sesión web",
    otp_rejected: "Renovar sesión web",
    activation_pending: "Activar y verificar recuperación",
    credentials_rejected: "Resolver la configuración",
    config_incomplete: "Resolver la configuración",
    config_conflict: "Resolver la configuración",
    manual_disable: "Resolver la configuración",
    kv_unavailable: "Resolver la configuración",
    stale_instance: "Esperar y volver a comprobar",
};

export function panelActionForReason(reason: ConnectionReason | "session_missing" | null): PanelPrimaryAction {
    if (!reason) return "verify_connection";
    switch (reason) {
        case "api_token_invalid":
            return "recover_api_token";
        case "api_unreachable":
            return "recheck_connection";
        case "identity_mismatch":
            return "review_account";
        case "activation_pending":
            return "activate_recovery";
        case "credentials_rejected":
        case "config_incomplete":
        case "config_conflict":
        case "manual_disable":
        case "kv_unavailable":
        case "stale_instance":
            return "resolve_config";
        case "trust_expiring":
            return "renew_trust_secondary";
        case "trust_missing":
        case "trust_expired":
        case "session_expired":
        case "session_missing":
        case "otp_rejected":
        case "attempt_uncertain":
        case "renewal_in_progress":
        case "rate_limited":
            return "renew_web_session";
    }
}

/** Acción pública de recuperación. La URL sale de la configuración validada (PUBLIC_BASE_URL); sin secretos. */
export function recoveryAction(reason: ConnectionReason, panelUrl: string | null): RecoveryAction {
    const kind = RECOVERY[reason];
    return {
        kind,
        label: REMOTE_REASON_LABEL[reason] ?? LABEL[kind],
        url: panelUrl,
        requires_human: true,
        priority: reason === "trust_expiring" ? "secondary" : "primary",
        reason,
        panel_action: panelActionForReason(reason),
    };
}

/** `details` cerrados de un AUTH_REQUIRED de la sesión web, para el cliente MCP. */
export function webRecoveryDetails(reason: ConnectionReason, panelUrl: string | null): Record<string, unknown> {
    const a = recoveryAction(reason, panelUrl);
    const component = reason === "identity_mismatch" ? "identity" : reason === "api_token_invalid" || reason === "api_unreachable" ? "mobile_token" : "web_session";
    return {
        component,
        reason,
        recovery: {
            kind: a.kind,
            label: a.label,
            url: a.url,
            priority: a.priority,
            panel_action: a.panel_action,
            requires_human: true,
        },
    };
}

/** `details` cerrados de un error IDENTITY_MISMATCH (remoto o local). */
export function identityMismatchDetails(o: { mode: "remote"; panelUrl: string | null } | { mode: "local"; cli: string; profileId: string }): Record<string, unknown> {
    if (o.mode === "remote") return webRecoveryDetails("identity_mismatch", o.panelUrl);
    const a = localRecoveryAction("identity_mismatch", { cli: o.cli, profileId: o.profileId, method: "none" });
    return {
        component: "identity",
        reason: "identity_mismatch",
        recovery: {
            kind: a.kind,
            label: a.label,
            command: a.command ?? null,
            url: null,
            priority: "primary",
            panel_action: "review_account",
            requires_human: true,
            ...(a.alternatives ? { alternatives: a.alternatives } : {}),
        },
    };
}

/** `details` cerrados de un AUTH_REQUIRED del token móvil REST (remoto o local). */
export function mobileTokenRecoveryDetails(o: { mode: "remote"; panelUrl: string | null } | { mode: "local"; cli: string; profileId: string }): Record<string, unknown> {
    if (o.mode === "remote") {
        const a = recoveryAction("api_token_invalid", o.panelUrl);
        return {
            component: "mobile_token",
            reason: "api_token_invalid",
            recovery: {
                kind: a.kind,
                label: a.label,
                url: a.url,
                priority: "primary",
                panel_action: "recover_api_token",
                requires_human: true,
            },
        };
    }
    const a = localRecoveryAction("api_token_invalid", { cli: o.cli, profileId: o.profileId, method: "none" });
    return {
        component: "mobile_token",
        reason: "api_token_invalid",
        recovery: {
            kind: a.kind,
            label: a.label,
            command: a.command ?? null,
            url: null,
            priority: "primary",
            panel_action: "recover_api_token",
            requires_human: true,
            ...(a.alternatives ? { alternatives: a.alternatives } : {}),
        },
    };
}

const HUMAN: Record<ConnectionReason, string> = {
    trust_missing: "La conexión web necesita renovar la confianza del dispositivo.",
    trust_expired: "La confianza del dispositivo remoto venció: la conexión web necesita renovarse.",
    trust_expiring: "La confianza del dispositivo remoto vence pronto: la conexión sigue operativa y podés renovarla antes de que venza.",
    session_expired: "La sesión web del Campus venció y no se pudo renovar sola.",
    renewal_in_progress: "Hay una renovación de la conexión en curso.",
    credentials_rejected: "El Campus rechazó la contraseña guardada en el servidor: hay que corregirla desde la PC.",
    otp_rejected: "El Campus no aceptó el último código de verificación.",
    attempt_uncertain: "Un intento de inicio de sesión quedó sin resultado confirmado.",
    rate_limited: "Se alcanzó el límite de intentos de inicio de sesión: hay que esperar.",
    kv_unavailable: "El almacén compartido de la conexión no responde.",
    api_token_invalid: "El token de la API de Moodle del servidor no es válido. La renovación web espera a que vuelva la API.",
    api_unreachable: "No se pudo verificar la API de Moodle (sin respuesta o tiempo agotado). No se asumió que el token sea inválido.",
    identity_mismatch: "La conexión autentica a otra cuenta de Moodle: se bloqueó la activación y la escritura.",
    config_incomplete: "La configuración del login automático remoto está incompleta.",
    config_conflict: "La configuración del servidor no coincide con la conexión guardada.",
    stale_instance: "Esta instancia del servidor tiene una configuración anterior a la vigente.",
    activation_pending: "Hay una configuración de recuperación publicada que falta activar y verificar.",
    manual_disable: "El login web automático está desactivado por el dueño.",
};

export function reasonMessage(reason: ConnectionReason): string {
    return HUMAN[reason];
}

/** Error AUTH_REQUIRED tipado (nunca con texto libre de otra capa). */
export function webAuthError(reason: ConnectionReason, panelUrl: string | null): CampusError {
    const a = recoveryAction(reason, panelUrl);
    let where: string;
    if (reason === "api_token_invalid") {
        where = a.url
            ? `Abrí ${a.url} y seguí el instructivo paso a paso «Recuperar token de Moodle» (auth login → remote push-token → aplicar en producción → Verificar conexión). La renovación web espera a que vuelva la API.`
            : "Recuperá el token de Moodle desde tu PC (auth login → remote push-token → aplicar en producción) y verificá la conexión en el panel.";
    } else if (reason === "api_unreachable") {
        where = a.url
            ? `Abrí ${a.url} y usá «Volver a comprobar» (o consultá campus_get_status({verify: true})) antes de renovar o revocar credenciales.`
            : "Volvé a comprobar la conexión en unos minutos; no renueves ni revoques credenciales sin evidencia de rechazo.";
    } else if (reason === "identity_mismatch") {
        where = a.url
            ? `Abrí ${a.url} y revisá la cuenta del Campus configurada antes de activar o escribir.`
            : "Revisá la cuenta configurada en el servidor (CAMPUS_EXPECTED_USERID y token) antes de activar o escribir.";
    } else if (a.kind === "cli_recovery") {
        where = "Hace falta resolver la configuración desde la PC: node build/cli.js remote autologin renew --profile udesa-docente --redeploy.";
    } else if (a.kind === "wait") {
        where = "Esperá unos minutos y volvé a consultar campus_get_status.";
    } else {
        where = `Abrí ${a.url ?? "el panel de conexión del servidor"} y seguí el paso que indica.`;
    }
    return new CampusError("AUTH_REQUIRED", reasonMessage(reason), { humanAction: where, details: webRecoveryDetails(reason, panelUrl) });
}

// ---------- MCP local (ADR-142) ----------

/** Cómo está conectada esta PC a la web del Campus: define la acción de cada motivo. */
export type LocalWebMethod = "autologin" | "cookie" | "none";

export interface LocalRecoveryContext {
    /** Prefijo de la CLI (p. ej. `node build/cli.js` o `campus`). */
    cli: string;
    profileId: string;
    method: LocalWebMethod;
}

/**
 * Acción local para un motivo. Comparte exactamente la misma precedencia que el remoto:
 * - api_token_invalid → Recuperar token de Moodle (`auth login --method native` / `--method browser`).
 * - api_unreachable → Volver a comprobar (`auth status --verify`).
 * - identity_mismatch → Revisar la cuenta del Campus (`auth status --verify`).
 * - trust_expiring → Renovar confianza (prioridad secundaria).
 * Nunca devuelve texto libre de otra capa.
 */
export function localRecoveryAction(reason: ConnectionReason | "session_missing", ctx: LocalRecoveryContext): RecoveryAction {
    const p = `--profile ${ctx.profileId}`;
    const cmd = {
        panel: `${ctx.cli} auth web panel ${p}`,
        enable: `${ctx.cli} auth web autologin enable ${p}`,
        import: `${ctx.cli} auth web import ${p} --clipboard`,
        loginNative: `${ctx.cli} auth login ${p} --method native`,
        loginBrowser: `${ctx.cli} auth login ${p} --method browser`,
        authStatus: `${ctx.cli} auth status ${p} --verify`,
        status: `${ctx.cli} auth web autologin status ${p}`,
    };
    const cookieAlt = { kind: "import_web_cookie" as const, label: LABEL.import_web_cookie, command: cmd.import };
    const mk = (
        kind: RecoveryKind,
        command: string | null,
        alternatives: RecoveryAction["alternatives"] = [],
        opts: { label?: string; priority?: "primary" | "secondary" } = {},
    ): RecoveryAction => ({
        kind,
        label: opts.label ?? LABEL[kind],
        url: null,
        requires_human: true,
        priority: opts.priority ?? "primary",
        reason,
        panel_action: panelActionForReason(reason),
        command,
        ...(alternatives.length ? { alternatives } : {}),
    });
    if (reason === "api_token_invalid") {
        return mk(
            "renew_api_token",
            cmd.loginNative,
            [
                { kind: "renew_api_token", label: "Login con Google institucional", command: cmd.loginBrowser },
                { kind: "renew_api_token", label: "Abrir el panel local (ver estado de todas las capas y pasos)", command: `${ctx.cli} panel ${p}` },
            ],
            { label: "Recuperar token de Moodle" },
        );
    }
    if (reason === "identity_mismatch") {
        return mk("renew_api_token", cmd.authStatus, [{ kind: "renew_api_token", label: "Volver a iniciar sesión con la cuenta correcta", command: cmd.loginNative }], { label: "Revisar la cuenta del Campus" });
    }
    if (reason === "api_unreachable") {
        return mk("wait", cmd.authStatus, [], { label: "Volver a comprobar" });
    }
    if (reason === "renewal_in_progress" || reason === "rate_limited" || reason === "kv_unavailable" || reason === "stale_instance") return mk("wait", cmd.status);
    if (reason === "attempt_uncertain") return mk("review_attempt", cmd.panel, [cookieAlt]);
    // Sin login automático configurado (o desactivado por un rechazo): activarlo es el camino recomendado.
    if (ctx.method !== "autologin" || reason === "credentials_rejected" || reason === "config_incomplete" || reason === "config_conflict" || reason === "manual_disable") {
        return mk("enable_local_autologin", cmd.enable, [cookieAlt]);
    }
    if (reason === "trust_expiring") {
        return mk("renew_local_trust", cmd.panel, [{ kind: "renew_local_trust", label: "Lo mismo desde la terminal", command: cmd.enable }, cookieAlt], { label: "Renovar confianza", priority: "secondary" });
    }
    return mk("renew_local_trust", cmd.panel, [{ kind: "renew_local_trust", label: "Lo mismo desde la terminal", command: cmd.enable }, cookieAlt]);
}

const LOCAL_HUMAN: Partial<Record<ConnectionReason | "session_missing", string>> = {
    trust_expired: "La confianza del dispositivo de esta PC venció: el login web automático necesita un código nuevo.",
    trust_expiring: "La confianza del dispositivo de esta PC vence pronto: la conexión sigue operativa y podés renovarla antes de que venza.",
    session_expired: "La sesión web del Campus de esta PC venció y no se pudo renovar sola.",
    session_missing: "Esta PC no tiene sesión web del Campus.",
    credentials_rejected: "El Campus rechazó la contraseña guardada en esta PC: el login automático quedó desactivado.",
    config_incomplete: "Esta PC no tiene el login web automático configurado.",
    config_conflict: "La conexión web guardada en esta PC no se puede descifrar (¿se borró su clave del Administrador de credenciales?).",
    kv_unavailable: "El estado de la conexión web de esta PC no se pudo leer o está dañado.",
    api_token_invalid: "El token de la API de Moodle de esta PC no es válido. La renovación web espera a que vuelva la API.",
    api_unreachable: "No se pudo verificar la API de Moodle desde esta PC (sin respuesta o tiempo agotado). No se asumió que el token sea inválido.",
};

export function localReasonMessage(reason: ConnectionReason | "session_missing"): string {
    return LOCAL_HUMAN[reason] ?? (reason === "session_missing" ? LOCAL_HUMAN.session_missing! : HUMAN[reason]);
}

/** AUTH_REQUIRED local de la sesión web: acción tipada con el comando exacto (ADR-142). */
export function localWebAuthError(reason: ConnectionReason | "session_missing", ctx: LocalRecoveryContext): CampusError {
    const a = localRecoveryAction(reason, ctx);
    const alt = a.alternatives?.find((x) => x.kind === "import_web_cookie");
    const human = `${a.label}: ${a.command}${alt ? `. Alternativa: ${alt.command}` : ""}. Corrélo vos en tu terminal; nunca pegues contraseñas, códigos ni cookies en el chat.`;
    const component = reason === "identity_mismatch" ? "identity" : reason === "api_token_invalid" || reason === "api_unreachable" ? "mobile_token" : "web_session";
    return new CampusError("AUTH_REQUIRED", localReasonMessage(reason), {
        humanAction: human,
        details: {
            component,
            reason,
            recovery: {
                kind: a.kind,
                label: a.label,
                command: a.command ?? null,
                url: null,
                priority: a.priority ?? "primary",
                panel_action: a.panel_action,
                requires_human: true,
                ...(a.alternatives ? { alternatives: a.alternatives } : {}),
            },
        },
    });
}

// ---------- estados ----------

export type RenewalState = "idle" | "starting" | "awaiting_code" | "submitting" | "candidate_ready" | "committed" | "failed" | "uncertain" | "expired" | "cancelled" | "superseded";
export type CheckState = "ok" | "failed" | "unknown" | "not_checked" | "not_applicable";
export type TrustState = "valid" | "expiring" | "expired" | "missing" | "unknown";

export interface Check {
    state: CheckState;
    checked_at: string | null;
    reason: string | null;
    /** Cómo se verificó este componente (p. ej. REST core_webservice_get_site_info). */
    method?: string | null;
}

export interface DiagnosticReport {
    diagnostic_id: string;
    renewal_id: string | null;
    config_epoch: number;
    auth_generation: number;
    session_revision: string | null;
    started_at: string;
    finished_at: string | null;
    result: "ready" | "partial" | "failed" | "pending";
    checks: {
        persistence: Check;
        api_token: Check;
        web_session: Check;
        identity: Check;
        device_trust: Check & { trust: TrustState; expires_at: string | null };
    };
    next_action: RecoveryKind | null;
    /** Motivo principal determinado tras esta comprobación (misma precedencia que el panel). */
    primary_reason?: ConnectionReason | null;
    /** Acción principal semántica del panel. */
    panel_action?: PanelPrimaryAction;
}

/** Aviso de vencimiento: siete días (decisión de producto, ADR-141). */
export const TRUST_WARN_MS = 7 * 86_400_000;

export function trustState(expiresAt: string | null, now: Date): TrustState {
    if (!expiresAt) return "missing";
    const ms = Date.parse(expiresAt);
    if (!Number.isFinite(ms)) return "unknown";
    if (ms <= now.getTime()) return "expired";
    return ms - now.getTime() < TRUST_WARN_MS ? "expiring" : "valid";
}

// ---------- sobre de recuperación (CAMPUS_WEB_BOOTSTRAP) ----------

export type WebBootstrap =
    | { v: 2; activation_epoch: number; mode: "enabled"; login: StoredLogin; trust: WebCookie[]; session: WebSessionSnapshot }
    | { v: 2; activation_epoch: number; mode: "disabled" };

/**
 * Sobre único de recuperación que publica la CLI (ADR-141): todo o nada, para que una publicación a
 * medias de varias variables no arme una configuración híbrida. Inválido = error de configuración.
 */
export function parseBootstrap(raw: string, expectedUserId: number): WebBootstrap {
    let v: Record<string, unknown>;
    try {
        v = JSON.parse(raw) as Record<string, unknown>;
    } catch {
        throw new CampusError("CONFIG_INVALID", "CAMPUS_WEB_BOOTSTRAP no es JSON válido.");
    }
    if (!v || v.v !== 2 || typeof v.activation_epoch !== "number" || !Number.isSafeInteger(v.activation_epoch) || v.activation_epoch <= 0) {
        throw new CampusError("CONFIG_INVALID", "CAMPUS_WEB_BOOTSTRAP: versión o activation_epoch inválidos.");
    }
    if (v.mode === "disabled") return { v: 2, activation_epoch: v.activation_epoch, mode: "disabled" };
    if (v.mode !== "enabled") throw new CampusError("CONFIG_INVALID", "CAMPUS_WEB_BOOTSTRAP: mode debe ser enabled o disabled.");
    const login = parseStoredLogin(JSON.stringify(v.login ?? null));
    if (!login) throw new CampusError("CONFIG_INVALID", "CAMPUS_WEB_BOOTSTRAP: credenciales inválidas.");
    const trust = parseTrust(JSON.stringify(v.trust ?? null));
    const own = trust.find((c) => c.name === `MFA_TOKEN_${expectedUserId}`);
    if (!own || !own.expires || !trust.every((c) => !TRUST_COOKIE.test(c.name) || c.name === `MFA_TOKEN_${expectedUserId}`)) {
        throw new CampusError("CONFIG_INVALID", "CAMPUS_WEB_BOOTSTRAP: falta la confianza del usuario esperado, no tiene vencimiento o es de otra cuenta.");
    }
    let session: WebSessionSnapshot;
    try {
        if (typeof v.session !== "string") throw new Error("session");
        session = decodeSnapshot(v.session);
    } catch {
        throw new CampusError("CONFIG_INVALID", "CAMPUS_WEB_BOOTSTRAP: sesión inválida.");
    }
    if (session.user_id !== expectedUserId) throw new CampusError("CONFIG_INVALID", "CAMPUS_WEB_BOOTSTRAP: la sesión es de otra cuenta de Moodle.");
    return { v: 2, activation_epoch: v.activation_epoch, mode: "enabled", login, trust, session };
}
