import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Propagación del `correlation_id` ya emitido por los wrappers MCP de lectura y escritura
 * hacia los transportes internos (Moodle REST, escritura REST, web y almacén), sin crear
 * un segundo ID paralelo (Parte II §3). Si una solicitud nunca llegó al servidor, `currentCorrelation()`
 * devuelve `null` (nunca se inventa un ID).
 */

export type DiagnosticLayer = "mcp_server" | "moodle_rest" | "moodle_write" | "moodle_web" | "write_store";

export interface InternalCallTrace {
    call_id: string;
    layer: Exclude<DiagnosticLayer, "mcp_server">;
    /** Función WS o ruta lógica (sin cuerpos, credenciales ni datos de estudiantes). */
    target: string;
    outcome: string;
    /** true si la llamada interna completó sin error (evita atribuir errores locales a llamadas previas exitosas). */
    ok: boolean;
}

export interface ToolCorrelationContext {
    readonly correlation_id: string;
    readonly tool: string;
    stage: string;
    totalCalls: number;
    readonly calls: InternalCallTrace[];
}

export const MAX_RECORDED_CALLS = 20;
const storage = new AsyncLocalStorage<ToolCorrelationContext>();

/** Códigos cuyo origen es validación/política local del servidor (salvo que una llamada interna haya fallado explícitamente). */
const LOCAL_DOMAIN_CODES = new Set([
    "POLICY_DENIED",
    "WRITE_NOT_ALLOWED",
    "PLAN_STALE",
    "PLAN_ALREADY_EXECUTED",
    "PLAN_EXPIRED",
    "CONFIRMATION_REQUIRED",
    "RESOURCE_OUT_OF_SCOPE",
    "UNSUPPORTED_CONTENT",
    "CONFIG_INVALID",
    "LIMIT_EXCEEDED",
    "AMBIGUOUS_RESOURCE",
]);

const VALID_LAYERS = new Set<DiagnosticLayer>(["mcp_server", "moodle_rest", "moodle_write", "moodle_web", "write_store"]);

/** Ejecuta `fn` enlazado al `correlation_id` de una llamada MCP ya recibida. */
export function runWithCorrelation<T>(correlationId: string, tool: string, fn: () => Promise<T>): Promise<T> {
    return storage.run({ correlation_id: correlationId, tool, stage: "tool_dispatch", totalCalls: 0, calls: [] }, fn);
}

/** Contexto activo de la llamada MCP en curso, o `null` fuera de una solicitud del servidor. */
export function currentCorrelation(): ToolCorrelationContext | null {
    return storage.getStore() ?? null;
}

/** Actualiza la etapa lógica actual de la llamada (si hay contexto activo). */
export function setCorrelationStage(stage: string): void {
    const ctx = storage.getStore();
    if (ctx) ctx.stage = stage;
}

/**
 * Enlaza una llamada interna (REST/web/almacén) con el `correlation_id` de la tool en curso.
 * Si se supera el tope de 20 llamadas, nunca descarta llamadas fallidas: reemplaza el primer slot exitoso
 * (o el último) y `buildDiagnosticSummary` informa `truncated: true`.
 */
export function recordInternalCall(trace: InternalCallTrace): void {
    const ctx = storage.getStore();
    if (!ctx) return;
    ctx.totalCalls++;
    if (ctx.calls.length < MAX_RECORDED_CALLS) {
        ctx.calls.push(trace);
        return;
    }
    if (!trace.ok) {
        const okIdx = ctx.calls.findIndex((c) => c.ok);
        if (okIdx >= 0) {
            ctx.calls.splice(okIdx, 1);
            ctx.calls.push(trace);
        } else {
            ctx.calls.shift();
            ctx.calls.push(trace);
        }
    }
}

/**
 * Resumen diagnóstico acotado (sin payloads, credenciales ni datos personales) para respuestas de error MCP.
 * Nunca culpa a una llamada interna exitosa anterior cuando el error se produjo en validación o lógica local.
 */
export function buildDiagnosticSummary(
    ctx: ToolCorrelationContext | null,
    error?: { code?: string; details?: Record<string, unknown> },
): { stage: string; layer: DiagnosticLayer; internal_call_ids: string[]; truncated?: boolean } | null {
    if (!ctx) return null;
    const details = error?.details;
    const explicitStage = typeof details?.stage === "string" ? details.stage : null;
    const explicitLayer = typeof details?.layer === "string" && VALID_LAYERS.has(details.layer as DiagnosticLayer) ? (details.layer as DiagnosticLayer) : null;
    const lastFailed = [...ctx.calls].reverse().find((c) => !c.ok) ?? null;

    let layer: DiagnosticLayer;
    let stage: string;
    if (explicitLayer) {
        layer = explicitLayer;
        stage = explicitStage ?? ctx.stage;
    } else if (explicitStage && /^(plan_|activity_content|validation)/.test(explicitStage)) {
        layer = "mcp_server";
        stage = explicitStage;
    } else if (lastFailed) {
        layer = lastFailed.layer;
        stage = explicitStage ?? `${lastFailed.layer}:${lastFailed.target}`;
    } else if (error?.code && LOCAL_DOMAIN_CODES.has(error.code)) {
        layer = "mcp_server";
        stage = explicitStage ?? ctx.stage;
    } else {
        layer = "mcp_server";
        stage = explicitStage ?? ctx.stage;
    }

    const truncated = ctx.totalCalls > ctx.calls.length;
    return {
        stage,
        layer,
        internal_call_ids: ctx.calls.map((c) => c.call_id),
        ...(truncated ? { truncated: true } : {}),
    };
}
