import { describe, expect, it } from "vitest";
import {
    classifyVercelError,
    isCommandNotFound,
    parseVercelInspectJson,
    parseVercelLsJson,
    parseVercelWhoamiOutput,
    type ActiveProductionResult,
    type LinkedVercelProject,
    type LocalCheckoutSource,
    type VercelDeploymentInfo,
    type VercelDeployResult,
    type VercelWhoamiResult,
} from "../../src/cli/remote.js";
import { remotePushTokenCommand, type PushTokenEntry, type RemotePushTokenDeps, type RemotePushTokenOptions } from "../../src/cli/remote-push-token.js";
import { createApp } from "../../src/app.js";
import { createLogger } from "../../src/util/logger.js";
import { CampusError } from "../../src/errors.js";
import { USER_ID, VALID_TOKEN } from "../fixtures/fake-moodle.js";
import { accountFor, makeHarness } from "../fixtures/harness.js";

/** Parte I (§2 y pruebas de aceptación): clasificación de errores de Vercel, parsers CLI 50.x, publicación y guardia A/B/C. */

describe("classifyVercelError y parsers de Vercel CLI 50.x (Parte I §2)", () => {
    it("prioriza sesión vencida incluso mezclada con aviso de deprecación, ANSI y caja Unicode", () => {
        const mixed = [
            "\x1B[33m╭──────────────────────────────────────────────╮\x1B[39m",
            "│ Update available! 50.13.2 -> 51.0.0          │",
            "│ Run `npm i -g vercel` to update              │",
            "╰──────────────────────────────────────────────╯",
            "\x1B[31mError:\x1B[39m The specified token is not valid. Use `vercel login` to generate a new token.",
        ].join("\n");
        const r = classifyVercelError(mixed, 1);
        expect(r.kind).toBe("session_invalid");
        expect(r.deprecation_warning).toBe(true);
        expect(r.summary).toMatch(/sesión de la CLI de Vercel venció/i);
        expect(r.next_step).toMatch(/vercel login/);
        expect(r.next_step).toMatch(/vercel whoami/);
        expect(r.raw_tail).not.toContain("╭");
        expect(r.raw_tail).not.toContain("\x1B[");
    });

    it("distingue permisos insuficientes, proyecto sin vincular, prebuilt, red y causa desconocida sin falsos positivos", () => {
        expect(classifyVercelError("Error: Forbidden (HTTP 403) — You do not have permission to access this team", 1).kind).toBe("insufficient_permissions");
        expect(classifyVercelError("Error: Project not linked. Please run `vercel link` first.", 1).kind).toBe("project_unlinked");
        expect(classifyVercelError("Error: Cannot redeploy a prebuilt deployment.", 1).kind).toBe("prebuilt_redeploy_unsupported");
        expect(classifyVercelError("Error: request to https://api.vercel.com failed, reason: ETIMEDOUT", 1).kind).toBe("network_error");
        // Falsos positivos que NO deben disparar auth/unlinked/network:
        expect(classifyVercelError("Build failed: bundle size 401 KB, line 503 in src/project.json helper", 1).kind).toBe("unknown");
        expect(classifyVercelError("Validation failed for CAMPUS_MOODLE_TOKEN: invalid format", 1).kind).toBe("unknown");
        // Redactar secreto sensible si apareciera en la salida de error:
        const secret = "supersecret-moodle-token-value-1234";
        const scrubbed = classifyVercelError(`Error: failed uploading ${secret}`, 1, [secret]);
        expect(scrubbed.raw_tail).not.toContain(secret);
        expect(scrubbed.summary).not.toContain(secret);
    });

    it("parseVercelWhoamiOutput extrae el usuario limpiando ANSI y cajas de actualización", () => {
        const out = "\x1B[2KVercel CLI 50.13.2\n╭──────────╮\n│ Update available │\n╰──────────╯\nusuario-ejemplo\n";
        expect(parseVercelWhoamiOutput(out)).toBe("usuario-ejemplo");
        expect(parseVercelWhoamiOutput("Vercel CLI 50.13.2\nnot a valid username with spaces")).toBeNull();
    });

    it("parseVercelLsJson separa READY de in-flight (BUILDING/QUEUED) y nunca toma ERROR como activo", () => {
        const lsWithInFlight = JSON.stringify({
            deployments: [
                { id: "dpl_BUILD", url: "prod-build.vercel.app", state: "BUILDING", target: "production", createdAt: 1734300300000, meta: { githubCommitSha: "ccc333" } },
                { id: "dpl_READY", url: "prod-ready.vercel.app", state: "READY", target: "production", createdAt: 1734300000000, meta: { githubCommitSha: "aaa111" } },
            ],
        });
        const parsed = parseVercelLsJson(lsWithInFlight);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
            expect(parsed.inFlight?.id).toBe("dpl_BUILD");
            expect(parsed.deployment?.id).toBe("dpl_READY");
            expect(parsed.deployment?.url).toBe("https://prod-ready.vercel.app");
            expect(parsed.deployment?.commitSha).toBe("aaa111");
        }

        const onlyError = JSON.stringify({ deployments: [{ id: "dpl_ERR", url: "err.vercel.app", state: "ERROR", target: "production" }] });
        const parsedErr = parseVercelLsJson(onlyError);
        expect(parsedErr.ok).toBe(true);
        if (parsedErr.ok) expect(parsedErr.deployment).toBeNull();
    });

    it("parseVercelInspectJson lee prebuilt y commitSha de `vercel inspect --format json`", () => {
        const raw = JSON.stringify({
            id: "dpl_INS",
            url: "prod-ins.vercel.app",
            prebuilt: true,
            createdAt: 1734300000000,
            meta: { gitCommitSha: "abc123", gitDirty: "1" },
        });
        expect(parseVercelInspectJson(raw)).toMatchObject({
            id: "dpl_INS",
            url: "https://prod-ins.vercel.app",
            prebuilt: true,
            commitSha: "abc123",
            dirty: true,
        });
    });

    it("isCommandNotFound detecta vercel inexistente bajo cmd.exe en Windows (inglés y español)", () => {
        expect(isCommandNotFound({ code: 1, stdout: "", stderr: "'vercel' is not recognized as an internal or external command", spawnError: false }, "vercel")).toBe(true);
        expect(isCommandNotFound({ code: 1, stdout: "", stderr: "'vercel' no se reconoce como un comando interno o externo", spawnError: false }, "vercel")).toBe(true);
        expect(isCommandNotFound({ code: 1, stdout: "", stderr: "Error: Not authorized", spawnError: false }, "vercel")).toBe(false);
    });
});

type ActiveSeqItem = ActiveProductionResult | VercelDeploymentInfo | null;

interface SetupOpts {
    linked?: LinkedVercelProject | null;
    whoami?: VercelWhoamiResult;
    failAdd?: (name: string) => CampusError | null;
    activeSequence?: ActiveSeqItem[];
    checkout?: LocalCheckoutSource;
    deployResult?: VercelDeployResult;
    redeployResult?: VercelDeployResult;
    invalidLocalToken?: boolean;
    moodleNetworkError?: boolean;
}

async function setup(o: SetupOpts = {}) {
    const h = await makeHarness({ loggedIn: !o.invalidLocalToken });
    if (o.invalidLocalToken) {
        await h.secrets.set(accountFor(h.profile), "deadbeef0123456789abcdef01234567");
    }
    const app = o.moodleNetworkError
        ? createApp({
              profile: h.profile,
              secrets: h.secrets,
              metadata: h.metadata,
              logger: createLogger(() => {}),
              fetch: async () => {
                  throw new TypeError("fetch failed");
              },
          })
        : h.app;
    const env = new Map<string, { value: string; sensitive: boolean }>();
    const adds: string[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    let deployCalls = 0;
    const redeployCalls: string[] = [];
    let activeIdx = 0;
    let linked: LinkedVercelProject | null = o.linked === undefined ? { projectId: "prj_prod", orgId: "team_owner", projectName: "udesa-campus-mcp" } : o.linked;
    let promoted: VercelDeploymentInfo | null = null;
    const explicitSeq = o.activeSequence;
    const defaultActive: VercelDeploymentInfo = { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" };
    let whoami: VercelWhoamiResult = o.whoami ?? { ok: true, user: "usuario-ejemplo" };
    let failAdd = o.failAdd;
    let deployResult: VercelDeployResult = o.deployResult ?? { ok: true, code: 0, stderr_tail: "", deployment_id: "dpl_NEW", deployment_url: "https://prod-new.vercel.app" };
    let redeployResult: VercelDeployResult = o.redeployResult ?? { ok: true, code: 0, stderr_tail: "", deployment_id: "dpl_A2", deployment_url: "https://prod-a2.vercel.app" };

    const deps: Partial<RemotePushTokenDeps> = {
        readLinkedProject: () => linked,
        vercelWhoami: async () => whoami,
        vercelEnvAdd: async (name, value, opts) => {
            adds.push(name);
            const err = failAdd?.(name);
            if (err) throw err;
            env.set(name, { value, sensitive: opts.sensitive });
        },
        getActiveProductionDeployment: async () => {
            if (explicitSeq) {
                const item = explicitSeq[Math.min(activeIdx, explicitSeq.length - 1)] ?? null;
                activeIdx++;
                return item;
            }
            return promoted ?? defaultActive;
        },
        getLocalCheckoutSource: async () => o.checkout ?? { commitSha: "aaaa111", dirty: false, branch: "main" },
        vercelDeployProd: async () => {
            deployCalls++;
            if (deployResult.ok && !explicitSeq) {
                promoted = { id: deployResult.deployment_id ?? "dpl_NEW", url: deployResult.deployment_url ?? "https://prod-new.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-15T23:00:00Z" };
            }
            return deployResult;
        },
        vercelRedeployById: async (id) => {
            redeployCalls.push(id);
            if (redeployResult.ok && !explicitSeq) {
                promoted = { id: redeployResult.deployment_id ?? "dpl_A2", url: redeployResult.deployment_url ?? "https://prod-a2.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-15T23:00:00Z" };
            }
            return redeployResult;
        },
        env: {},
        out: (s) => stdout.push(s),
        err: (s) => stderr.push(s),
    };
    const run = (opts: RemotePushTokenOptions = {}) => remotePushTokenCommand({ profile: h.profile, app, metadata: h.metadata }, opts, deps);
    const history = () => ((h.metadata.readJson("remote-push-token.json") as { history?: PushTokenEntry[] } | null)?.history ?? []);
    return {
        h,
        env,
        adds,
        stdout,
        stderr,
        run,
        history,
        deployCalls: () => deployCalls,
        redeployCalls: () => redeployCalls,
        setWhoami: (w: VercelWhoamiResult) => (whoami = w),
        setLinked: (l: LinkedVercelProject | null) => (linked = l),
        setFailAdd: (f: SetupOpts["failAdd"]) => (failAdd = f),
        setDeployResult: (r: VercelDeployResult) => (deployResult = r),
        text: () => [...stdout, ...stderr].join("\n"),
    };
}

describe("campus remote push-token (Parte I §2)", () => {
    it("rechaza la combinación conflictiva --redeploy + --deploy-only", async () => {
        const s = await setup();
        expect(await s.run({ redeploy: true, deployOnly: true })).toBe(2);
        expect(s.adds).toEqual([]);
        expect(s.deployCalls()).toBe(0);
    });

    it("login Moodle OK + sesión de Vercel vencida con aviso de deprecación: muestra causa auth primero y retoma sin repetir auth login", async () => {
        const s = await setup({
            whoami: {
                ok: false,
                user: null,
                error: classifyVercelError("Warning: Vercel CLI is deprecated\nError: Not authorized. Please run `vercel login`.", 1),
            },
        });
        expect(await s.run({ redeploy: true })).toBe(1);
        const t = s.text();
        expect(t).toContain("local_token_validated");
        expect(t).toContain("session_invalid");
        expect(t).toMatch(/vercel login/);
        expect(t).toMatch(/sin repetir auth login/i);
        // La causa de sesión vencida aparece ANTES de la nota de deprecación.
        expect(t.indexOf("session_invalid")).toBeLessThan(t.indexOf("deprecación"));
        expect(s.adds).toEqual([]);
        expect(s.deployCalls()).toBe(0);
        expect(t).not.toContain(VALID_TOKEN);
    });

    it("login Moodle OK + fallo al publicar CAMPUS_MOODLE_TOKEN: no avanza a deploy", async () => {
        const s = await setup({
            failAdd: (n) => (n === "CAMPUS_MOODLE_TOKEN" ? new CampusError("CONFIG_INVALID", "Error de red: ETIMEDOUT", { details: { vercel_error_kind: "network_error" } }) : null),
        });
        expect(await s.run({ redeploy: true })).toBe(1);
        expect(s.deployCalls()).toBe(0);
        expect(s.redeployCalls()).toEqual([]);
        expect(s.history().at(-1)?.state).toBe("publish_failed");
        expect(s.text()).not.toContain("configuration_published_pending_deploy");
        expect(s.text()).not.toContain(VALID_TOKEN);
    });

    it("publicación incompleta (subió token, falló CAMPUS_EXPECTED_USERID): nunca declara éxito ni permite --deploy-only", async () => {
        const s = await setup({
            failAdd: (n) => (n === "CAMPUS_EXPECTED_USERID" ? new CampusError("CONFIG_INVALID", "HTTP 503 Service Unavailable", { details: { vercel_error_kind: "network_error" } }) : null),
        });
        expect(await s.run({ redeploy: true })).toBe(1);
        expect(s.deployCalls()).toBe(0);
        const last = s.history().at(-1)!;
        expect(last.state).toBe("publish_incomplete");
        expect(last.published_vars).toEqual(["CAMPUS_MOODLE_TOKEN"]);
        expect(last.missing_vars).toEqual(["CAMPUS_EXPECTED_USERID"]);
        expect(s.text()).toMatch(/INCOMPLETA/);
        // Intentar --deploy-only sobre una publicación incompleta queda bloqueado.
        expect(await s.run({ deployOnly: true })).toBe(2);
        expect(s.deployCalls()).toBe(0);
    });

    it("publicación exitosa + fallo de deploy: queda «Publicado; falta desplegar» y --deploy-only retoma sin repetir login ni subida", async () => {
        const s = await setup({
            deployResult: { ok: false, code: 1, stderr_tail: "Error: build error", error: classifyVercelError("Error: build error", 1) },
        });
        expect(await s.run({ redeploy: true })).toBe(1);
        expect(s.adds).toEqual(["CAMPUS_MOODLE_TOKEN", "CAMPUS_EXPECTED_USERID"]);
        expect(s.deployCalls()).toBe(1);
        expect(s.history().at(-1)?.state).toBe("configuration_published_pending_deploy");
        expect(s.text()).toContain("Publicado; falta desplegar");
        expect(s.text()).not.toContain("deployed_pending_verification");

        // Cambiar el proyecto vinculado bloquea --deploy-only antes de desplegar.
        s.setLinked({ projectId: "prj_otro", orgId: "team_otro", projectName: "otro" });
        expect(await s.run({ deployOnly: true })).toBe(2);
        expect(s.deployCalls()).toBe(1);
        s.setLinked({ projectId: "prj_prod", orgId: "team_owner", projectName: "udesa-campus-mcp" });

        // Retomar sólo deploy: no vuelve a llamar a vercelEnvAdd ni a Moodle.
        s.setDeployResult({ ok: true, code: 0, stderr_tail: "", deployment_id: "dpl_NEW", deployment_url: "https://prod-new.vercel.app" });
        expect(await s.run({ deployOnly: true, baseUrl: "https://mcp.example.test" })).toBe(0);
        expect(s.adds).toEqual(["CAMPUS_MOODLE_TOKEN", "CAMPUS_EXPECTED_USERID"]);
        expect(s.deployCalls()).toBe(2);
        expect(s.history().at(-1)?.state).toBe("deployed_pending_verification");
        expect(s.text()).toContain("https://mcp.example.test/admin/conexion");
        expect(s.text()).not.toContain("Conexión verificada");

        // Ya desplegado pendiente de verificación: --deploy-only no vuelve a desplegar a ciegas.
        expect(await s.run({ deployOnly: true })).toBe(2);
        expect(s.deployCalls()).toBe(2);
    });

    it("fuente A en producción vs fuente B en checkout: reconstruye A por ID SIN publicar B y registra fuente y destino", async () => {
        const s = await setup({
            activeSequence: [
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "sourceA_111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "sourceA_111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_A2", url: "https://prod-a2.vercel.app", commitSha: "sourceA_111", prebuilt: false, createdAt: "2026-12-15T23:00:00Z" },
            ],
            checkout: { commitSha: "sourceB_222", dirty: true, branch: "wip-feature" },
        });
        expect(await s.run({ redeploy: true })).toBe(0);
        expect(s.deployCalls()).toBe(0); // NUNCA publica el checkout B
        expect(s.redeployCalls()).toEqual(["dpl_A"]);
        const last = s.history().at(-1)!;
        expect(last).toMatchObject({
            state: "deployed_pending_verification",
            deploy_strategy: "redeploy_by_id",
            source_deployment_id: "dpl_A",
            source_commit: "sourceA_111",
            checkout_commit: "sourceB_222",
            checkout_dirty: true,
            target_deployment_id: "dpl_A2",
        });
        expect(s.text()).toContain("dpl_A");
        expect(s.text()).toContain("dpl_A2");
        expect(s.text()).not.toContain("Conexión verificada");
        expect(JSON.stringify(s.history())).not.toContain(VALID_TOKEN);
    });

    it("producción con árbol sucio (dirty: true) prefiere redeploy_by_id aunque coincida el commit SHA", async () => {
        const s = await setup({
            activeSequence: [
                { id: "dpl_DIRTY", url: "https://prod-d.vercel.app", commitSha: "aaaa111", prebuilt: false, dirty: true, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_DIRTY", url: "https://prod-d.vercel.app", commitSha: "aaaa111", prebuilt: false, dirty: true, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_A2", url: "https://prod-a2.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-15T23:00:00Z" },
            ],
            checkout: { commitSha: "aaaa111", dirty: false, branch: "main" },
        });
        expect(await s.run({ redeploy: true })).toBe(0);
        expect(s.deployCalls()).toBe(0);
        expect(s.redeployCalls()).toEqual(["dpl_DIRTY"]);
    });

    it("despliegue concurrente C (o BUILDING en curso) entre verificación y redeploy: se detiene y pide revisar", async () => {
        const s = await setup({
            activeSequence: [
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "sourceA_111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_C", url: "https://prod-c.vercel.app", commitSha: "sourceC_333", prebuilt: false, createdAt: "2026-12-15T23:05:00Z" },
            ],
            checkout: { commitSha: "sourceB_222", dirty: false, branch: "feature" },
        });
        expect(await s.run({ redeploy: true })).toBe(1);
        expect(s.deployCalls()).toBe(0);
        expect(s.redeployCalls()).toEqual([]);
        const last = s.history().at(-1)!;
        expect(last.state).toBe("deploy_blocked_concurrent_change");
        expect(last.source_deployment_id).toBe("dpl_A");
        expect(last.observed_active_deployment_id).toBe("dpl_C");
        expect(s.text()).toMatch(/dpl_C/);
        expect(s.text()).toMatch(/Revisá en Vercel/);

        // Despliegue BUILDING en curso desde el inicio también bloquea.
        const s2 = await setup({
            activeSequence: [
                {
                    ok: true,
                    deployment: { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                    inFlight: { id: "dpl_INFLIGHT", url: "https://prod-b.vercel.app", commitSha: "bbb222", prebuilt: false, createdAt: "2026-12-15T23:05:00Z" },
                },
            ],
        });
        expect(await s2.run({ redeploy: true })).toBe(1);
        expect(s2.deployCalls()).toBe(0);
        expect(s2.history().at(-1)?.state).toBe("deploy_blocked_concurrent_change");
        expect(s2.history().at(-1)?.observed_active_deployment_id).toBe("dpl_INFLIGHT");
    });

    it("despliegue concurrente C después de deploy detectado por URL (sin deployment_id) y producción atascada en dpl_A", async () => {
        // Caso 1: CLI sólo devolvió URL (como Vercel CLI 50.x) y activeAfter cambió a otro C con URL distinta.
        const s1 = await setup({
            activeSequence: [
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_C", url: "https://prod-c.vercel.app", commitSha: "ccc333", prebuilt: false, createdAt: "2026-12-15T23:05:00Z" },
            ],
            deployResult: { ok: true, code: 0, stderr_tail: "", deployment_url: "https://prod-new.vercel.app", deployment_id: null },
        });
        expect(await s1.run({ redeploy: true })).toBe(1);
        expect(s1.history().at(-1)?.state).toBe("deploy_blocked_concurrent_change");

        // Caso 2: deploy salió 0 con nueva URL pero producción siguió apuntando a dpl_A.
        const s2 = await setup({
            activeSequence: [
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
            ],
            deployResult: { ok: true, code: 0, stderr_tail: "", deployment_url: "https://prod-new.vercel.app", deployment_id: "dpl_NEW" },
        });
        expect(await s2.run({ redeploy: true })).toBe(1);
        expect(s2.history().at(-1)?.state).toBe("deploy_inconclusive");
    });

    it("error de Vercel al consultar activeBefore o activeRightBefore falla cerrado y expone la causa (no source_drift)", async () => {
        const s = await setup({
            activeSequence: [{ ok: false, error: classifyVercelError("Error: Not authorized (HTTP 401)", 1) }],
        });
        expect(await s.run({ redeploy: true })).toBe(1);
        expect(s.deployCalls()).toBe(0);
        expect(s.history().at(-1)?.state).toBe("configuration_published_pending_deploy");
        expect(s.history().at(-1)?.error_kind).toBe("session_invalid");
        expect(s.text()).toContain("session_invalid");

        // activeRightBefore devolviendo null falla cerrado (no dispara deploy a ciegas).
        const s2 = await setup({
            activeSequence: [
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                null,
            ],
        });
        expect(await s2.run({ redeploy: true })).toBe(1);
        expect(s2.deployCalls()).toBe(0);
    });

    it("producción prebuilt con drift de checkout (detectada en inspect o al rechazar redeploy): se detiene en source_drift", async () => {
        const s = await setup({
            activeSequence: [{ id: "dpl_PRE", url: "https://prod-pre.vercel.app", commitSha: "sourceA_111", prebuilt: true, createdAt: "2026-12-01T00:00:00Z" }],
            checkout: { commitSha: "sourceB_222", dirty: false, branch: "feature" },
        });
        expect(await s.run({ redeploy: true })).toBe(1);
        expect(s.deployCalls()).toBe(0);
        expect(s.redeployCalls()).toEqual([]);
        expect(s.history().at(-1)?.state).toBe("deploy_blocked_source_drift");
        expect(s.text()).toMatch(/prebuilt/i);

        // También si inspect no lo informó pero Vercel rechazó `vercel redeploy` por prebuilt:
        const s2 = await setup({
            activeSequence: [
                { id: "dpl_PRE2", url: "https://prod-pre2.vercel.app", commitSha: "sourceA_111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_PRE2", url: "https://prod-pre2.vercel.app", commitSha: "sourceA_111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
            ],
            checkout: { commitSha: "sourceB_222", dirty: false, branch: "feature" },
            redeployResult: { ok: false, code: 1, stderr_tail: "Cannot redeploy a prebuilt deployment", error: classifyVercelError("Cannot redeploy a prebuilt deployment", 1) },
        });
        expect(await s2.run({ redeploy: true })).toBe(1);
        expect(s2.history().at(-1)?.state).toBe("deploy_blocked_source_drift");
    });

    it("deploy inconcluso (timeout de red): consulta el despliegue activo y bloquea --deploy-only a ciegas", async () => {
        const s = await setup({
            activeSequence: [
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_A", url: "https://prod-a.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-01T00:00:00Z" },
                { id: "dpl_A_LIVE", url: "https://prod-live.vercel.app", commitSha: "aaaa111", prebuilt: false, createdAt: "2026-12-15T23:10:00Z" },
            ],
            deployResult: { ok: false, code: null, stderr_tail: "ETIMEDOUT", inconclusive: true, error: classifyVercelError("ETIMEDOUT", null) },
        });
        expect(await s.run({ redeploy: true })).toBe(1);
        const last = s.history().at(-1)!;
        expect(last.state).toBe("deploy_inconclusive");
        expect(last.observed_active_deployment_id).toBe("dpl_A_LIVE");
        expect(s.text()).toContain("dpl_A_LIVE");
        expect(s.text()).toMatch(/antes de asumir que falló/i);
        // Bloquear --deploy-only tras deploy_inconclusive para no repetir a ciegas.
        expect(await s.run({ deployOnly: true })).toBe(2);
    });

    it("sin proyecto de Vercel vinculado: se detiene antes de publicar sin elegir otro proyecto", async () => {
        const s = await setup({ linked: null });
        expect(await s.run({ redeploy: true })).toBe(2);
        expect(s.adds).toEqual([]);
        expect(s.deployCalls()).toBe(0);
        expect(s.history().at(-1)?.error_kind).toBe("project_unlinked");
        expect(s.text()).toMatch(/vercel link/);
    });

    it("token local inválido vs error de red contra Moodle: no sugiere auth login ante caída de red", async () => {
        const s = await setup({ invalidLocalToken: true });
        expect(await s.run({ redeploy: true })).toBe(1);
        expect(s.adds).toEqual([]);
        expect(s.deployCalls()).toBe(0);
        expect(s.text()).toMatch(/auth login/);

        const sNet = await setup({ moodleNetworkError: true });
        expect(await sNet.run({ redeploy: true })).toBe(1);
        expect(sNet.adds).toEqual([]);
        expect(sNet.text()).toMatch(/no respondió/i);
        expect(sNet.text()).not.toMatch(/auth login/);
    });

    it("no expone el token ni el secreto en stdout, stderr ni remote-push-token.json", async () => {
        const s = await setup();
        expect(await s.run({ redeploy: true })).toBe(0);
        expect(s.env.get("CAMPUS_MOODLE_TOKEN")).toEqual({ value: VALID_TOKEN, sensitive: true });
        expect(s.env.get("CAMPUS_EXPECTED_USERID")).toEqual({ value: String(USER_ID), sensitive: false });
        expect(s.text()).not.toContain(VALID_TOKEN);
        expect(JSON.stringify(s.history())).not.toContain(VALID_TOKEN);
    });
});
