import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { CampusError } from "../errors.js";
import { recordInternalCall } from "../util/correlation.js";
import { redact } from "../util/redact.js";
import type { FailureRecord, FailureScope } from "./brake.js";
import type { StoredPlan } from "./plan.js";

/**
 * Estado de escritura (planes, uso único, interruptor, auditoría y aprobaciones web). Dos backends con
 * las mismas garantías (ADR-044, ADR-060):
 * - FileWriteStore (local): directorio de estado del PERFIL DE ESCRITURA
 *   (`%LOCALAPPDATA%\udesa-campus-mcp\profiles\<perfil>\`): `plans/<id>.json` (0600), `plans/<id>.lock`
 *   (uso único, O_EXCL), `write-state.json` y `write-audit.jsonl` (sólo de agregado).
 * - KvWriteStore (remoto, Vercel): Redis de Upstash por REST. Uso único con `SET NX`.
 * Nada de esto contiene tokens, cookies ni sesskey.
 */

const PLAN_ID = /^pl_[a-z2-7]{16}$/;
const STATE_LOCK_STALE_MS = 30_000;

export interface WriteSwitchState {
    disabled: boolean;
    changed_at: string | null;
    /** Freno ante fallos (ADR-134; el estado efectivo lo deriva `brakeView` en brake.ts). */
    paused: boolean;
    paused_at: string | null;
    /** Fin del cooldown automático. null con paused=true y sin paused_at = sólo recuperación manual. */
    paused_until: string | null;
    paused_reason: string | null;
    /** Fallos distintos en la ventana (compatibilidad: antes, fallos seguidos). */
    consecutive_failures: number;
    /** Generación del ciclo de freno: una prueba de un ciclo anterior no puede cerrar uno nuevo. */
    brake_cycle: number;
    /** Turno de prueba half_open (lease con vencimiento). */
    probe: { id: string; cycle: number; until: string } | null;
    failures: FailureRecord[];
    last_failure: { at: string; scope: FailureScope; stage: string | null; code: string | null; http_status: number | null } | null;
    last_recovery: { at: string; via: string } | null;
    /** Contadores del día (en la zona del perfil). */
    day: string | null;
    actions_today: number;
    messages_today: number;
}

/** Aprobación fuera de banda por la página web (W5): atada al hash del plan que vio el humano. */
export interface WebApproval {
    plan_hash: string;
    decision: "approved" | "rejected";
    by: string;
    at: string;
}

export const EMPTY_STATE: WriteSwitchState = {
    disabled: false,
    changed_at: null,
    paused: false,
    paused_at: null,
    paused_until: null,
    paused_reason: null,
    consecutive_failures: 0,
    brake_cycle: 0,
    probe: null,
    failures: [],
    last_failure: null,
    last_recovery: null,
    day: null,
    actions_today: 0,
    messages_today: 0,
};

export interface WriteStore {
    /** Dónde vive el estado (para mensajes y auditoría). */
    readonly location: string;
    createPlan(sp: StoredPlan): Promise<void>;
    loadPlan(planId: string): Promise<StoredPlan | null>;
    /** Reescribe sólo el estado (el contenido firmado no cambia). */
    savePlanState(planId: string, state: StoredPlan["state"]): Promise<void>;
    /**
     * Transición ATÓMICA del estado del plan con control de concurrencia (Parte II §5.2): `fn` recibe
     * el estado actual y devuelve el siguiente o `null` para no modificar. Impide que una instancia
     * atrasada sobreescriba un estado más nuevo.
     */
    updatePlanState(
        planId: string,
        fn: (current: StoredPlan["state"]) => StoredPlan["state"] | null,
    ): Promise<{ before: StoredPlan["state"]; after: StoredPlan["state"]; changed: boolean }>;
    /** Exclusión compartida por destino entre planes distintos (sólo dentro de este MCP, Parte II §5). */
    acquireTargetLock(key: string, owner: string, ttlSeconds: number): Promise<boolean>;
    /** Renueva el vencimiento del candado por destino únicamente si aún pertenece a `owner`. */
    renewTargetLock(key: string, owner: string, ttlSeconds: number): Promise<boolean>;
    /** Libera el candado por destino únicamente si pertenece a `owner`. */
    releaseTargetLock(key: string, owner: string): Promise<void>;
    /** Marca de uso único: true sólo para el primero que la toma, aun entre procesos o instancias. */
    claim(planId: string, at: string): Promise<boolean>;
    /** Libera la marca cuando se abortó ANTES de emitir cualquier escritura. */
    release(planId: string): Promise<void>;
    isClaimed(planId: string): Promise<boolean>;
    listPlans(): Promise<StoredPlan[]>;
    /** Falla cerrado: un estado ilegible o un almacén caído es un error, nunca «sin freno». */
    readState(): Promise<WriteSwitchState>;
    /**
     * Transición ATÓMICA del estado (ADR-134): `fn` recibe el estado actual y devuelve el nuevo, o null para
     * no cambiar nada. Si otro proceso o instancia lo cambió en el medio, se vuelve a leer y se reintenta.
     */
    updateState(fn: (s: WriteSwitchState) => WriteSwitchState | null): Promise<{ before: WriteSwitchState; after: WriteSwitchState; changed: boolean }>;
    audit(event: Record<string, unknown>): Promise<void>;
    readAudit(): Promise<Record<string, unknown>[]>;
    saveApproval(planId: string, a: WebApproval): Promise<boolean>;
    loadApproval(planId: string): Promise<WebApproval | null>;
    /** Marca de un solo uso (formularios del panel, ADR-134): true sólo la primera vez. */
    consumeOnce(id: string, ttlSeconds: number): Promise<boolean>;
    /** Bytes de un archivo entregado por el cliente (ChatGPT), por su sha256, con vencimiento. */
    putBlob(sha256: string, data: Buffer, ttlSeconds: number): Promise<void>;
    /** null si no existe o ya venció. */
    getBlob(sha256: string): Promise<Buffer | null>;
}

function checkId(planId: string) {
    if (!PLAN_ID.test(planId)) throw new CampusError("RESOURCE_OUT_OF_SCOPE", "Identificador de plan inválido.");
}

const SHA256 = /^[0-9a-f]{64}$/;

function checkSha(sha256: string) {
    if (!SHA256.test(sha256)) throw new CampusError("RESOURCE_OUT_OF_SCOPE", "Identificador de archivo inválido.");
}

/** Estado guardado → estado completo; uno ilegible es un error (falla cerrado). */
function parseState(raw: string): WriteSwitchState {
    let v: unknown;
    try {
        v = JSON.parse(raw);
    } catch {
        v = null;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new CampusError("SERVICE_UNAVAILABLE", "El estado de escrituras está dañado: no se escribe hasta revisarlo.");
    const s = { ...EMPTY_STATE, ...(v as Partial<WriteSwitchState>) };
    if (!Array.isArray(s.failures)) s.failures = [];
    return s;
}

const UPDATE_ATTEMPTS = 50;

function parseAuditLines(lines: string[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const line of lines) {
        if (!line.trim()) continue;
        try {
            out.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
            out.push({ event: "linea_ilegible" });
        }
    }
    return out;
}

// ---------- archivos (local) ----------

export class FileWriteStore implements WriteStore {
    readonly plansDir: string;
    readonly auditFile: string;
    private readonly stateFile: string;

    constructor(readonly location: string) {
        this.plansDir = join(location, "plans");
        this.auditFile = join(location, "write-audit.jsonl");
        this.stateFile = join(location, "write-state.json");
    }

    private planPath(planId: string, ext: "json" | "lock" | "approval.json" | "state.lock") {
        checkId(planId);
        return join(this.plansDir, `${planId}.${ext}`);
    }

    private targetLockPath(key: string) {
        const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
        return join(this.location, "targets", `${hash}.lock`);
    }

    private writeAtomic(target: string, data: string) {
        mkdirSync(join(target, ".."), { recursive: true });
        const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        try {
            writeFileSync(tmp, data, { mode: 0o600 });
            renameSync(tmp, target);
        } catch (e) {
            try {
                rmSync(tmp, { force: true });
            } catch {
                /* ignorar limpieza fallida */
            }
            if (e instanceof CampusError) throw e;
            throw new CampusError("SERVICE_UNAVAILABLE", "No se pudo escribir en el almacén local de escrituras.", { details: { layer: "write_store", stage: "fs_write" } });
        }
    }

    private createLockFile(lock: string, content: string): boolean {
        let fd: number | null = null;
        try {
            fd = openSync(lock, "wx", 0o600);
            writeFileSync(fd, content);
            return true;
        } catch (e) {
            if (e instanceof CampusError) throw e;
            const code = (e as NodeJS.ErrnoException)?.code;
            if (fd !== null) {
                try {
                    closeSync(fd);
                } catch {
                    /* ya cerrado */
                }
                fd = null;
                try {
                    rmSync(lock, { force: true });
                } catch {
                    /* ignorar */
                }
                throw new CampusError("SERVICE_UNAVAILABLE", "No se pudo escribir el candado en el almacén local.", { details: { layer: "write_store", stage: "fs_lock" } });
            }
            if (code === "EEXIST") return false;
            throw new CampusError("SERVICE_UNAVAILABLE", "Error de acceso al almacén local de escrituras.", { details: { layer: "write_store", stage: "fs_lock" } });
        } finally {
            if (fd !== null) {
                try {
                    closeSync(fd);
                } catch {
                    /* ignorar */
                }
            }
        }
    }

    async createPlan(sp: StoredPlan): Promise<void> {
        const path = this.planPath(sp.plan.plan_id, "json");
        mkdirSync(this.plansDir, { recursive: true });
        // wx: nunca se pisa un plan existente.
        try {
            writeFileSync(path, JSON.stringify(sp, null, 2), { mode: 0o600, flag: "wx" });
        } catch (e) {
            const code = (e as NodeJS.ErrnoException)?.code;
            if (code === "EEXIST") throw new CampusError("PLAN_ALREADY_EXECUTED", "Ya existe un plan con ese identificador.");
            throw new CampusError("SERVICE_UNAVAILABLE", "No se pudo guardar el plan en el almacén local.", { details: { layer: "write_store", stage: "fs_create_plan" } });
        }
    }

    async loadPlan(planId: string): Promise<StoredPlan | null> {
        const path = this.planPath(planId, "json");
        let raw: string;
        try {
            raw = readFileSync(path, "utf8");
        } catch (e) {
            if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
            throw new CampusError("SERVICE_UNAVAILABLE", "No se pudo leer el plan desde el almacén local.", { details: { layer: "write_store", stage: "fs_load_plan" } });
        }
        try {
            return JSON.parse(raw) as StoredPlan;
        } catch {
            throw new CampusError("SERVICE_UNAVAILABLE", "El archivo del plan está dañado o ilegible en el almacén local.", { details: { layer: "write_store", stage: "fs_parse_plan" } });
        }
    }

    async savePlanState(planId: string, state: StoredPlan["state"]): Promise<void> {
        await this.updatePlanState(planId, () => state);
    }

    async updatePlanState(
        planId: string,
        fn: (current: StoredPlan["state"]) => StoredPlan["state"] | null,
    ): Promise<{ before: StoredPlan["state"]; after: StoredPlan["state"]; changed: boolean }> {
        const lock = this.planPath(planId, "state.lock");
        const owner = randomUUID();
        mkdirSync(this.plansDir, { recursive: true });
        for (let i = 0; ; i++) {
            if (this.createLockFile(lock, owner)) break;
            if (i >= 500) {
                throw new CampusError("SERVICE_UNAVAILABLE", "El estado del plan está tomado por otro proceso.", { details: { layer: "write_store", stage: "plan_state_lock" } });
            }
            let stale = false;
            try {
                stale = Date.now() - statSync(lock).mtimeMs > STATE_LOCK_STALE_MS;
            } catch {
                /* recién liberado */
            }
            if (stale) {
                const grave = `${lock}.${randomUUID()}.stale`;
                try {
                    renameSync(lock, grave);
                    rmSync(grave, { force: true });
                    continue;
                } catch {
                    /* otro ganó el reemplazo o bloqueo transitorio */
                }
            }
            await new Promise((r) => setTimeout(r, 10));
        }
        try {
            const sp = await this.loadPlan(planId);
            if (!sp) throw new CampusError("RESOURCE_OUT_OF_SCOPE", "El plan no existe.");
            const before = sp.state;
            const next = fn(before);
            if (!next) return { before, after: before, changed: false };
            this.writeAtomic(this.planPath(planId, "json"), JSON.stringify({ ...sp, state: next }, null, 2));
            return { before, after: next, changed: true };
        } finally {
            try {
                if (readFileSync(lock, "utf8") === owner) rmSync(lock, { force: true });
            } catch {
                /* ya no existe */
            }
        }
    }

    async acquireTargetLock(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
        const lock = this.targetLockPath(key);
        mkdirSync(join(this.location, "targets"), { recursive: true });
        const payload = JSON.stringify({ owner, expires_at: Date.now() + Math.max(1, Math.floor(ttlSeconds)) * 1000 });
        for (let attempt = 0; attempt < 2; attempt++) {
            if (this.createLockFile(lock, payload)) return true;
            let expired = false;
            try {
                const raw = readFileSync(lock, "utf8");
                const parsed = JSON.parse(raw) as { expires_at?: number };
                expired = typeof parsed?.expires_at === "number" ? parsed.expires_at <= Date.now() : Date.now() - statSync(lock).mtimeMs > STATE_LOCK_STALE_MS;
            } catch {
                try {
                    expired = Date.now() - statSync(lock).mtimeMs > STATE_LOCK_STALE_MS;
                } catch {
                    /* recién liberado: reintentar una vez */
                    continue;
                }
            }
            if (!expired || attempt === 1) return false;
            // Nunca usar `owner` en nombres de archivo (puede contener `:`, ilegal en Windows NTFS).
            const grave = `${lock}.${randomUUID()}.stale`;
            try {
                renameSync(lock, grave);
                rmSync(grave, { force: true });
            } catch {
                return false;
            }
        }
        return false;
    }

    async renewTargetLock(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
        const lock = this.targetLockPath(key);
        try {
            const parsed = JSON.parse(readFileSync(lock, "utf8")) as { owner?: string };
            if (parsed?.owner !== owner) return false;
            this.writeAtomic(lock, JSON.stringify({ owner, expires_at: Date.now() + Math.max(1, Math.floor(ttlSeconds)) * 1000 }));
            return true;
        } catch {
            return false;
        }
    }

    async releaseTargetLock(key: string, owner: string): Promise<void> {
        const lock = this.targetLockPath(key);
        try {
            const parsed = JSON.parse(readFileSync(lock, "utf8")) as { owner?: string };
            if (parsed?.owner === owner) rmSync(lock, { force: true });
        } catch {
            /* ya liberado o vencido */
        }
    }

    async claim(planId: string, at: string): Promise<boolean> {
        mkdirSync(this.plansDir, { recursive: true });
        return this.createLockFile(this.planPath(planId, "lock"), at);
    }

    async release(planId: string): Promise<void> {
        rmSync(this.planPath(planId, "lock"), { force: true });
    }

    async isClaimed(planId: string): Promise<boolean> {
        return existsSync(this.planPath(planId, "lock"));
    }

    async listPlans(): Promise<StoredPlan[]> {
        let names: string[];
        try {
            names = readdirSync(this.plansDir);
        } catch {
            return [];
        }
        const out: StoredPlan[] = [];
        for (const n of names) {
            const m = /^(pl_[a-z2-7]{16})\.json$/.exec(n);
            if (!m) continue;
            try {
                const sp = await this.loadPlan(m[1]!);
                if (sp) out.push(sp);
            } catch {
                /* archivo dañado: se omite del listado sin romper la consulta */
            }
        }
        return out.sort((a, b) => a.plan.created_at.localeCompare(b.plan.created_at));
    }

    async readState(): Promise<WriteSwitchState> {
        let raw: string;
        try {
            raw = readFileSync(this.stateFile, "utf8");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY_STATE };
            throw new CampusError("SERVICE_UNAVAILABLE", "No se pudo leer el estado de escrituras.");
        }
        return parseState(raw);
    }

    /**
     * Candado entre procesos (servidor y CLI): `write-state.lock` con O_EXCL. Uno abandonado (proceso
     * caído) se toma después de STATE_LOCK_STALE_MS.
     */
    async updateState(fn: (s: WriteSwitchState) => WriteSwitchState | null) {
        const lock = join(this.location, "write-state.lock");
        const owner = randomUUID();
        mkdirSync(this.location, { recursive: true });
        for (let i = 0; ; i++) {
            if (this.createLockFile(lock, owner)) break;
            if (i >= 500) {
                throw new CampusError("SERVICE_UNAVAILABLE", "El estado de escrituras está tomado por otro proceso.", { details: { layer: "write_store", stage: "write_state_lock" } });
            }
            let stale = false;
            try {
                stale = Date.now() - statSync(lock).mtimeMs > STATE_LOCK_STALE_MS;
            } catch {
                /* lo soltaron recién */
            }
            if (stale) {
                // Un solo proceso gana el renombre del candado abandonado; los demás vuelven a intentar.
                const grave = `${lock}.${randomUUID()}.stale`;
                try {
                    renameSync(lock, grave);
                    rmSync(grave, { force: true });
                    continue;
                } catch {
                    /* otro lo tomó primero */
                }
            }
            await new Promise((r) => setTimeout(r, 10));
        }
        try {
            const before = await this.readState();
            const next = fn(before);
            if (next) this.writeAtomic(this.stateFile, JSON.stringify(next, null, 2));
            return { before, after: next ?? before, changed: !!next };
        } finally {
            // Sólo se borra el candado propio (si otro lo tomó por abandonado, no se le borra el suyo).
            try {
                if (readFileSync(lock, "utf8") === owner) rmSync(lock, { force: true });
            } catch {
                /* ya no está */
            }
        }
    }

    /** La red de seguridad `redact` corre igual, aunque nada sensible debería llegar acá. */
    async audit(event: Record<string, unknown>): Promise<void> {
        mkdirSync(this.location, { recursive: true });
        appendFileSync(this.auditFile, redact(JSON.stringify(event)) + "\n", { mode: 0o600 });
    }

    async readAudit(): Promise<Record<string, unknown>[]> {
        try {
            return parseAuditLines(readFileSync(this.auditFile, "utf8").split("\n"));
        } catch {
            return [];
        }
    }

    async saveApproval(planId: string, a: WebApproval): Promise<boolean> {
        mkdirSync(this.plansDir, { recursive: true });
        try {
            writeFileSync(this.planPath(planId, "approval.json"), JSON.stringify(a), { mode: 0o600, flag: "wx" });
            return true;
        } catch (e) {
            if (e instanceof CampusError) throw e;
            return false;
        }
    }

    async loadApproval(planId: string): Promise<WebApproval | null> {
        try {
            return JSON.parse(readFileSync(this.planPath(planId, "approval.json"), "utf8")) as WebApproval;
        } catch (e) {
            if (e instanceof CampusError) throw e;
            return null;
        }
    }

    /** Local: sin vencimiento (el panel es del remoto; acá sólo por completitud). */
    async consumeOnce(id: string, _ttlSeconds: number): Promise<boolean> {
        if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return false;
        const dir = join(this.location, "once");
        mkdirSync(dir, { recursive: true });
        try {
            closeSync(openSync(join(dir, id), "wx", 0o600));
            return true;
        } catch {
            return false;
        }
    }

    /** `blobs/<sha256>.bin`, con el vencimiento en `blobs/<sha256>.exp`. Los vencidos se borran al leerlos. */
    async putBlob(sha256: string, data: Buffer, ttlSeconds: number): Promise<void> {
        checkSha(sha256);
        const dir = join(this.location, "blobs");
        this.writeAtomic(join(dir, `${sha256}.bin`), data.toString("base64"));
        this.writeAtomic(join(dir, `${sha256}.exp`), String(Date.now() + ttlSeconds * 1000));
    }

    async getBlob(sha256: string): Promise<Buffer | null> {
        checkSha(sha256);
        const dir = join(this.location, "blobs");
        try {
            if (Number(readFileSync(join(dir, `${sha256}.exp`), "utf8")) < Date.now()) {
                rmSync(join(dir, `${sha256}.bin`), { force: true });
                rmSync(join(dir, `${sha256}.exp`), { force: true });
                return null;
            }
            return Buffer.from(readFileSync(join(dir, `${sha256}.bin`), "utf8"), "base64");
        } catch {
            return null;
        }
    }
}

// ---------- KV (remoto) ----------

/** Un comando de Redis. Upstash lo expone por REST; los tests usan MemoryKv. */
export interface KvClient {
    cmd(args: (string | number)[]): Promise<unknown>;
}

/** Cliente REST de Upstash (sin dependencias): POST con el comando como arreglo JSON. */
export class UpstashKv implements KvClient {
    constructor(
        private readonly url: string,
        private readonly token: string,
        private readonly fetchImpl: typeof fetch = (i, init) => fetch(i, init),
    ) {}

    async cmd(args: (string | number)[]): Promise<unknown> {
        const op = String(args[0] ?? "kv").toUpperCase();
        let res: Response;
        try {
            res = await this.fetchImpl(this.url, { method: "POST", headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" }, body: JSON.stringify(args), signal: AbortSignal.timeout(10_000) });
        } catch {
            recordInternalCall({ call_id: randomUUID(), layer: "write_store", target: `kv:${op}`, outcome: "SERVICE_UNAVAILABLE", ok: false });
            throw new CampusError("SERVICE_UNAVAILABLE", "No se pudo hablar con el almacén de escrituras (KV).", { details: { layer: "write_store", stage: `kv:${op}` } });
        }
        const body = (await res.json().catch(() => null)) as { result?: unknown; error?: string } | null;
        if (!res.ok || !body || body.error) {
            recordInternalCall({ call_id: randomUUID(), layer: "write_store", target: `kv:${op}`, outcome: `http_${res.status}`, ok: false });
            throw new CampusError("SERVICE_UNAVAILABLE", `El almacén de escrituras (KV) respondió con error${res.ok ? "" : ` HTTP ${res.status}`}.`, { details: { layer: "write_store", stage: `kv:${op}` } });
        }
        return body.result ?? null;
    }
}

/** Compare-and-set: escribe ARGV[2] sólo si la clave vale ARGV[1] ("" = no existe). */
export const CAS_SCRIPT = "local c = redis.call('GET', KEYS[1]) if (c == false and ARGV[1] == '') or c == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 end return 0";

/** Compare-and-set con vencimiento (EX en segundos, atómico). */
export const CAS_EX_SCRIPT = "local c = redis.call('GET', KEYS[1]) if (c == false and ARGV[1] == '') or c == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3])) return 1 end return 0";

/** Compare-and-delete: borra la clave sólo si vale ARGV[1] (liberar un candado propio, ADR-141). */
export const CAD_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

/** Compare-and-expire: renueva el vencimiento de un candado propio si aún pertenece a ARGV[1]. */
export const RENEW_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end return 0";

/**
 * Redis mínimo en memoria con la semántica que usan los almacenes (tests). Los vencimientos (EX) se
 * cumplen de verdad con un reloj controlable (`clock`): una clave vencida deja de existir.
 */
export class MemoryKv implements KvClient {
    readonly data = new Map<string, string | string[] | Map<string, number>>();
    readonly ttl = new Map<string, number>();
    /** Vencimiento absoluto (ms) de cada clave con EX. */
    readonly expiresAt = new Map<string, number>();
    /** Reloj de los vencimientos (tests: se adelanta para probar que algo vence). */
    clock: () => number = () => Date.now();
    commands: string[] = [];

    private purge(key: string) {
        const at = this.expiresAt.get(key);
        if (at !== undefined && at <= this.clock()) {
            this.data.delete(key);
            this.expiresAt.delete(key);
            this.ttl.delete(key);
        }
    }

    async cmd(args: (string | number)[]): Promise<unknown> {
        const [op, key, ...rest] = args.map(String) as [string, string, ...string[]];
        this.commands.push(op);
        this.purge(key);
        if (op.toUpperCase() === "MGET") rest.forEach((k) => this.purge(k));
        if (op.toUpperCase() === "EVAL" && rest[1]) this.purge(rest[1]);
        switch (op.toUpperCase()) {
            case "SET": {
                const nx = rest.includes("NX");
                if (nx && this.data.has(key)) return null;
                this.data.set(key, rest[0]!);
                const ex = rest.indexOf("EX");
                if (ex >= 0) {
                    this.ttl.set(key, Number(rest[ex + 1]));
                    this.expiresAt.set(key, this.clock() + Number(rest[ex + 1]) * 1000);
                } else {
                    // Como Redis: un SET sin EX quita el vencimiento anterior.
                    this.ttl.delete(key);
                    this.expiresAt.delete(key);
                }
                return "OK";
            }
            case "GET":
                return typeof this.data.get(key) === "string" ? this.data.get(key) : null;
            case "MGET":
                return [key, ...rest].map((k) => (typeof this.data.get(k) === "string" ? this.data.get(k) : null));
            case "DEL":
                return this.data.delete(key) ? 1 : 0;
            case "EXISTS":
                return this.data.has(key) ? 1 : 0;
            case "RPUSH": {
                const l = (this.data.get(key) as string[] | undefined) ?? [];
                l.push(...rest);
                this.data.set(key, l);
                return l.length;
            }
            case "LRANGE": {
                const l = (this.data.get(key) as string[] | undefined) ?? [];
                const end = Number(rest[1]);
                return l.slice(Number(rest[0]), end < 0 ? l.length + end + 1 : end + 1);
            }
            case "LTRIM": {
                const l = (this.data.get(key) as string[] | undefined) ?? [];
                const start = Number(rest[0]);
                this.data.set(key, l.slice(start < 0 ? Math.max(0, l.length + start) : start));
                return "OK";
            }
            case "ZADD": {
                const z = (this.data.get(key) as Map<string, number> | undefined) ?? new Map<string, number>();
                z.set(rest[1]!, Number(rest[0]));
                this.data.set(key, z);
                return 1;
            }
            case "ZRANGE": {
                const z = (this.data.get(key) as Map<string, number> | undefined) ?? new Map<string, number>();
                const sorted = [...z.entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m);
                const end = Number(rest[1]);
                return sorted.slice(Number(rest[0]), end < 0 ? sorted.length + end + 1 : end + 1);
            }
            case "EVAL": {
                // Sólo los scripts conocidos (atómicos: sin await en el medio).
                if (key === CAD_SCRIPT) {
                    const [, k, expected] = rest as [string, string, string];
                    if (this.data.get(k) === expected) {
                        this.data.delete(k);
                        this.expiresAt.delete(k);
                        return 1;
                    }
                    return 0;
                }
                if (key === RENEW_SCRIPT) {
                    const [, k, expected, ttlS] = rest as [string, string, string, string];
                    if (this.data.get(k) === expected) {
                        const sec = Number(ttlS);
                        this.ttl.set(k, sec);
                        this.expiresAt.set(k, this.clock() + sec * 1000);
                        return 1;
                    }
                    return 0;
                }
                if (key === CAS_EX_SCRIPT) {
                    const [, k, old, next, ttlS] = rest as [string, string, string, string, string];
                    const cur = this.data.get(k);
                    if ((cur === undefined && old === "") || cur === old) {
                        this.data.set(k, next);
                        const sec = Number(ttlS);
                        this.ttl.set(k, sec);
                        this.expiresAt.set(k, this.clock() + sec * 1000);
                        return 1;
                    }
                    return 0;
                }
                if (key !== CAS_SCRIPT) throw new Error("MemoryKv: script no admitido");
                const [, k, old, next] = rest as [string, string, string, string];
                const cur = this.data.get(k);
                if ((cur === undefined && old === "") || cur === old) {
                    this.data.set(k, next);
                    return 1;
                }
                return 0;
            }
            case "EXPIRE":
                this.ttl.set(key, Number(rest[0]));
                this.expiresAt.set(key, this.clock() + Number(rest[0]) * 1000);
                return 1;
            default:
                throw new Error(`MemoryKv: comando ${op} no implementado`);
        }
    }
}

const PLAN_TTL_S = 30 * 86_400;
/** 4 MB por trozo: en base64, unos 5,4 MB por pedido al KV. */
export const BLOB_CHUNK_BYTES = 4 * 1024 * 1024;
const APPROVAL_TTL_S = 3_600;
const AUDIT_MAX = 20_000;
const LIST_MAX = 500;

export class KvWriteStore implements WriteStore {
    readonly location: string;

    constructor(
        private readonly kv: KvClient,
        private readonly prefix: string,
    ) {
        this.location = `kv:${prefix}`;
    }

    private k(...parts: string[]) {
        return [this.prefix, ...parts].join(":");
    }

    async createPlan(sp: StoredPlan): Promise<void> {
        checkId(sp.plan.plan_id);
        const ok = await this.kv.cmd(["SET", this.k("plan", sp.plan.plan_id), JSON.stringify(sp), "NX", "EX", PLAN_TTL_S]);
        if (ok !== "OK") throw new CampusError("PLAN_ALREADY_EXECUTED", "Ya existe un plan con ese identificador.");
        await this.kv.cmd(["ZADD", this.k("plans"), Date.parse(sp.plan.created_at), sp.plan.plan_id]);
    }

    async loadPlan(planId: string): Promise<StoredPlan | null> {
        checkId(planId);
        const raw = await this.kv.cmd(["GET", this.k("plan", planId)]);
        if (typeof raw !== "string") return null;
        try {
            return JSON.parse(raw) as StoredPlan;
        } catch {
            throw new CampusError("SERVICE_UNAVAILABLE", "El plan guardado en el almacén (KV) está dañado o ilegible.", { details: { layer: "write_store", stage: "kv_parse_plan" } });
        }
    }

    async savePlanState(planId: string, state: StoredPlan["state"]): Promise<void> {
        await this.updatePlanState(planId, () => state);
    }

    async updatePlanState(
        planId: string,
        fn: (current: StoredPlan["state"]) => StoredPlan["state"] | null,
    ): Promise<{ before: StoredPlan["state"]; after: StoredPlan["state"]; changed: boolean }> {
        checkId(planId);
        const key = this.k("plan", planId);
        for (let i = 0; i < UPDATE_ATTEMPTS; i++) {
            const raw = await this.kv.cmd(["GET", key]);
            if (typeof raw !== "string") throw new CampusError("RESOURCE_OUT_OF_SCOPE", "El plan no existe.");
            let sp: StoredPlan;
            try {
                sp = JSON.parse(raw) as StoredPlan;
            } catch {
                throw new CampusError("SERVICE_UNAVAILABLE", "El plan guardado en el almacén (KV) está dañado o ilegible.", { details: { layer: "write_store", stage: "kv_parse_plan" } });
            }
            const before = sp.state;
            const next = fn(before);
            if (!next) return { before, after: before, changed: false };
            const ok = await this.kv.cmd(["EVAL", CAS_EX_SCRIPT, 1, key, raw, JSON.stringify({ ...sp, state: next }), PLAN_TTL_S]);
            if (Number(ok) === 1) return { before, after: next, changed: true };
            await new Promise((r) => setTimeout(r, Math.random() * 10 * (i + 1)));
        }
        throw new CampusError("SERVICE_UNAVAILABLE", "El estado del plan cambia demasiado seguido: no se pudo actualizar.", { details: { layer: "write_store", stage: "kv_cas_plan" } });
    }

    async acquireTargetLock(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
        const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
        return (await this.kv.cmd(["SET", this.k("tlock", hash), owner, "NX", "EX", Math.max(1, Math.floor(ttlSeconds))])) === "OK";
    }

    async renewTargetLock(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
        const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
        return Number(await this.kv.cmd(["EVAL", RENEW_SCRIPT, 1, this.k("tlock", hash), owner, Math.max(1, Math.floor(ttlSeconds))])) === 1;
    }

    async releaseTargetLock(key: string, owner: string): Promise<void> {
        const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
        await this.kv.cmd(["EVAL", CAD_SCRIPT, 1, this.k("tlock", hash), owner]);
    }

    async claim(planId: string, at: string): Promise<boolean> {
        checkId(planId);
        return (await this.kv.cmd(["SET", this.k("claim", planId), at, "NX", "EX", PLAN_TTL_S])) === "OK";
    }

    async release(planId: string): Promise<void> {
        checkId(planId);
        await this.kv.cmd(["DEL", this.k("claim", planId)]);
    }

    async isClaimed(planId: string): Promise<boolean> {
        checkId(planId);
        return Number(await this.kv.cmd(["EXISTS", this.k("claim", planId)])) > 0;
    }

    async listPlans(): Promise<StoredPlan[]> {
        const ids = (await this.kv.cmd(["ZRANGE", this.k("plans"), -LIST_MAX, -1])) as string[] | null;
        if (!ids?.length) return [];
        const raws = (await this.kv.cmd(["MGET", ...ids.map((id) => this.k("plan", id))])) as (string | null)[];
        return raws.filter((r): r is string => typeof r === "string").map((r) => JSON.parse(r) as StoredPlan);
    }

    async readState(): Promise<WriteSwitchState> {
        const raw = await this.kv.cmd(["GET", this.k("state")]);
        return typeof raw === "string" ? parseState(raw) : { ...EMPTY_STATE };
    }

    /** Compare-and-set con un script de Redis (Upstash lo admite por REST). Sin TTL en la clave de estado. */
    async updateState(fn: (s: WriteSwitchState) => WriteSwitchState | null) {
        for (let i = 0; i < UPDATE_ATTEMPTS; i++) {
            const raw = await this.kv.cmd(["GET", this.k("state")]);
            const before = typeof raw === "string" ? parseState(raw) : { ...EMPTY_STATE };
            const next = fn(before);
            if (!next) return { before, after: before, changed: false };
            const ok = await this.kv.cmd(["EVAL", CAS_SCRIPT, 1, this.k("state"), typeof raw === "string" ? raw : "", JSON.stringify(next)]);
            if (Number(ok) === 1) return { before, after: next, changed: true };
            // Otra instancia ganó: espera corta con azar para no chocar de nuevo.
            await new Promise((r) => setTimeout(r, Math.random() * 10 * (i + 1)));
        }
        throw new CampusError("SERVICE_UNAVAILABLE", "El estado de escrituras cambia demasiado seguido: no se pudo actualizar.");
    }

    async audit(event: Record<string, unknown>): Promise<void> {
        await this.kv.cmd(["RPUSH", this.k("audit"), redact(JSON.stringify(event))]);
        await this.kv.cmd(["LTRIM", this.k("audit"), -AUDIT_MAX, -1]);
    }

    async readAudit(): Promise<Record<string, unknown>[]> {
        return parseAuditLines(((await this.kv.cmd(["LRANGE", this.k("audit"), 0, -1])) as string[] | null) ?? []);
    }

    async saveApproval(planId: string, a: WebApproval): Promise<boolean> {
        checkId(planId);
        return (await this.kv.cmd(["SET", this.k("approval", planId), JSON.stringify(a), "NX", "EX", APPROVAL_TTL_S])) === "OK";
    }

    async loadApproval(planId: string): Promise<WebApproval | null> {
        checkId(planId);
        const raw = await this.kv.cmd(["GET", this.k("approval", planId)]);
        return typeof raw === "string" ? (JSON.parse(raw) as WebApproval) : null;
    }

    async consumeOnce(id: string, ttlSeconds: number): Promise<boolean> {
        if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return false;
        return (await this.kv.cmd(["SET", this.k("once", id), "1", "NX", "EX", ttlSeconds])) === "OK";
    }

    /**
     * En trozos de BLOB_CHUNK_BYTES (Upstash admite 10 MB por pedido y el archivo viaja en base64). La
     * cantidad de trozos se escribe al final: sin ella, el archivo no existe.
     */
    async putBlob(sha256: string, data: Buffer, ttlSeconds: number): Promise<void> {
        checkSha(sha256);
        const n = Math.max(1, Math.ceil(data.length / BLOB_CHUNK_BYTES));
        for (let i = 0; i < n; i++) {
            await this.kv.cmd(["SET", this.k("blob", sha256, String(i)), data.subarray(i * BLOB_CHUNK_BYTES, (i + 1) * BLOB_CHUNK_BYTES).toString("base64"), "EX", ttlSeconds]);
        }
        await this.kv.cmd(["SET", this.k("blob", sha256), String(n), "EX", ttlSeconds]);
    }

    async getBlob(sha256: string): Promise<Buffer | null> {
        checkSha(sha256);
        const n = Number(await this.kv.cmd(["GET", this.k("blob", sha256)]));
        if (!Number.isInteger(n) || n < 1) return null;
        const parts: Buffer[] = [];
        for (let i = 0; i < n; i++) {
            const raw = await this.kv.cmd(["GET", this.k("blob", sha256, String(i))]);
            if (typeof raw !== "string") return null;
            parts.push(Buffer.from(raw, "base64"));
        }
        return Buffer.concat(parts);
    }
}
