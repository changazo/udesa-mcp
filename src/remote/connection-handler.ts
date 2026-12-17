import { createHmac, randomBytes } from "node:crypto";
import { parseStoredLogin } from "../web/autologin.js";
import type { ConnectionStatusDeps } from "../mcp/server.js";
import { CONNECTION_REASONS, reasonMessage, type Check, type ConnectionReason, type RenewalState } from "./connection-contracts.js";
import type { ConnectionConfig, ConnectionService, RenewalOutcome } from "./connection-service.js";
import type { RemoteConfig } from "./config.js";
import type { TokenSigner } from "./oauth.js";
import { REPO_URL } from "./page.js";
import type { KvSecretBox } from "./web-store.js";

/**
 * Panel de la conexión con el Campus. Una sola implementación para los dos lugares:
 * - remoto (ADR-141), `/admin/conexion`: dueño autenticado con su GitHub (misma cookie de aprobador) Y
 *   vínculo con el navegador (`__Host-campus_connection`, aleatorio; el desafío guarda sólo su HMAC);
 * - local (ADR-142), `http://127.0.0.1:<puerto>/<secreto>/conexion`: el secreto de la ruta es la
 *   credencial (lo conoce sólo quien corrió el comando) más el mismo vínculo con el navegador.
 * En los dos: GET sólo muestra (nunca inicia login ni manda correos). Cada acción es un POST con el Origin
 * exacto, formulario firmado de propósito propio y de un solo uso → 303 → GET.
 * Precedencia compartida con `campus_get_status` y los errores de autenticación (Parte I §1–§2).
 * Funciona con escrituras apagadas, freno abierto o interruptor manual: no depende del almacén de escrituras.
 */

export const CONNECTION_PATH = "/admin/conexion";
const BIND_COOKIE = "__Host-campus_connection";
const FORM_TTL_S = 600;
const MAX_FORM_BYTES = 4096;
export const PANEL_ACTIONS = ["iniciar", "reabrir", "completar", "cancelar", "diagnosticar", "activar"] as const;
type Action = (typeof PANEL_ACTIONS)[number];
const STATES: RenewalState[] = ["idle", "starting", "awaiting_code", "submitting", "candidate_ready", "committed", "failed", "uncertain", "expired", "cancelled", "superseded"];
const DIAG_RESULTS = new Set(["ready", "partial", "failed", "pending"]);
const TZ = "America/Argentina/Buenos_Aires";

const COPY_SCRIPT =
    'document.addEventListener("click",function(ev){var b=ev.target&&ev.target.closest&&ev.target.closest("button[data-copy]");if(!b)return;var t=b.getAttribute("data-copy")||"";if(!t)return;var orig=b.getAttribute("data-label")||"Copiar comando";var show=function(msg){if(b._copyTimer)clearTimeout(b._copyTimer);b.textContent=msg;b._copyTimer=setTimeout(function(){b.textContent=orig;b._copyTimer=null;},1600);};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(function(){show("Copiado");},function(){show("No se pudo copiar");});}else{show("No se pudo copiar");}});';

/** Configuración de la conexión desde la configuración remota validada (sobre v2 o legacy epoch 0). */
export function connectionConfig(cfg: RemoteConfig, box: KvSecretBox): ConnectionConfig {
    const w = cfg.web;
    const login = cfg.autologin ? parseStoredLogin(cfg.autologin.login) : null;
    if (w.bootstrap) {
        return { epoch: w.bootstrap.activation_epoch, fingerprint: box.fingerprint(`bootstrap\n${w.bootstrapRaw}`), mode: w.bootstrap.mode === "disabled" ? "disabled" : login ? "enabled" : "session_only", login, bootstrap: w.bootstrap, legacy: { loginRaw: null, trustRaw: null, sessionSeedRaw: null } };
    }
    return {
        epoch: 0,
        fingerprint: login ? box.fingerprint(`legacy\n${cfg.autologin!.login}\n${cfg.autologin!.trust ?? ""}`) : "session-only",
        mode: login ? "enabled" : "session_only",
        login,
        bootstrap: null,
        legacy: { loginRaw: cfg.autologin?.login ?? null, trustRaw: cfg.autologin?.trust ?? null, sessionSeedRaw: w.sessionSeed },
    };
}

/** Lo que usa campus_get_status (lectura y completo): estado sin red, probes aislados y diagnóstico completo. */
export function connectionStatusDeps(conn: ConnectionService): ConnectionStatusDeps {
    return {
        status: () => conn.publicStatus(),
        probeWeb: () => conn.probeWeb(),
        probeApi: () => conn.probeApi(),
        actionFor: (r) => conn.action(r),
        diagnose: () => conn.diagnose(),
    };
}

export interface HtmlOpts {
    scriptNonce?: string;
}

export interface ConnectionUi {
    html: (body: string, status?: number, opts?: HtmlOpts) => Response;
    page: (title: string, body: string) => string;
    esc: (s: string) => string;
    readBody: (req: Request) => Promise<string>;
    approverOf: (req: Request) => Promise<string | null>;
    adminLogin: () => Promise<Response>;
    log: (event: string, fields: Record<string, unknown>) => void;
}

export interface FormClaims {
    sub: string;
    action: string;
    bind: string;
    renewal_id: string | null;
    epoch: number;
    generation: number;
    jti: string;
}

/** Lo que distingue al panel remoto del local. Todo lo demás (estados, precedencia, formularios) es común. */
export interface PanelEnv {
    mode: "remote" | "local";
    /** Ruta base del panel (sin barra final). */
    path: string;
    /** Origin exacto que tiene que traer cada POST. */
    origin: string;
    /** Nombre de la cookie de vínculo y sus atributos. */
    bindCookie: string;
    bindCookieAttrs: string;
    bindHash: (value: string) => string;
    signForm: (c: FormClaims) => Promise<string>;
    verifyForm: (token: string, sub: string, action: string, bind: string) => Promise<{ renewal_id: string | null; jti: string }>;
    /** Dueño autenticado del panel (sub), o null. */
    ownerOf: (req: Request) => Promise<string | null>;
    /** Respuesta cuando falta el dueño en un GET (remoto: login con GitHub). */
    login: () => Promise<Response>;
    title: string;
    /** Enlace a la guía de instalación cuando el checkout todavía no está preparado. */
    setupGuideUrl: string;
    texts: {
        noKv: string;
        /** HTML de lo que no se resuelve desde el panel (motivos de configuración). */
        unresolvable: (r: ConnectionReason, profileId: string) => string;
        noAutologin: string;
        startNote: string;
        footer: string;
    };
    /** Aviso del resultado de cada acción (el panel local se cierra solo al terminar). */
    onOutcome?: (out: RenewalOutcome, action: Action) => void;
}

export interface PanelUi {
    html: (body: string, status?: number, opts?: HtmlOpts) => Response;
    page: (title: string, body: string) => string;
    esc: (s: string) => string;
    readBody: (req: Request) => Promise<string>;
    log: (event: string, fields: Record<string, unknown>) => void;
}

function cookieOf(req: Request, name: string): string | null {
    const raw = req.headers.get("cookie") ?? "";
    for (const part of raw.split(";")) {
        const [k, ...v] = part.trim().split("=");
        if (k === name) return v.join("=") || null;
    }
    return null;
}

/** Entorno del panel remoto (ADR-141 + recuperación guiada). */
export function remotePanelEnv(cfg: RemoteConfig, signer: TokenSigner, ui: ConnectionUi): PanelEnv {
    return {
        mode: "remote",
        path: CONNECTION_PATH,
        origin: cfg.baseUrl,
        bindCookie: BIND_COOKIE,
        bindCookieAttrs: "Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800",
        bindHash: (value) => createHmac("sha256", Buffer.from(cfg.signingSecret)).update(`udesa-campus-mcp:conn-bind:v1\n${value}`).digest("base64url"),
        signForm: (c) => signer.signConnectionForm(c),
        verifyForm: (t, sub, action, bind) => signer.verifyConnectionForm(t, sub, action, bind),
        ownerOf: (req) => ui.approverOf(req),
        login: () => ui.adminLogin(),
        title: "Conexión con el Campus",
        setupGuideUrl: `${REPO_URL}/blob/main/docs/REMOTO_VERCEL.md`,
        texts: {
            noKv: "<p>Este servidor no tiene configurado el almacén compartido (KV): la conexión web no se puede renovar desde el panel. Revisá la configuración en Vercel o usá la recuperación desde la PC.</p>",
            unresolvable: (r: ConnectionReason, profileId: string) => {
                const prof = ui.esc(profileId);
                if (r === "manual_disable") return `<p>El login web automático está desactivado. La sesión abierta sigue útil hasta vencer. Si querés volver a activarlo, hacelo desde la PC con <code>node build/cli.js remote autologin renew --profile ${prof} --redeploy</code>.</p>`;
                return `<p>Este estado requiere resolver la configuración desde la PC (<code>node build/cli.js remote autologin renew --profile ${prof} --redeploy</code>). No se revocó ninguna sesión útil desde el panel.</p>`;
            },
            noAutologin: "<p>Este servidor no tiene el login automático configurado: no se puede renovar la sesión web desde el panel. Revisá la configuración en Vercel.</p>",
            startNote: "Al pulsar, el servidor inicia sesión en el Campus y el Campus te manda un código al correo.",
            footer: "La sesión de GitHub en este panel, la conexión OAuth de tus clientes MCP y el login de la CLI de Vercel son estados distintos. Este panel no conoce el estado de la CLI en tu PC. Nada de lo que hagas acá cambia el freno, los límites ni las aprobaciones de escrituras.",
        },
    };
}

function localTime(iso: string | null): string {
    if (!iso) return "—";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "—";
    return new Intl.DateTimeFormat("es-AR", { timeZone: TZ, dateStyle: "short", timeStyle: "short" }).format(new Date(ms));
}

function remaining(iso: string | null, now: Date): string {
    if (!iso) return "";
    const ms = Date.parse(iso) - now.getTime();
    if (!Number.isFinite(ms)) return "";
    if (ms <= 0) return "vencida";
    // «Menos de un día» no se redondea a «vencida».
    const days = Math.floor(ms / 86_400_000);
    if (days >= 1) return `faltan ${days} día(s)`;
    const hours = Math.floor(ms / 3_600_000);
    return hours >= 1 ? `faltan ${hours} hora(s), menos de un día` : "falta menos de una hora";
}

type BadgeTone = "ok" | "err" | "warn" | "info" | "muted";
interface StatusRow {
    label: string;
    badge: string;
    tone: BadgeTone;
    detail?: string;
}

function checkRow(label: string, c: Check | null, supersededAt: string | null, extraDetail?: string): StatusRow {
    if (!c || c.state === "not_checked") {
        const parts: string[] = [];
        if (supersededAt) parts.push(`comprobación anterior: ${localTime(supersededAt)}, no prueba el estado actual`);
        if (extraDetail) parts.push(extraDetail);
        return { label, badge: "sin comprobar en esta generación", tone: "muted", detail: parts.join(" · ") || undefined };
    }
    const badge = c.state === "ok" ? "correcta" : c.state === "unknown" ? "desconocida (sin respuesta)" : c.state === "failed" ? "falló" : c.state === "not_applicable" ? "no aplica" : "sin comprobar";
    const tone: BadgeTone = c.state === "ok" ? "ok" : c.state === "failed" ? "err" : c.state === "unknown" ? "warn" : "muted";
    const parts: string[] = [];
    if (c.checked_at) parts.push(localTime(c.checked_at));
    if (c.method) parts.push(`vía ${c.method}`);
    if (extraDetail) parts.push(extraDetail);
    return { label, badge, tone, detail: parts.join(" · ") || undefined };
}

/** Bloque de un solo comando con botón «Copiar comando» (nunca varios comandos pegados de corrido). */
function cmdBlock(e: (s: string) => string, command: string): string {
    return `<div class="cmd-row"><code>${e(command)}</code><button type="button" class="copy-btn" data-copy="${e(command)}" data-label="Copiar comando">Copiar comando</button></div>`;
}

interface GuideStep {
    title: string;
    bodyHtml: string;
    expected: string;
    onFailureHtml: string;
}

/** Instructivo paso a paso para recuperar el token REST en el remoto (Parte I §2, un paso por vez). */
function remoteRestSteps(e: (s: string) => string, profileId: string, setupGuideUrl: string, verifyFormHtml: string): GuideStep[] {
    const p = `--profile ${profileId}`;
    const loginNative = `node build/cli.js auth login ${p} --method native`;
    const loginBrowser = `node build/cli.js auth login ${p} --method browser`;
    const pushCmd = `node build/cli.js remote push-token ${p}`;
    const deployCmd = `node build/cli.js remote push-token ${p} --deploy-only`;
    const redeployCmd = "vercel redeploy <deployment-id> --target production";
    return [
        {
            title: "Preparar Vercel",
            bodyHtml: `<p>En la terminal, dentro del checkout correcto del proyecto, comprobá tu sesión de Vercel:</p>${cmdBlock(e, "vercel whoami")}<p>Si no tenés el checkout preparado o vinculado todavía, seguí primero la <a href="${e(setupGuideUrl)}" rel="noopener">guía de instalación del remoto</a>. Confirmá que <code>.vercel/project.json</code> apunta al proyecto y equipo de producción correctos; no elijas un proyecto alternativo ni pegues tokens de Vercel.</p>`,
            expected: "Tu usuario de Vercel en pantalla y el vínculo confirmado con el proyecto de producción.",
            onFailureHtml: `<p>Si la sesión venció o no estás autenticado, iniciá sesión en Vercel (completás la autorización en el navegador oficial) y volvé a ejecutar <code>vercel whoami</code>:</p>${cmdBlock(e, "vercel login")}<p>Si falta el vínculo o el proyecto es inesperado, detenete y revisá <code>vercel link</code> antes de publicar.</p>`,
        },
        {
            title: "Obtener un token de Moodle",
            bodyHtml: `<p>Renová y validá el token móvil en tu PC (se guarda en el almacén seguro del sistema):</p>${cmdBlock(e, loginNative)}<details style="margin-top:8px"><summary>Alternativa: login con Google institucional</summary>${cmdBlock(e, loginBrowser)}</details>`,
            expected: "Confirmación de login validado contra Moodle con el userid esperado y token guardado en el almacén del sistema (estado: token local validado).",
            onFailureHtml: "<p>Si el login local ya funcionó y lo que falló antes fue Vercel, salteá este paso y retomá directo en el Paso 3 sin volver a escribir contraseña ni código.</p>",
        },
        {
            title: "Publicar en Vercel",
            bodyHtml: `<p>Subí el token validado y la identidad esperada a las variables de producción de Vercel:</p>${cmdBlock(e, pushCmd)}`,
            expected: "Estado «configuration_published_pending_deploy» (Publicado; falta desplegar), confirmando CAMPUS_MOODLE_TOKEN (sensible) y CAMPUS_EXPECTED_USERID.",
            onFailureHtml: "<p>No avances al Paso 4 si la publicación falla. Si el error indica sesión vencida de Vercel, volvé al Paso 1 y después retomá acá (sin repetir el login de Moodle). Si se actualizó sólo una parte (publicación incompleta), seguí la corrección que muestra la CLI y repetí este paso.</p>",
        },
        {
            title: "Aplicar en producción",
            bodyHtml: `<p>Aplicá la variable nueva sin subir código distinto al que hoy sirve producción. El comando comprueba si el checkout coincide con producción o reconstruye el despliegue activo:</p>${cmdBlock(e, deployCmd)}<details style="margin-top:8px"><summary>Reconstrucción manual por ID de despliegue</summary><p>Si necesitás reconstruir explícitamente el despliegue activo desde Vercel CLI (revisá la <a href="https://vercel.com/docs/cli/redeploy" rel="noopener">documentación de redeploy y su excepción para prebuilt</a>; no promociones un build anterior sin comprobar que incorpora la variable nueva):</p>${cmdBlock(e, redeployCmd)}</details>`,
            expected: "Estado «deployed_pending_verification» (desplegado; falta verificar en producción), con registro de fuente y destino.",
            onFailureHtml: "<p>Si falla el deploy, el estado queda en «Publicado; falta desplegar»: retomá sólo este paso sin repetir el login de Moodle ni volver a subir el token. Si el resultado es inconcluso, comprobá qué despliegue quedó activo (<code>vercel ls --prod</code>) antes de repetir. Si aparece un aviso de deprecación de la CLI junto con sesión vencida, resolvé primero la sesión de Vercel (Paso 1). No cambies la protección del despliegue.</p>",
        },
        {
            title: "Verificar en el remoto",
            bodyHtml: `<p>Volvé acá y ejecutá la comprobación en vivo contra el despliegue de producción. Ni <code>/health</code>, ni el código de salida del deploy ni que el token local funcione prueban que el conector remoto quedó recuperado.</p>${verifyFormHtml}`,
            expected: "API de Moodle en estado «correcta» con la identidad esperada. Recién entonces, si la sesión web falló o la confianza vence pronto, el panel te ofrecerá renovarla.",
            onFailureHtml: "<p>Si la API sigue fallando tras el deploy, verificá que el despliegue nuevo esté asignado a producción en Vercel y que no haya quedado un despliegue anterior sirviendo el tráfico.</p>",
        },
    ];
}

/** Instructivo paso a paso para recuperar el token REST en esta PC (panel local, un paso por vez). */
function localRestSteps(e: (s: string) => string, profileId: string, setupGuideUrl: string, verifyFormHtml: string): GuideStep[] {
    const p = `--profile ${profileId}`;
    const loginNative = `node build/cli.js auth login ${p} --method native`;
    const loginBrowser = `node build/cli.js auth login ${p} --method browser`;
    return [
        {
            title: "Obtener un token de Moodle en esta PC",
            bodyHtml: `<p>Abrí una <strong>segunda pestaña o ventana de terminal</strong> (dejá abierta la primera para que este panel siga respondiendo al volver) y renová el token en el almacén seguro del sistema:</p>${cmdBlock(e, loginNative)}<details style="margin-top:8px"><summary>Alternativa: login con Google institucional</summary>${cmdBlock(e, loginBrowser)}</details><p class="meta">Nunca escribas contraseñas ni códigos en el chat. Si todavía no tenés el proyecto instalado en esta PC, consultá la <a href="${e(setupGuideUrl)}" rel="noopener">guía de configuración local</a>.</p>`,
            expected: "Confirmación de login validado contra Moodle con tu userid y credencial guardada en el almacén del sistema.",
            onFailureHtml: "<p>Revisá usuario/contraseña o probá el método con Google institucional. Si el almacén seguro del sistema no responde, corregilo antes de repetir.</p>",
        },
        {
            title: "Verificar la conexión",
            bodyHtml: `<p>Con el token nuevo guardado en esta PC, comprobá la conexión en vivo desde este panel:</p>${verifyFormHtml}`,
            expected: "API de Moodle en estado «correcta» con la identidad esperada. Recién entonces, si la sesión web falló o la confianza vence pronto, el panel te ofrecerá renovarla.",
            onFailureHtml: `<p>Si la API sigue fallando, ejecutá <code>node build/cli.js auth status ${e(p)} --verify</code> en otra terminal para revisar el detalle del perfil.</p>`,
        },
    ];
}

function renderStepGuide(env: PanelEnv, e: (s: string) => string, steps: GuideStep[], stepNum: number): string {
    const total = steps.length;
    const idx = Math.min(Math.max(stepNum, 1), total);
    const cur = steps[idx - 1]!;
    const safePath = e(env.path);
    const pills = steps
        .map((s, i) => {
            const n = i + 1;
            const cls = n === idx ? "step-pill active" : "step-pill";
            return `<a class="${cls}" href="${safePath}?paso=${n}" aria-label="Paso ${n}: ${e(s.title)}">${n}. ${e(s.title)}</a>`;
        })
        .join("");
    const prev = idx > 1 ? `<a href="${safePath}?paso=${idx - 1}">← Paso ${idx - 1}</a>` : "<span></span>";
    const next = idx < total ? `<a href="${safePath}?paso=${idx + 1}">Siguiente: Paso ${idx + 1} →</a>` : "<span></span>";
    return `<section aria-label="Instructivo de recuperación de token"><div class="step-nav">${pills}</div><div class="step-card"><p class="meta" style="margin:0 0 4px">Paso ${idx} de ${total}</p><h2 style="margin-top:0">${e(cur.title)}</h2>${cur.bodyHtml}<p><strong>Salida esperada:</strong> ${e(cur.expected)}</p><div class="step-fail"><p style="margin-bottom:4px"><strong>Si falla:</strong></p>${cur.onFailureHtml}</div><div class="step-pager">${prev}${next}</div></div></section>`;
}

/** Rutas `/admin/conexion*` del remoto. `conn` null = sin KV (el panel lo explica). */
export async function handleConnection(req: Request, path: string, cfg: RemoteConfig, signer: TokenSigner, conn: ConnectionService | null, ui: ConnectionUi, now: () => Date): Promise<Response> {
    return handlePanel(req, path, remotePanelEnv(cfg, signer, ui), conn, ui, now);
}

/** Panel genérico (remoto o local): `env.path` muestra, `env.path/<acción>` actúa. */
export async function handlePanel(req: Request, path: string, env: PanelEnv, conn: ConnectionService | null, ui: PanelUi, now: () => Date): Promise<Response> {
    const sub = await env.ownerOf(req);
    if (req.method === "GET" && path === env.path) {
        if (!sub) return env.login();
        return renderPage(req, env, conn, ui, sub, now);
    }
    const action = path.slice(env.path.length + 1) as Action;
    if (req.method !== "POST" || !path.startsWith(`${env.path}/`) || !PANEL_ACTIONS.includes(action)) return ui.html(ui.page("No encontrado", "<p>Esta dirección no existe.</p>"), 404);
    // CSRF: Origin exacto (sin fallback si falta), cuerpo acotado y de formulario, dueño y vínculo del navegador.
    if (req.headers.get("origin") !== env.origin) {
        ui.log("connection_panel", { outcome: "origin_rejected" });
        return ui.html(ui.page("No se cambió nada", "<p>El pedido no salió de este panel (origen inválido o ausente).</p>"), 403);
    }
    if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers.get("content-type") ?? "") || Number(req.headers.get("content-length") ?? 0) > MAX_FORM_BYTES) return ui.html(ui.page("No se cambió nada", "<p>Formulario inválido.</p>"), 400);
    const safePath = ui.esc(env.path);
    if (!sub) return ui.html(ui.page("Sesión del panel vencida", `<p>Tu sesión del panel venció (no la conexión con el Campus). Volvé a abrir <a href="${safePath}">el panel</a>.</p>`), 401);
    const bind = cookieOf(req, env.bindCookie);
    if (!bind) return ui.html(ui.page("No se cambió nada", `<p>Este navegador no tiene el vínculo del panel. Volvé a abrir <a href="${safePath}">el panel</a>.</p>`), 403);
    const body = await ui.readBody(req);
    if (body.length > MAX_FORM_BYTES) return ui.html(ui.page("No se cambió nada", "<p>Formulario demasiado grande.</p>"), 413);
    const form = new URLSearchParams(body);
    const bh = env.bindHash(bind);
    let token: { renewal_id: string | null; jti: string };
    try {
        token = await env.verifyForm(form.get("form") ?? "", sub, action, bh);
    } catch {
        ui.log("connection_panel", { action, outcome: "form_invalid" });
        return ui.html(ui.page("No se cambió nada", `<p>El formulario venció, es de otra acción o de otro navegador. Volvé a abrir <a href="${safePath}">el panel</a>.</p>`), 409);
    }
    if (!conn) return back(env, null);
    if (!(await conn.store.consumeOnce(`conn_${token.jti}`, FORM_TTL_S))) {
        ui.log("connection_panel", { action, outcome: "replay" });
        return back(env, null); // repetir el mismo formulario no produce efectos nuevos: se muestra el estado
    }
    let out: RenewalOutcome;
    if (action === "iniciar") out = await conn.start(bh, { rearm: form.get("rearm") === "1" });
    else if (action === "reabrir") out = await conn.start(bh, { reuseTrust: true });
    else if (action === "completar") out = await conn.complete(token.renewal_id ?? "", form.get("code") ?? "", bh);
    else if (action === "cancelar") out = await conn.cancel(token.renewal_id ?? "", bh);
    else if (action === "activar") out = await conn.activate();
    else {
        const resumed = await conn.resume();
        if (resumed.state === "committed") {
            out = resumed;
        } else {
            const report = await conn.diagnose();
            out = { state: "idle", renewal_id: null, reason: report.primary_reason ?? null, message: "", diagnostic: report };
        }
    }
    ui.log("connection_panel", { action, state: out.state, reason: out.reason });
    env.onOutcome?.(out, action);
    return back(env, out);
}

/** POST → 303 → GET, con el resultado como valores de listas cerradas (nunca texto libre en la URL). */
function back(env: PanelEnv, out: RenewalOutcome | null): Response {
    const q = new URLSearchParams();
    if (out) {
        q.set("estado", out.state);
        if (out.reason) q.set("motivo", out.reason);
        if (out.input_error) q.set("codigo", "formato");
        if (out.diagnostic) q.set("diag", out.diagnostic.result);
    }
    return new Response(null, { status: 303, headers: { location: `${env.path}${q.size ? `?${q}` : ""}`, "cache-control": "no-store", "referrer-policy": "same-origin" } });
}

const FLASH: Partial<Record<RenewalState, string>> = {
    awaiting_code: "Ingresá el código de seis dígitos del correo que acabás de solicitar.",
    committed: "La renovación quedó guardada.",
    expired: "Este proceso venció. Iniciá una nueva renovación.",
    cancelled: "Renovación cancelada.",
    uncertain: "No pudimos confirmar el resultado del intento. No vamos a reenviar el código automáticamente.",
    superseded: "Este proceso fue reemplazado o no corresponde a este navegador. Leé el estado actual.",
    submitting: "La renovación ya está en curso.",
    starting: "La renovación ya está en curso.",
};

async function renderPage(req: Request, env: PanelEnv, conn: ConnectionService | null, ui: PanelUi, sub: string, now: () => Date): Promise<Response> {
    const e = ui.esc;
    let bind = cookieOf(req, env.bindCookie);
    const setBind = !bind;
    bind ??= randomBytes(24).toString("base64url");
    const bh = env.bindHash(bind);
    const finish = (title: string, body: string, scriptNonce?: string) => {
        const res = ui.html(ui.page(title, body), 200, scriptNonce ? { scriptNonce } : undefined);
        // Con "no-referrer" Chrome manda `Origin: null` en los POST del formulario (Fetch, §append
        // a request Origin header) y el control de origen los rechaza. "same-origin" conserva el
        // Origin del propio sitio y no filtra nada hacia afuera.
        res.headers.set("referrer-policy", "same-origin");
        if (setBind) res.headers.append("set-cookie", `${env.bindCookie}=${bind}; ${env.bindCookieAttrs}`);
        return res;
    };
    if (!conn) return finish(env.title, env.texts.noKv);
    const url = new URL(req.url);
    const st = url.searchParams.get("estado") as RenewalState | null;
    const reason = url.searchParams.get("motivo") as ConnectionReason | null;
    const flashState = st && STATES.includes(st) ? st : null;
    const flashReason = reason && (CONNECTION_REASONS as readonly string[]).includes(reason) ? reason : null;
    const rawDiag = url.searchParams.get("diag");
    const diag = rawDiag && DIAG_RESULTS.has(rawDiag) ? rawDiag : null;
    const rawStep = url.searchParams.get("paso");
    const stepNum = rawStep && /^[1-5]$/.test(rawStep) ? Number(rawStep) : 1;

    let rec;
    let status: Record<string, unknown>;
    try {
        rec = await conn.record();
        status = await conn.publicStatus();
    } catch {
        return finish(env.title, `<p class="warn">El almacén de la conexión no responde o su registro está dañado. No se inicia nada ni se revoca ninguna sesión útil. Probá de nuevo en unos minutos; si sigue, revisá la configuración.</p>`);
    }
    const t = now();
    const safePath = e(env.path);
    const forms = async (action: Action, label: string, extra = "", renewalId: string | null = null, secondary = false) => {
        const token = await env.signForm({ sub, action, bind: bh, renewal_id: renewalId, epoch: rec.config_epoch, generation: rec.auth_generation, jti: randomBytes(18).toString("base64url") });
        return `<form method="post" action="${safePath}/${action}"><input type="hidden" name="form" value="${e(token)}">${extra}<button type="submit"${secondary ? ' class="secondary"' : ""}>${e(label)}</button></form>`;
    };
    const trust = (status.device_trust as { state: string; expires_at: string | null; checked_at?: string | null; method?: string | null } | undefined) ?? { state: "unknown", expires_at: null };
    const persistenceStatus = status.persistence as { state?: string; reason?: string | null; checked_at?: string | null; method?: string | null } | undefined;
    const persistenceFailed = persistenceStatus?.state === "failed";
    const lastCurrent = rec.last_diagnostic && rec.last_diagnostic.auth_generation === rec.auth_generation && rec.last_diagnostic.config_epoch === rec.config_epoch && rec.last_diagnostic.result !== "pending" ? rec.last_diagnostic : null;
    const supersededAt = !lastCurrent && rec.last_diagnostic?.finished_at ? rec.last_diagnostic.finished_at : null;
    const p = rec.control.pending;
    const r: ConnectionReason | null = persistenceFailed
        ? ((persistenceStatus?.reason && (CONNECTION_REASONS as readonly string[]).includes(persistenceStatus.reason) ? persistenceStatus.reason : "kv_unavailable") as ConnectionReason)
        : conn.reasonOf(rec);
    const awaitingInThisBrowser = !!(p && p.state === "awaiting_code" && Date.parse(p.expires_at) > t.getTime() && p.browser_hash === bh);
    const apiOk = lastCurrent?.checks.api_token.state === "ok";
    const idleSessionWithValidTrust =
        conn.config.mode === "enabled" &&
        !persistenceFailed &&
        !awaitingInThisBrowser &&
        trust.state === "valid" &&
        (r === "session_expired" || (r === null && !rec.active?.session_sealed));

    let flash = "";
    let flashTone: "ok" | "err" | "warn" | "info" = "warn";
    if (url.searchParams.get("codigo") === "formato") {
        flash = "El código son seis dígitos: no se envió nada.";
        flashTone = "err";
    } else if (flashState === "committed") {
        flash = diag === "ready" ? "Conexión renovada y verificada." : "La renovación quedó guardada. No pudimos comprobar la conexión.";
        flashTone = diag === "ready" ? "ok" : "warn";
    } else if (flashState === "failed" && flashReason === "otp_rejected") {
        flash = "El Campus no aceptó el código: puede ser incorrecto o haber vencido.";
        flashTone = "err";
    } else if (flashState === "failed" && flashReason) {
        flash = reasonMessage(flashReason);
        flashTone = "err";
    } else if (flashState === "failed") {
        flash = "No se pudo completar la operación. Revisá el estado de las capas.";
        flashTone = "err";
    } else if (flashState === "idle" && diag) {
        if (diag === "ready") {
            flash = "Comprobación terminada: todos los componentes respondieron bien.";
            flashTone = "ok";
        } else if (diag === "partial" && idleSessionWithValidTrust) {
            flash = apiOk
                ? "Comprobación terminada: la API funciona y la sesión web está inactiva (ver estado de las capas)."
                : "Comprobación terminada: la sesión web está inactiva (ver estado de las capas).";
            flashTone = "info";
        } else {
            flash = "Comprobación terminada con problemas (ver estado de las capas).";
            flashTone = "warn";
        }
    } else if (flashState && FLASH[flashState]) {
        flash = FLASH[flashState]!;
        if (flashState === "awaiting_code" || flashState === "cancelled" || flashState === "starting" || flashState === "submitting") flashTone = "info";
    }

    const trustLabel: Record<string, string> = { valid: "vigente", expiring: "vence pronto", expired: "vencida", missing: "no hay", not_applicable: "no aplica (sin login automático)" };
    const trustTone: Record<string, BadgeTone> = { valid: "ok", expiring: "warn", expired: "err", missing: "err", not_applicable: "muted" };
    const trustDetails: string[] = [];
    if (trust.expires_at && trust.state !== "not_applicable") trustDetails.push(`hasta ${localTime(trust.expires_at)} (${remaining(trust.expires_at, t)})`);
    if (trust.checked_at) trustDetails.push(localTime(trust.checked_at));
    if (trust.method) trustDetails.push(`vía ${trust.method}`);
    const webFailedIdle = idleSessionWithValidTrust && lastCurrent?.checks.web_session.state === "failed";
    const webRow: StatusRow = checkRow(
        "Sesión web",
        lastCurrent?.checks.web_session ?? null,
        supersededAt,
        webFailedIdle ? "sesión inactiva; con confianza vigente se reabre sola" : undefined,
    );
    if (webFailedIdle) webRow.tone = "warn";
    const persistenceRow: StatusRow = persistenceFailed
        ? {
              label: "Persistencia",
              badge: `falló${persistenceStatus?.reason ? ` (${persistenceStatus.reason})` : ""}`,
              tone: "err",
              detail: [persistenceStatus?.checked_at ? localTime(persistenceStatus.checked_at) : null, persistenceStatus?.method ? `vía ${persistenceStatus.method}` : null].filter(Boolean).join(" · ") || undefined,
          }
        : checkRow("Persistencia", lastCurrent?.checks.persistence ?? null, supersededAt);
    const publishedRow: StatusRow = rec.active?.session_sealed
        ? {
              label: "Sesión web publicada",
              badge: "sí",
              tone: "ok",
              detail: `publicada el ${localTime(rec.active.published_at)}; que esté publicada no prueba que hoy funcione sin comprobarla`,
          }
        : { label: "Sesión web publicada", badge: "no", tone: "muted" };
    const lastDiagRow: StatusRow = lastCurrent
        ? {
              label: "Última comprobación",
              badge: lastCurrent.result === "ready" ? "correcta" : "con problemas",
              tone: lastCurrent.result === "ready" ? "ok" : "warn",
              detail: lastCurrent.finished_at ? localTime(lastCurrent.finished_at) : undefined,
          }
        : supersededAt
          ? {
                label: "Última comprobación",
                badge: "generación previa",
                tone: "muted",
                detail: `anterior (${localTime(supersededAt)}), no prueba el estado actual`,
            }
          : { label: "Última comprobación", badge: "sin comprobar en esta generación", tone: "muted" };
    const coreRows: StatusRow[] = [
        checkRow("API de Moodle (token)", lastCurrent?.checks.api_token ?? null, supersededAt),
        webRow,
        {
            label: "Confianza del dispositivo",
            badge: trustLabel[trust.state] ?? "desconocida",
            tone: trustTone[trust.state] ?? "muted",
            detail: trustDetails.join(" · ") || undefined,
        },
        checkRow("Identidad", lastCurrent?.checks.identity ?? null, supersededAt, `cuenta esperada: userid ${conn.expectedUserId}`),
        persistenceRow,
    ];
    const metaRows: StatusRow[] = [publishedRow, lastDiagRow];
    const renderRow = (row: StatusRow) =>
        `<div class="status-row"><div class="status-head"><span class="status-label">${e(row.label)}</span><span class="badge badge-${row.tone}">${e(row.badge)}</span></div>${row.detail ? `<span class="status-detail">${e(row.detail)}</span>` : ""}</div>`;
    const statusCard = `<aside class="panel-status" aria-label="Estado de las capas"><h2>Estado de las capas</h2><div class="status-list">${coreRows.map(renderRow).join("")}<div class="status-sep">Registro</div>${metaRows.map(renderRow).join("")}</div></aside>`;

    const configReasons = ["credentials_rejected", "manual_disable", "config_incomplete", "config_conflict", "kv_unavailable", "stale_instance"];
    let summaryLabel = "Sin comprobar";
    let summaryTone: BadgeTone = "muted";
    if (r === "identity_mismatch" || r === "api_token_invalid") {
        summaryLabel = "Requiere acción";
        summaryTone = "err";
    } else if (r === "api_unreachable") {
        summaryLabel = "Sin respuesta del Campus";
        summaryTone = "warn";
    } else if (r === "activation_pending") {
        summaryLabel = "Pendiente de activar";
        summaryTone = "info";
    } else if (awaitingInThisBrowser) {
        summaryLabel = "Esperando código";
        summaryTone = "info";
    } else if (r === "renewal_in_progress") {
        summaryLabel = "Renovación en curso";
        summaryTone = "info";
    } else if (r === "attempt_uncertain") {
        summaryLabel = "Revisar intento";
        summaryTone = "warn";
    } else if (r && configReasons.includes(r)) {
        summaryLabel = "Revisar configuración";
        summaryTone = "warn";
    } else if (idleSessionWithValidTrust) {
        summaryLabel = apiOk ? "API activa · web inactiva" : "Web inactiva · confianza vigente";
        summaryTone = "info";
    } else if (conn.config.mode === "enabled" && (r === "trust_expired" || r === "trust_missing" || r === "session_expired" || r === "otp_rejected" || !rec.active?.session_sealed)) {
        summaryLabel = "Sesión web pendiente";
        summaryTone = "warn";
    } else if (conn.config.mode === "enabled" && r === "trust_expiring") {
        summaryLabel = lastCurrent?.result === "ready" ? "Operativa · confianza por vencer" : "Confianza por vencer";
        summaryTone = "warn";
    } else if (lastCurrent?.result === "ready") {
        summaryLabel = "Operativa";
        summaryTone = "ok";
    }

    let main = "";
    let needsCopyScript = false;
    let includeTrailingVerify = true;
    const stepsHeader = '<p class="meta">Pedir código → Confirmar código → Verificar conexión</p>';

    // Precedencia estricta (Parte I §1):
    // 1. Identidad no coincide → bloquea activación y renovación web.
    if (r === "identity_mismatch") {
        main = `<h2>Acción principal: Revisar la cuenta del Campus</h2><p class="err">${e(reasonMessage(r))}</p><p>Cuenta esperada configurada: <code>userid ${conn.expectedUserId}</code>. No se acepta automáticamente la identidad de la sesión entrante; la activación y las escrituras permanecen bloqueadas.</p>${
            env.mode === "remote"
                ? `<p>Revisá en tu PC que tanto el token REST y <code>CAMPUS_EXPECTED_USERID</code> (<code>node build/cli.js auth status --profile ${e(conn.profileId)} --verify</code> → <code>node build/cli.js remote push-token --profile ${e(conn.profileId)}</code>) como las credenciales web del servidor (<code>CAMPUS_WEB_LOGIN</code> vía <code>node build/cli.js remote autologin renew --profile ${e(conn.profileId)} --redeploy</code>) correspondan a la cuenta esperada.</p>`
                : `<p>En otra pestaña o ventana de terminal, revisá la cuenta autenticada con <code>node build/cli.js auth status --profile ${e(conn.profileId)} --verify</code> (para el token REST) o <code>node build/cli.js auth web autologin enable --profile ${e(conn.profileId)}</code> (para la sesión web) e iniciá sesión con la cuenta correcta.</p>`
        }`;
    }
    // 2. API rechaza el token → instructivo paso a paso «Recuperar token de Moodle»; nunca ofrecer pedir código.
    else if (r === "api_token_invalid") {
        needsCopyScript = true;
        const verifyPrimary = await forms("diagnosticar", "Verificar conexión");
        const guide =
            env.mode === "remote"
                ? remoteRestSteps(e, conn.profileId, env.setupGuideUrl, verifyPrimary)
                : localRestSteps(e, conn.profileId, env.setupGuideUrl, verifyPrimary);
        const onFinalStep = stepNum >= guide.length;
        if (onFinalStep) includeTrailingVerify = false;
        main = `<h2>Acción principal: Recuperar token de Moodle</h2><p class="err">El token de la API de Moodle fue rechazado. La renovación de la sesión web espera a que vuelva la API: primero recuperá el token y después verificá la conexión.</p>${renderStepGuide(env, e, guide, stepNum)}`;
    }
    // 3. API sin respuesta / timeout / indeterminada → Volver a comprobar (nunca traducir a inválido).
    else if (r === "api_unreachable") {
        includeTrailingVerify = false;
        main = `<h2>Acción principal: Volver a comprobar</h2><p class="warn">${e(reasonMessage(r))}</p><p>No renueves ni revoques credenciales sin evidencia de rechazo. Volvé a comprobar cuando el Campus responda.</p><div class="btn-row">${await forms("diagnosticar", "Volver a comprobar")}</div>`;
    }
    // 4. Recuperación publicada pendiente de activar.
    else if (r === "activation_pending") {
        includeTrailingVerify = false;
        main = `<h2>Acción principal: Activar y verificar recuperación</h2><p>Hay una configuración de recuperación publicada desde la PC que falta activar. Se verifican la API y la sesión publicada sin pedir contraseña ni código.</p><div class="btn-row">${await forms("activar", "Activar y verificar recuperación")}${await forms("diagnosticar", "Verificar conexión", "", null, true)}</div>`;
    }
    // 5. Desafío activo esperando código en este navegador.
    else if (awaitingInThisBrowser && p) {
        main = `<h2>Ingresar código de verificación</h2>${stepsHeader}<p>Ingresá el código de seis dígitos del correo que acabás de solicitar (vale hasta ${localTime(p.expires_at)}).</p>${await forms("completar", "Confirmar y verificar", `<label for="code">Código del correo</label><br><input id="code" class="otp-input" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required aria-describedby="code-help"><p id="code-help" class="meta">Seis dígitos; podés pegarlo. Si el correo trae un enlace para avisar que no fuiste vos, no lo uses.</p>`, p.renewal_id)}${await forms("cancelar", "Cancelar", "", p.renewal_id, true)}<details class="more-actions"><summary>No recibí el código</summary><p class="meta">Revisá la carpeta de spam del correo institucional y esperá un par de minutos. Si no llega, cancelá: podés iniciar otra renovación cuando se cumpla la pausa entre intentos (10 minutos después de un intento fallido).</p></details>`;
    }
    // 6. Renovación en curso en otro navegador o proceso.
    else if (r === "renewal_in_progress") {
        main = `<h2>Renovación en curso</h2><p class="info">La renovación ya está en curso${p && p.browser_hash !== bh ? " (en otro navegador o proceso)" : ""}. Esperá y recargá esta página.</p>`;
    }
    // 7. Intento incierto tras un corte después de enviar credenciales/código.
    else if (r === "attempt_uncertain") {
        const claimOver = !p?.claim_until || Date.parse(p.claim_until) <= t.getTime();
        if (claimOver) {
            includeTrailingVerify = false;
            main = `<h2>Revisar intento anterior</h2><p class="warn">No pudimos confirmar el resultado de un intento anterior. No vamos a reenviar el código automáticamente. Revisá tus sesiones en el Campus (Preferencias → Sesiones del navegador).</p><div class="btn-row">${await forms("iniciar", "Iniciar otra renovación", '<input type="hidden" name="rearm" value="1">')}${await forms("diagnosticar", "Verificar conexión", "", null, true)}</div>`;
        } else {
            main = `<h2>Revisar intento anterior</h2><p class="warn">No pudimos confirmar el resultado de un intento anterior. No vamos a reenviar el código automáticamente. Revisá tus sesiones en el Campus (Preferencias → Sesiones del navegador).</p><p class="meta">Esperá unos minutos antes de iniciar otra.</p>`;
        }
    }
    // 8. Problemas de configuración / almacén / corte manual (sin revocar sesión útil).
    else if (r && configReasons.includes(r)) {
        main = `<h2>Acción principal: Resolver la configuración</h2><p class="warn">${e(reasonMessage(r))}</p>${
            r === "stale_instance" || r === "kv_unavailable" ? "<p>Recargá en unos minutos. No se revocó ninguna sesión útil.</p>" : env.texts.unresolvable(r, conn.profileId)
        }`;
    }
    // 9a. Sesión web inactiva (o aún sin publicar), pero confianza del dispositivo vigente:
    // no hace falta pedir código ni alarmar; el login automático la reabre sola al usar una herramienta web.
    else if (idleSessionWithValidTrust) {
        includeTrailingVerify = false;
        const trustUntil = `${localTime(trust.expires_at)} (${remaining(trust.expires_at, t)})`;
        const heading = rec.active?.session_sealed ? "Sesión web inactiva" : "Sesión web sin publicar";
        const explanation = rec.active?.session_sealed
            ? `La sesión web venció por inactividad (dura unas 4 horas sin uso). Como la confianza del dispositivo está vigente hasta ${trustUntil}, se va a reabrir sola en la próxima consulta que la necesite, sin pedirte código.`
            : `Todavía no hay una sesión web publicada, pero la confianza del dispositivo está vigente hasta ${trustUntil}. Se va a abrir sola en la próxima consulta que la necesite, o podés abrirla ahora sin pedir código.`;
        const restNote = apiOk ? "Las herramientas REST ya están disponibles y no usan la sesión web." : "Las herramientas REST funcionan de forma independiente a la sesión web.";
        main = `<h2>${e(heading)}</h2><p class="info">${e(explanation)}</p><p class="meta">${e(restNote)} Al pulsar el botón se inicia sesión reutilizando la confianza vigente (si el Campus la revocó, te va a pedir el código del correo).</p><div class="btn-row">${await forms("reabrir", "Reabrir sesión web (sin código)")}${await forms("diagnosticar", "Verificar conexión", "", null, true)}</div><details class="more-actions"><summary>Renovar confianza con código del correo</summary><p class="meta">Usalo solo si querés extender el vencimiento de la confianza antes de tiempo. ${e(env.texts.startNote)}</p>${await forms("iniciar", "Enviar código y renovar", "", null, true)}</details>`;
    }
    // 9b. API operativa, sesión web necesita renovación con código (confianza vencida/ausente/por vencer o código rechazado).
    else if (conn.config.mode === "enabled" && (r === "trust_expired" || r === "trust_missing" || r === "session_expired" || r === "otp_rejected" || !rec.active?.session_sealed)) {
        includeTrailingVerify = false;
        const restNote = apiOk ? "Las herramientas REST siguen disponibles mientras renovás la sesión web." : "Las herramientas REST funcionan de forma independiente a la sesión web.";
        const why = r === "otp_rejected" ? "El último código no fue aceptado: podés iniciar otra renovación." : "La sesión web del Campus necesita renovación desde el panel.";
        main = `<h2>Acción principal: Renovar sesión web</h2>${stepsHeader}<p>${e(why)} ${e(restNote)}</p><p class="meta">${e(env.texts.startNote)}</p><div class="btn-row">${await forms("iniciar", "Enviar código y renovar")}${await forms("diagnosticar", "Verificar conexión", "", null, true)}</div>`;
    }
    // 10. API y web operativas (o sin comprobar aún), confianza por vencer → acción secundaria «Renovar confianza».
    else if (conn.config.mode === "enabled" && r === "trust_expiring") {
        includeTrailingVerify = false;
        const trustBanner =
            lastCurrent?.result === "ready"
                ? `<p class="ok">La conexión sigue operativa. La confianza del dispositivo vence el ${e(localTime(trust.expires_at))} (${e(remaining(trust.expires_at, t))}).</p>`
                : `<p class="info">La confianza del dispositivo vence el ${e(localTime(trust.expires_at))} (${e(remaining(trust.expires_at, t))}). Todavía no hay una comprobación en vivo de esta generación: usá «Verificar conexión» para confirmar el estado de la API y la sesión web.</p>`;
        main = `<h2>Acción principal: Verificar conexión</h2>${trustBanner}<div class="btn-row">${await forms("diagnosticar", "Verificar conexión")}</div><div class="sub-action"><h2>Acción secundaria: Renovar confianza</h2><p class="meta">${e(env.texts.startNote)}</p>${await forms("iniciar", "Enviar código y renovar", "", null, true)}</div>`;
    }
    // 11. Todo operativo (sin incidencias conocidas).
    else if (conn.config.mode === "enabled") {
        includeTrailingVerify = false;
        const okBanner = lastCurrent?.result === "ready" ? '<p class="ok">Conexión operativa: todos los componentes respondieron bien en la última comprobación.</p>' : '<p class="info">Sin incidencias conocidas en el registro. Usá «Verificar conexión» para comprobar cada componente en vivo.</p>';
        main = `<h2>Acción principal: Verificar conexión</h2>${okBanner}<div class="btn-row">${await forms("diagnosticar", "Verificar conexión")}</div><details class="more-actions"><summary>Acción secundaria: renovar confianza antes de que venza</summary><p class="meta">${e(env.texts.startNote)}</p>${await forms("iniciar", "Enviar código y renovar", "", null, true)}</details>`;
    } else {
        main = env.texts.noAutologin;
    }

    const subtitle = env.mode === "remote" ? `Remoto privado · ${env.path}` : "Esta PC · sólo acceso local";
    const topbar = `<div class="panel-topbar"><p class="panel-subtitle">${e(subtitle)}</p><span class="badge badge-${summaryTone}">${e(summaryLabel)}</span></div>`;
    const recheck = includeTrailingVerify ? `<div class="btn-row">${await forms("diagnosticar", "Verificar conexión", "", null, true)}</div>` : "";
    const nonce = needsCopyScript ? randomBytes(16).toString("base64") : undefined;
    const scriptTag = nonce ? `<script nonce="${nonce}">${COPY_SCRIPT}</script>` : "";
    return finish(
        env.title,
        `${topbar}${flash ? `<p role="status" class="${flashTone}">${e(flash)}</p>` : ""}<div class="panel-grid">${statusCard}<section class="panel-action" aria-label="Acción y diagnóstico">${main}${recheck}</section></div><p class="meta panel-footer">${e(env.texts.footer)}</p>${scriptTag}`,
        nonce,
    );
}
