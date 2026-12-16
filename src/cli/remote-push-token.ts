import type { App } from "../app.js";
import type { Profile } from "../config/profile.js";
import { toPublicError } from "../errors.js";
import type { MetadataStore } from "../session/metadata.js";
import { cliCommand } from "../util/cli-command.js";
import {
    classifyVercelError,
    readLinkedVercelProject,
    readLocalCheckoutSource,
    vercelActiveProductionDeployment,
    vercelDeployProd,
    vercelEnvAdd,
    vercelRedeployById,
    vercelWhoami,
    type ActiveProductionResult,
    type LinkedVercelProject,
    type LocalCheckoutSource,
    type VercelDeploymentInfo,
    type VercelDeployResult,
    type VercelErrorKind,
    type VercelWhoamiResult,
} from "./remote.js";

/**
 * `campus remote push-token` (Parte I §2): recuperación guiada del token REST del servidor remoto.
 *
 * Estados locales diferenciados (en `remote-push-token.json`, sin secretos):
 * - `local_token_validated`: token local validado contra Moodle (sitio + identidad).
 * - `publish_failed`: falló el preflight de Vercel o la carga de `CAMPUS_MOODLE_TOKEN` (no avanza a deploy).
 * - `publish_incomplete`: se actualizó `CAMPUS_MOODLE_TOKEN`, pero falló `CAMPUS_EXPECTED_USERID` (nunca éxito ni deploy).
 * - `configuration_published_pending_deploy`: «Publicado; falta desplegar» (retomable con `--deploy-only`).
 * - `deploy_blocked_source_drift`: producción sirve fuente A y el checkout tiene fuente B (o sucio) y no se puede reconstruir A con seguridad (p. ej. prebuilt o despliegue activo desconocido).
 * - `deploy_blocked_concurrent_change`: apareció un despliegue C (o en curso) en producción entre la publicación/verificación y la aplicación/promoción; se detiene y pide revisar.
 * - `deploy_inconclusive`: el deploy no devolvió resultado concluyente o producción siguió sirviendo el despliegue anterior; consulta el despliegue activo antes de asumir fallo o repetir.
 * - `deployed_pending_verification`: desplegado con registro de fuente y destino; falta «Verificar conexión» en el panel (nunca declara «Conexión verificada» desde la CLI).
 */

const STATE_FILE = "remote-push-token.json";
const HISTORY_MAX = 15;
const DEPLOY_ONLY_ALLOWED = new Set<PushTokenState>([
    "configuration_published_pending_deploy",
    "deploy_blocked_source_drift",
    "deploy_blocked_concurrent_change",
]);

export type PushTokenState =
    | "local_token_validated"
    | "publish_failed"
    | "publish_incomplete"
    | "configuration_published_pending_deploy"
    | "deploy_blocked_source_drift"
    | "deploy_blocked_concurrent_change"
    | "deploy_inconclusive"
    | "deployed_pending_verification";

export interface PushTokenEntry {
    at: string;
    state: PushTokenState;
    user_id?: number;
    linked_project?: LinkedVercelProject | null;
    published_vars?: string[];
    missing_vars?: string[];
    deploy_strategy?: "checkout_deploy" | "redeploy_by_id" | null;
    source_deployment_id?: string | null;
    source_commit?: string | null;
    checkout_commit?: string | null;
    checkout_dirty?: boolean;
    target_deployment_id?: string | null;
    target_deployment_url?: string | null;
    observed_active_deployment_id?: string | null;
    failed_step?: string;
    error_kind?: VercelErrorKind | string;
}

interface PushTokenRecord {
    v: 1;
    history: PushTokenEntry[];
}

export interface RemotePushTokenWiring {
    profile: Profile;
    app: App;
    metadata: MetadataStore;
}

export interface RemotePushTokenOptions {
    /** Aplicar en producción tras confirmar publicación completa (con chequeo de fuente A/B/C). */
    redeploy?: boolean;
    /** Retomar sólo la aplicación en producción tras un «Publicado; falta desplegar» sin repetir login ni subida. */
    deployOnly?: boolean;
    /** Origen https del remoto para enlazar el panel `/admin/conexion`. */
    baseUrl?: string;
}

export interface RemotePushTokenDeps {
    readLinkedProject: () => LinkedVercelProject | null;
    vercelWhoami: () => Promise<VercelWhoamiResult>;
    vercelEnvAdd: (name: string, value: string, opts: { sensitive: boolean }) => Promise<void>;
    getActiveProductionDeployment: (opts?: { baseUrl?: string | null }) => Promise<ActiveProductionResult | VercelDeploymentInfo | null>;
    getLocalCheckoutSource: () => Promise<LocalCheckoutSource>;
    vercelDeployProd: () => Promise<VercelDeployResult>;
    vercelRedeployById: (deploymentId: string) => Promise<VercelDeployResult>;
    now: () => Date;
    env: NodeJS.ProcessEnv;
    out: (s: string) => void;
    err: (s: string) => void;
}

const defaultDeps = (): RemotePushTokenDeps => ({
    readLinkedProject: () => readLinkedVercelProject(),
    vercelWhoami: () => vercelWhoami(),
    vercelEnvAdd: (name, value, opts) => vercelEnvAdd(name, value, opts),
    getActiveProductionDeployment: (o) => vercelActiveProductionDeployment(undefined, o),
    getLocalCheckoutSource: () => readLocalCheckoutSource(),
    vercelDeployProd: () => vercelDeployProd(),
    vercelRedeployById: (id) => vercelRedeployById(id),
    now: () => new Date(),
    env: process.env,
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
});

function normalizeActiveResult(raw: ActiveProductionResult | VercelDeploymentInfo | null): ActiveProductionResult {
    if (raw === null) return { ok: true, deployment: null, inFlight: null };
    if ("ok" in raw) return raw;
    return { ok: true, deployment: raw, inFlight: null };
}

function normalizeUrl(u: string): string {
    return u.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

function httpsOrigin(raw: string | undefined): string | null {
    if (!raw) return null;
    try {
        const u = new URL(raw.trim());
        if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
        return u.origin;
    } catch {
        return null;
    }
}

function readHistory(m: MetadataStore): PushTokenEntry[] {
    const raw = m.readJson(STATE_FILE) as Partial<PushTokenRecord> | null;
    return Array.isArray(raw?.history) ? raw.history : [];
}

function recordEntry(m: MetadataStore, entry: PushTokenEntry) {
    const history = [...readHistory(m), entry].slice(-HISTORY_MAX);
    m.writeJson(STATE_FILE, { v: 1, history } satisfies PushTokenRecord);
}

function describeVercelFailure(e: unknown): { kind: VercelErrorKind; summary: string; nextStep: string; deprecation: boolean } {
    const pub = toPublicError(e);
    const kind = (pub.details?.vercel_error_kind as VercelErrorKind | undefined) ?? null;
    const deprecation = Boolean(pub.details?.deprecation_warning);
    if (kind) {
        return {
            kind,
            summary: pub.message,
            nextStep: pub.human_action ?? "Revisá el estado con `vercel whoami` y `.vercel/project.json`.",
            deprecation,
        };
    }
    const cls = classifyVercelError(pub.message, null);
    return { kind: cls.kind, summary: cls.summary, nextStep: cls.next_step, deprecation: cls.deprecation_warning };
}

export async function remotePushTokenCommand(w: RemotePushTokenWiring, opts: RemotePushTokenOptions = {}, injected: Partial<RemotePushTokenDeps> = {}): Promise<number> {
    const d: RemotePushTokenDeps = { ...defaultDeps(), ...injected };
    const { out, err } = d;
    const profileId = w.profile.profile_id;
    const cmd = (rest: string) => `${cliCommand()} ${rest} --profile ${profileId}`;

    if (opts.redeploy && opts.deployOnly) {
        err("No podés combinar --redeploy y --deploy-only en el mismo comando.");
        err(`Usá ${cmd("remote push-token")} --redeploy (publica y despliega) o ${cmd("remote push-token")} --deploy-only (sólo aplica una publicación ya completa).`);
        return 2;
    }

    let base: string | null = null;
    if (opts.baseUrl !== undefined) {
        base = httpsOrigin(opts.baseUrl);
        if (!base) {
            err("--base-url debe ser un origen https sin ruta (por ejemplo https://mi-campus.vercel.app).");
            return 2;
        }
    } else if (d.env.CAMPUS_REMOTE_URL) {
        base = httpsOrigin(d.env.CAMPUS_REMOTE_URL);
        if (!base) err("Aviso: CAMPUS_REMOTE_URL no es un origen https válido; se ignora.");
    }
    const panelHint = base ? `${base}/admin/conexion` : "/admin/conexion (en la URL de tu servidor remoto)";

    let userId: number | undefined;
    let linked: LinkedVercelProject | null = null;
    let publishedSourceId: string | null = null;
    const fetchActive = async () => normalizeActiveResult(await d.getActiveProductionDeployment({ baseUrl: base }));

    // 1. Paso de validación local y publicación (salteado cuando se retoma sólo el deploy con --deploy-only).
    if (!opts.deployOnly) {
        let token: string;
        try {
            const site = await w.app.session.verify();
            token = await w.app.session.getToken();
            userId = site.info.userid;
        } catch (e) {
            const pub = toPublicError(e);
            err(`Falló el paso «validación local del token» contra Moodle: ${pub.code} — ${pub.message}`);
            if (pub.code === "NETWORK_ERROR" || pub.code === "SERVICE_UNAVAILABLE") {
                err("Moodle no respondió al validar el token local. No renueves credenciales todavía; reintentá cuando el Campus vuelva a responder. No se publicó nada en Vercel.");
            } else if (pub.code === "IDENTITY_MISMATCH") {
                err(`La cuenta del token local no coincide con el perfil: revisala con ${cmd("auth status")} --verify antes de publicar. No se publicó nada en Vercel.`);
            } else {
                err(`Renová primero el token local con: ${cmd("auth login")} --method native (o --method browser para Google). No se publicó nada en Vercel.`);
            }
            return 1;
        }
        recordEntry(w.metadata, { at: d.now().toISOString(), state: "local_token_validated", user_id: userId });
        out(`Estado: local_token_validated (token local validado contra ${w.profile.site_url}, userid ${userId}).`);

        // Preflight de Vercel: vínculo + sesión activa.
        linked = d.readLinkedProject();
        if (!linked) {
            recordEntry(w.metadata, { at: d.now().toISOString(), state: "publish_failed", user_id: userId, linked_project: null, failed_step: "vercel_link", error_kind: "project_unlinked" });
            err("Falló el paso «vínculo de Vercel»: el checkout no está vinculado (falta .vercel/project.json o es inválido).");
            err("Detenido antes de publicar: verificá el checkout y vinculalo explícitamente con `vercel link` (no elijas un proyecto alternativo ni pegues tokens de Vercel).");
            err(`El token local ya quedó validado: cuando vincules Vercel, retomá directo con ${cmd("remote push-token")} sin repetir el login de Moodle.`);
            return 2;
        }
        out(`Proyecto de Vercel vinculado: ${linked.projectName ?? linked.projectId} (projectId ${linked.projectId}, orgId ${linked.orgId}).`);

        const who = await d.vercelWhoami();
        if (!who.ok) {
            const cls = who.error ?? classifyVercelError("not authorized", 1);
            recordEntry(w.metadata, { at: d.now().toISOString(), state: "publish_failed", user_id: userId, linked_project: linked, failed_step: "vercel_whoami", error_kind: cls.kind });
            err(`Falló el paso «sesión de Vercel» (${cls.kind}): ${cls.summary}`);
            err(cls.next_step);
            if (cls.deprecation_warning) err("Nota secundaria: la CLI de Vercel también mostró un aviso de deprecación, pero la causa del bloqueo es la indicada arriba.");
            err(`El token local ya quedó validado: tras autenticar Vercel, retomá directo con ${cmd("remote push-token")} sin repetir auth login.`);
            return 1;
        }
        out(`Sesión de Vercel verificada: ${who.user}.`);

        // Publicación de las dos variables (CAMPUS_MOODLE_TOKEN sensible + CAMPUS_EXPECTED_USERID).
        try {
            await d.vercelEnvAdd("CAMPUS_MOODLE_TOKEN", token, { sensitive: true });
        } catch (e) {
            const f = describeVercelFailure(e);
            recordEntry(w.metadata, {
                at: d.now().toISOString(),
                state: "publish_failed",
                user_id: userId,
                linked_project: linked,
                published_vars: [],
                missing_vars: ["CAMPUS_MOODLE_TOKEN", "CAMPUS_EXPECTED_USERID"],
                failed_step: "vercel_env_add_token",
                error_kind: f.kind,
            });
            err(`Falló el paso «publicar CAMPUS_MOODLE_TOKEN» (${f.kind}): ${f.summary}`);
            err(f.nextStep);
            if (f.deprecation) err("Nota secundaria: también hubo un aviso de deprecación de la CLI de Vercel.");
            err("No se avanzó al despliegue. El token local sigue validado: corregí Vercel y repetí este comando sin repetir auth login.");
            return 1;
        }

        try {
            await d.vercelEnvAdd("CAMPUS_EXPECTED_USERID", String(userId), { sensitive: false });
        } catch (e) {
            const f = describeVercelFailure(e);
            recordEntry(w.metadata, {
                at: d.now().toISOString(),
                state: "publish_incomplete",
                user_id: userId,
                linked_project: linked,
                published_vars: ["CAMPUS_MOODLE_TOKEN"],
                missing_vars: ["CAMPUS_EXPECTED_USERID"],
                failed_step: "vercel_env_add_userid",
                error_kind: f.kind,
            });
            err(`Publicación INCOMPLETA (estado: publish_incomplete): se actualizó CAMPUS_MOODLE_TOKEN, pero falló CAMPUS_EXPECTED_USERID (${f.kind}): ${f.summary}`);
            err(f.nextStep);
            err(`No avances al despliegue hasta completar ambas variables. Corregí el fallo y repetí ${cmd("remote push-token")}.`);
            return 1;
        }

        // Registrar el despliegue activo observado al momento de publicar (permite detectar cambios C antes de --deploy-only).
        if (!opts.redeploy) {
            const snap = await fetchActive().catch(() => null);
            if (snap?.ok && snap.deployment?.id) publishedSourceId = snap.deployment.id;
        }

        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "configuration_published_pending_deploy",
            user_id: userId,
            linked_project: linked,
            published_vars: ["CAMPUS_MOODLE_TOKEN", "CAMPUS_EXPECTED_USERID"],
            missing_vars: [],
            ...(publishedSourceId ? { source_deployment_id: publishedSourceId } : {}),
        });
        out("Estado: configuration_published_pending_deploy (Publicado; falta desplegar).");
        out("Variables actualizadas en producción: CAMPUS_MOODLE_TOKEN (sensible, no se muestra) y CAMPUS_EXPECTED_USERID.");

        if (!opts.redeploy) {
            out(`Siguiente paso: aplicá la configuración en producción con ${cmd("remote push-token")} --deploy-only (comprueba la fuente en producción antes de desplegar).`);
            out(`Después abrí ${panelHint} y pulsá «Verificar conexión».`);
            return 0;
        }
    } else {
        // --deploy-only: sólo desde publicación completa o bloqueo previo de deploy (nunca sobre publish_incomplete, deploy_inconclusive ni deployed_pending_verification).
        const last = readHistory(w.metadata).at(-1);
        if (!last || !DEPLOY_ONLY_ALLOWED.has(last.state)) {
            err(`No se puede ejecutar --deploy-only desde el último estado local «${last?.state ?? "sin publicación"}».`);
            if (last?.state === "deploy_inconclusive") {
                err(`El deploy anterior quedó inconcluso: comprobá qué despliegue está activo en Vercel (\`vercel ls --prod\`) y verificá en ${panelHint} antes de repetir con ${cmd("remote push-token")}.`);
            } else if (last?.state === "deployed_pending_verification") {
                err(`Ya se registró un despliegue pendiente de verificación: abrí ${panelHint} y pulsá «Verificar conexión» antes de desplegar otra vez.`);
            } else {
                err(`Completá primero la publicación con ${cmd("remote push-token")} antes de aplicar en producción.`);
            }
            return 2;
        }
        userId = last.user_id;
        publishedSourceId = last.state === "configuration_published_pending_deploy" ? (last.source_deployment_id ?? null) : null;
        linked = d.readLinkedProject();
        if (!linked) {
            err("Falló el paso «vínculo de Vercel»: el checkout no está vinculado (.vercel/project.json).");
            err("El token ya había sido publicado: revisá el vínculo de Vercel y repetí `--deploy-only` sin repetir auth login ni subir de nuevo.");
            return 2;
        }
        if (last.linked_project && (linked.projectId !== last.linked_project.projectId || linked.orgId !== last.linked_project.orgId)) {
            err(
                `Detenido: el proyecto de Vercel vinculado cambió (${linked.projectId}/${linked.orgId}) respecto al proyecto donde se publicó el token (${last.linked_project.projectId}/${last.linked_project.orgId}).`,
            );
            err("Volvé al checkout vinculado al proyecto de producción correcto antes de desplegar.");
            return 2;
        }
        const who = await d.vercelWhoami();
        if (!who.ok) {
            const cls = who.error ?? classifyVercelError("not authorized", 1);
            err(`Falló el paso «sesión de Vercel» (${cls.kind}): ${cls.summary}`);
            err(cls.next_step);
            if (cls.deprecation_warning) err("Nota secundaria: la CLI de Vercel también mostró un aviso de deprecación, pero la causa del bloqueo es la indicada arriba.");
            err(`La configuración sigue en estado «Publicado; falta desplegar»: tras iniciar sesión en Vercel, retomá con ${cmd("remote push-token")} --deploy-only.`);
            return 1;
        }
    }

    // 2. Aplicar en producción protegiendo la fuente servida (A vs B vs despliegue concurrente C).
    const activeBeforeRes = await fetchActive();
    const checkout = await d.getLocalCheckoutSource();
    if (!activeBeforeRes.ok) {
        const cls = activeBeforeRes.error;
        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "configuration_published_pending_deploy",
            user_id: userId,
            linked_project: linked,
            checkout_commit: checkout.commitSha,
            checkout_dirty: checkout.dirty,
            failed_step: "inspect_production_source",
            error_kind: cls.kind,
        });
        err(`No se pudo consultar el despliegue activo en Vercel (${cls.kind}): ${cls.summary}`);
        err(cls.next_step);
        if (cls.deprecation_warning) err("Nota secundaria: la CLI de Vercel también mostró un aviso de deprecación, pero la causa del fallo es la indicada arriba.");
        err(`Estado conservado: Publicado; falta desplegar. Cuando corrijas el error, retomá sólo el despliegue con ${cmd("remote push-token")} --deploy-only.`);
        return 1;
    }

    if (activeBeforeRes.inFlight) {
        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "deploy_blocked_concurrent_change",
            user_id: userId,
            linked_project: linked,
            source_deployment_id: activeBeforeRes.deployment?.id ?? null,
            observed_active_deployment_id: activeBeforeRes.inFlight.id,
            checkout_commit: checkout.commitSha,
            checkout_dirty: checkout.dirty,
            failed_step: "concurrent_inflight_deployment",
        });
        err(`Detenido: hay un despliegue en curso en producción (${activeBeforeRes.inFlight.id}). Esperá a que termine y revisá en Vercel qué versión quedó activa antes de aplicar.`);
        err("Estado conservado: Publicado; falta desplegar.");
        return 1;
    }

    const activeBefore = activeBeforeRes.deployment;
    if (!activeBefore || !activeBefore.id) {
        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "deploy_blocked_source_drift",
            user_id: userId,
            linked_project: linked,
            source_deployment_id: null,
            source_commit: null,
            checkout_commit: checkout.commitSha,
            checkout_dirty: checkout.dirty,
            failed_step: "inspect_production_source",
        });
        err("Detenido antes de desplegar: no se pudo identificar un despliegue READY activo en producción en Vercel.");
        err("No se ejecutó `vercel deploy --prod` desde el checkout para evitar publicar código distinto por accidente.");
        err("Revisá el despliegue activo con `vercel ls --prod` y `vercel inspect <url>`, y luego reconstruí por ID con `vercel redeploy <deployment-id> --target production` si corresponde.");
        err("Estado conservado: Publicado; falta desplegar (no hace falta repetir auth login ni volver a subir el token).");
        return 1;
    }

    if (publishedSourceId && activeBefore.id !== publishedSourceId) {
        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "deploy_blocked_concurrent_change",
            user_id: userId,
            linked_project: linked,
            source_deployment_id: publishedSourceId,
            observed_active_deployment_id: activeBefore.id,
            checkout_commit: checkout.commitSha,
            checkout_dirty: checkout.dirty,
            failed_step: "concurrent_deployment_since_publish",
        });
        err(`Detenido: entre la publicación (${publishedSourceId}) y el despliegue apareció otro despliegue activo en producción (${activeBefore.id}).`);
        err("Revisá en Vercel qué versión está activa antes de reintentar para no pisar un despliegue más reciente.");
        err("Estado conservado: Publicado; falta desplegar.");
        return 1;
    }

    const checkoutMatchesProd = Boolean(
        activeBefore.commitSha && checkout.commitSha && activeBefore.commitSha === checkout.commitSha && !checkout.dirty && !activeBefore.dirty,
    );
    let strategy: "checkout_deploy" | "redeploy_by_id";

    if (checkoutMatchesProd) {
        strategy = "checkout_deploy";
        out(`Fuente verificada: producción (${activeBefore.id}, commit ${activeBefore.commitSha}) coincide con el checkout limpio.`);
    } else {
        // Producción sirve fuente A y el checkout tiene fuente B (o cambios sin commitear): reconstruir A por ID, nunca publicar B.
        if (activeBefore.prebuilt) {
            recordEntry(w.metadata, {
                at: d.now().toISOString(),
                state: "deploy_blocked_source_drift",
                user_id: userId,
                linked_project: linked,
                deploy_strategy: null,
                source_deployment_id: activeBefore.id,
                source_commit: activeBefore.commitSha,
                checkout_commit: checkout.commitSha,
                checkout_dirty: checkout.dirty,
                failed_step: "prebuilt_redeploy_exception",
            });
            err(`Detenido antes de desplegar: producción sirve ${activeBefore.id} (${activeBefore.commitSha ?? "commit desconocido"}, prebuilt) y el checkout local difiere (${checkout.commitSha ?? "desconocido"}${checkout.dirty ? ", con cambios locales" : ""}).`);
            err("Vercel documenta una excepción para despliegues prebuilt en `vercel redeploy` (https://vercel.com/docs/cli/redeploy): no se puede reconstruir automáticamente sin arriesgar publicar el código del checkout ni promocionar un build anterior sin comprobar la variable nueva.");
            err("Estado conservado: Publicado; falta desplegar. Cambiá a un checkout limpio de la fuente de producción o reconstruí desde esa fuente y luego verificá en el panel.");
            return 1;
        }
        strategy = "redeploy_by_id";
        out(
            `El checkout local (${checkout.commitSha ?? "desconocido"}${checkout.dirty ? ", con cambios locales" : ""}) difiere de la fuente activa en producción (${activeBefore.id}, ${activeBefore.commitSha ?? "fuente registrada en Vercel"}).`,
        );
        out(`Se reconstruirá el despliegue activo por ID (${activeBefore.id}) para aplicar la variable nueva SIN publicar el código del checkout.`);
    }

    // Guardia fail-closed contra despliegue concurrente C entre la verificación de fuente y el envío del deploy/redeploy.
    const activeRightBeforeRes = await fetchActive();
    if (!activeRightBeforeRes.ok || !activeRightBeforeRes.deployment) {
        const cls = !activeRightBeforeRes.ok ? activeRightBeforeRes.error : null;
        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "configuration_published_pending_deploy",
            user_id: userId,
            linked_project: linked,
            deploy_strategy: strategy,
            source_deployment_id: activeBefore.id,
            source_commit: activeBefore.commitSha,
            checkout_commit: checkout.commitSha,
            checkout_dirty: checkout.dirty,
            failed_step: "recheck_production_before_deploy",
            error_kind: cls?.kind ?? "unknown",
        });
        err(`Detenido antes de desplegar: no se pudo reconfirmar el despliegue activo en producción${cls ? ` (${cls.kind}): ${cls.summary}` : "."}`);
        if (cls) err(cls.next_step);
        err(`Estado conservado: Publicado; falta desplegar. Retomá con ${cmd("remote push-token")} --deploy-only.`);
        return 1;
    }
    if (activeRightBeforeRes.inFlight || activeRightBeforeRes.deployment.id !== activeBefore.id) {
        const observedId = activeRightBeforeRes.inFlight?.id ?? activeRightBeforeRes.deployment.id;
        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "deploy_blocked_concurrent_change",
            user_id: userId,
            linked_project: linked,
            deploy_strategy: strategy,
            source_deployment_id: activeBefore.id,
            source_commit: activeBefore.commitSha,
            checkout_commit: checkout.commitSha,
            checkout_dirty: checkout.dirty,
            observed_active_deployment_id: observedId,
            failed_step: "concurrent_deployment_detected",
        });
        err(`Detenido: apareció un despliegue nuevo en producción (${observedId}) entre la verificación (${activeBefore.id}) y la aplicación.`);
        err("Revisá en Vercel qué versión está activa antes de reintentar para no pisar un despliegue más reciente.");
        err("Estado conservado: Publicado; falta desplegar.");
        return 1;
    }

    const res = strategy === "redeploy_by_id" ? await d.vercelRedeployById(activeBefore.id) : await d.vercelDeployProd();

    if (!res.ok) {
        const cls = res.error ?? classifyVercelError(res.stderr_tail, res.code);
        if (cls.kind === "prebuilt_redeploy_unsupported") {
            recordEntry(w.metadata, {
                at: d.now().toISOString(),
                state: "deploy_blocked_source_drift",
                user_id: userId,
                linked_project: linked,
                deploy_strategy: strategy,
                source_deployment_id: activeBefore.id,
                source_commit: activeBefore.commitSha,
                checkout_commit: checkout.commitSha,
                checkout_dirty: checkout.dirty,
                failed_step: "prebuilt_redeploy_exception",
                error_kind: cls.kind,
            });
            err(`Detenido: Vercel rechazó \`vercel redeploy\` porque ${activeBefore.id} es un despliegue prebuilt (${cls.summary}).`);
            err("Revisá la excepción para prebuilt en https://vercel.com/docs/cli/redeploy: cambiá a un checkout limpio de la fuente de producción o reconstruí desde esa fuente sin promocionar un build anterior sin la variable nueva.");
            err("Estado conservado: Publicado; falta desplegar.");
            return 1;
        }
        if (res.inconclusive) {
            const observedRes = await fetchActive().catch(() => null);
            const observed = observedRes?.ok ? (observedRes.inFlight ?? observedRes.deployment) : null;
            recordEntry(w.metadata, {
                at: d.now().toISOString(),
                state: "deploy_inconclusive",
                user_id: userId,
                linked_project: linked,
                deploy_strategy: strategy,
                source_deployment_id: activeBefore.id,
                source_commit: activeBefore.commitSha,
                checkout_commit: checkout.commitSha,
                checkout_dirty: checkout.dirty,
                observed_active_deployment_id: observed?.id ?? null,
                failed_step: "deploy_inconclusive",
                error_kind: cls.kind,
            });
            err(`El resultado del despliegue no fue concluyente (${cls.kind}): ${cls.summary}`);
            err(
                observed
                    ? `Despliegue activo observado ahora en producción: ${observed.id}${observed.url ? ` (${observed.url})` : ""}${observed.id === activeBefore.id ? " (sigue siendo el anterior)" : " (cambió respecto al anterior)"}.`
                    : "No se pudo consultar el despliegue activo en producción.",
            );
            err(`Comprobá la versión activa en Vercel y ejecutá «Verificar conexión» en ${panelHint} antes de asumir que falló o repetir el deploy.`);
            return 1;
        }
        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "configuration_published_pending_deploy",
            user_id: userId,
            linked_project: linked,
            deploy_strategy: strategy,
            source_deployment_id: activeBefore.id,
            source_commit: activeBefore.commitSha,
            checkout_commit: checkout.commitSha,
            checkout_dirty: checkout.dirty,
            failed_step: "deploy",
            error_kind: cls.kind,
        });
        err(`Falló el paso «deploy» (${cls.kind}): ${cls.summary}`);
        err(cls.next_step);
        if (cls.deprecation_warning) err("Nota secundaria: la CLI de Vercel también mostró un aviso de deprecación, pero la causa del fallo es la indicada arriba.");
        err(`Estado: Publicado; falta desplegar. Cuando corrijas el error, retomá sólo el despliegue con ${cmd("remote push-token")} --deploy-only (sin repetir auth login ni volver a subir el token).`);
        return 1;
    }

    // Comprobación posterior: detectar despliegue concurrente C o despliegue que no promovió a producción.
    const activeAfterRes = await fetchActive().catch(() => null);
    const activeAfter = activeAfterRes?.ok ? activeAfterRes.deployment : null;
    const inFlightAfter = activeAfterRes?.ok ? activeAfterRes.inFlight : null;
    const targetId = res.deployment_id ?? (activeAfter && activeAfter.id !== activeBefore.id ? activeAfter.id : null);

    if (inFlightAfter && inFlightAfter.id !== res.deployment_id) {
        recordEntry(w.metadata, {
            at: d.now().toISOString(),
            state: "deploy_blocked_concurrent_change",
            user_id: userId,
            linked_project: linked,
            deploy_strategy: strategy,
            source_deployment_id: activeBefore.id,
            source_commit: activeBefore.commitSha,
            checkout_commit: checkout.commitSha,
            checkout_dirty: checkout.dirty,
            target_deployment_id: res.deployment_id ?? null,
            target_deployment_url: res.deployment_url ?? null,
            observed_active_deployment_id: inFlightAfter.id,
            failed_step: "post_deploy_concurrent_change",
        });
        err(`Aviso: tras el despliegue hay otro despliegue en curso en producción (${inFlightAfter.id}). Revisá Vercel antes de continuar.`);
        return 1;
    }

    if (activeAfter) {
        const idMatches = res.deployment_id ? activeAfter.id === res.deployment_id : null;
        const urlMatches = res.deployment_url && activeAfter.url ? normalizeUrl(activeAfter.url) === normalizeUrl(res.deployment_url) : null;
        const concurrentDifferent =
            activeAfter.id !== activeBefore.id && ((idMatches === false) || (idMatches === null && urlMatches === false));
        if (concurrentDifferent) {
            recordEntry(w.metadata, {
                at: d.now().toISOString(),
                state: "deploy_blocked_concurrent_change",
                user_id: userId,
                linked_project: linked,
                deploy_strategy: strategy,
                source_deployment_id: activeBefore.id,
                source_commit: activeBefore.commitSha,
                checkout_commit: checkout.commitSha,
                checkout_dirty: checkout.dirty,
                target_deployment_id: res.deployment_id ?? null,
                target_deployment_url: res.deployment_url ?? null,
                observed_active_deployment_id: activeAfter.id,
                failed_step: "post_deploy_concurrent_change",
            });
            err(`Aviso: durante el despliegue apareció otro despliegue activo en producción (${activeAfter.id}${activeAfter.url ? ` · ${activeAfter.url}` : ""}, distinto al esperado ${res.deployment_id ?? res.deployment_url}). Revisá Vercel antes de continuar.`);
            return 1;
        }
        if (activeAfter.id === activeBefore.id && (res.deployment_id || res.deployment_url) && idMatches !== true && urlMatches !== true) {
            recordEntry(w.metadata, {
                at: d.now().toISOString(),
                state: "deploy_inconclusive",
                user_id: userId,
                linked_project: linked,
                deploy_strategy: strategy,
                source_deployment_id: activeBefore.id,
                source_commit: activeBefore.commitSha,
                checkout_commit: checkout.commitSha,
                checkout_dirty: checkout.dirty,
                target_deployment_id: res.deployment_id ?? null,
                target_deployment_url: res.deployment_url ?? null,
                observed_active_deployment_id: activeAfter.id,
                failed_step: "production_still_on_previous_deployment",
            });
            err(`Aviso: el despliegue terminó (${res.deployment_id ?? res.deployment_url}), pero producción sigue apuntando al despliegue anterior (${activeBefore.id}).`);
            err(`Verificá en Vercel (\`vercel ls --prod\`) que el despliegue nuevo haya quedado asignado a producción antes de abrir ${panelHint}.`);
            return 1;
        }
    }

    recordEntry(w.metadata, {
        at: d.now().toISOString(),
        state: "deployed_pending_verification",
        user_id: userId,
        linked_project: linked,
        deploy_strategy: strategy,
        source_deployment_id: activeBefore.id,
        source_commit: activeBefore.commitSha,
        checkout_commit: checkout.commitSha,
        checkout_dirty: checkout.dirty,
        target_deployment_id: targetId,
        target_deployment_url: res.deployment_url ?? activeAfter?.url ?? null,
    });
    out(`Estado: deployed_pending_verification (desplegado; falta verificar en producción).`);
    out(`Registro de despliegue: estrategia=${strategy}, origen=${activeBefore.id} (${activeBefore.commitSha ?? "sin commit"}), checkout=${checkout.commitSha ?? "desconocido"}, destino=${targetId ?? res.deployment_url ?? "production"}.`);
    out(`Siguiente paso obligatorio: abrí ${panelHint} y pulsá «Verificar conexión» (o consultá campus_get_status {verify: true, verify_web: true}).`);
    out("Hasta que esa comprobación responda con la identidad esperada en producción, la recuperación NO está confirmada.");
    return 0;
}
