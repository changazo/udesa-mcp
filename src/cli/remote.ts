import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { packageRoot } from "../config/profile.js";
import { CampusError } from "../errors.js";
import { redact } from "../util/redact.js";

/**
 * Integración con la CLI de Vercel en el proyecto vinculado (.vercel/project.json).
 * - Los valores secretos viajan por stdin a `vercel env add`: nunca por argumentos ni impresos.
 * - Los errores de Vercel se clasifican separando sesión inválida, permisos insuficientes, proyecto
 *   sin vincular, excepción prebuilt y red; si llega un aviso de deprecación junto con un error de
 *   sesión, la sesión inválida se informa primero (Parte I §2).
 */

export type VercelErrorKind =
    | "session_invalid"
    | "insufficient_permissions"
    | "project_unlinked"
    | "prebuilt_redeploy_unsupported"
    | "network_error"
    | "unknown";

export interface VercelClassifiedError {
    kind: VercelErrorKind;
    summary: string;
    next_step: string;
    deprecation_warning: boolean;
    raw_tail: string;
}

const ANSI_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;
const BOX_ONLY_RE = /^[╭╮╰╯─┌┐└┘┬┴┼═║╔╗╚╝\s]+$/;
const DEPRECATION_RE = /deprecated|update available|new version|npm i -g vercel|changelog/i;
const PREBUILT_RE = /prebuilt.*redeploy|cannot redeploy.*prebuilt|redeploy.*prebuilt|built with --prebuilt/i;
const SESSION_INVALID_RE =
    /not authorized|unauthorized|not authenticated|please log in|the specified token is not valid|(?:vercel|auth|oauth|access|specified|bearer)\s+token.*(not valid|invalid|expired|revoked)|invalid\s+(?:vercel\s+|auth\s+)?token|token.*revoked|not logged in|no existing credentials|(?:run|use)\s+[`'"]?vercel login|authentication.*required|missing.*credentials|expired.*session|\b(?:http|status|code)\s*[:=]?\s*401\b/i;
const PERMISSIONS_RE =
    /forbidden|insufficient.*permission|permission.*denied|not a member|access denied|do not have permission|not have access|\b(?:http|status|code)\s*[:=]?\s*403\b/i;
const UNLINKED_RE = /not linked|no project found|project not found|run [`'"]?vercel link|missing \.vercel\/project\.json/i;
const NETWORK_RE =
    /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|socket hang up|network error|timed out|\b(?:http|status|code)\s*[:=]?\s*50[234]\b/i;
const SAFE_SHELL_ARG_RE = /^[A-Za-z0-9._:/@+-]+$/;

export function stripAnsiAndBox(output: string): { lines: string[]; clean: string; deprecationWarning: boolean } {
    const noAnsi = output.replace(ANSI_RE, "");
    const rawLines = noAnsi
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !BOX_ONLY_RE.test(l))
        .map((l) => l.replace(/^[│║]\s*/, "").replace(/\s*[│║]$/, "").trim())
        .filter(Boolean);
    const deprecationWarning = rawLines.some((l) => DEPRECATION_RE.test(l));
    const lines = rawLines.filter((l) => !DEPRECATION_RE.test(l));
    return { lines, clean: rawLines.join("\n"), deprecationWarning };
}

function scrubOutput(output: string, secretsToScrub: readonly string[] = []): string {
    let out = redact(output);
    for (const s of secretsToScrub) {
        if (s && s.length >= 6) out = out.split(s).join("[REDACTED]");
    }
    return out;
}

/**
 * Clasifica la salida de error de la CLI de Vercel. Si mezcla un aviso de deprecación con una
 * sesión vencida, prioriza siempre la causa de autenticación (nunca oculta el fallo de sesión).
 */
export function classifyVercelError(output: string, code: number | null, secretsToScrub: readonly string[] = []): VercelClassifiedError {
    const scrubbed = scrubOutput(output, secretsToScrub);
    const { lines, clean, deprecationWarning } = stripAnsiAndBox(scrubbed);
    const bodyForMatch = lines.join("\n") || clean;
    const tail = (lines.length ? lines : clean.split(/\r?\n/).filter(Boolean)).join(" | ").slice(-300);

    if (SESSION_INVALID_RE.test(bodyForMatch)) {
        return {
            kind: "session_invalid",
            summary: "La sesión de la CLI de Vercel venció o no está iniciada.",
            next_step: "Ejecutá `vercel login` (la autorización se completa en el navegador oficial), comprobá con `vercel whoami` y retomá desde el paso pendiente.",
            deprecation_warning: deprecationWarning,
            raw_tail: tail,
        };
    }
    if (PERMISSIONS_RE.test(bodyForMatch)) {
        return {
            kind: "insufficient_permissions",
            summary: "La cuenta autenticada en Vercel no tiene permisos suficientes sobre el proyecto o equipo.",
            next_step: "Verificá la cuenta activa con `vercel whoami` y los permisos del proyecto/equipo en Vercel.",
            deprecation_warning: deprecationWarning,
            raw_tail: tail,
        };
    }
    if (UNLINKED_RE.test(bodyForMatch)) {
        return {
            kind: "project_unlinked",
            summary: "El checkout no está vinculado al proyecto de Vercel esperado.",
            next_step: "Comprobá `.vercel/project.json` o vinculá explícitamente el proyecto de producción con `vercel link` (sin elegir un proyecto alternativo).",
            deprecation_warning: deprecationWarning,
            raw_tail: tail,
        };
    }
    if (PREBUILT_RE.test(bodyForMatch)) {
        return {
            kind: "prebuilt_redeploy_unsupported",
            summary: "Vercel no permite reconstruir un despliegue prebuilt con `vercel redeploy`.",
            next_step: "Cambiá a un checkout limpio de la fuente de producción o reconstruí desde esa fuente (https://vercel.com/docs/cli/redeploy) antes de aplicar la variable nueva.",
            deprecation_warning: deprecationWarning,
            raw_tail: tail,
        };
    }
    if (NETWORK_RE.test(bodyForMatch)) {
        return {
            kind: "network_error",
            summary: "Error de red o timeout al comunicarse con Vercel.",
            next_step: "Revisá tu conexión y volvé a intentar sólo el paso pendiente.",
            deprecation_warning: deprecationWarning,
            raw_tail: tail,
        };
    }
    return {
        kind: "unknown",
        summary: `La CLI de Vercel devolvió un error sin causa clasificable (código ${code ?? "sin lanzar"}): ${tail || "sin detalle"}.`,
        next_step: "Diagnosticá con `vercel whoami` y revisá `.vercel/project.json` antes de repetir.",
        deprecation_warning: deprecationWarning,
        raw_tail: tail,
    };
}

export interface LinkedVercelProject {
    projectId: string;
    orgId: string;
    projectName: string | null;
}

/** Lee el vínculo local `.vercel/project.json` sin leer ni pedir tokens de Vercel. */
export function readLinkedVercelProject(cwd = packageRoot()): LinkedVercelProject | null {
    const file = join(cwd, ".vercel", "project.json");
    if (!existsSync(file)) return null;
    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        if (typeof parsed.projectId !== "string" || !parsed.projectId || typeof parsed.orgId !== "string" || !parsed.orgId) return null;
        return {
            projectId: parsed.projectId,
            orgId: parsed.orgId,
            projectName: typeof parsed.projectName === "string" && parsed.projectName ? parsed.projectName : null,
        };
    } catch {
        return null;
    }
}

/** ¿El paquete está vinculado a un proyecto de Vercel (.vercel/project.json)? */
export function vercelProjectLinked(cwd = packageRoot()): boolean {
    return existsSync(join(cwd, ".vercel", "project.json"));
}

export interface ExecResult {
    code: number | null;
    stdout: string;
    stderr: string;
    spawnError: boolean;
    notFound?: boolean;
}

/** Detecta comando inexistente incluso bajo `cmd.exe` en Windows (`shell: true`). */
export function isCommandNotFound(r: ExecResult, bin: string): boolean {
    if (r.spawnError || r.notFound) return true;
    const text = `${r.stderr}\n${r.stdout}`.replace(ANSI_RE, "");
    const escaped = bin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return (
        /is not recognized as an internal or external command|no se reconoce como un comando interno o externo|command not found/i.test(text) ||
        new RegExp(`not found:\\s*${escaped}\\b`, "i").test(text)
    );
}

function runCommandCapture(
    bin: string,
    args: string[],
    opts: { cwd: string; stdin?: string; timeoutMs?: number; maxStdoutBytes?: number; keepStdoutHead?: boolean; useShellOnWin32?: boolean },
): Promise<ExecResult> {
    return new Promise((resolve) => {
        const useShell = process.platform === "win32" && (opts.useShellOnWin32 ?? bin !== "git");
        if (useShell && (!SAFE_SHELL_ARG_RE.test(bin) || args.some((a) => !SAFE_SHELL_ARG_RE.test(a)))) {
            return resolve({ code: null, stdout: "", stderr: "Argumento de comando inválido.", spawnError: true });
        }
        const child = useShell
            ? spawn(`${bin} ${args.join(" ")}`, { cwd: opts.cwd, shell: true, stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"] })
            : spawn(bin, args, { cwd: opts.cwd, stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
        const maxStdout = opts.maxStdoutBytes ?? 16_000;
        let stdout = "";
        let stderr = "";
        let settled = false;
        const done = (r: ExecResult) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve({ ...r, notFound: isCommandNotFound(r, bin) });
        };
        const timer = opts.timeoutMs
            ? setTimeout(() => {
                  try {
                      if (process.platform === "win32" && child.pid) {
                          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).unref();
                      }
                      child.kill();
                  } catch {
                      /* noop */
                  }
                  done({ code: null, stdout, stderr: `${stderr}\nETIMEDOUT: tiempo de espera agotado`, spawnError: false });
              }, opts.timeoutMs)
            : null;
        child.stdout?.on("data", (d) => {
            const chunk = String(d);
            if (opts.keepStdoutHead) {
                if (stdout.length < maxStdout) stdout += chunk.slice(0, maxStdout - stdout.length);
            } else {
                stdout = (stdout + chunk).slice(-maxStdout);
            }
        });
        child.stderr?.on("data", (d) => (stderr = (stderr + String(d)).slice(-32_000)));
        child.on("error", () => done({ code: null, stdout, stderr, spawnError: true }));
        child.on("close", (code) => done({ code, stdout, stderr, spawnError: false }));
        if (opts.stdin !== undefined && child.stdin) {
            child.stdin.on("error", () => {});
            child.stdin.end(opts.stdin);
        }
    });
}

/** Carga una variable en el proyecto de Vercel vinculado. El valor viaja siempre por stdin. */
export async function vercelEnvAdd(name: string, value: string, opts: { sensitive: boolean; environment?: string; cwd?: string }): Promise<void> {
    const cwd = opts.cwd ?? packageRoot();
    if (!existsSync(join(cwd, ".vercel", "project.json"))) {
        throw new CampusError("CONFIG_INVALID", `El paquete no está vinculado a un proyecto de Vercel. Corré primero: vercel link (en ${cwd}).`, {
            details: { vercel_error_kind: "project_unlinked" },
        });
    }
    const environment = opts.environment ?? "production";
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name) || !/^(production|preview|development)$/.test(environment)) {
        throw new CampusError("CONFIG_INVALID", "Nombre de variable o entorno inválido.");
    }
    const args = ["env", "add", name, environment, "--force", "--yes", ...(opts.sensitive ? ["--sensitive"] : [])];
    const r = await runCommandCapture("vercel", args, { cwd, stdin: value, timeoutMs: 60_000 });
    if (isCommandNotFound(r, "vercel")) throw new CampusError("CONFIG_INVALID", "No se encontró la CLI de Vercel (vercel).");
    if (r.code !== 0) {
        const cls = classifyVercelError(`${r.stderr}\n${r.stdout}`, r.code, opts.sensitive ? [value] : []);
        throw new CampusError("CONFIG_INVALID", `vercel env add ${name} falló: ${cls.summary}${cls.raw_tail ? ` (${cls.raw_tail})` : ""}`, {
            humanAction: cls.next_step,
            details: { vercel_error_kind: cls.kind, deprecation_warning: cls.deprecation_warning },
        });
    }
}

/** Borra una variable del proyecto de Vercel vinculado. Si no existía, no es error. */
export async function vercelEnvRm(name: string, environment = "production", cwd = packageRoot()): Promise<"removed" | "absent"> {
    if (!existsSync(join(cwd, ".vercel", "project.json"))) {
        throw new CampusError("CONFIG_INVALID", `El paquete no está vinculado a un proyecto de Vercel. Corré primero: vercel link (en ${cwd}).`, {
            details: { vercel_error_kind: "project_unlinked" },
        });
    }
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name) || !/^(production|preview|development)$/.test(environment)) {
        throw new CampusError("CONFIG_INVALID", "Nombre de variable o entorno inválido.");
    }
    const args = ["env", "rm", name, environment, "--yes"];
    const r = await runCommandCapture("vercel", args, { cwd, timeoutMs: 30_000 });
    if (isCommandNotFound(r, "vercel")) throw new CampusError("CONFIG_INVALID", "No se encontró la CLI de Vercel (vercel).");
    if (r.code === 0) return "removed";
    const combined = `${r.stderr}\n${r.stdout}`;
    const cls = classifyVercelError(combined, r.code);
    // Nunca interpretar «Project not found» ni errores de sesión/permisos como variable ausente.
    if (cls.kind === "unknown" && /(?:environment variable|variable|env).*(?:not found|was not found|doesn't exist|does not exist|no se encontr)|was not found in/i.test(stripAnsiAndBox(combined).clean)) {
        return "absent";
    }
    throw new CampusError("CONFIG_INVALID", `vercel env rm ${name} falló: ${cls.summary}${cls.raw_tail ? ` (${cls.raw_tail})` : ""}`, {
        humanAction: cls.next_step,
        details: { vercel_error_kind: cls.kind, deprecation_warning: cls.deprecation_warning },
    });
}

/** ¿Está la CLI de Vercel instalada? Corre `vercel --version` sin mostrar nada ni pasar secretos. */
export async function vercelAvailable(cwd = packageRoot()): Promise<boolean> {
    const r = await runCommandCapture("vercel", ["--version"], { cwd, timeoutMs: 15_000 });
    return !isCommandNotFound(r, "vercel") && r.code === 0;
}

export interface VercelWhoamiResult {
    ok: boolean;
    user: string | null;
    error?: VercelClassifiedError;
}

/** Extrae el usuario de `vercel whoami` descartando ANSI, banners de actualización y cajas Unicode. */
export function parseVercelWhoamiOutput(stdout: string): string | null {
    const { lines } = stripAnsiAndBox(stdout);
    const candidates = lines.filter((l) => !/^Vercel CLI\b/i.test(l) && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(l));
    return candidates.at(-1) ?? null;
}

/** Comprueba la sesión activa de la CLI de Vercel (`vercel whoami`). */
export async function vercelWhoami(cwd = packageRoot()): Promise<VercelWhoamiResult> {
    const r = await runCommandCapture("vercel", ["whoami"], { cwd, timeoutMs: 20_000 });
    if (isCommandNotFound(r, "vercel")) {
        return {
            ok: false,
            user: null,
            error: {
                kind: "unknown",
                summary: "No se encontró la CLI de Vercel (vercel).",
                next_step: "Instalá la CLI de Vercel y ejecutá `vercel login`.",
                deprecation_warning: false,
                raw_tail: "",
            },
        };
    }
    if (r.code === 0) {
        const user = parseVercelWhoamiOutput(r.stdout);
        if (user) return { ok: true, user };
    }
    return { ok: false, user: null, error: classifyVercelError(`${r.stderr}\n${r.stdout}`, r.code) };
}

export interface VercelDeploymentInfo {
    id: string;
    url: string | null;
    commitSha: string | null;
    prebuilt: boolean;
    dirty?: boolean;
    createdAt: string | null;
}

export type ActiveProductionResult =
    | { ok: true; deployment: VercelDeploymentInfo | null; inFlight: VercelDeploymentInfo | null }
    | { ok: false; error: VercelClassifiedError };

function normalizeDeployment(raw: Record<string, unknown>): VercelDeploymentInfo | null {
    const id = String(raw.uid ?? raw.id ?? "");
    if (!id) return null;
    const meta = (raw.meta && typeof raw.meta === "object" ? (raw.meta as Record<string, unknown>) : {}) as Record<string, unknown>;
    const sha = typeof meta.githubCommitSha === "string" ? meta.githubCommitSha : typeof meta.gitCommitSha === "string" ? meta.gitCommitSha : null;
    const prebuilt = Boolean(raw.prebuilt) || meta.prebuilt === "1" || meta.prebuilt === true || (raw.source === "cli" && meta.prebuilt === "1");
    const dirty = meta.gitDirty === "1" || meta.gitDirty === true ? true : undefined;
    const createdMs = typeof raw.createdAt === "number" ? raw.createdAt : typeof raw.created === "number" ? raw.created : null;
    const rawUrl = typeof raw.url === "string" ? raw.url.trim() : null;
    const url = rawUrl ? (rawUrl.startsWith("https://") ? rawUrl : `https://${rawUrl}`) : null;
    return {
        id,
        url,
        commitSha: sha,
        prebuilt,
        ...(dirty ? { dirty } : {}),
        createdAt: createdMs !== null ? new Date(createdMs).toISOString() : null,
    };
}

const IN_FLIGHT_STATES = new Set(["BUILDING", "QUEUED", "INITIALIZING"]);

/**
 * Parsea la salida JSON de `vercel ls --prod --format json`.
 * - Nunca cae en un despliegue `ERROR` o `CANCELED` como si fuera el activo.
 * - Detecta despliegues en curso (`BUILDING`/`QUEUED`/`INITIALIZING`) más nuevos que el `READY` vigente.
 */
export function parseVercelLsJson(stdout: string): { ok: true; deployment: VercelDeploymentInfo | null; inFlight: VercelDeploymentInfo | null } | { ok: false } {
    try {
        const clean = stdout.replace(ANSI_RE, "").trim();
        const start = clean.search(/[\[{]/);
        if (start < 0) return { ok: false };
        const parsed = JSON.parse(clean.slice(start)) as { deployments?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.deployments) ? parsed.deployments : null;
        if (!list) return { ok: false };
        const prodList = list.filter((d) => !d.target || String(d.target).toLowerCase() === "production");
        let deployment: VercelDeploymentInfo | null = null;
        let inFlight: VercelDeploymentInfo | null = null;
        for (const item of prodList) {
            const st = String(item.state ?? item.readyState ?? "").toUpperCase();
            if (!deployment && IN_FLIGHT_STATES.has(st)) {
                inFlight ??= normalizeDeployment(item);
                continue;
            }
            if (!deployment && st === "READY") {
                deployment = normalizeDeployment(item);
                break;
            }
        }
        return { ok: true, deployment, inFlight };
    } catch {
        return { ok: false };
    }
}

/** Parsea `vercel inspect <url-or-id> --format json`. */
export function parseVercelInspectJson(stdout: string): VercelDeploymentInfo | null {
    try {
        const clean = stdout.replace(ANSI_RE, "").trim();
        const start = clean.indexOf("{");
        if (start < 0) return null;
        const parsed = JSON.parse(clean.slice(start)) as Record<string, unknown>;
        return normalizeDeployment(parsed);
    } catch {
        return null;
    }
}

/** Inspecciona un despliegue concreto por ID o URL (`vercel inspect <target> --format json`). */
export async function vercelInspectDeployment(target: string, cwd = packageRoot()): Promise<VercelDeploymentInfo | null> {
    if (!/^(dpl_[A-Za-z0-9]+|https:\/\/[a-z0-9.-]+)$/i.test(target)) return null;
    const r = await runCommandCapture("vercel", ["inspect", target, "--format", "json"], { cwd, timeoutMs: 25_000, maxStdoutBytes: 512_000, keepStdoutHead: true });
    if (isCommandNotFound(r, "vercel") || r.code !== 0) return null;
    return parseVercelInspectJson(r.stdout);
}

/**
 * Consulta el despliegue activo en producción usando la CLI vinculada (`vercel ls --prod --format json`).
 * Nunca silencia errores de autenticación, proyecto ni red como «sin despliegue».
 */
export async function vercelActiveProductionDeployment(cwd = packageRoot(), opts?: { baseUrl?: string | null }): Promise<ActiveProductionResult> {
    if (!vercelProjectLinked(cwd)) {
        return { ok: false, error: classifyVercelError("not linked (.vercel/project.json)", null) };
    }
    const r = await runCommandCapture("vercel", ["ls", "--prod", "--format", "json"], { cwd, timeoutMs: 25_000, maxStdoutBytes: 512_000, keepStdoutHead: true });
    if (isCommandNotFound(r, "vercel")) {
        return {
            ok: false,
            error: {
                kind: "unknown",
                summary: "No se encontró la CLI de Vercel (vercel).",
                next_step: "Instalá la CLI de Vercel y ejecutá `vercel login`.",
                deprecation_warning: false,
                raw_tail: "",
            },
        };
    }
    if (r.code !== 0) {
        return { ok: false, error: classifyVercelError(`${r.stderr}\n${r.stdout}`, r.code) };
    }
    const parsed = parseVercelLsJson(r.stdout);
    if (!parsed.ok) {
        return { ok: false, error: classifyVercelError("No se pudo interpretar el JSON de `vercel ls --prod --format json`.", r.code) };
    }
    let deployment = parsed.deployment;
    // Enriquecer con `vercel inspect` (en Vercel CLI 50.x `ls` no incluye `prebuilt` ni el alias de producción exacto).
    const inspectTarget = opts?.baseUrl ?? deployment?.id ?? null;
    if (inspectTarget) {
        const inspected = await vercelInspectDeployment(inspectTarget, cwd).catch(() => null);
        if (inspected) {
            deployment = deployment && inspected.id === deployment.id
                ? { ...deployment, prebuilt: deployment.prebuilt || inspected.prebuilt, commitSha: deployment.commitSha ?? inspected.commitSha, dirty: deployment.dirty || inspected.dirty }
                : opts?.baseUrl
                  ? inspected
                  : deployment;
        }
    }
    return { ok: true, deployment, inFlight: parsed.inFlight };
}

export interface LocalCheckoutSource {
    commitSha: string | null;
    dirty: boolean;
    branch: string | null;
}

/** Lee HEAD y estado del árbol de trabajo del checkout local (sin modificar nada). */
export async function readLocalCheckoutSource(cwd = packageRoot()): Promise<LocalCheckoutSource> {
    const [head, status, branch] = await Promise.all([
        runCommandCapture("git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 10_000, useShellOnWin32: false }),
        runCommandCapture("git", ["status", "--porcelain"], { cwd, timeoutMs: 10_000, useShellOnWin32: false }),
        runCommandCapture("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10_000, useShellOnWin32: false }),
    ]);
    return {
        commitSha: head.code === 0 ? head.stdout.trim() || null : null,
        dirty: status.code === 0 ? status.stdout.trim().length > 0 : true,
        branch: branch.code === 0 ? branch.stdout.trim() || null : null,
    };
}

export interface VercelDeployResult {
    ok: boolean;
    /** Código de salida de `vercel deploy` / `redeploy`; null si no se pudo lanzar o venció el tiempo. */
    code: number | null;
    /** Cola recortada de stderr (sin valores: los argumentos son fijos y no hay stdin). */
    stderr_tail: string;
    /** URL o ID del despliegue nuevo si la CLI lo informó. */
    deployment_url?: string | null;
    deployment_id?: string | null;
    /** true si el resultado del deploy no fue concluyente (p. ej. corte de red o timeout). */
    inconclusive?: boolean;
    /** Error clasificado cuando ok es false. */
    error?: VercelClassifiedError;
}

export function extractDeployUrl(text: string): string | null {
    const clean = text.replace(ANSI_RE, "");
    const m = /https:\/\/[a-z0-9.-]+\.vercel\.app\b/i.exec(clean);
    return m ? m[0] : null;
}

/**
 * `vercel deploy --prod --yes` en el proyecto vinculado (ADR-141). Argumentos fijos, sin secretos.
 * No lanza: el llamador decide qué estado informar.
 */
export async function vercelDeployProd(cwd = packageRoot()): Promise<VercelDeployResult> {
    if (!vercelProjectLinked(cwd)) {
        const error = classifyVercelError("not linked (.vercel/project.json)", null);
        return { ok: false, code: null, stderr_tail: error.summary, error };
    }
    const r = await runCommandCapture("vercel", ["deploy", "--prod", "--yes"], { cwd, timeoutMs: 300_000 });
    if (isCommandNotFound(r, "vercel")) {
        const error = classifyVercelError("No se encontró la CLI de Vercel (vercel).", null);
        return { ok: false, code: null, stderr_tail: error.summary, error };
    }
    const combined = `${r.stderr}\n${r.stdout}`;
    const url = extractDeployUrl(r.stdout) ?? extractDeployUrl(r.stderr);
    if (r.code === 0) {
        const inspected = url ? await vercelInspectDeployment(url, cwd).catch(() => null) : null;
        return { ok: true, code: 0, stderr_tail: stripAnsiAndBox(r.stderr).lines.join(" | ").slice(-300), deployment_url: url, deployment_id: inspected?.id ?? null };
    }
    const error = classifyVercelError(combined, r.code);
    const inconclusive = r.code === null || error.kind === "network_error";
    return { ok: false, code: r.code, stderr_tail: error.raw_tail || r.stderr.trim().slice(-300), deployment_url: url, inconclusive, error };
}

/**
 * Reconstruye en producción un despliegue exacto por su ID (`vercel redeploy <id> --target production --non-interactive`)
 * para aplicar una variable nueva sin publicar cambios locales del checkout (Parte I §2).
 * Nota: `vercel redeploy` en CLI 50.x no acepta `--yes`; usa `--non-interactive`.
 */
export async function vercelRedeployById(deploymentId: string, cwd = packageRoot()): Promise<VercelDeployResult> {
    if (!/^(dpl_[A-Za-z0-9]+|https:\/\/[a-z0-9.-]+\.vercel\.app)$/.test(deploymentId)) {
        return {
            ok: false,
            code: null,
            stderr_tail: "ID o URL de despliegue inválido.",
            error: { kind: "unknown", summary: "ID o URL de despliegue inválido.", next_step: "Verificá el despliegue activo con `vercel ls --prod`.", deprecation_warning: false, raw_tail: "" },
        };
    }
    if (!vercelProjectLinked(cwd)) {
        const error = classifyVercelError("not linked (.vercel/project.json)", null);
        return { ok: false, code: null, stderr_tail: error.summary, error };
    }
    const r = await runCommandCapture("vercel", ["redeploy", deploymentId, "--target", "production", "--non-interactive"], { cwd, timeoutMs: 300_000 });
    if (isCommandNotFound(r, "vercel")) {
        const error = classifyVercelError("No se encontró la CLI de Vercel (vercel).", null);
        return { ok: false, code: null, stderr_tail: error.summary, error };
    }
    const combined = `${r.stderr}\n${r.stdout}`;
    const url = extractDeployUrl(r.stdout) ?? extractDeployUrl(r.stderr);
    if (r.code === 0) {
        const inspected = url ? await vercelInspectDeployment(url, cwd).catch(() => null) : null;
        return { ok: true, code: 0, stderr_tail: stripAnsiAndBox(r.stderr).lines.join(" | ").slice(-300), deployment_url: url, deployment_id: inspected?.id ?? null };
    }
    const error = classifyVercelError(combined, r.code);
    const inconclusive = r.code === null || error.kind === "network_error";
    return { ok: false, code: r.code, stderr_tail: error.raw_tail || r.stderr.trim().slice(-300), deployment_url: url, inconclusive, error };
}

export function newSigningSecret(): string {
    return randomBytes(32).toString("base64url");
}
