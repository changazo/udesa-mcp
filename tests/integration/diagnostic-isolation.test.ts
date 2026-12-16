import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createRemoteHandler } from "../../src/remote/handler.js";
import { createLogger } from "../../src/util/logger.js";
import { buildDiagnosticSummary, currentCorrelation, recordInternalCall, runWithCorrelation } from "../../src/util/correlation.js";
import { parseWriteProfile } from "../../src/write/policy.js";
import { MemoryKv, UpstashKv } from "../../src/write/store.js";
import { COURSE, FakeMoodle, NOW_UNIX, SITE, syntheticProfile, USER_ID, VALID_TOKEN } from "../fixtures/fake-moodle.js";
import { SyntheticMarkers } from "../fixtures/fake-write.js";
import { makeWriteHarness, writeProfileJson } from "../fixtures/write-harness.js";

/**
 * Parte II §3: diagnóstico de punta a punta con el mismo `correlation_id` (sin IDs paralelos) y
 * aislamiento de traducción de errores entre contrato MCP SDK y endpoint remoto (`/mcp`, `/mcp-completo`).
 */

const BASE = "https://mcp.example.test";
const OWNER_GH = "900001";
const SECRET = randomBytes(32).toString("base64url");
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const PAGE_CMID = 9201;

function addPageModule(fake: FakeMoodle) {
    fake.overrides.set("core_course_get_contents", () => [
        {
            id: 100,
            section: 0,
            name: "General",
            visible: 1,
            uservisible: true,
            summary: "",
            summaryformat: 1,
            modules: [
                { id: PAGE_CMID, name: "Reglas de cursada", instance: 1201, modname: "page", url: `${SITE}/mod/page/view.php?id=${PAGE_CMID}`, visible: 1, uservisible: true, visibleoncoursepage: 1 },
            ],
        },
    ]);
}

function parseToolJson(res: { isError?: unknown; content?: unknown }) {
    const blocks = (res.content as { type: string; text?: string }[] | undefined) ?? [];
    const text = blocks.find((b) => b.type === "text")?.text ?? "";
    try {
        return { isError: Boolean(res.isError), raw: text, json: JSON.parse(text) as Record<string, any> };
    } catch {
        return { isError: Boolean(res.isError), raw: text, json: null };
    }
}

async function setupSdkClient() {
    const w = await makeWriteHarness({
        policy: { courses: { [String(COURSE)]: ["synthetic_test"] }, require_out_of_band_from_risk: "nunca", human_in_the_loop_from_risk: "nunca" },
    });
    addPageModule(w.fake);
    const server = w.app.fullServer();
    const client = new Client({ name: "diagnostic-test-client", version: "1.0.0" });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(sTrans), client.connect(cTrans)]);
    const call = async (name: string, args: Record<string, unknown>) => {
        const res = await client.callTool({ name, arguments: args });
        return parseToolJson(res);
    };
    return { w, client, server, call };
}

async function setupRemoteFull() {
    const fake = new FakeMoodle();
    const markers = new SyntheticMarkers(fake);
    addPageModule(fake);
    const kv = new MemoryKv();
    const logs: Record<string, unknown>[] = [];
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
        CAMPUS_WRITE_ENABLED: "true",
    };
    const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        if (url.href === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "gho_sintetico" });
        if (url.href === "https://api.github.com/user") return Response.json({ id: Number(OWNER_GH), login: "dueno" });
        return fake.fetch(input, init);
    };
    const writeProfile = parseWriteProfile(
        writeProfileJson({ courses: { [String(COURSE)]: ["synthetic_test"] }, require_out_of_band_from_risk: "nunca", human_in_the_loop_from_risk: "nunca" }),
        syntheticProfile(),
    );
    const handler = createRemoteHandler({
        env,
        fetch: fetchImpl,
        now: () => new Date(NOW_UNIX * 1000),
        logger: createLogger((l) => {
            try {
                logs.push(JSON.parse(l) as Record<string, unknown>);
            } catch {
                /* ignore */
            }
        }, "debug"),
        profile: syntheticProfile(),
        writeProfile,
        kv,
    });
    const req = (path: string, init: RequestInit = {}) => handler(new Request(`${BASE}${path}`, init));

    const issueToken = async (resource: string, scope?: string) => {
        const reg = await req("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Tester", redirect_uris: [CLAUDE_CB] }) });
        const client = (await reg.json()) as Record<string, string>;
        const verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const q = new URLSearchParams({ response_type: "code", client_id: client.client_id!, redirect_uri: CLAUDE_CB, code_challenge: challenge, code_challenge_method: "S256", state: "s", resource, ...(scope ? { scope } : {}) });
        const consent = await (await req(`/authorize?${q}`)).text();
        const reqJwt = /name="request" value="([^"]+)"/.exec(consent)![1]!;
        const approve = await req("/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request: reqJwt }) });
        const gh = new URL(approve.headers.get("location")!);
        const cb = await req(`/oauth/github/callback?${new URLSearchParams({ code: "gh-ok", state: gh.searchParams.get("state")! })}`, { headers: { cookie: approve.headers.get("set-cookie")!.split(";")[0]! } });
        const code = new URL(cb.headers.get("location")!).searchParams.get("code")!;
        const tok = await req("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id!, redirect_uri: CLAUDE_CB }) });
        return ((await tok.json()) as Record<string, string>).access_token!;
    };

    const fullToken = await issueToken(`${BASE}/mcp-completo`, "campus.write");
    const callRemote = async (name: string, args: Record<string, unknown>) => {
        const res = await req("/mcp-completo", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                "mcp-protocol-version": "2025-06-18",
                authorization: `Bearer ${fullToken}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        const body = (await res.json()) as { result?: { isError?: boolean; content?: { type: string; text?: string }[] }; error?: { code: number; message: string } };
        if (body.error) return { httpStatus: res.status, rpcError: body.error, isError: true, raw: body.error.message, json: null };
        return { httpStatus: res.status, rpcError: null, ...parseToolJson(body.result ?? {}) };
    };

    return { fake, markers, kv, logs, callRemote };
}

describe("Parte II §3: correlación de punta a punta y aislamiento de traducción de errores", () => {
    it("fuera de una solicitud al servidor nunca se inventa un correlation_id", () => {
        expect(currentCorrelation()).toBeNull();
    });

    it("enlaza el mismo correlation_id del tool call con las llamadas internas a Moodle (sin ID paralelo ni datos de alumnos)", async () => {
        const { w, call } = await setupSdkClient();
        const r = await call("campus_get_activity_content", { course_id: COURSE, course_module_id: PAGE_CMID });
        expect(r.isError).toBe(true);
        expect(r.json?.error?.code).toBe("UNSUPPORTED_CONTENT");
        expect(r.json?.error?.message).toContain("campus_get_page");
        expect(r.json?.error?.details).toMatchObject({ recommended_tool: "campus_get_page", module_type: "page" });
        expect(r.json?.error?.human_action).toContain("campus_get_page");
        expect(typeof r.json?.correlation_id).toBe("string");
        expect(r.json?.diagnostic?.internal_call_ids?.length).toBeGreaterThan(0);

        const parsedLogs = w.logs.map((l) => JSON.parse(l) as Record<string, unknown>);
        const toolLog = parsedLogs.find((l) => l.event === "tool_call" && l.correlation_id === r.json!.correlation_id);
        expect(toolLog).toBeDefined();
        const linkedMoodle = parsedLogs.filter((l) => l.event === "moodle_call" && l.parent_correlation_id === r.json!.correlation_id);
        expect(linkedMoodle.length).toBeGreaterThan(0);
        for (const callId of r.json!.diagnostic.internal_call_ids as string[]) {
            expect(linkedMoodle.some((l) => l.correlation_id === callId)).toBe(true);
        }
    });

    it("aislamiento en SDK (InMemoryTransport): preserva códigos exactos para los 7 escenarios de §3 sin disfrazar errores como nuevas ejecuciones", async () => {
        const { w, call } = await setupSdkClient();
        // 1. Lectura autorizada → éxito.
        const readOk = await call("campus_list_courses", {});
        expect(readOk.isError).toBe(false);
        expect(readOk.json?.data?.length).toBeGreaterThan(0);

        // 2. Herramienta equivocada (página en campus_get_activity_content) → redirige a campus_get_page y atribuye capa mcp_server (nunca moodle_rest de una lectura exitosa).
        const wrongTool = await call("campus_get_activity_content", { course_id: COURSE, course_module_id: PAGE_CMID });
        expect(wrongTool.isError).toBe(true);
        expect(wrongTool.json?.error?.code).toBe("UNSUPPORTED_CONTENT");
        expect(wrongTool.json?.error?.message).toContain("campus_get_page");
        expect(wrongTool.json?.diagnostic?.layer).toBe("mcp_server");
        expect(wrongTool.json?.diagnostic?.stage).toBe("activity_content_dispatch");

        // 3. Plan bien formado que no existe → RESOURCE_OUT_OF_SCOPE con próximo paso.
        const missing = await call("campus_execute_plan", { plan_id: "pl_aaaaaaaaaaaaaaaa" });
        expect(missing.isError).toBe(true);
        expect(missing.json?.error?.code).toBe("RESOURCE_OUT_OF_SCOPE");
        expect(missing.json?.error?.human_action).toMatch(/campus_list_write_actions/);
        expect(missing.json?.diagnostic?.stage).toBe("plan_lookup");
        expect(missing.json?.diagnostic?.layer).toBe("mcp_server");

        // 4. Plan ya ejecutado → PLAN_ALREADY_EXECUTED con previous_result e is_new_execution=false; campus_get_plan devuelve el comprobante anterior.
        const p1 = await call("campus_plan_marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "nuevo-1" }] });
        expect(p1.isError).toBe(false);
        const planId1 = p1.json!.plan_id as string;
        const exec1 = await call("campus_execute_plan", { plan_id: planId1 });
        expect(exec1.isError).toBe(false);
        expect(exec1.json?.status).toBe("aplicado_verificado");

        const exec1Again = await call("campus_execute_plan", { plan_id: planId1 });
        expect(exec1Again.isError).toBe(true);
        expect(exec1Again.json?.error?.code).toBe("PLAN_ALREADY_EXECUTED");
        expect(exec1Again.json?.error?.details).toMatchObject({ is_new_execution: false, inspect_tool: "campus_get_plan" });
        expect(exec1Again.json?.error?.details?.previous_result?.status).toBe("aplicado_verificado");
        expect(exec1Again.json?.diagnostic?.layer).toBe("mcp_server");
        const receipt = await call("campus_get_plan", { plan_id: planId1 });
        expect(receipt.isError).toBe(false);
        expect(receipt.json?.state?.status).toBe("ejecutado");
        expect(receipt.json?.result?.status).toBe("aplicado_verificado");

        // 5. Plan obsoleto (el destino cambió entre plan y ejecución) → PLAN_STALE simétrico en primera vez y en reintento, sin culpar a moodle_rest.
        const p2 = await call("campus_plan_marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "nuevo-2" }] });
        const planId2 = p2.json!.plan_id as string;
        w.markers.markers.get(1)!.value = "cambiado-afuera";
        w.markers.markers.get(1)!.timemodified++;
        const execStale = await call("campus_execute_plan", { plan_id: planId2 });
        expect(execStale.isError).toBe(true);
        expect(execStale.json?.error?.code).toBe("PLAN_STALE");
        expect(execStale.json?.error?.human_action).toMatch(/campus_get_plan/);
        expect(execStale.json?.error?.details).toMatchObject({ plan_id: planId2, state: "obsoleto", is_new_execution: false, inspect_tool: "campus_get_plan" });
        expect(execStale.json?.diagnostic?.layer).toBe("mcp_server");
        const execStaleRetry = await call("campus_execute_plan", { plan_id: planId2 });
        expect(execStaleRetry.json?.error?.code).toBe("PLAN_STALE");
        expect(execStaleRetry.json?.error?.details).toMatchObject({ plan_id: planId2, state: "obsoleto", is_new_execution: false, inspect_tool: "campus_get_plan" });
        expect(execStaleRetry.json?.diagnostic?.layer).toBe("mcp_server");
        const stalePlan = await call("campus_get_plan", { plan_id: planId2 });
        expect(stalePlan.json?.state?.status).toBe("obsoleto");

        // 6. Plan ya reclamado por otra ejecución → PLAN_ALREADY_EXECUTED con state=en_ejecucion_o_interrumpido y capa mcp_server.
        const p3 = await call("campus_plan_marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "nuevo-3" }] });
        const planId3 = p3.json!.plan_id as string;
        await w.app.store.claim(planId3, new Date().toISOString());
        const execClaimed = await call("campus_execute_plan", { plan_id: planId3 });
        expect(execClaimed.isError).toBe(true);
        expect(execClaimed.json?.error?.code).toBe("PLAN_ALREADY_EXECUTED");
        expect(execClaimed.json?.error?.details).toMatchObject({ state: "en_ejecucion_o_interrumpido", is_new_execution: false, inspect_tool: "campus_get_plan" });
        expect(execClaimed.json?.diagnostic?.layer).toBe("mcp_server");

        // 7. Llamada inválida a nivel de esquema (formato de plan_id inválido) → el SDK rechaza citando el campo.
        const badSchema = await call("campus_execute_plan", { plan_id: "NO-ES-PLAN-ID" });
        expect(badSchema.isError).toBe(true);
        expect(badSchema.raw).toMatch(/plan_id/);

        // Ningún log ni bloque diagnostic filtra tokens ni secretos.
        const allLogsText = w.logs.join("\n");
        expect(allLogsText).not.toContain(VALID_TOKEN);
        expect(allLogsText).not.toContain(SECRET);
    });

    it("aislamiento en el remoto HTTP (/mcp-completo): conserva exactamente los mismos códigos tipados, correlation_id y redirección a campus_get_page", async () => {
        const { markers, kv, logs, callRemote } = await setupRemoteFull();
        // 1. Lectura autorizada
        const readOk = await callRemote("campus_list_courses", {});
        expect(readOk.httpStatus).toBe(200);
        expect(readOk.isError).toBe(false);

        // 2. Redirección campus_get_activity_content → campus_get_page
        const wrongTool = await callRemote("campus_get_activity_content", { course_id: COURSE, course_module_id: PAGE_CMID });
        expect(wrongTool.isError).toBe(true);
        expect(wrongTool.json?.error?.code).toBe("UNSUPPORTED_CONTENT");
        expect(wrongTool.json?.error?.message).toContain("campus_get_page");
        expect(wrongTool.json?.error?.details?.recommended_tool).toBe("campus_get_page");
        expect(typeof wrongTool.json?.correlation_id).toBe("string");

        // 3. Plan inexistente bien formado
        const missing = await callRemote("campus_execute_plan", { plan_id: "pl_bbbbbbbbbbbbbbbb" });
        expect(missing.isError).toBe(true);
        expect(missing.json?.error?.code).toBe("RESOURCE_OUT_OF_SCOPE");

        // 4. Plan ejecutado dos veces en el remoto → PLAN_ALREADY_EXECUTED (no INVALID_ARGUMENT) + comprobante por campus_get_plan
        const p1 = await callRemote("campus_plan_marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "remoto-1" }] });
        expect(p1.isError).toBe(false);
        const planId1 = p1.json!.plan_id as string;
        const exec1 = await callRemote("campus_execute_plan", { plan_id: planId1 });
        expect(exec1.isError).toBe(false);
        const exec2 = await callRemote("campus_execute_plan", { plan_id: planId1 });
        expect(exec2.isError).toBe(true);
        expect(exec2.json?.error?.code).toBe("PLAN_ALREADY_EXECUTED");
        expect(exec2.json?.error?.details?.previous_result?.status).toBe("aplicado_verificado");
        expect(exec2.json?.error?.details?.is_new_execution).toBe(false);
        const get1 = await callRemote("campus_get_plan", { plan_id: planId1 });
        expect(get1.isError).toBe(false);
        expect(get1.json?.state?.status).toBe("ejecutado");

        // 5. Plan obsoleto en el remoto → PLAN_STALE
        const p2 = await callRemote("campus_plan_marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "remoto-2" }] });
        const planId2 = p2.json!.plan_id as string;
        markers.markers.get(1)!.value = "editado-afuera";
        markers.markers.get(1)!.timemodified++;
        const stale = await callRemote("campus_execute_plan", { plan_id: planId2 });
        expect(stale.isError).toBe(true);
        expect(stale.json?.error?.code).toBe("PLAN_STALE");

        // 6. Plan reclamado por otra ejecución en el remoto → PLAN_ALREADY_EXECUTED
        const p3 = await callRemote("campus_plan_marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "remoto-3" }] });
        const planId3 = p3.json!.plan_id as string;
        await kv.cmd(["SET", `w:sintetico-escritura:claim:${planId3}`, new Date().toISOString()]);
        const claimed = await callRemote("campus_execute_plan", { plan_id: planId3 });
        expect(claimed.isError).toBe(true);
        expect(claimed.json?.error?.code).toBe("PLAN_ALREADY_EXECUTED");
        expect(claimed.json?.error?.details?.state).toBe("en_ejecucion_o_interrumpido");

        // 7. Llamada inválida de esquema → el servidor rechaza con error de validación que menciona el campo
        const badSchema = await callRemote("campus_execute_plan", { plan_id: "malo" });
        expect(badSchema.isError).toBe(true);
        expect(badSchema.raw).toMatch(/plan_id/);

        // Confirmar correlación en logs del remoto y ausencia de secretos
        const linked = logs.filter((l) => l.event === "moodle_call" && l.parent_correlation_id === wrongTool.json?.correlation_id);
        expect(linked.length).toBeGreaterThan(0);
        expect(JSON.stringify(logs)).not.toContain(VALID_TOKEN);
        expect(JSON.stringify(logs)).not.toContain(SECRET);
    });

    it("más de 20 llamadas internas: conserva la llamada #21 fallida, marca truncated=true y atribuye la capa fallida (incluido write_store)", async () => {
        const diag = await runWithCorrelation("corr-overflow", "campus_test", async () => {
            for (let i = 1; i <= 20; i++) {
                recordInternalCall({ call_id: `ok-${i}`, layer: "moodle_rest", target: "core_course_get_contents", outcome: "ok", ok: true });
            }
            recordInternalCall({ call_id: "fail-21", layer: "moodle_web", target: "web:get:/mod/quiz/edit.php", outcome: "NETWORK_ERROR", ok: false });
            return buildDiagnosticSummary(currentCorrelation(), { code: "NETWORK_ERROR" });
        });
        expect(diag).toMatchObject({
            layer: "moodle_web",
            stage: "moodle_web:web:get:/mod/quiz/edit.php",
            truncated: true,
        });
        expect(diag?.internal_call_ids).toContain("fail-21");
        expect(diag?.internal_call_ids).toHaveLength(20);

        // Fallo de KV queda registrado en capa write_store dentro de la correlación activa
        const kv = new UpstashKv("https://kv.example.test", "kv-token", async () => new Response("boom", { status: 500 }));
        const kvDiag = await runWithCorrelation("corr-kv", "campus_execute_plan", async () => {
            await expect(kv.cmd(["GET", "w:test:plan:pl_aaaaaaaaaaaaaaaa"])).rejects.toThrow();
            return buildDiagnosticSummary(currentCorrelation(), { code: "NETWORK_ERROR" });
        });
        expect(kvDiag).toMatchObject({ layer: "write_store", stage: "write_store:kv:GET" });
        expect(kvDiag?.internal_call_ids).toHaveLength(1);
    });

    it("carrera concurrente en store.claim(): la segunda ejecución falla con PLAN_ALREADY_EXECUTED simétrico sin volver a mutar", async () => {
        const { w, call } = await setupSdkClient();
        const p = await call("campus_plan_marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "carrera-1" }] });
        const planId = p.json!.plan_id as string;
        const origClaim = w.app.store.claim.bind(w.app.store);
        let first = true;
        w.app.store.claim = async (id, at) => {
            if (first) {
                first = false;
                // Otra instancia reclama el mismo plan justo entre loadPlan y claim
                await origClaim(id, at);
                return false;
            }
            return origClaim(id, at);
        };
        const res = await call("campus_execute_plan", { plan_id: planId });
        expect(res.isError).toBe(true);
        expect(res.json?.error?.code).toBe("PLAN_ALREADY_EXECUTED");
        expect(res.json?.error?.human_action).toMatch(/campus_get_plan/);
        expect(res.json?.error?.details).toMatchObject({
            plan_id: planId,
            state: "en_ejecucion_o_interrumpido",
            is_new_execution: false,
            inspect_tool: "campus_get_plan",
        });
        expect(res.json?.diagnostic?.layer).toBe("mcp_server");
    });
});
