import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { CampusError } from "../../src/errors.js";
import { createRemoteHandler } from "../../src/remote/handler.js";
import { MemoryMetadataStore } from "../../src/session/metadata.js";
import { MemorySecretStore } from "../../src/session/secret-store.js";
import { createLogger } from "../../src/util/logger.js";
import { saveLogin } from "../../src/web/autologin.js";
import { LocalConnection } from "../../src/web/local-connection.js";
import { startLocalPanel, type LocalPanel } from "../../src/web/local-panel.js";
import { passwordLogin } from "../../src/web/login.js";
import { MemoryKv } from "../../src/write/store.js";
import { FakeLogin, LOGIN_PASSWORD, LOGIN_USER } from "../fixtures/fake-login.js";
import { FakeMoodle, NOW_UNIX, SITE, syntheticProfile, USER_ID, VALID_TOKEN } from "../fixtures/fake-moodle.js";

/** Parte I (§1–§2): precedencia de diagnóstico, instructivo paso a paso y consistencia panel/MCP/local. */

const BASE = "https://mcp.example.test";
const OWNER_GH = "900001";
const SECRET = randomBytes(32).toString("base64url");
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const TRUST_VALUE = "confianza-remota-sintetica";

const panels: LocalPanel[] = [];
afterEach(() => {
    for (const p of panels.splice(0)) p.close();
});

function setupRemote(o: { moodleToken?: string; trustDays?: number; expectedUserId?: string; apiNetworkError?: boolean; nowMs?: number } = {}) {
    const fake = new FakeMoodle();
    const kv = new MemoryKv();
    const logs: string[] = [];
    const clock = { ms: o.nowMs ?? NOW_UNIX * 1000 };
    let apiMode: "ok" | "invalid_token" | "network_error" | "other_user" = o.apiNetworkError ? "network_error" : o.moodleToken === "bad" ? "invalid_token" : "ok";
    const env = {
        PUBLIC_BASE_URL: BASE,
        OAUTH_SIGNING_SECRET: SECRET,
        GITHUB_CLIENT_ID: "Iv1.sintetico",
        GITHUB_CLIENT_SECRET: "gh-secret-sintetico",
        GITHUB_ALLOWED_USER_ID: OWNER_GH,
        CAMPUS_MOODLE_TOKEN: o.moodleToken === "bad" ? "deadbeef0123456789abcdef01234567" : VALID_TOKEN,
        CAMPUS_EXPECTED_USERID: o.expectedUserId ?? String(USER_ID),
        KV_REST_API_URL: "https://kv.example.test",
        KV_REST_API_TOKEN: "kv-token",
        CAMPUS_WEB_AUTOLOGIN: "true",
        CAMPUS_WEB_LOGIN: JSON.stringify({ username: LOGIN_USER, password: LOGIN_PASSWORD }),
        CAMPUS_WEB_TRUST: JSON.stringify([{ name: `MFA_TOKEN_${USER_ID}`, value: TRUST_VALUE, expires: Math.floor(clock.ms / 1000) + (o.trustDays ?? 28) * 86_400 }]),
    };
    const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        if (url.href === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "gho_sintetico" });
        if (url.href === "https://api.github.com/user") return Response.json({ id: Number(OWNER_GH), login: "alguien" });
        if (url.pathname.endsWith("/webservice/rest/server.php")) {
            if (apiMode === "network_error") throw new TypeError("fetch failed (timeout sintético)");
            if (apiMode === "invalid_token") {
                return Response.json({ exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token - token not found" });
            }
            if (apiMode === "other_user") {
                return Response.json({ sitename: "Campus", username: "otro", firstname: "Otro", lastname: "Docente", userid: 99999, siteurl: SITE, release: "5.1.5", functions: [] });
            }
        }
        return fake.fetch(input, init);
    };
    const handler = createRemoteHandler({ env, fetch: fetchImpl, now: () => new Date(clock.ms), logger: createLogger((l) => logs.push(l), "debug"), profile: syntheticProfile(), kv });
    const call = (path: string, init: RequestInit = {}) => handler(new Request(`${BASE}${path}`, init));
    const login = new FakeLogin(fake.web, SITE, USER_ID);
    login.trustTokens.add(TRUST_VALUE);
    return { fake, kv, logs, call, login, clock, setApiMode: (m: typeof apiMode) => (apiMode = m) };
}
type R = ReturnType<typeof setupRemote>;

const cookieFrom = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(";")[0] ?? null;
const formOf = (html: string, action: string) => new RegExp(`action="[^"]*/${action}"[^>]*><input type="hidden" name="form" value="([^"]+)"`).exec(html)?.[1] ?? null;

async function openRemotePanel(s: R) {
    const first = await s.call("/admin/conexion");
    const gh = new URL(first.headers.get("location")!);
    const nonce = first.headers.get("set-cookie")!.split(";")[0]!;
    const cb = await s.call(`/oauth/github/callback?${new URLSearchParams({ code: "gh-good-code", state: gh.searchParams.get("state")! })}`, { headers: { cookie: nonce } });
    const approver = cookieFrom(cb, "__Host-campus_approver")!;
    const page = await s.call("/admin/conexion", { headers: { cookie: approver } });
    const bind = cookieFrom(page, "__Host-campus_connection")!;
    const cookie = `${approver}; ${bind}`;
    return { cookie, html: await page.text(), csp: page.headers.get("content-security-policy") ?? "" };
}

const getRemote = async (s: R, cookie: string, query = "") => s.call(`/admin/conexion${query}`, { headers: { cookie } });
const postRemote = (s: R, action: string, cookie: string, body: Record<string, string>) =>
    s.call(`/admin/conexion/${action}`, { method: "POST", headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams(body) });

async function mcpToken(s: R) {
    const reg = await s.call("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [CLAUDE_CB] }) });
    const client = (await reg.json()) as Record<string, string>;
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: client.client_id!, redirect_uri: CLAUDE_CB, code_challenge: challenge, code_challenge_method: "S256", state: "e", resource: `${BASE}/mcp` });
    const consent = await (await s.call(`/authorize?${q}`)).text();
    const reqJwt = /name="request" value="([^"]+)"/.exec(consent)![1]!;
    const approve = await s.call("/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request: reqJwt }) });
    const gh = new URL(approve.headers.get("location")!);
    const cb = await s.call(`/oauth/github/callback?${new URLSearchParams({ code: "gh-good-code", state: gh.searchParams.get("state")! })}`, { headers: { cookie: approve.headers.get("set-cookie")!.split(";")[0]! } });
    const code = new URL(cb.headers.get("location")!).searchParams.get("code")!;
    const tok = await s.call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id!, redirect_uri: CLAUDE_CB }) });
    return ((await tok.json()) as Record<string, string>).access_token!;
}

async function callMcpTool(s: R, token: string, name: string, args: Record<string, unknown>) {
    const res = await s.call("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const raw = (await res.json()) as { result: { content: { text: string }[] } };
    return JSON.parse(raw.result.content[0]!.text) as Record<string, any>;
}

describe("Parte I §1–§2: panel remoto, precedencia e instructivo paso a paso", () => {
    it("token REST rechazado + confianza por vencer: ofrece «Recuperar token de Moodle» paso a paso, NO pedir código", async () => {
        const s = setupRemote({ moodleToken: "bad", trustDays: 3 });
        const { cookie, html: initial } = await openRemotePanel(s);
        // Al intentar iniciar o verificar, la API rechaza el token: la evidencia REST manda sobre trust_expiring.
        const post = await postRemote(s, "iniciar", cookie, { form: formOf(initial, "iniciar")! });
        expect(post.status).toBe(303);
        expect(post.headers.get("location")).toContain("motivo=api_token_invalid");
        expect(s.login.emails).toHaveLength(0);

        const res1 = await getRemote(s, cookie, "?estado=failed&motivo=api_token_invalid");
        const step1 = await res1.text();
        expect(step1).toContain("Acción principal: Recuperar token de Moodle");
        expect(step1).toContain("La renovación de la sesión web espera a que vuelva la API");
        expect(formOf(step1, "iniciar")).toBeNull();
        expect(step1).not.toContain("Enviar código y renovar");
        // Un paso por vez: Paso 1 de 5 con botón Copiar comando y script autorizado por nonce en CSP.
        expect(step1).toContain("Paso 1 de 5");
        expect(step1).toContain("vercel whoami");
        expect(step1).toContain("Copiar comando");
        expect(step1).not.toContain("remote push-token"); // Paso 3 no se vuelca de corrido en Paso 1
        expect(step1).not.toMatch(/C:\\Users\\/i); // nunca hardcodear ruta de Windows
        expect(step1).toContain("guía de instalación del remoto");
        const csp = res1.headers.get("content-security-policy") ?? "";
        expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
        expect(csp).not.toContain("script-src 'unsafe-inline'");

        // Navegación paso por paso hasta el Paso 5 (Verificar conexión)
        const step2 = await (await getRemote(s, cookie, "?paso=2")).text();
        expect(step2).toContain("Paso 2 de 5");
        expect(step2).toContain("auth login --profile sintetico --method native");
        expect(step2).toContain("--method browser");
        expect(step2).toContain("Copiar comando");

        const step3 = await (await getRemote(s, cookie, "?paso=3")).text();
        expect(step3).toContain("Paso 3 de 5");
        expect(step3).toContain("remote push-token --profile sintetico");

        const step4 = await (await getRemote(s, cookie, "?paso=4")).text();
        expect(step4).toContain("Paso 4 de 5");
        expect(step4).toContain("remote push-token --profile sintetico --deploy-only");
        expect(step4).toContain("vercel redeploy");
        expect(step4).toContain("prebuilt");

        const step5 = await (await getRemote(s, cookie, "?paso=5")).text();
        expect(step5).toContain("Paso 5 de 5");
        expect(formOf(step5, "diagnosticar")).toBeTruthy();

        // Si el diagnóstico en producción sigue fallando tras un deploy, nunca termina en «Conexión verificada».
        const diagPost = await postRemote(s, "diagnosticar", cookie, { form: formOf(step5, "diagnosticar")! });
        expect(diagPost.headers.get("location")).not.toContain("diag=ready");
        const afterFail = await (await getRemote(s, cookie, new URL(diagPost.headers.get("location")!, BASE).search)).text();
        expect(afterFail).not.toContain("Conexión renovada y verificada");
        expect(afterFail).toContain("Acción principal: Recuperar token de Moodle");

        // Misma precedencia compartida en campus_get_status y en errores AUTH_REQUIRED REST.
        const token = await mcpToken(s);
        const st = await callMcpTool(s, token, "campus_get_status", { verify: true });
        expect(st.connection.primary_action).toBe("recover_api_token");
        expect(st.connection.action).toMatchObject({ kind: "cli_recovery", label: "Recuperar token de Moodle", reason: "api_token_invalid", url: `${BASE}/admin/conexion` });
        expect(st.web_autologin.action_needed).toMatch(/recuperar el token/i);

        const courses = await callMcpTool(s, token, "campus_list_courses", {});
        expect(courses.error.code).toBe("AUTH_REQUIRED");
        expect(courses.error.details).toMatchObject({ component: "mobile_token", reason: "api_token_invalid", recovery: { panel_action: "recover_api_token", url: `${BASE}/admin/conexion` } });
    });

    it("timeout / error de red en REST: muestra «Volver a comprobar», nunca traduce desconocido a inválido ni a kv_unavailable", async () => {
        const s = setupRemote({ apiNetworkError: true, trustDays: 3 });
        const { cookie, html } = await openRemotePanel(s);
        const post = await postRemote(s, "diagnosticar", cookie, { form: formOf(html, "diagnosticar")! });
        expect(post.headers.get("location")).toContain("motivo=api_unreachable");
        const page = await (await getRemote(s, cookie, new URL(post.headers.get("location")!, BASE).search)).text();
        expect(page).toContain("Acción principal: Volver a comprobar");
        expect(page).toContain("desconocida (sin respuesta)");
        expect(page).toContain("No renueves ni revoques credenciales sin evidencia");
        expect(formOf(page, "iniciar")).toBeNull();
        expect(page).not.toContain("Acción principal: Recuperar token de Moodle");
    });

    it("identidad no coincide: muestra «Revisar la cuenta del Campus» con userid esperado y bloquea renovación", async () => {
        const s = setupRemote();
        s.setApiMode("other_user");
        const { cookie, html } = await openRemotePanel(s);
        const post = await postRemote(s, "diagnosticar", cookie, { form: formOf(html, "diagnosticar")! });
        expect(post.headers.get("location")).toContain("motivo=identity_mismatch");
        const page = await (await getRemote(s, cookie, new URL(post.headers.get("location")!, BASE).search)).text();
        expect(page).toContain("Acción principal: Revisar la cuenta del Campus");
        expect(page).toContain(`userid ${USER_ID}`);
        expect(formOf(page, "iniciar")).toBeNull();
        expect(formOf(page, "activar")).toBeNull();
        expect(page).not.toContain("Conexión renovada y verificada");
    });

    it("identidad incorrecta bloquea también la activación de una recuperación pendiente (bootstrap)", async () => {
        const fake = new FakeMoodle();
        const kv = new MemoryKv();
        const clock = { ms: NOW_UNIX * 1000 };
        const snapCookies = [{ name: "MoodleSession", value: "sesion-ok-0123456789abcdef", expires: null }];
        const { encodeSnapshot, revisionOf } = await import("../../src/web/session.js");
        const snap = { v: 1 as const, origin: SITE, path_prefix: "", user_id: USER_ID, cookies: snapCookies, revision: revisionOf(snapCookies), imported_at: "2026-12-01T00:00:00Z" };
        const bootstrap = {
            v: 2 as const,
            activation_epoch: 5,
            mode: "enabled" as const,
            login: { username: LOGIN_USER, password: LOGIN_PASSWORD },
            trust: [{ name: `MFA_TOKEN_${USER_ID}`, value: TRUST_VALUE, expires: Math.floor(clock.ms / 1000) + 28 * 86_400 }],
            session: encodeSnapshot(snap),
        };
        const env = {
            PUBLIC_BASE_URL: BASE,
            OAUTH_SIGNING_SECRET: SECRET,
            GITHUB_CLIENT_ID: "Iv1.sintetico",
            GITHUB_CLIENT_SECRET: "gh-secret-sintetico",
            GITHUB_ALLOWED_USER_ID: OWNER_GH,
            CAMPUS_MOODLE_TOKEN: VALID_TOKEN,
            CAMPUS_EXPECTED_USERID: String(USER_ID),
            KV_REST_API_URL: "https://kv.example.test",
            KV_REST_API_TOKEN: "kv-token",
            CAMPUS_WEB_AUTOLOGIN: "true",
            CAMPUS_WEB_BOOTSTRAP: JSON.stringify(bootstrap),
        };
        const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
            const url = new URL(String(input));
            if (url.href === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "gho_sintetico" });
            if (url.href === "https://api.github.com/user") return Response.json({ id: Number(OWNER_GH), login: "alguien" });
            if (url.pathname.endsWith("/webservice/rest/server.php")) {
                return Response.json({ sitename: "Campus", username: "otro", firstname: "Otro", lastname: "Docente", userid: 99999, siteurl: SITE, release: "5.1.5", functions: [] });
            }
            return fake.fetch(input, init);
        };
        const handler = createRemoteHandler({ env, fetch: fetchImpl, now: () => new Date(clock.ms), logger: createLogger(() => {}), profile: syntheticProfile(), kv });
        const call = (path: string, init: RequestInit = {}) => handler(new Request(`${BASE}${path}`, init));
        const first = await call("/admin/conexion");
        const gh = new URL(first.headers.get("location")!);
        const cb = await call(`/oauth/github/callback?${new URLSearchParams({ code: "gh-good-code", state: gh.searchParams.get("state")! })}`, { headers: { cookie: first.headers.get("set-cookie")!.split(";")[0]! } });
        const approver = cookieFrom(cb, "__Host-campus_approver")!;
        const p1 = await call("/admin/conexion", { headers: { cookie: approver } });
        const cookie = `${approver}; ${cookieFrom(p1, "__Host-campus_connection")!}`;
        const h1 = await p1.text();
        expect(formOf(h1, "activar")).toBeTruthy();
        const act = await call("/admin/conexion/activar", { method: "POST", headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ form: formOf(h1, "activar")! }) });
        expect(act.status).toBe(303);
        expect(act.headers.get("location")).toContain("motivo=identity_mismatch");
        const h2 = await (await call(act.headers.get("location")!, { headers: { cookie } })).text();
        expect(h2).toContain("Acción principal: Revisar la cuenta del Campus");
        expect(formOf(h2, "activar")).toBeNull();
    });

    it("API sana con sesión web caída y luego con confianza por vencer: el panel funciona sin Vercel y ofrece confianza como acción secundaria", async () => {
        const s = setupRemote({ trustDays: 3 });
        const { cookie, html } = await openRemotePanel(s);
        // Primero comprobar: API ok, web sin publicar → acción principal Renovar sesión web, avisando que REST sigue disponible.
        const diag1 = await postRemote(s, "diagnosticar", cookie, { form: formOf(html, "diagnosticar")! });
        const page1 = await (await getRemote(s, cookie, new URL(diag1.headers.get("location")!, BASE).search)).text();
        expect(page1).toContain("Acción principal: Renovar sesión web");
        expect(page1).toContain("Las herramientas REST siguen disponibles");
        expect(page1).not.toContain("vercel whoami");
        expect(formOf(page1, "iniciar")).toBeTruthy();

        // Renovar sesión web por el panel.
        await postRemote(s, "iniciar", cookie, { form: formOf(page1, "iniciar")! });
        const waitPage = await (await getRemote(s, cookie)).text();
        await postRemote(s, "completar", cookie, { form: formOf(waitPage, "completar")!, code: s.login.lastCode! });

        // Avanzar el reloj hasta que la confianza recién emitida (28 d desde Date.now()) esté por vencer (< 7 días).
        // Reabrir el panel (la sesión de GitHub de 8 h venció al avanzar el reloj: son estados distintos).
        s.clock.ms = Date.now() + 24 * 86_400_000;
        const { html: expiringPage } = await openRemotePanel(s);
        expect(expiringPage).toContain("La conexión sigue operativa");
        expect(expiringPage).toContain("Acción principal: Verificar conexión");
        expect(expiringPage).toContain("Acción secundaria: Renovar confianza");
        expect(formOf(expiringPage, "iniciar")).toBeTruthy();

        const token = await mcpToken(s);
        const st = await callMcpTool(s, token, "campus_get_status", {});
        expect(st.connection.primary_action).toBe("renew_trust_secondary");
        expect(st.connection.action).toMatchObject({ kind: "renew_web_trust", label: "Renovar confianza", priority: "secondary" });
    });
});

function httpLocal(port: number, path: string, o: { method?: string; host?: string; origin?: string; cookie?: string; body?: string } = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string; raw: Buffer }> {
    return new Promise((resolve, reject) => {
        const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}` };
        if (o.origin) headers.origin = o.origin;
        if (o.cookie) headers.cookie = o.cookie;
        if (o.body !== undefined) {
            headers["content-type"] = "application/x-www-form-urlencoded";
            headers["content-length"] = String(Buffer.byteLength(o.body));
        }
        const req = request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
                const raw = Buffer.concat(chunks);
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw.toString("utf8"), raw });
            });
        });
        req.on("error", reject);
        if (o.body !== undefined) req.write(o.body);
        req.end();
    });
}

describe("ADR-144: panel local (logo, CSP y precedencia REST)", () => {
    it("sirve /logo.png y /favicon.png con img-src 'self', y con token REST inválido muestra el instructivo local en lugar de «Enviar código y renovar»", async () => {
        const fake = new FakeMoodle();
        const login = new FakeLogin(fake.web, SITE, USER_ID);
        const secrets = new MemorySecretStore();
        const metadata = new MemoryMetadataStore();
        const profile = syntheticProfile();
        const kv = new MemoryKv();
        const logger = createLogger(() => {});
        let clockMs = Date.now();
        let apiInvalid = false;

        const mk = () =>
            new LocalConnection({
                profile,
                secrets,
                metadata,
                logger,
                cli: "node build/cli.js",
                requireSecondKey: false,
                kv,
                fetch: fake.fetch,
                now: () => new Date(clockMs),
                expectedUserId: async () => USER_ID,
                verifyApi: async () => {
                    if (apiInvalid) throw new CampusError("AUTH_REQUIRED", "Token rechazado");
                    return { userid: USER_ID };
                },
            });

        const pre = mk();
        const app = createApp({ profile, secrets, metadata, logger, fetch: fake.fetch, webSource: pre.source(), webRenewHint: "x" });
        await app.session.adoptCandidate(VALID_TOKEN, "native");
        const r = await passwordLogin(app.web!, { username: LOGIN_USER, password: LOGIN_PASSWORD, remembered: [], askCode: async () => login.lastCode });
        await saveLogin(secrets, profile.profile_id, SITE, { username: LOGIN_USER, password: LOGIN_PASSWORD });
        const svcPre = await pre.service();
        await svcPre.adoptLogin(r);

        // Avanzar hasta que falten 3 días para vencer la confianza y romper el token REST.
        clockMs += 25 * 86_400_000;
        apiInvalid = true;
        const local = mk();
        const svc = await local.service();
        await svc.diagnose();

        const panel = await startLocalPanel({ service: svc, cli: "node build/cli.js", profileId: profile.profile_id, now: () => new Date(clockMs) });
        panels.push(panel);
        const path = new URL(panel.url).pathname;

        // Logo y favicon disponibles desde public/ con Host exacto.
        const logo = await httpLocal(panel.port, "/logo.png");
        expect(logo.status).toBe(200);
        expect(logo.headers["content-type"]).toBe("image/png");
        expect(logo.raw.subarray(0, 4).toString("hex")).toBe("89504e47");
        const fav = await httpLocal(panel.port, "/favicon.png");
        expect(fav.status).toBe(200);
        expect((await httpLocal(panel.port, "/logo.png", { host: `localhost:${panel.port}` })).status).toBe(421);

        // Página del panel: muestra «Recuperar token de Moodle» (2 pasos locales), NO «Enviar código y renovar».
        const page = await httpLocal(panel.port, path);
        expect(page.status).toBe(200);
        expect(String(page.headers["content-security-policy"])).toContain("img-src 'self'");
        expect(String(page.headers["content-security-policy"])).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
        expect(page.body).toContain("Acción principal: Recuperar token de Moodle");
        expect(page.body).toContain("Paso 1 de 2");
        expect(page.body).toContain("Copiar comando");
        expect(page.body).toContain("segunda pestaña o ventana de terminal");
        expect(page.body).toContain('class="panel-grid"');
        expect(page.body).toContain('class="badge badge-err"');
        expect(page.body).not.toContain("Enviar código y renovar");
        expect(formOf(page.body, "iniciar")).toBeNull();
    });
});

describe("Parte I (endurecimiento adversarial): precedencia, diagnóstico, escrituras y bordes", () => {
    it("classifyApiError usa lista cerrada: sólo AUTH_REQUIRED/AUTH_REJECTED son api_token_invalid", async () => {
        const { classifyApiError } = await import("../../src/remote/connection-diagnostics.js");
        expect(classifyApiError(new CampusError("AUTH_REQUIRED", "x"))).toMatchObject({ state: "failed", reason: "api_token_invalid" });
        expect(classifyApiError(new CampusError("AUTH_REJECTED", "x"))).toMatchObject({ state: "failed", reason: "api_token_invalid" });
        expect(classifyApiError(new CampusError("IDENTITY_MISMATCH", "x"))).toMatchObject({ state: "failed", reason: "identity_mismatch" });
        expect(classifyApiError(new CampusError("SECRET_STORE_UNAVAILABLE", "x"))).toMatchObject({ state: "failed", reason: "config_conflict" });
        expect(classifyApiError(new CampusError("NETWORK_ERROR", "x"))).toMatchObject({ state: "unknown", reason: "api_unreachable" });
        expect(classifyApiError(new CampusError("MOODLE_ERROR", "x"))).toMatchObject({ state: "unknown", reason: "api_unreachable" });
        expect(classifyApiError(new CampusError("UNEXPECTED_RESPONSE", "x"))).toMatchObject({ state: "unknown", reason: "api_unreachable" });
        expect(classifyApiError(new CampusError("SERVICE_UNAVAILABLE", "x"))).toMatchObject({ state: "unknown", reason: "api_unreachable" });
    });

    it("primer diagnose() sobre almacén vacío persiste el resultado y trust_expiring sin diagnóstico ready no afirma «operativa»", async () => {
        const s = setupRemote({ trustDays: 3 });
        // Abrir panel con confianza por vencer SIN comprobación en vivo todavía: no debe decir «La conexión sigue operativa».
        const { cookie, html: firstHtml } = await openRemotePanel(s);
        expect(firstHtml).not.toContain("La conexión sigue operativa");
        expect(firstHtml).toContain("Acción principal: Renovar sesión web");
        // Comprobación inmediata sobre registro recién migrado: debe persistir checks y método.
        const diagPost = await postRemote(s, "diagnosticar", cookie, { form: formOf(firstHtml, "diagnosticar")! });
        const after = await (await getRemote(s, cookie, new URL(diagPost.headers.get("location")!, BASE).search)).text();
        expect(after).toContain("vía REST core_webservice_get_site_info");
        expect(after).toContain("vía Cookie MFA_TOKEN del usuario esperado");
    });

    it("campus_get_status({verify: true}) no duplica get_site_info y {verify_web: true} preserva metadatos y aplica precedencia", async () => {
        const s = setupRemote({ trustDays: 3 });
        const { cookie, html } = await openRemotePanel(s);
        // Renovar web para tener sesión publicada y confianza vigente.
        await postRemote(s, "iniciar", cookie, { form: formOf(html, "iniciar")! });
        const waitPage = await (await getRemote(s, cookie)).text();
        await postRemote(s, "completar", cookie, { form: formOf(waitPage, "completar")!, code: s.login.lastCode! });

        const token = await mcpToken(s);
        const beforeCalls = s.fake.calls.filter((c) => c.fn === "core_webservice_get_site_info").length;
        const stVerify = await callMcpTool(s, token, "campus_get_status", { verify: true });
        const afterCalls = s.fake.calls.filter((c) => c.fn === "core_webservice_get_site_info").length;
        expect(afterCalls - beforeCalls).toBe(1);
        expect(stVerify.status.authenticated).toBe(true);
        expect(stVerify.connection.api_token.state).toBe("ok");

        // Avanzar a confianza por vencer (<7d) e invalidar la sesión web en FakeMoodle:
        // verify_web=true debe detectar web fallida y pasar por encima de trust_expiring preservando `present`/`published_at`.
        s.clock.ms = Date.now() + 24 * 86_400_000;
        const freshToken = await mcpToken(s);
        s.fake.web.sessions.clear();
        const stWeb = await callMcpTool(s, freshToken, "campus_get_status", { verify_web: true });
        expect(stWeb.connection.web_session.state).toBe("failed");
        expect(stWeb.connection.web_session.present).toBe(true);
        expect(typeof stWeb.connection.web_session.published_at).toBe("string");
        expect(stWeb.connection.primary_action).toBe("renew_web_session");
        expect(stWeb.connection.action.reason).toBe("session_expired");
    });

    it("un intento cortado (starting/submitting) con claim_until vencido pasa a attempt_uncertain y ofrece rearmar", async () => {
        const s = setupRemote({ trustDays: 3 });
        const { cookie } = await openRemotePanel(s);
        // Simular un corte del proceso dejando pending.state = "starting" con claim_until expirado en el KV.
        const { connectionKey } = await import("../../src/remote/connection-store.js");
        const key = connectionKey(SITE, USER_ID, "sintetico");
        const raw = (await s.kv.cmd(["GET", key])) as string | null;
        const rec = JSON.parse(raw!) as Record<string, any>;
        rec.control.pending = {
            renewal_id: "ren_crashed",
            state: "starting",
            started_at: new Date(s.clock.ms - 600_000).toISOString(),
            expires_at: new Date(s.clock.ms + 600_000).toISOString(),
            claim_until: new Date(s.clock.ms - 60_000).toISOString(),
            browser_hash: "otro",
            config_epoch: 0,
            auth_generation: rec.auth_generation,
            reason: null,
            trust_expires_at: null,
        };
        await s.kv.cmd(["SET", key, JSON.stringify(rec)]);

        const page = await (await getRemote(s, cookie)).text();
        expect(page).toContain("Revisar intento anterior");
        expect(page).toContain("Iniciar otra renovación");
        expect(page).toContain('name="rearm" value="1"');
    });

    it("SessionManager limpia caché tras IDENTITY_MISMATCH y se recupera al guardar el token correcto sin reiniciar", async () => {
        const fake = new FakeMoodle();
        const secrets = new MemorySecretStore();
        const metadata = new MemoryMetadataStore();
        const profile = syntheticProfile();
        const app = createApp({ profile, secrets, metadata, logger: createLogger(() => {}), fetch: fake.fetch });
        await app.session.adoptCandidate(VALID_TOKEN, "native");

        // Sustituir el token guardado por uno que devuelve otro userid en fake.fetch.
        let spoofOther = true;
        const app2 = createApp({
            profile,
            secrets,
            metadata,
            logger: createLogger(() => {}),
            fetch: async (input, init) => {
                if (spoofOther && String(input).includes("/webservice/rest/server.php")) {
                    return Response.json({ sitename: "Campus", username: "otro", firstname: "Otro", lastname: "Docente", userid: 99999, siteurl: SITE, release: "5.1.5", functions: [] });
                }
                return fake.fetch(input, init);
            },
        });
        await expect(app2.session.verify()).rejects.toMatchObject({ code: "IDENTITY_MISMATCH" });
        // Al corregirse la cuenta/token en el almacén, verify() vuelve a funcionar sin reiniciar el proceso.
        spoofOther = false;
        const verified = await app2.session.verify();
        expect(verified.info.userid).toBe(USER_ID);
    });

    it("WriteTransport incluye details.component=mobile_token y recovery en AUTH_REQUIRED", async () => {
        const { WriteTransport } = await import("../../src/write/transport.js");
        const { mobileTokenRecoveryDetails } = await import("../../src/remote/connection-contracts.js");
        const wt = new WriteTransport({
            siteUrl: SITE,
            tokenSource: { getToken: async () => VALID_TOKEN, reportRejected: () => {} },
            logger: createLogger(() => {}),
            timeoutMs: 5000,
            loginHint: "Recuperar token",
            loginRecovery: mobileTokenRecoveryDetails({ mode: "remote", panelUrl: `${BASE}/admin/conexion` }),
            fetch: async () => Response.json({ exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" }),
        });
        await expect(wt.call("core_calendar_delete_calendar_events", { events: [{ eventid: 1, repeat: 0 }] })).rejects.toMatchObject({
            code: "AUTH_REQUIRED",
            details: { component: "mobile_token", reason: "api_token_invalid", recovery: { url: `${BASE}/admin/conexion` } },
        });
    });

    it("parámetros arbitrarios en query (?diag=<script>&estado=otro&paso=99) no inyectan HTML ni mensajes espurios", async () => {
        const s = setupRemote({ moodleToken: "bad" });
        const { cookie, html } = await openRemotePanel(s);
        await postRemote(s, "diagnosticar", cookie, { form: formOf(html, "diagnosticar")! });
        const res = await getRemote(s, cookie, "?estado=idle&diag=%3Cscript%3Ealert(1)%3C/script%3E&paso=99");
        const body = await res.text();
        expect(res.status).toBe(200);
        expect(body).not.toContain("<script>alert(1)</script>");
        expect(body).not.toContain("Comprobación terminada");
        expect(body).toContain("Paso 1 de 5");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    });

    it("sesión web inactiva con confianza vigente: aviso informativo, reapertura sin código (POST /reabrir) y fallback a código si Moodle la revocó", async () => {
        const s = setupRemote({ trustDays: 25, nowMs: Date.now() });
        const { cookie, html: initial } = await openRemotePanel(s);
        const token = await mcpToken(s);
        const beforeStatus = await callMcpTool(s, token, "campus_get_status", {});
        const initialTrustExpires = beforeStatus.connection.device_trust.expires_at;

        // Diagnóstico con API ok, sin sesión publicada y confianza vigente (25 días): tono informativo, no alarmante.
        const diag1 = await postRemote(s, "diagnosticar", cookie, { form: formOf(initial, "diagnosticar")! });
        const page1 = await (await getRemote(s, cookie, new URL(diag1.headers.get("location")!, BASE).search)).text();
        expect(page1).toContain('role="status" class="info"');
        expect(page1).toContain("ver estado de las capas");
        expect(page1).not.toContain("ver detalle por componente abajo");
        expect(page1).toContain("API activa · web inactiva");
        expect(page1).toContain("sesión inactiva; con confianza vigente se reabre sola");
        expect(page1).toContain("Reabrir sesión web (sin código)");
        expect(page1).toContain('class="more-actions"');
        expect(page1).toContain("Enviar código y renovar");
        const reabrirToken = formOf(page1, "reabrir");
        const iniciarToken = formOf(page1, "iniciar");
        expect(reabrirToken).toBeTruthy();
        expect(iniciarToken).toBeTruthy();

        // Aislamiento CSRF: el token de «iniciar» no sirve para «reabrir» y sin Origin falla 403.
        expect((await postRemote(s, "reabrir", cookie, { form: iniciarToken! })).status).toBe(409);
        const noOrigin = await s.call("/admin/conexion/reabrir", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", cookie },
            body: new URLSearchParams({ form: reabrirToken! }),
        });
        expect(noOrigin.status).toBe(403);

        // Reabrir con confianza vigente: 0 correos enviados, 303 a committed&diag=ready y preserva el vencimiento de la confianza.
        const reopened = await postRemote(s, "reabrir", cookie, { form: reabrirToken! });
        expect(reopened.status).toBe(303);
        expect(reopened.headers.get("location")).toBe("/admin/conexion?estado=committed&diag=ready");
        expect(s.login.emails).toHaveLength(0);
        const okPage = await (await getRemote(s, cookie, "?estado=committed&diag=ready")).text();
        expect(okPage).toContain('role="status" class="ok"');
        expect(okPage).toContain("Conexión renovada y verificada.");
        expect(okPage).toContain("Operativa");
        const afterStatus = await callMcpTool(s, token, "campus_get_status", {});
        expect(afterStatus.connection.web_session.state).toBe("ok");
        expect(afterStatus.connection.device_trust.state).toBe("valid");
        expect(afterStatus.connection.device_trust.expires_at).toBe(initialTrustExpires);

        // Si pasan 5 h, la sesión web vence por inactividad y además Moodle revocó la confianza:
        // el panel muestra «Sesión web inactiva» y POST /reabrir cae limpiamente al desafío de código (1 correo).
        s.clock.ms += 5 * 3_600_000;
        s.fake.web.sessions.clear();
        s.login.trustTokens.clear();
        const { cookie: cookie2, html: beforeDiag2 } = await openRemotePanel(s);
        const diag2 = await postRemote(s, "diagnosticar", cookie2, { form: formOf(beforeDiag2, "diagnosticar")! });
        const page2 = await (await getRemote(s, cookie2, new URL(diag2.headers.get("location")!, BASE).search)).text();
        expect(page2).toContain("Sesión web inactiva");
        expect(page2).toContain("4 horas sin uso");
        const fallback = await postRemote(s, "reabrir", cookie2, { form: formOf(page2, "reabrir")! });
        expect(fallback.status).toBe(303);
        expect(fallback.headers.get("location")).toBe("/admin/conexion?estado=awaiting_code");
        expect(s.login.emails).toHaveLength(1);

        // Severidad de avisos en errores (con y sin motivo).
        const errOtp = await (await getRemote(s, cookie2, "?estado=failed&motivo=otp_rejected")).text();
        expect(errOtp).toContain('role="status" class="err"');
        const errGeneric = await (await getRemote(s, cookie2, "?estado=failed")).text();
        expect(errGeneric).toContain('role="status" class="err"');
    });
});
