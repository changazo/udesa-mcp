import { createHash, randomUUID } from "node:crypto";
import { CampusError, toPublicError } from "../errors.js";
import type { App } from "../app.js";
import type { Logger } from "../util/logger.js";
import { formatLocal, parseSince } from "../util/time.js";
import { confirmationView, humanPresentation, type Confirmer } from "./confirm.js";
import type { IntentContext, Presence, WriteIntent } from "./intent.js";
import {
    actionIdOf,
    confirmationCode,
    newPlanId,
    PLAN_TTL_MS,
    planHash,
    planIdOfAction,
    publicPlan,
    type EffectEvidence,
    type ExecutionReceipt,
    type ExecutionResult,
    type ExecutionStatus,
    type ItemOutcome,
    type ItemReceipt,
    type ItemResult,
    type Plan,
    type PlanDraft,
    type PlanReconciliation,
    type PlanSigner,
    type PlanState,
    type ReconciliationStatus,
    type SendDiagnosis,
    type StoredPlan,
} from "./plan.js";
import { computeRisk, grantFor, riskRank, type Risk, type WriteCapability, type WriteProfile } from "./policy.js";
import type { WriteStore, WriteSwitchState } from "./store.js";
import { acquireProbe, brakeView, DEFAULT_BRAKE, releaseProbe, recordResult, resumeBrake, type BrakeConfig, type BrakeTransition, type FailureInfo } from "./brake.js";
import { WriteUncertainError, type WriteTransport } from "./transport.js";
import { cliCommand } from "../util/cli-command.js";
import { flattenParams } from "../moodle/serialize.js";
import { checkWriteAjax, checkWriteForm, checkWriteFormQuery, checkWriteRest } from "./functions.js";
import type { WebWriter } from "./web.js";
import type { PlanItem } from "./plan.js";
import { loadPlanFiles, MAX_PLAN_FILES, type PlanFile } from "./files.js";
import { CHAT_FILE_TTL_S, describeChatFile, downloadChatFile, REMOTE_MAX_CHAT_FILE_BYTES, REMOTE_MAX_CHAT_PLAN_BYTES, type ChatFileDeps, type ChatFileRef } from "./chat-files.js";

/** Tope propio para archivos del cliente (el mismo que los locales de contenido). */
const MAX_CHAT_FILE_BYTES = 50 * 1024 * 1024;

/** Freno ante fallos (§5.8). */
/** Umbral por defecto del freno (ADR-134: ahora en write_policy.brake). */
export const BRAKE_THRESHOLD = DEFAULT_BRAKE.failure_threshold;

/** Rechazos locales, antes de que la llamada salga hacia Moodle: no son fallos de escritura para el freno. */
const PRE_SEND_CODES = new Set(["POLICY_DENIED", "WRITE_NOT_ALLOWED", "UNSUPPORTED_CONTENT", "RESOURCE_OUT_OF_SCOPE", "CONFIG_INVALID", "PLAN_STALE"]);

/** Códigos que no dependen del objetivo: cada uno cuenta como un fallo distinto para el freno. */
const SYSTEMIC_CODES = new Set(["AUTH_REQUIRED", "SERVICE_UNAVAILABLE", "NETWORK_ERROR", "RATE_LIMITED", "INTERNAL"]);

/**
 * Huella de un fallo para el freno (ADR-134), sin contenido: intención, curso, objetivos, etapa, código y
 * hash de los archivos. Repetir el mismo intento fallido (mismo PDF contra el mismo recurso) da la misma
 * huella y cuenta una vez; un fallo de infraestructura es sistémico y cuenta siempre.
 */
function failureOf(plan: Plan, items: ItemResult[], status: ExecutionStatus): FailureInfo | null {
    if (status !== "sin_efecto" && status !== "rechazado_por_moodle" && status !== "aplicado_desconocido") return null;
    const bad = items.find((r) => r.outcome === "rechazado" || r.outcome === "sin_efecto" || r.outcome === "desconocido");
    const verifyFailedCode = (bad as { _verify_error_code?: string | null } | undefined)?._verify_error_code ?? null;
    const verifySystemic = !!verifyFailedCode && SYSTEMIC_CODES.has(verifyFailedCode);
    const code = verifySystemic ? verifyFailedCode : (bad?.error?.code ?? (bad?.outcome === "sin_efecto" ? "SIN_EFECTO" : null));
    const stage = verifySystemic ? "verify" : (bad?.error?.stage ?? (bad?.outcome === "sin_efecto" ? "verify" : null));
    const http = bad?.error?.http_status ?? null;
    const systemic = !!code && SYSTEMIC_CODES.has(code) && !(stage === "upload_draft" && http !== null && http >= 400 && http < 500);
    const rejectedWithoutReread = bad?.send_diagnosis === "rechazado_por_moodle" && bad?.effect_evidence === "relectura_no_disponible";
    const item = plan.items.find((i) => i.item_id === bad?.item_id);
    const files = (item?.uploads?.files ?? []).map((f) => f.sha256).sort();
    const key = systemic ? [code, randomUUID()] : [plan.intent, plan.course_id, JSON.stringify(item?.target ?? plan.items.map((i) => i.target)), stage, code, http, files.join(",")];
    return {
        fingerprint: sha12(key.join("|")),
        scope: systemic ? "systemic" : "target",
        stage,
        code,
        http_status: http,
        ...(rejectedWithoutReread ? { rejected_without_reread: true } : {}),
    };
}
/**
 * ADR-118: se admiten todos los riesgos, también un R4 por escalada. La responsabilidad pasa al humano:
 * desde human_in_the_loop_from_risk el plan no se ejecuta sin la aprobación del usuario.
 */
export const MAX_ENABLED_RISK: Risk = "R4";

/** Aprobación del usuario para un plan R3/R4 (ADR-118): la pide el servidor o la trae el agente. */
export interface HumanApproval {
    /** Elicitación del cliente MCP: el servidor le pregunta al humano y el agente no puede responder. */
    elicit?: Confirmer;
    /** Palabras textuales del usuario aprobando, cuando el cliente no admite elicitación. */
    userWords?: string;
}

export interface WriteEngineDeps {
    profile: WriteProfile;
    store: WriteStore;
    signer: PlanSigner;
    transport: WriteTransport;
    web: WebWriter;
    read: App;
    intents: ReadonlyMap<string, WriteIntent<any>>;
    logger: Logger;
    now?: () => Date;
    /**
     * Modo remoto (W5, ADR-060): toda confirmación es fuera de banda por la página web de aprobación,
     * el riesgo tiene un techo propio y no hay archivos locales.
     */
    remote?: { approvalUrl: (planId: string) => string; maxRisk: Risk; /** Panel del dueño para destrabar el freno (ADR-134). */ adminUrl?: string };
    /** Descarga de archivos del cliente (tests: fetch y DNS simulados). */
    chatFiles?: ChatFileDeps;
}

/**
 * Intenciones del piloto de comprobante paso a paso y exclusión por destino (Parte II §5.2):
 * multiítem, relectura inequívoca, sin notificaciones y reversibles.
 * Excluye explícitamente envíos, avisos, borrados irreversibles y altas con identidad ambigua.
 */
export const PILOT_RECEIPT_INTENTS = new Set<string>(["marcador_sintetico", "visibility", "extension", "submission_lock"]);
const TARGET_LOCK_TTL_SECONDS = 120;
const TARGET_LOCK_LIMIT_WARNING =
    "La exclusión por destino de este piloto protege únicamente contra otros planes de este MCP; no impide ediciones concurrentes realizadas directamente en Moodle fuera del MCP.";

const GLOBAL_RECONCILE_ABORT_CODES = new Set([
    "AUTH_REQUIRED",
    "AUTH_REJECTED",
    "IDENTITY_MISMATCH",
    "POLICY_DENIED",
    "RESOURCE_OUT_OF_SCOPE",
]);

function targetKeysOfItem(plan: Plan, item: PlanItem): string[] {
    const t = item.target;
    if (plan.intent === "marcador_sintetico" && t.marker_id !== undefined) return [`marker:${plan.course_id}:${t.marker_id}`];
    if (plan.intent === "visibility") {
        if (t.kind === "cm" && t.cmid !== undefined) return [`cm:${plan.course_id}:${t.cmid}`];
        if (t.kind === "section" && t.section !== undefined) {
            const keys = [`section:${plan.course_id}:${t.section}`];
            // Ocultar/mostrar una sección afecta sus actividades contenidas: cubrir también esos cmids.
            if (typeof t.section_cmids === "string" && t.section_cmids) {
                for (const id of t.section_cmids.split(",")) {
                    if (/^\d+$/.test(id)) keys.push(`cm:${plan.course_id}:${id}`);
                }
            }
            return keys;
        }
    }
    if ((plan.intent === "extension" || plan.intent === "submission_lock") && t.assignment_id !== undefined && t.user_id !== undefined) {
        return [`assign_flag:${plan.course_id}:${t.assignment_id}:${t.user_id}`];
    }
    return [];
}

function targetKeysOfPlan(plan: Plan): string[] {
    const keys = new Set<string>();
    for (const item of plan.items) {
        for (const k of targetKeysOfItem(plan, item)) keys.add(k);
    }
    return [...keys].sort();
}

type WorkingItem = Omit<ItemResult, "outcome"> & {
    outcome: ItemOutcome | "pendiente_verificar";
    send_diagnosis: SendDiagnosis;
    effect_evidence: EffectEvidence;
    reconciliation_status: ReconciliationStatus;
    attempt_started_at: string | null;
    _verify_error_code?: string | null;
};

function toItemReceipt(r: WorkingItem, nowIso: string): ItemReceipt {
    // Nunca persistir mensajes crudos de Moodle en el comprobante (pueden arrastrar texto del Campus o nombres).
    const safeNote = r.verification.note
        ? r.verification.note.slice(0, 240)
        : r.error?.code
          ? `Error ${r.error.code}${r.error.stage ? ` (${r.error.stage})` : ""}`
          : null;
    return {
        item_id: r.item_id,
        send_diagnosis: r.send_diagnosis,
        effect_evidence: r.effect_evidence,
        reconciliation_status: r.reconciliation_status,
        retryable_in_place: false,
        human_review_required: r.reconciliation_status === "resultado_incierto",
        attempt_started_at: r.attempt_started_at,
        updated_at: nowIso,
        moodle_ids: { ...r.moodle_ids },
        error_code: r.error?.code ?? null,
        note: safeNote,
    };
}

function toFinalItem(r: WorkingItem): ItemResult {
    const { attempt_started_at: _started, _verify_error_code: _verifyErr, ...rest } = r;
    return { ...rest, outcome: r.outcome === "pendiente_verificar" ? "desconocido" : r.outcome };
}

const sha12 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/**
 * Núcleo de escritura, común al servidor MCP y a la CLI. Toda escritura pasa por:
 * plan (lectura, firmado) → confirmación según riesgo → uso único → precondiciones (PLAN_STALE)
 * → una llamada por ítem sin reintentos (reconciliación por lectura ante error de red)
 * → verificación por relectura → auditoría → deshacer como plan propio.
 */
export class WriteEngine {
    constructor(private readonly deps: WriteEngineDeps) {}

    private now() {
        return (this.deps.now ?? (() => new Date()))();
    }

    private get policy() {
        return this.deps.profile.policy;
    }

    private get tz() {
        return this.deps.profile.read_profile.timezone;
    }

    private ctx(): IntentContext {
        return { profile: this.deps.profile, read: this.deps.read, transport: this.deps.transport, web: this.deps.web, now: this.now() };
    }

    private cli(sub: string) {
        return `${cliCommand()} write ${sub} --profile ${this.deps.profile.profile_id}`;
    }

    // ---------- interruptor, freno y límites ----------

    private dayKey(d: Date) {
        return formatLocal(d, this.tz).slice(0, 10);
    }

    private get brakeCfg(): BrakeConfig {
        return this.policy.brake ?? DEFAULT_BRAKE;
    }

    /** Contadores del día renovados si cambió el día. No toca el interruptor ni el freno. */
    private rollover(s: WriteSwitchState): WriteSwitchState {
        const today = this.dayKey(this.now());
        return s.day === today ? s : { ...s, day: today, actions_today: 0, messages_today: 0 };
    }

    /** Estado con el contador diario renovado si cambió el día. */
    private async switchState(): Promise<WriteSwitchState> {
        return this.rollover(await this.deps.store.readState());
    }

    /** Hora local del perfil, con la zona, para que el usuario no dependa del reloj del cliente. */
    private localTime(iso: string) {
        return `${formatLocal(new Date(iso), this.tz)} (${this.tz})`;
    }

    /** Cómo destrabar el freno desde ESTE modo: el panel en el remoto, la terminal en local. */
    private resumeHint() {
        return this.deps.remote?.adminUrl ? `el panel ${this.deps.remote.adminUrl} (con tu GitHub de dueño)` : `tu terminal: ${this.cli("resume")}`;
    }

    /**
     * Barrera de escrituras (ADR-134). `execute` además rechaza mientras otra ejecución tiene el turno de
     * prueba; planificar en half_open sí se permite (planificar no escribe y no es prueba de salud).
     */
    async assertEnabled(mode: "plan" | "execute" = "plan"): Promise<void> {
        if (!this.policy.enabled) throw new CampusError("WRITE_DISABLED", `El perfil ${this.deps.profile.profile_id} tiene las escrituras deshabilitadas (write_policy.enabled=false).`, { details: { reason: "profile_disabled" } });
        const s = await this.switchState();
        if (s.disabled) {
            throw new CampusError("WRITE_DISABLED", "Las escrituras están deshabilitadas por el interruptor general (no vence solo). Las lecturas siguen funcionando.", {
                humanAction: this.deps.remote ? "Sólo el dueño las reactiva desde su terminal (campus write enable con el perfil del remoto) o el panel de Vercel." : `Para reactivarlas, desde tu terminal: ${this.cli("enable")}`,
                details: { reason: "manual_disable", brake: false },
            });
        }
        const v = brakeView(s, this.now(), this.brakeCfg);
        if (v.state === "open") {
            throw new CampusError("WRITE_DISABLED", `Escrituras pausadas por el freno automático (${s.paused_reason ?? "fallos seguidos"}) hasta ${this.localTime(v.paused_until!)}: faltan ${Math.ceil(v.retry_after_seconds! / 60)} minutos. Después, la primera ejecución es una prueba controlada. Las lecturas siguen funcionando.`, {
                humanAction: `Esperá a esa hora, o reanudá antes desde ${this.resumeHint()}.`,
                details: { reason: "automatic_cooldown", brake: true, paused_until: v.paused_until, retry_after_seconds: v.retry_after_seconds, failures_in_window: v.failures_in_window },
            });
        }
        if (v.state === "manual") {
            throw new CampusError("WRITE_DISABLED", `Escrituras pausadas por el freno (${s.paused_reason ?? "fallos seguidos"}) sin fecha de vencimiento confiable: no se reabren solas. Las lecturas siguen funcionando.`, {
                humanAction: `Reanudá desde ${this.resumeHint()}.`,
                details: { reason: "manual_recovery_required", brake: true, paused_until: null, retry_after_seconds: null },
            });
        }
        if (v.state === "half_open" && v.probe_in_progress && mode === "execute") {
            throw new CampusError("WRITE_DISABLED", "Terminó la pausa del freno y otra ejecución está haciendo la escritura de prueba. No se escribió nada: volvé a intentar en unos minutos.", {
                details: { reason: "probe_in_progress", brake: true, probe_in_progress: true, retry_after_seconds: 60 },
            });
        }
    }

    async setSwitch(disabled: boolean, via: string): Promise<WriteSwitchState> {
        const { after } = await this.deps.store.updateState((s) => ({ ...this.rollover(s), disabled, changed_at: this.now().toISOString() }));
        await this.audit({ event: disabled ? "switch_disabled" : "switch_enabled", via });
        return after;
    }

    /**
     * Recuperación administrativa (CLI local o panel remoto): sólo el freno. No toca `disabled` ni los
     * contadores del día. `result` dice si había freno y si el interruptor manual sigue apagado.
     */
    async resume(via: string, by: string | null = null) {
        const { before, after, changed } = await this.deps.store.updateState((s) => (s.paused || s.probe || s.failures.length ? resumeBrake(this.rollover(s), this.now(), via) : null));
        const prior = brakeView(before, this.now(), this.brakeCfg);
        await this.audit({ event: changed && before.paused ? "brake_resumed_manually" : "brake_resume_noop", via, by, prior_state: prior.state, prior_paused_until: prior.paused_until, prior_failures_in_window: prior.failures_in_window, disabled: after.disabled });
        return { result: !before.paused ? ("no_brake" as const) : ("resumed" as const), disabled: after.disabled, state: after };
    }

    private async audit(event: Record<string, unknown>) {
        await this.deps.store.audit({ ts: this.now().toISOString(), profile_id: this.deps.profile.profile_id, ...event });
    }

    // ---------- planes ----------

    private intentOf(name: string) {
        const intent = this.deps.intents.get(name);
        if (!intent) throw new CampusError("WRITE_NOT_ALLOWED", `La intención ${name} no está disponible en este servidor.`);
        return intent;
    }

    private assertGrant(courseId: number, capability: WriteCapability) {
        if (!grantFor(this.policy, courseId, capability)) {
            throw new CampusError("WRITE_NOT_ALLOWED", `La capacidad ${capability} no está habilitada para el curso ${courseId} en el perfil ${this.deps.profile.profile_id}.`, {
                humanAction: "Sólo el dueño habilita capacidades por curso, editando write_policy.courses del perfil de escritura.",
            });
        }
    }

    /** Arma y guarda el plan de una intención. Es una LECTURA: no escribe en Moodle. */
    async plan(intentName: string, input: Record<string, unknown> & { course_id: number }, client: string) {
        await this.assertEnabled();
        const intent = this.intentOf(intentName);
        // Identidad verificada, alcance de lectura, rol de escritura en el curso (ADR-122) y capacidad ANTES de leer nada del curso.
        await this.deps.read.session.verified();
        await this.deps.read.scope.assertWriter(input.course_id);
        this.assertGrant(input.course_id, intent.capability);
        if (this.deps.remote && ([input.attachments, input.file_paths, input.add_file_paths].some((v) => Array.isArray(v) && v.length) || input.file_path !== undefined)) {
            throw new CampusError(
                "WRITE_NOT_ALLOWED",
                `En el servidor remoto no hay archivos locales.${intent.fileParams?.length ? ` Pasá los archivos en ${intent.fileParams.join(" o ")} (ChatGPT los entrega así);` : ""} las rutas locales sólo funcionan en el servidor local (udesa-campus-escritura).`,
            );
        }
        if (intent.fileParams?.length) input = { ...input, chat_files: await this.receiveChatFiles(intent.fileParams, input) };
        const draft = await intent.plan(input, this.ctx());
        return this.storeDraft(draft, client);
    }

    /**
     * Archivos que entregó el cliente en los campos de archivo (ChatGPT, `openai/fileParams`): se bajan y
     * validan ahora, y los bytes quedan en el almacén con vencimiento corto. El plan sólo lleva su descripción.
     */
    private async receiveChatFiles(fields: readonly string[], input: Record<string, unknown>): Promise<Record<string, PlanFile[]>> {
        const max = Math.min(MAX_CHAT_FILE_BYTES, this.deps.profile.read_profile.limits.max_file_bytes, this.deps.remote ? REMOTE_MAX_CHAT_FILE_BYTES : Infinity);
        const out: Record<string, PlanFile[]> = {};
        let total = 0;
        for (const field of fields) {
            const refs = input[field] as ChatFileRef[] | undefined;
            if (!refs?.length) continue;
            if (refs.length > MAX_PLAN_FILES) throw new CampusError("WRITE_NOT_ALLOWED", `Como máximo ${MAX_PLAN_FILES} archivos por plan.`);
            const files: PlanFile[] = [];
            for (const ref of refs) {
                const { filename, data, host } = await downloadChatFile(ref, max, this.deps.chatFiles);
                total += data.length;
                if (this.deps.remote && total > REMOTE_MAX_CHAT_PLAN_BYTES) throw new CampusError("WRITE_NOT_ALLOWED", `Los archivos del plan suman más de ${REMOTE_MAX_CHAT_PLAN_BYTES / 1024 / 1024} MB: en el remoto, repartilos en varios planes.`);
                if (files.some((f) => f.filename.toLowerCase() === filename.toLowerCase())) throw new CampusError("WRITE_NOT_ALLOWED", `Dos archivos se llaman ${filename}: Moodle no sobrescribe y descartaría uno.`);
                const file = describeChatFile(filename, data, ref, host);
                await this.deps.store.putBlob(file.sha256, data, CHAT_FILE_TTL_S);
                files.push(file);
            }
            out[field] = files;
        }
        return out;
    }

    private async storeDraft(draft: PlanDraft, client: string) {
        if (!draft.items.length) throw new CampusError("WRITE_NOT_ALLOWED", "El plan no tiene ítems.");
        // Cada llamada del plan pasa ya la allowlist y su validador: un plan nunca guarda algo que el transporte rechazaría.
        for (const item of draft.items) checkItem(item, this.deps.profile.read_profile.site_url);
        // Archivos generados por el servidor (ADR-110) viajan en el plan: sí funcionan en el remoto.
        if (this.deps.remote && draft.items.some((i) => i.uploads && i.uploads.files.some((f) => f.inline_base64 === undefined && !f.blob))) throw new CampusError("WRITE_NOT_ALLOWED", "En el servidor remoto no hay archivos locales.");
        this.assertGrant(draft.course_id, draft.capability);
        const lim = this.policy.limits;
        if (draft.items.length > lim.max_items_per_plan) {
            throw new CampusError("LIMIT_EXCEEDED", `El plan tiene ${draft.items.length} ítems; el límite por plan es ${lim.max_items_per_plan}.`);
        }
        const messages = draft.items.filter((i) => i.counts_as_message).length;
        if (messages > lim.max_messages_per_plan) throw new CampusError("LIMIT_EXCEEDED", `El plan tiene ${messages} mensajes; el límite por plan es ${lim.max_messages_per_plan}.`);
        const now = this.now();
        const { risk, reasons } = computeRisk({ base: draft.base_risk, capability: draft.capability, items: draft.items.length, courseId: draft.course_id, policy: this.policy, now });
        const threshold = this.policy.require_out_of_band_from_risk;
        const byRisk = threshold !== "nunca" && riskRank(risk) >= riskRank(threshold);
        if (threshold === "nunca") reasons.push("Sin aprobación humana fuera del chat por decisión del dueño (ADR-061, require_out_of_band_from_risk=nunca).");
        const sandboxClient = this.policy.sandbox_confirmation === "cliente" && this.policy.sandbox_course_ids.includes(draft.course_id);
        if (sandboxClient && byRisk) {
            reasons.push("Curso sandbox con confirmación en el cliente por decisión del dueño (ADR-048): sin confirmación fuera del modelo.");
        }
        const remote = this.deps.remote;
        if (remote && riskRank(risk) > riskRank(remote.maxRisk)) {
            throw new CampusError("WRITE_NOT_ALLOWED", `El plan resultó ${risk}: el servidor remoto admite hasta ${remote.maxRisk}. Hacelo desde el servidor local. ${reasons.join(" ")}`);
        }
        const outOfBand = !sandboxClient && byRisk;
        const planId = newPlanId();
        const dialog = this.policy.confirmation.dialog && process.platform === "win32";
        const warnings = PILOT_RECEIPT_INTENTS.has(draft.intent) && !draft.warnings.includes(TARGET_LOCK_LIMIT_WARNING) ? [...draft.warnings, TARGET_LOCK_LIMIT_WARNING] : draft.warnings;
        const plan: Plan = {
            ...draft,
            warnings,
            plan_id: planId,
            profile_id: this.deps.profile.profile_id,
            created_at: now.toISOString(),
            expires_at: new Date(now.getTime() + PLAN_TTL_MS).toISOString(),
            risk,
            risk_reasons: reasons,
            confirmation: remote && outOfBand
                ? { channel: "fuera_de_banda", how: [`página de aprobación: ${remote.approvalUrl(planId)}`] }
                : outOfBand
                ? { channel: "fuera_de_banda", how: dialog ? ["diálogo de Windows al ejecutar", "terminal: campus write approve"] : ["terminal: campus write approve"] }
                : { channel: "cliente", how: ["aprobación de la herramienta en el cliente"] },
        };
        const hash = planHash(plan);
        const sp: StoredPlan = { v: 1, plan, hash, mac: await this.deps.signer.sign(plan.plan_id, hash), state: { status: "pendiente", updated_at: now.toISOString() } };
        await this.deps.store.createPlan(sp);
        await this.audit({
            event: "plan_created",
            plan_id: plan.plan_id,
            plan_hash: hash,
            intent: plan.intent,
            capability: plan.capability,
            risk,
            course_id: plan.course_id,
            targets: plan.items.map((i) => i.target),
            items: plan.items.length,
            teacher_text: this.teacherText(plan),
            undo_of: plan.undo_of,
            client,
        });
        return this.view(sp);
    }

    /** Texto del docente en la auditoría: hash y largo, salvo que el dueño elija guardarlo (§5.7). */
    private teacherText(plan: Plan) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(plan.teacher_text)) out[k] = this.policy.audit_teacher_text ? v : { sha256_12: sha12(v), length: v.length };
        return out;
    }

    /** ADR-118: el plan se confirma en el cliente y su riesgo exige la aprobación del usuario. */
    private needsHuman(plan: Plan): boolean {
        const t = this.policy.human_in_the_loop_from_risk;
        return plan.confirmation.channel === "cliente" && t !== "nunca" && riskRank(plan.risk) >= riskRank(t);
    }

    private view(sp: StoredPlan) {
        const expired = sp.state.status === "pendiente" && this.now().getTime() > Date.parse(sp.plan.expires_at);
        const pub = publicPlan(sp);
        const human = this.needsHuman(sp.plan);
        return {
            ...pub,
            expired,
            ...(human ? { human_in_the_loop: { required: true, present_to_user: humanPresentation(sp.plan) } } : {}),
            next_step:
                sp.state.status !== "pendiente" || expired
                    ? null
                    : human
                      ? `ANTES de ejecutar: planteale al usuario la acción (human_in_the_loop.present_to_user, con los valores que importen de payload_preview) y esperá su respuesta. Sólo si aprueba explícitamente: campus_execute_plan con este plan_id y user_approval = sus palabras textuales. Si el cliente admite elicitación, el servidor se lo pregunta directamente.`
                    : sp.plan.confirmation.channel === "fuera_de_banda"
                      ? this.deps.remote
                        ? `El humano lo aprueba en ${this.deps.remote.approvalUrl(sp.plan.plan_id)} (código ${pub.confirmation_code}); después, campus_execute_plan con este plan_id.`
                        : `campus_execute_plan con este plan_id: el humano lo aprueba fuera del chat (diálogo o terminal: campus write approve ${sp.plan.plan_id}). Código ${pub.confirmation_code}.`
                      : "campus_execute_plan con este plan_id (el cliente pide la aprobación de la herramienta).",
        };
    }

    private async loadVerified(planId: string): Promise<StoredPlan> {
        const sp = await this.deps.store.loadPlan(planId);
        if (!sp) {
            throw new CampusError("RESOURCE_OUT_OF_SCOPE", `No existe el plan ${planId} en este perfil.`, {
                humanAction: "Verificá el plan_id o consultá las acciones recientes con campus_list_write_actions.",
                details: { stage: "plan_lookup", plan_id: planId },
            });
        }
        const intact = sp.plan?.plan_id === planId && sp.plan.profile_id === this.deps.profile.profile_id && planHash(sp.plan) === sp.hash && (await this.deps.signer.verify(planId, sp.hash, sp.mac));
        if (!intact) throw new CampusError("POLICY_DENIED", "El plan fue alterado fuera del servidor (hash o firma no coinciden): no se ejecuta. Volvé a planificar.");
        return sp;
    }

    async getPlan(planId: string, opts: { reconcile?: boolean } = {}) {
        const sp = await this.loadVerified(planId);
        const base = this.view(sp);
        if (!opts.reconcile) return base;
        const reconciliation = await this.reconcilePlanReadOnly(sp);
        return { ...base, reconciliation };
    }

    /**
     * Reconciliación estrictamente de SÓLO LECTURA (Parte II §5.3): consulta Moodle para ítems inciertos
     * de un plan piloto interrumpido. Nunca escribe, nunca libera `claim` ni rehabilita el plan previo.
     */
    private async reconcilePlanReadOnly(sp: StoredPlan): Promise<PlanReconciliation> {
        const checkedAt = this.now().toISOString();
        const plan = sp.plan;
        const isPilot = PILOT_RECEIPT_INTENTS.has(plan.intent);
        const receipt = sp.state.receipt;

        // Planes que nunca se despacharon: responder sin contradecir su estado ni consultar Moodle.
        if (sp.state.status === "pendiente") {
            const expired = this.now().getTime() > Date.parse(plan.expires_at);
            const claimed = await this.deps.store.isClaimed(plan.plan_id);
            return {
                checked_at: checkedAt,
                plan_executable: !expired && !claimed,
                note: claimed
                    ? "El plan figura reclamado por otra ejecución: no se puede ejecutar dos veces. Consultá en Moodle antes de armar uno nuevo."
                    : expired
                      ? "El plan venció sin ejecutarse: armá un plan nuevo si seguís queriendo aplicar el cambio."
                      : "El plan sigue pendiente y no se ejecutó todavía.",
                items: [],
            };
        }
        if (sp.state.status === "obsoleto" || sp.state.status === "rechazado") {
            return {
                checked_at: checkedAt,
                plan_executable: false,
                note:
                    sp.state.status === "obsoleto"
                        ? "El plan quedó obsoleto antes de emitir escrituras (cambió el estado en Moodle). Armá un plan nuevo si corresponde."
                        : "El plan fue rechazado antes de emitir escrituras.",
                items: [],
            };
        }

        if (!receipt) {
            const fromResult: ItemReceipt[] = (sp.state.result?.items ?? []).map((r) => {
                const sendDiag: SendDiagnosis =
                    r.send_diagnosis ??
                    (r.outcome === "no_ejecutado"
                        ? "no_enviado"
                        : r.outcome === "rechazado"
                          ? "rechazado_por_moodle"
                          : r.outcome === "desconocido"
                            ? "enviado_sin_respuesta"
                            : "enviado_aceptado");
                const effEv: EffectEvidence =
                    r.effect_evidence ??
                    (r.outcome === "verificado"
                        ? "verificado_por_relectura"
                        : r.outcome === "no_ejecutado"
                          ? "no_enviado_antes_de_despacho"
                          : r.outcome === "sin_efecto" || r.outcome === "rechazado"
                            ? "sin_efecto_verificado"
                            : "no_verificado");
                const recStatus: ReconciliationStatus =
                    r.reconciliation_status ??
                    (r.outcome === "verificado"
                        ? "verificado"
                        : r.outcome === "no_ejecutado"
                          ? "no_enviado_con_evidencia"
                          : r.outcome === "sin_efecto" || r.outcome === "rechazado"
                            ? "rechazado_sin_efecto_verificado"
                            : "resultado_incierto");
                return {
                    item_id: r.item_id,
                    send_diagnosis: sendDiag,
                    effect_evidence: effEv,
                    reconciliation_status: recStatus,
                    retryable_in_place: false,
                    human_review_required: recStatus === "resultado_incierto",
                    attempt_started_at: sp.state.result?.executed_at ?? null,
                    updated_at: checkedAt,
                    moodle_ids: { ...r.moodle_ids },
                    error_code: r.error?.code ?? null,
                    note: r.verification.note ?? (r.error?.code ? `Error ${r.error.code}` : null),
                };
            });
            return {
                checked_at: checkedAt,
                plan_executable: false,
                note: sp.state.status === "ejecutado"
                    ? "El plan ya tiene resultado final guardado. Nunca se re-ejecuta: si falta algo, armá un plan nuevo."
                    : "Este plan no tiene comprobante paso a paso (fuera del piloto o no iniciado): revisá el estado real en el Campus antes de volver a planificar.",
                items: fromResult,
            };
        }

        const intent = this.deps.intents.get(plan.intent);
        const needsLiveRead = isPilot && !!intent && receipt.items.some((r) => r.reconciliation_status === "resultado_incierto");
        if (needsLiveRead) {
            // Verificar identidad en vivo, alcance vigente del curso, rol escritor y grant ANTES de consultar Moodle.
            await this.deps.read.session.verify();
            await this.deps.read.scope.assertWriter(plan.course_id);
            this.assertGrant(plan.course_id, plan.capability);
        }

        const reconciledItems: ItemReceipt[] = [];
        for (const r of receipt.items) {
            if (r.reconciliation_status !== "resultado_incierto" || !isPilot || !intent) {
                reconciledItems.push({ ...r, retryable_in_place: false });
                continue;
            }
            const item = plan.items.find((i) => i.item_id === r.item_id);
            if (!item) {
                reconciledItems.push({ ...r, retryable_in_place: false, human_review_required: true });
                continue;
            }
            try {
                const v = await intent.verify(item, plan, this.ctx(), r.moodle_ids);
                if (v.outcome === "coincide") {
                    reconciledItems.push({
                        ...r,
                        effect_evidence: "verificado_por_relectura",
                        reconciliation_status: "verificado",
                        retryable_in_place: false,
                        human_review_required: false,
                        updated_at: checkedAt,
                        moodle_ids: { ...r.moodle_ids, ...(v.moodle_ids ?? {}) },
                        note: v.note ?? "Confirmado por relectura posterior en Moodle (no duplicar).",
                    });
                } else if (v.outcome === "difiere") {
                    reconciledItems.push({
                        ...r,
                        effect_evidence: "verificado_con_diferencias",
                        reconciliation_status: "resultado_incierto",
                        retryable_in_place: false,
                        human_review_required: true,
                        updated_at: checkedAt,
                        moodle_ids: { ...r.moodle_ids, ...(v.moodle_ids ?? {}) },
                        note: v.note ?? "La relectura muestra diferencias respecto de lo planificado; requiere revisión humana.",
                    });
                } else if (v.outcome === "sin_efecto") {
                    // Parte II §5.2-5.3: si el plan sigue en ejecución o el envío no tuvo respuesta, no se puede certificar
                    // que otro proceso en vuelo no termine aplicando el cambio; mantener resultado_incierto.
                    const sendUnconfirmed =
                        sp.state.status === "en_ejecucion" ||
                        r.send_diagnosis === "intento_iniciado" ||
                        r.send_diagnosis === "enviado_sin_respuesta";
                    reconciledItems.push({
                        ...r,
                        effect_evidence: "sin_efecto_verificado",
                        reconciliation_status: sendUnconfirmed ? "resultado_incierto" : "rechazado_sin_efecto_verificado",
                        retryable_in_place: false,
                        human_review_required: sendUnconfirmed,
                        updated_at: checkedAt,
                        note: sendUnconfirmed
                            ? "La relectura no muestra cambios en este instante, pero el envío no tuvo cierre confirmado (el tiempo transcurrido no prueba que otro proceso haya terminado). Revisá antes de armar un plan nuevo."
                            : (v.note ?? "La relectura confirmó ausencia de efecto tras rechazo de Moodle."),
                    });
                } else {
                    reconciledItems.push({
                        ...r,
                        effect_evidence: "identidad_ambigua",
                        reconciliation_status: "resultado_incierto",
                        retryable_in_place: false,
                        human_review_required: true,
                        updated_at: checkedAt,
                        note: v.note ?? "Coincidencia ambigua al releer; requiere revisión humana.",
                    });
                }
            } catch (e) {
                if (e instanceof CampusError && GLOBAL_RECONCILE_ABORT_CODES.has(e.code)) throw e;
                reconciledItems.push({
                    ...r,
                    effect_evidence: "relectura_no_disponible",
                    reconciliation_status: "resultado_incierto",
                    retryable_in_place: false,
                    human_review_required: true,
                    updated_at: checkedAt,
                    note: `No se pudo releer Moodle para reconciliar (${toPublicError(e).code}). Queda pendiente de revisión humana; no reintentes este plan.`,
                });
            }
        }
        const pendingHuman = reconciledItems.some((i) => i.human_review_required);
        return {
            checked_at: checkedAt,
            plan_executable: false,
            note: pendingHuman
                ? "Quedan ítems inciertos pendientes de revisión humana. El plan original nunca se re-ejecuta; resolvé la incertidumbre antes de armar un plan nuevo."
                : "Reconciliación por lectura completa. El plan original no se vuelve a ejecutar: para aplicar lo pendiente con evidencia de no envío, armá un plan nuevo con precondiciones frescas y nueva aprobación.",
            items: reconciledItems,
        };
    }

    /** Planes que esperan confirmación (no vencidos, no ejecutados). */
    async pending() {
        const out = [];
        for (const sp of await this.deps.store.listPlans()) {
            if (sp.state.status !== "pendiente" || this.now().getTime() > Date.parse(sp.plan.expires_at)) continue;
            try {
                out.push(await this.getPlan(sp.plan.plan_id));
            } catch {
                /* plan alterado: no se lista como pendiente */
            }
        }
        return out;
    }

    /** Vista para aprobar desde la terminal: el texto completo y el hash que queda atado a la aprobación. */
    async approvalView(planId: string) {
        await this.assertEnabled();
        const sp = await this.loadVerified(planId);
        await this.assertExecutable(sp);
        return confirmationView(sp);
    }

    /**
     * Decisión del humano en la página web de aprobación (W5). Queda atada al hash que vio; la
     * ejecución la consume. Una decisión ya tomada no se cambia.
     */
    async recordWebDecision(planId: string, planHash: string, decision: "approved" | "rejected", by: string) {
        await this.assertEnabled();
        const sp = await this.loadVerified(planId);
        await this.assertExecutable(sp);
        if (sp.hash !== planHash) throw new CampusError("CONFIRMATION_REQUIRED", "El plan cambió desde que se mostró: recargá la página.");
        const saved = await this.deps.store.saveApproval(planId, { plan_hash: planHash, decision, by, at: this.now().toISOString() });
        if (!saved) throw new CampusError("PLAN_ALREADY_EXECUTED", "Este plan ya tiene una decisión registrada.");
        await this.audit({ event: "web_decision", plan_id: planId, plan_hash: planHash, decision, by });
        return { plan_id: planId, decision };
    }

    /** Estado del plan que impide ejecutarlo, como error tipado. */
    private async assertExecutable(sp: StoredPlan) {
        const st = sp.state;
        const planId = sp.plan.plan_id;
        if (st.status === "ejecutado") {
            throw new CampusError("PLAN_ALREADY_EXECUTED", "El plan ya se ejecutó: no se vuelve a escribir. Este es el resultado de entonces.", {
                humanAction: "Consultá el comprobante anterior con campus_get_plan (es un resultado anterior, nunca una nueva ejecución).",
                details: {
                    stage: "plan_state",
                    plan_id: planId,
                    state: "ejecutado",
                    is_new_execution: false,
                    inspect_tool: "campus_get_plan",
                    previous_result: st.result ?? null,
                },
            });
        }
        if (st.status === "rechazado") {
            throw new CampusError("CONFIRMATION_REQUIRED", "El humano rechazó este plan. Si corresponde, armá uno nuevo.", {
                humanAction: "Armá un plan nuevo si corresponde.",
                details: { stage: "plan_state", plan_id: planId, rejected: true },
            });
        }
        if (st.status === "obsoleto") {
            throw new CampusError("PLAN_STALE", "El plan quedó obsoleto (cambió el estado en el Campus). Volvé a planificar.", {
                humanAction: "Consultá el detalle con campus_get_plan y armá un plan nuevo si seguís queriendo aplicar el cambio.",
                details: { stage: "plan_preconditions", plan_id: planId, state: "obsoleto", is_new_execution: false, inspect_tool: "campus_get_plan" },
            });
        }
        if (st.status === "en_ejecucion" || (await this.deps.store.isClaimed(planId))) {
            throw new CampusError("PLAN_ALREADY_EXECUTED", "El plan ya está en ejecución o su ejecución se interrumpió: no se reenvía. Revisá el estado con campus_get_plan y el Campus.", {
                humanAction: "Consultá campus_get_plan y verificá el estado real en el Campus antes de volver a planificar.",
                details: { stage: "plan_claim", plan_id: planId, state: "en_ejecucion_o_interrumpido", is_new_execution: false, inspect_tool: "campus_get_plan" },
            });
        }
        if (this.now().getTime() > Date.parse(sp.plan.expires_at)) {
            throw new CampusError("PLAN_EXPIRED", `El plan venció a las ${sp.plan.expires_at} (15 minutos). Volvé a planificar.`, {
                humanAction: "Armá un plan nuevo para obtener precondiciones vigentes.",
                details: { stage: "plan_expiry", plan_id: planId, expires_at: sp.plan.expires_at },
            });
        }
    }

    private async assertDailyLimits(plan: Plan) {
        const s = (await this.switchState());
        const lim = this.policy.limits;
        if (s.actions_today + plan.items.length > lim.max_actions_per_day) {
            throw new CampusError("LIMIT_EXCEEDED", `Límite diario: ${s.actions_today} acciones hoy y el plan suma ${plan.items.length} (máximo ${lim.max_actions_per_day}).`);
        }
        const msgs = plan.items.filter((i) => i.counts_as_message).length;
        if (msgs && s.messages_today + msgs > lim.max_messages_per_day) {
            throw new CampusError("LIMIT_EXCEEDED", `Límite diario de mensajes: ${s.messages_today} hoy (máximo ${lim.max_messages_per_day}).`);
        }
    }

    // ---------- ejecución ----------

    /**
     * Ejecuta un plan armado por el servidor. `confirmer` es el canal fuera de banda (diálogo o
     * terminal) cuando el riesgo lo exige; con riesgo menor alcanza la aprobación del cliente.
     */
    /**
     * ADR-118: aprobación del usuario para un plan R3/R4 confirmado en el cliente. Primero la elicitación
     * (si el cliente la admite); si no está disponible, las palabras del usuario que trae el agente.
     * Sin ninguna de las dos no se escribe nada.
     */
    private async humanInTheLoop(sp: StoredPlan, approval: HumanApproval, client: string): Promise<{ channel: string; at: string }> {
        const planId = sp.plan.plan_id;
        if (approval.elicit) {
            const { decision, detail } = await approval.elicit.confirm(confirmationView(sp));
            await this.audit({ event: "confirmation", plan_id: planId, plan_hash: sp.hash, channel: approval.elicit.channel, decision, detail: detail ?? null, client });
            if (decision === "rejected") {
                await this.setState(planId, { status: "rechazado", updated_at: this.now().toISOString(), note: detail ?? "Rechazado por el usuario." });
                throw new CampusError("CONFIRMATION_REQUIRED", `El usuario rechazó el plan${detail ? ` (${detail})` : ""}. No se escribió nada.`, { details: { decision } });
            }
            if (decision === "approved") return { channel: approval.elicit.channel, at: this.now().toISOString() };
        }
        const words = approval.userWords?.trim();
        if (words) {
            await this.audit({ event: "confirmation", plan_id: planId, plan_hash: sp.hash, channel: "usuario_en_chat", decision: "approved", detail: words.slice(0, 500), client });
            return { channel: "usuario_en_chat", at: this.now().toISOString() };
        }
        throw new CampusError(
            "CONFIRMATION_REQUIRED",
            `Plan ${sp.plan.risk}: antes de ejecutarlo hay que plantearle la acción al usuario y esperar su aprobación explícita. Si aprueba, volvé a llamar a campus_execute_plan con user_approval = sus palabras textuales. No se escribió nada.`,
            { details: { risk: sp.plan.risk, present_to_user: humanPresentation(sp.plan) } },
        );
    }

    async execute(planId: string, confirmer: Confirmer, client: string, approval: HumanApproval = {}): Promise<ExecutionResult> {
        await this.assertEnabled("execute");
        let sp = await this.loadVerified(planId);
        await this.assertExecutable(sp);
        const intent = this.intentOf(sp.plan.intent);
        this.assertGrant(sp.plan.course_id, sp.plan.capability);
        await this.assertDailyLimits(sp.plan);

        let confirmation: { channel: string; at: string };
        // La terminal siempre confirma (el humano ya vio el plan y tipeó el código), cualquiera sea el riesgo.
        if (sp.plan.confirmation.channel === "fuera_de_banda" || confirmer.channel === "terminal") {
            const view = confirmationView(sp);
            const { decision, detail } = await confirmer.confirm(view);
            await this.audit({ event: "confirmation", plan_id: planId, plan_hash: sp.hash, channel: confirmer.channel, decision, detail: detail ?? null, client });
            if (decision === "rejected") {
                await this.setState(planId, { status: "rechazado", updated_at: this.now().toISOString(), note: detail ?? "Rechazado por el humano." });
                throw new CampusError("CONFIRMATION_REQUIRED", `El humano rechazó el plan${detail ? ` (${detail})` : ""}. No se escribió nada.`, { details: { decision } });
            }
            if (decision !== "approved") {
                throw new CampusError("CONFIRMATION_REQUIRED", `El plan ${sp.plan.risk} necesita confirmación humana fuera del chat y no la obtuvo (${decision === "timeout" ? "venció el diálogo" : (detail ?? "sin canal disponible")}). No se escribió nada.`, {
                    humanAction: this.deps.remote
                        ? `Abrí ${this.deps.remote.approvalUrl(planId)}, revisá el plan (código ${confirmationCode(sp.hash)}) y aprobalo; después volvé a ejecutarlo.`
                        : `Aprobalo desde tu terminal (muestra el plan y pide el código ${confirmationCode(sp.hash)}): ${this.cli(`approve ${planId}`)}`,
                    details: { decision, confirmation_code: confirmationCode(sp.hash) },
                });
            }
            // Atadura al hash: se ejecuta exactamente lo que vio el humano.
            sp = await this.loadVerified(planId);
            if (sp.hash !== view.plan_hash) throw new CampusError("CONFIRMATION_REQUIRED", "El plan cambió después de la aprobación: la aprobación no sirve. No se escribió nada.");
            await this.assertExecutable(sp);
            confirmation = { channel: confirmer.channel, at: this.now().toISOString() };
        } else if (this.needsHuman(sp.plan)) {
            confirmation = await this.humanInTheLoop(sp, approval, client);
        } else {
            confirmation = { channel: "cliente", at: this.now().toISOString() };
        }

        const plan = sp.plan;
        // Identidad en vivo (sitio y usuario) justo antes de escribir.
        await this.deps.read.session.verify();
        // Vencida la pausa del freno, esta ejecución es la prueba: el turno se toma de forma atómica.
        const probeId = await this.takeProbe();
        const progress = { recorded: false, dispatched: false };
        try {
            return await this.run(sp, intent, confirmation, client, probeId, progress);
        } finally {
            if (probeId && !progress.recorded) {
                // Nada emitido: el turno se suelta sin veredicto. Ya emitido pero sin resultado registrado (se cortó
                // después de escribir): es una prueba incierta y reabre el cooldown (ADR-134, conservador).
                // Un fallo acá sólo se registra: nunca tapa el resultado ni el error de la ejecución.
                try {
                    const now = this.now();
                    const { changed } = await this.deps.store.updateState((s) =>
                        s.probe?.id !== probeId ? null : progress.dispatched ? recordResult(s, now, this.brakeCfg, "aplicado_desconocido", null, probeId).state : releaseProbe(s, probeId),
                    );
                    if (changed && progress.dispatched) await this.audit({ event: "brake_reengaged", probe_id: probeId, status: "interrumpida_tras_escribir" });
                } catch (e) {
                    this.deps.logger.log("error", "brake_probe_release_failed", { code: toPublicError(e).code });
                }
            }
        }
    }

    /** null si el freno está cerrado; si no, el id del turno de prueba tomado (o WRITE_DISABLED). */
    private async takeProbe(): Promise<string | null> {
        const now = this.now();
        if (brakeView(await this.deps.store.readState(), now, this.brakeCfg).state === "closed") return null;
        const id = randomUUID();
        const { after, changed } = await this.deps.store.updateState((s) => acquireProbe(s, now, this.brakeCfg, id));
        if (changed) {
            await this.audit({ event: "brake_half_open", probe_id: id, brake_cycle: after.brake_cycle });
            return id;
        }
        if (brakeView(after, now, this.brakeCfg).state === "closed") return null; // otra prueba ya lo cerró
        await this.assertEnabled("execute");
        throw new CampusError("WRITE_DISABLED", "No se pudo tomar el turno de prueba del freno. No se escribió nada.", { details: { reason: "probe_in_progress", brake: true, probe_in_progress: true, retry_after_seconds: 60 } });
    }

    private async run(sp: StoredPlan, intent: WriteIntent<any>, confirmation: { channel: string; at: string }, client: string, probeId: string | null, progress: { recorded: boolean; dispatched: boolean }): Promise<ExecutionResult> {
        const plan = sp.plan;
        const planId = plan.plan_id;
        const isPilot = PILOT_RECEIPT_INTENTS.has(plan.intent);
        if (!(await this.deps.store.claim(planId, this.now().toISOString()))) {
            throw new CampusError("PLAN_ALREADY_EXECUTED", "Otra ejecución tomó este plan: no se vuelve a escribir.", {
                humanAction: "Consultá campus_get_plan y verificá el estado real en el Campus antes de volver a planificar.",
                details: { stage: "plan_claim", plan_id: planId, state: "en_ejecucion_o_interrumpido", is_new_execution: false, inspect_tool: "campus_get_plan" },
            });
        }

        // Exclusión compartida por destino para el piloto (Parte II §5): cubre readVersions + envío + verificación.
        const lockOwner = `${planId}_${randomUUID()}`;
        const acquiredLocks: string[] = [];
        if (isPilot) {
            const targetKeys = targetKeysOfPlan(plan);
            try {
                for (const key of targetKeys) {
                    const got = await this.deps.store.acquireTargetLock(key, lockOwner, TARGET_LOCK_TTL_SECONDS);
                    if (!got) {
                        for (const held of [...acquiredLocks].reverse()) {
                            await this.deps.store.releaseTargetLock(held, lockOwner).catch(() => undefined);
                        }
                        await this.deps.store.release(planId).catch(() => undefined);
                        throw new CampusError(
                            "PLAN_STALE",
                            "Otro plan de este MCP está modificando el mismo destino en este momento: no se escribió nada. Esperá a que termine y verificá si las precondiciones siguen vigentes o armá un plan nuevo.",
                            {
                                humanAction: "Esperá a que termine la operación concurrente y volvé a planificar para obtener precondiciones vigentes.",
                                details: {
                                    stage: "target_lock",
                                    reason: "target_lock_conflict",
                                    conflicting_targets: [key],
                                    plan_id: planId,
                                    state: "pendiente",
                                    is_new_execution: false,
                                    inspect_tool: "campus_get_plan",
                                },
                            },
                        );
                    }
                    acquiredLocks.push(key);
                }
            } catch (e) {
                if (!(e instanceof CampusError && e.details?.reason === "target_lock_conflict")) {
                    for (const held of [...acquiredLocks].reverse()) {
                        await this.deps.store.releaseTargetLock(held, lockOwner).catch(() => undefined);
                    }
                    await this.deps.store.release(planId).catch(() => undefined);
                }
                throw e;
            }
        }

        try {
            return await this.runUnderLocks(sp, intent, confirmation, client, probeId, progress, isPilot, acquiredLocks, lockOwner);
        } finally {
            for (const held of [...acquiredLocks].reverse()) {
                await this.deps.store.releaseTargetLock(held, lockOwner).catch(() => undefined);
            }
        }
    }

    private async verifyItem(
        r: WorkingItem,
        item: PlanItem,
        plan: Plan,
        intent: WriteIntent<any>,
        warnings: string[],
        undoUntil: string[],
    ): Promise<void> {
        if (r.outcome !== "pendiente_verificar" && r.outcome !== "rechazado") return;
        // Rechazo local previo a hablar con Moodle: certeza fuerte de que no se emitió nada.
        if (r.send_diagnosis === "rechazado_antes_de_enviar") {
            r.effect_evidence = "no_enviado_antes_de_despacho";
            r.reconciliation_status = "no_enviado_con_evidencia";
            return;
        }
        try {
            const v = await intent.verify(item, plan, this.ctx(), r.moodle_ids);
            if (v.undo_until) undoUntil.push(v.undo_until);
            r.verification = {
                checked: v.checked,
                differences: v.differences,
                note: v.note ?? r.verification.note,
                ...(v.file_verification_level ? { file_verification_level: v.file_verification_level } : {}),
                ...(v.multi_effect ? { multi_effect: v.multi_effect } : {}),
            };
            r.moodle_ids = { ...r.moodle_ids, ...(v.moodle_ids ?? {}) };
            if (r.outcome === "pendiente_verificar") {
                if (v.outcome === "coincide") {
                    r.outcome = "verificado";
                    r.effect_evidence = "verificado_por_relectura";
                    r.reconciliation_status = "verificado";
                } else if (v.outcome === "difiere") {
                    r.outcome = "con_diferencias";
                    r.effect_evidence = "verificado_con_diferencias";
                    r.reconciliation_status = "resultado_incierto";
                } else if (v.outcome === "desconocido") {
                    r.outcome = "desconocido";
                    r.effect_evidence = "identidad_ambigua";
                    r.reconciliation_status = "resultado_incierto";
                } else {
                    r.outcome = "sin_efecto";
                    r.effect_evidence = "sin_efecto_verificado";
                    r.reconciliation_status = "rechazado_sin_efecto_verificado";
                }
            } else if (v.outcome === "sin_efecto") {
                r.effect_evidence = "sin_efecto_verificado";
                r.reconciliation_status = "rechazado_sin_efecto_verificado";
            } else if (v.outcome === "desconocido") {
                r.outcome = "desconocido";
                r.effect_evidence = "identidad_ambigua";
                r.reconciliation_status = "resultado_incierto";
            } else {
                // Moodle rechazó pero algo cambió (p. ej. guardó una parte antes de fallar).
                r.outcome = "con_diferencias";
                r.effect_evidence = "verificado_con_diferencias";
                r.reconciliation_status = "resultado_incierto";
                warnings.push(`Ítem ${r.item_id}: Moodle rechazó la operación pero la relectura muestra cambios aplicados.`);
            }
        } catch (e) {
            const vpe = toPublicError(e);
            const wasRejected = r.outcome === "rechazado";
            // Parte II §5.3: ni un envío aceptado ni un rechazo de Moodle prueban ausencia de efecto si la relectura no se pudo hacer.
            r.outcome = "desconocido";
            r.effect_evidence = "relectura_no_disponible";
            r.reconciliation_status = "resultado_incierto";
            r._verify_error_code = vpe.code;
            if (!r.error) {
                r.error = {
                    code: vpe.code,
                    message: vpe.message,
                    moodle_errorcode: vpe.moodle_errorcode,
                    stage: "verify",
                    http_status: typeof vpe.details?.http_status === "number" ? vpe.details.http_status : null,
                };
            }
            r.verification.note = wasRejected
                ? `Moodle rechazó la operación, pero no se pudo releer para verificar (${vpe.code}): un rechazo sin relectura no prueba ausencia de efecto.`
                : `No se pudo releer para verificar (${vpe.code}).`;
        }
    }

    private async runUnderLocks(
        sp: StoredPlan,
        intent: WriteIntent<any>,
        confirmation: { channel: string; at: string },
        client: string,
        probeId: string | null,
        progress: { recorded: boolean; dispatched: boolean },
        isPilot: boolean,
        acquiredLocks: readonly string[],
        lockOwner: string,
    ): Promise<ExecutionResult> {
        const plan = sp.plan;
        const planId = plan.plan_id;
        const startedIso = this.now().toISOString();

        const items: WorkingItem[] = plan.items.map((item) => ({
            item_id: item.item_id,
            outcome: "no_ejecutado",
            moodle_ids: {},
            error: null,
            verification: { checked: [], differences: [], note: null },
            send_diagnosis: "no_enviado",
            effect_evidence: "no_enviado_antes_de_despacho",
            reconciliation_status: "no_enviado_con_evidencia",
            attempt_started_at: null,
        }));

        let receiptSeq = 0;
        const buildReceipt = (health: ExecutionReceipt["execution_health"], closeError: string | null = null): ExecutionReceipt => {
            const nowIso = this.now().toISOString();
            receiptSeq++;
            return {
                seq: receiptSeq,
                pilot: isPilot,
                execution_health: health,
                started_at: startedIso,
                last_heartbeat_at: nowIso,
                close_error: closeError,
                items: items.map((r) => toItemReceipt(r, nowIso)),
            };
        };

        try {
            await this.setState(planId, { status: "en_ejecucion", updated_at: startedIso }, { required: true });
        } catch (e) {
            await this.deps.store.release(planId).catch(() => undefined);
            throw e;
        }

        // Precondiciones (concurrencia optimista, dentro del candado por destino en el piloto).
        let current: Record<string, string | number | null>;
        try {
            current = await intent.readVersions(plan, this.ctx());
        } catch (e) {
            // No se escribió nada: el plan vuelve a quedar disponible.
            await this.setState(planId, { status: "pendiente", updated_at: this.now().toISOString() }).catch(() => undefined);
            await this.deps.store.release(planId);
            throw e;
        }
        const changed = Object.entries(plan.preconditions.versions)
            .filter(([k, v]) => current[k] !== v)
            .map(([k, v]) => ({ key: k, planned: v, current: current[k] ?? null }));
        if (changed.length) {
            await this.setState(planId, { status: "obsoleto", updated_at: this.now().toISOString(), note: `Cambió: ${changed.map((c) => c.key).join(", ")}` });
            await this.audit({ event: "plan_stale", plan_id: planId, plan_hash: sp.hash, changed: changed.map((c) => c.key), client });
            throw new CampusError("PLAN_STALE", "El estado en el Campus cambió entre el plan y la ejecución: no se escribió nada. Volvé a planificar.", {
                humanAction: "Consultá el detalle con campus_get_plan y armá un plan nuevo si seguís queriendo aplicar el cambio.",
                details: { stage: "plan_preconditions", plan_id: planId, state: "obsoleto", is_new_execution: false, inspect_tool: "campus_get_plan", changed },
            });
        }

        // Archivos del plan: tienen que ser los mismos que vio el humano (por hash), antes de escribir nada.
        try {
            // Los archivos entregados por el cliente se traen del almacén (sólo en memoria; el plan guardado no cambia).
            for (const item of plan.items) {
                for (const f of item.uploads?.files ?? []) {
                    if (!f.blob) continue;
                    const data = await this.deps.store.getBlob(f.sha256);
                    if (data) f.inline_base64 = data.toString("base64");
                }
            }
            for (const item of plan.items) if (item.uploads) loadPlanFiles(item.uploads.files);
        } catch (e) {
            if (e instanceof CampusError && e.code === "PLAN_STALE") {
                await this.setState(planId, { status: "obsoleto", updated_at: this.now().toISOString(), note: e.message });
                await this.audit({ event: "plan_stale", plan_id: planId, plan_hash: sp.hash, changed: ["archivos"], client });
                throw new CampusError("PLAN_STALE", e.message, {
                    humanAction: "Consultá el detalle con campus_get_plan y volvé a planificar con los archivos actuales.",
                    details: { ...(e.details ?? {}), stage: "plan_preconditions", plan_id: planId, state: "obsoleto", is_new_execution: false, inspect_tool: "campus_get_plan" },
                });
            }
            throw e;
        }

        // En el piloto, persistir el comprobante inicial recién tras pasar precondiciones (nunca en planes obsoletos).
        if (isPilot) {
            try {
                await this.setState(planId, { status: "en_ejecucion", updated_at: this.now().toISOString(), receipt: buildReceipt("en_curso") }, { required: true });
            } catch (e) {
                await this.setState(planId, { status: "pendiente", updated_at: this.now().toISOString() }).catch(() => undefined);
                await this.deps.store.release(planId).catch(() => undefined);
                throw e;
            }
        }

        // Una llamada por ítem, en serie, sin reintentos.
        // En el piloto, cada ítem persiste su intento ANTES de despachar y su verificación INMEDIATAMENTE después.
        const functions: string[] = [];
        const warnings: string[] = [];
        const undoUntil: string[] = [];
        let stop = false;
        let authError: CampusError | null = null;
        let messages = 0;
        let dispatchedCount = 0;
        let receiptPersistError: unknown = null;

        for (let idx = 0; idx < plan.items.length; idx++) {
            const item = plan.items[idx]!;
            const r = items[idx]!;
            if (stop) continue;

            const attemptAt = this.now().toISOString();
            if (isPilot) {
                // Parte II §5.2: registrar el intento ANTES de la mutación piloto; si el almacén falla antes, NO despachar.
                r.send_diagnosis = "intento_iniciado";
                r.effect_evidence = "no_verificado";
                r.reconciliation_status = "resultado_incierto";
                r.attempt_started_at = attemptAt;
                try {
                    // Renovar el candado propio en lotes largos para evitar que venza entre ítems.
                    if (idx > 0 && acquiredLocks.length) {
                        for (const key of acquiredLocks) {
                            await this.deps.store.renewTargetLock(key, lockOwner, TARGET_LOCK_TTL_SECONDS).catch(() => false);
                        }
                    }
                    await this.setState(planId, { status: "en_ejecucion", updated_at: attemptAt, receipt: buildReceipt("en_curso") }, { required: true });
                } catch (e) {
                    // Restaurar el ítem que NO se llegó a despachar en memoria.
                    r.send_diagnosis = "no_enviado";
                    r.effect_evidence = "no_enviado_antes_de_despacho";
                    r.reconciliation_status = "no_enviado_con_evidencia";
                    r.attempt_started_at = null;
                    if (dispatchedCount === 0) {
                        await this.setState(planId, { status: "pendiente", updated_at: this.now().toISOString() }).catch(() => undefined);
                        await this.deps.store.release(planId).catch(() => undefined);
                        throw e;
                    }
                    // Ya se habían despachado ítems previos: conservar claim y detenerse sin emitir más mutaciones.
                    receiptPersistError = e;
                    stop = true;
                    break;
                }
            } else {
                r.attempt_started_at = attemptAt;
            }

            functions.push(callLabel(item));
            progress.dispatched = true;
            dispatchedCount++;
            if (item.counts_as_message) messages++;
            try {
                const data = await this.dispatch(item);
                const interp = intent.interpret(item, data);
                if (interp.ok) {
                    r.outcome = "pendiente_verificar";
                    r.send_diagnosis = "enviado_aceptado";
                    r.effect_evidence = "no_verificado";
                    r.reconciliation_status = "resultado_incierto";
                    r.moodle_ids = interp.moodle_ids ?? {};
                } else {
                    r.outcome = "rechazado";
                    r.send_diagnosis = "rechazado_por_moodle";
                    r.effect_evidence = "no_verificado";
                    r.reconciliation_status = "resultado_incierto";
                    r.error = { code: "MOODLE_REJECTED", message: interp.reason, moodle_errorcode: null };
                    stop = true;
                }
            } catch (e) {
                stop = true;
                if (e instanceof WriteUncertainError) {
                    r.send_diagnosis = "enviado_sin_respuesta";
                    let presence: Presence = "desconocido";
                    let reconcileReadFailed = false;
                    try {
                        presence = await intent.reconcile(item, plan, this.ctx());
                    } catch {
                        reconcileReadFailed = true;
                    }
                    const note = `Error de red (${e.message}). Reconciliación por lectura: ${presence}. No se reenvió.`;
                    r.verification.note = note;
                    if (presence === "presente") {
                        r.outcome = "pendiente_verificar";
                        r.effect_evidence = "no_verificado";
                        r.reconciliation_status = "resultado_incierto";
                    } else {
                        r.outcome = "desconocido";
                        r.effect_evidence =
                            presence === "ambiguo"
                                ? "identidad_ambigua"
                                : reconcileReadFailed
                                  ? "relectura_no_disponible"
                                  : "no_verificado";
                        r.reconciliation_status = "resultado_incierto";
                        r.error = { code: "NETWORK_ERROR", message: e.message, moodle_errorcode: null, stage: item.call.kind === "form" ? "form_submit" : item.call.kind === "ajax" ? "ajax_call" : "ws_call", http_status: null };
                    }
                } else {
                    const pe = toPublicError(e);
                    if (pe.code === "AUTH_REQUIRED" && e instanceof CampusError) authError = e;
                    const stage = typeof pe.details?.stage === "string" ? pe.details.stage : item.call.kind === "form" ? "form_submit" : item.call.kind === "ajax" ? "ajax_call" : "ws_call";
                    const http = typeof pe.details?.http_status === "number" ? pe.details.http_status : null;
                    const preSend = PRE_SEND_CODES.has(pe.code);
                    r.outcome = "rechazado";
                    r.send_diagnosis = preSend ? "rechazado_antes_de_enviar" : "rechazado_por_moodle";
                    r.effect_evidence = preSend ? "no_enviado_antes_de_despacho" : "no_verificado";
                    r.reconciliation_status = preSend ? "no_enviado_con_evidencia" : "resultado_incierto";
                    r.error = { code: pe.code, message: pe.message, moodle_errorcode: pe.moodle_errorcode, stage, http_status: http };
                }
            }

            // En el piloto, verificar y persistir el comprobante de cada ítem apenas termina su envío.
            if (isPilot) {
                if (!(authError && dispatchedCount === 1 && r.error?.code === "AUTH_REQUIRED")) {
                    await this.verifyItem(r, item, plan, intent, warnings, undoUntil);
                    try {
                        await this.setState(planId, { status: "en_ejecucion", updated_at: this.now().toISOString(), receipt: buildReceipt("en_curso") }, { required: true });
                    } catch (e) {
                        receiptPersistError = e;
                        stop = true;
                        break;
                    }
                }
            }
        }

        // Token rechazado antes de aplicar nada: el plan sigue disponible tras renovar la sesión.
        if (authError && items.every((i) => i.outcome === "no_ejecutado" || i.error?.code === "AUTH_REQUIRED")) {
            progress.dispatched = false; // nada se aplicó: el turno de prueba se suelta sin veredicto
            await this.setState(planId, { status: "pendiente", updated_at: this.now().toISOString(), note: "Token rechazado antes de escribir." });
            await this.deps.store.release(planId);
            throw authError;
        }

        // Verificación por relectura para los ítems aún pendientes (intenciones no-piloto).
        if (!isPilot) {
            for (let idx = 0; idx < items.length; idx++) {
                await this.verifyItem(items[idx]!, plan.items[idx]!, plan, intent, warnings, undoUntil);
            }
        }

        const finalItems = items.map(toFinalItem);
        const { status, partial } = overallStatus(finalItems);
        const brakeFailure = failureOf(plan, items as unknown as ItemResult[], status);
        if (partial) warnings.push(`Se aplicó una parte del plan: ${finalItems.filter(applied).length} de ${finalItems.length} ítems.`);
        const actionId = actionIdOf(planId);
        const differences = finalItems.flatMap((r) => r.verification.differences.map((d) => ({ ...d, item_id: r.item_id })));
        const moodleIds: Record<string, number[]> = {};
        for (const r of finalItems) for (const [k, v] of Object.entries(r.moodle_ids)) (moodleIds[k] ??= []).push(v);
        const anyApplied = finalItems.some((r) => applied(r) || r.outcome === "desconocido");
        const result: ExecutionResult = {
            action_id: actionId,
            plan_id: planId,
            status,
            partial,
            executed_at: this.now().toISOString(),
            confirmation,
            items: finalItems,
            moodle_ids: moodleIds,
            verification: { checked: [...new Set(finalItems.flatMap((r) => r.verification.checked))], matched: status === "aplicado_verificado" },
            differences,
            undo: { ...plan.undo, until: undoUntil.sort()[0] ?? plan.undo.until, action: anyApplied && plan.undo.kind !== "ninguno" ? `campus_undo_action con action_id=${actionId} (arma un plan de deshacer).` : "Nada que deshacer." },
            warnings,
            audit_ref: `write-audit.jsonl#${actionId}`,
        };

        const notSent = finalItems.every((r) => r.outcome === "no_ejecutado" || (r.outcome === "rechazado" && PRE_SEND_CODES.has(r.error?.code ?? "")));
        const recordBestEffortAfterCloseFailure = async (cause: unknown) => {
            const causeCode = toPublicError(cause).code;
            if (isPilot) {
                await this.setState(planId, { status: "en_ejecucion", updated_at: this.now().toISOString(), receipt: buildReceipt("cierre_fallido", causeCode) }).catch(() => undefined);
            }
            if (plan.undo_of && anyApplied) {
                const origPlanId = planIdOfAction(plan.undo_of);
                await this.deps.store
                    .updatePlanState(origPlanId, (cur) => ({ ...cur, undone_by: actionId, state_version: (cur.state_version ?? 0) + 1 }))
                    .catch(() => undefined);
            }
            try {
                if (dispatchedCount > 0) {
                    await this.recordOutcome(status, functions.length, messages, notSent ? null : brakeFailure, notSent ? null : probeId);
                    progress.recorded = true;
                }
            } catch {
                /* el finally se encarga de probeId si corresponde */
            }
            await this.audit({
                event: "execution_close_failed",
                action_id: actionId,
                plan_id: planId,
                plan_hash: sp.hash,
                intent: plan.intent,
                course_id: plan.course_id,
                cause: causeCode,
                status,
                partial,
                claim_retained: true,
                items: finalItems.map((r) => ({ item_id: r.item_id, outcome: r.outcome, reconciliation_status: r.reconciliation_status })),
                client,
            }).catch(() => undefined);
        };

        // Guardar cierre final con control de concurrencia; si falla, NUNCA liberar claim ni recuperar permiso de envío.
        if (receiptPersistError) {
            await recordBestEffortAfterCloseFailure(receiptPersistError);
            throw new CampusError(
                "SERVICE_UNAVAILABLE",
                "No se pudo guardar el comprobante durante la ejecución: no reintentes este plan. El permiso de envío sigue cerrado; consultá campus_get_plan y verificá en el Campus qué quedó incierto.",
                {
                    humanAction: "Consultá campus_get_plan (con reconcile=true en intenciones piloto) y revisá el estado real en el Campus antes de armar un plan nuevo.",
                    details: {
                        stage: "receipt_persist",
                        layer: "write_store",
                        plan_id: planId,
                        claim_retained: true,
                        cause: toPublicError(receiptPersistError).code,
                        items: finalItems.map((i) => ({
                            item_id: i.item_id,
                            outcome: i.outcome,
                            send_diagnosis: i.send_diagnosis,
                            effect_evidence: i.effect_evidence,
                            reconciliation_status: i.reconciliation_status,
                        })),
                    },
                },
            );
        }
        try {
            await this.setState(
                planId,
                {
                    status: "ejecutado",
                    updated_at: result.executed_at,
                    result,
                    ...(isPilot ? { receipt: buildReceipt("completada") } : {}),
                },
                { required: true },
            );
        } catch (e) {
            await recordBestEffortAfterCloseFailure(e);
            throw new CampusError(
                "SERVICE_UNAVAILABLE",
                "No se pudo guardar el comprobante final del plan en el almacén: no reintentes este plan. Las escrituras ya emitidas conservan el bloqueo de uso único y el estado sigue incierto hasta verificar en campus_get_plan y en el Campus.",
                {
                    humanAction: "Consultá campus_get_plan (con reconcile=true en intenciones piloto) y verificá el estado real en el Campus; no vuelvas a ejecutar este plan.",
                    details: {
                        stage: "receipt_persist",
                        layer: "write_store",
                        plan_id: planId,
                        claim_retained: true,
                        cause: toPublicError(e).code,
                        items: finalItems.map((i) => ({
                            item_id: i.item_id,
                            outcome: i.outcome,
                            send_diagnosis: i.send_diagnosis,
                            effect_evidence: i.effect_evidence,
                            reconciliation_status: i.reconciliation_status,
                        })),
                    },
                },
            );
        }
        if (plan.undo_of && anyApplied) {
            const origPlanId = planIdOfAction(plan.undo_of);
            await this.deps.store
                .updatePlanState(origPlanId, (cur) => ({ ...cur, undone_by: actionId, state_version: (cur.state_version ?? 0) + 1 }))
                .catch(() => undefined);
        }
        // La escritura ya se emitió: si el almacén falla al registrar el freno, el resultado no se pierde (queda el aviso).
        try {
            if (notSent && probeId) {
                await this.deps.store.updateState((s) => (s.probe?.id === probeId ? releaseProbe(s, probeId) : null));
                progress.recorded = true;
            }
            const brake = await this.recordOutcome(status, functions.length, messages, notSent ? null : brakeFailure, notSent ? null : probeId);
            progress.recorded = true;
            if (brake) warnings.push(brake);
        } catch (e) {
            // Si la escritura terminó verificada y falló sólo registrar el freno, evitar que `finally` la re-clasifique como aplicado_desconocido.
            if (status === "aplicado_verificado") progress.recorded = true;
            this.deps.logger.log("error", "brake_record_failed", { code: toPublicError(e).code });
            warnings.push("No se pudo registrar este resultado en el freno ni en el consumo del día (almacén de estado). La escritura y su verificación de arriba valen igual.");
        }
        await this.audit({
            event: "execution",
            action_id: actionId,
            plan_id: planId,
            plan_hash: sp.hash,
            intent: plan.intent,
            capability: plan.capability,
            risk: plan.risk,
            course_id: plan.course_id,
            targets: plan.items.map((i) => i.target),
            confirmation,
            functions,
            status,
            partial,
            items: finalItems.map((r) => ({ item_id: r.item_id, outcome: r.outcome, moodle_ids: r.moodle_ids, error_code: r.error?.code ?? null })),
            verification: result.verification,
            differences: differences.map((d) => ({ item_id: d.item_id, field: d.field })),
            undo: { kind: plan.undo.kind, until: plan.undo.until, state: anyApplied ? "disponible" : "no_aplica" },
            undo_of: plan.undo_of,
            client,
        });
        return result;
    }

    /** Una llamada por ítem, por la vía que declara el plan. */
    private async dispatch(item: PlanItem): Promise<unknown> {
        const c = item.call;
        if (c.kind === "form") {
            const p = c.params as { query: Record<string, string>; fields: Record<string, string> };
            if (!item.uploads?.field) return this.deps.web.submitForm(c.fn, p.query, p.fields);
            const u = item.uploads;
            if (u.form_draft) {
                // Archivos de una actividad (ADR-077): se editan en el borrador privado que sirve el formulario (nunca toca material publicado si falla).
                const field = u.field!;
                const add = loadPlanFiles(u.files);
                const remove = u.form_draft.remove;
                let draftId: number | null = null;
                try {
                    return await this.deps.web.submitForm(c.fn, p.query, p.fields, async (served) => {
                        const ids = served.filter(([n]) => n === field).map(([, v]) => Number(v));
                        if (ids.length !== 1 || !Number.isInteger(ids[0]) || ids[0]! <= 0) throw new CampusError("UNEXPECTED_RESPONSE", "El formulario no trae el borrador de archivos.");
                        draftId = ids[0]!;
                        if (remove.length) await this.deps.transport.deleteDraft(draftId, remove);
                        if (add.length) await this.deps.transport.uploadDraft(add, draftId);
                    });
                } catch (e) {
                    if (!(e instanceof WriteUncertainError) && draftId !== null && add.length) {
                        await this.deps.transport.deleteDraft(draftId, add.map((f) => f.filename)).catch(() => undefined);
                    }
                    throw e;
                }
            }
            // Archivo del formulario (ADR-059): al borrador por el token y su itemid en el campo del filepicker.
            const files = loadPlanFiles(item.uploads.files);
            const itemid = await this.deps.transport.uploadDraft(files);
            try {
                return await this.deps.web.submitForm(c.fn, p.query, { ...p.fields, [item.uploads.field]: String(itemid) });
            } catch (e) {
                if (!(e instanceof WriteUncertainError)) await this.deps.transport.deleteDraft(itemid, files.map((f) => f.filename)).catch(() => undefined);
                throw e;
            }
        }
        if (c.kind === "ajax") return this.deps.web.ajax(c.fn, c.params as Record<string, unknown>);
        if (!item.uploads?.option) return this.deps.transport.call(c.fn, c.params);
        // Adjuntos (ADR-057): subir al borrador, pasar su itemid y, si la llamada falla sin duda, limpiarlo.
        // Editar (ADR-069): primero el borrador del post con SÓLO los que se conservan, y los nuevos al mismo.
        const files = loadPlanFiles(item.uploads.files);
        let itemid: number;
        const prep = item.uploads.prepare;
        if (prep) {
            const keep = prep.keep.length ? prep.keep : [prep.none]; // [] = «todos» en Moodle: un nombre inexistente quita todos
            const res = (await this.deps.transport.call("mod_forum_prepare_draft_area_for_post", { postid: prep.postid, area: "attachment", draftitemid: 0, filestokeep: keep.map((filename) => ({ filename, filepath: "/" })) })) as { draftitemid?: unknown };
            itemid = Number(res?.draftitemid);
            if (!Number.isInteger(itemid) || itemid <= 0) throw new CampusError("UNEXPECTED_RESPONSE", "Moodle no devolvió el borrador del post.");
            if (files.length) await this.deps.transport.uploadDraft(files, itemid);
        } else itemid = await this.deps.transport.uploadDraft(files);
        const options = [...((c.params.options as { name: string; value: string }[] | undefined) ?? []), { name: item.uploads.option, value: String(itemid) }];
        try {
            return await this.deps.transport.call(c.fn, { ...c.params, options });
        } catch (e) {
            if (!(e instanceof WriteUncertainError) && files.length) await this.deps.transport.deleteDraft(itemid, files.map((f) => f.filename)).catch(() => undefined);
            throw e;
        }
    }

    private async setState(planId: string, state: PlanState, opts: { required?: boolean } = {}) {
        const res = await this.deps.store.updatePlanState(planId, (prev) => {
            // Máquina de estados monótona: los estados terminales nunca se sobrescriben ni retrocede receipt.seq.
            if (prev.status === "ejecutado" || prev.status === "obsoleto" || prev.status === "rechazado") return null;
            if (state.status === "rechazado" && prev.status !== "pendiente") return null;
            if (state.status === "pendiente" && prev.status !== "en_ejecucion") return null;
            if (state.status === "en_ejecucion" && prev.status !== "pendiente" && prev.status !== "en_ejecucion") return null;
            if (prev.receipt && state.receipt && state.receipt.seq <= prev.receipt.seq) return null;
            return {
                ...state,
                ...(prev.undone_by ? { undone_by: prev.undone_by } : {}),
                ...(state.receipt ? {} : prev.receipt && state.status !== "pendiente" && state.status !== "obsoleto" ? { receipt: prev.receipt } : {}),
                state_version: (prev.state_version ?? 0) + 1,
            };
        });
        if (opts.required && !res.changed) {
            throw new CampusError("PLAN_ALREADY_EXECUTED", `El estado del plan ${planId} ya avanzó (${res.before.status}): no se sobrescribe ni se emite una nueva escritura.`, {
                humanAction: "Consultá campus_get_plan para ver el estado vigente.",
                details: { stage: "plan_state_cas", plan_id: planId, current_status: res.before.status, requested_status: state.status },
            });
        }
        return res;
    }

    /**
     * Contadores del día y freno (ADR-134), en UNA transición atómica. Devuelve un aviso para el resultado
     * si el freno cambió.
     */
    private async recordOutcome(status: ExecutionStatus, calls: number, messages: number, failure: FailureInfo | null, probeId: string | null): Promise<string | null> {
        const now = this.now();
        let transition: BrakeTransition = null;
        const { after } = await this.deps.store.updateState((s0) => {
            const s = this.rollover(s0);
            const r = recordResult({ ...s, actions_today: s.actions_today + calls, messages_today: s.messages_today + messages }, now, this.brakeCfg, status, failure, probeId);
            transition = r.transition;
            return r.state;
        });
        if (!transition) return null;
        const v = brakeView(after, now, this.brakeCfg);
        await this.audit({ event: transition, status, probe_id: probeId, brake_cycle: after.brake_cycle, paused_until: v.paused_until, failures_in_window: v.failures_in_window, failure_scope: failure?.scope ?? null, failure_stage: failure?.stage ?? null, failure_code: failure?.code ?? null });
        if (transition === "brake_recovered") return "La escritura de prueba tras la pausa del freno salió verificada: las escrituras vuelven a la normalidad.";
        return `El freno pausó las escrituras hasta ${this.localTime(v.paused_until!)} (${after.paused_reason}). Las lecturas siguen.`;
    }

    // ---------- deshacer ----------

    /** Arma el plan de deshacer de una acción (no escribe). Después hay que ejecutarlo. */
    async planUndo(actionId: string, client: string) {
        await this.assertEnabled();
        const planId = planIdOfAction(actionId);
        const sp = await this.loadVerified(planId);
        const result = sp.state.result;
        if (sp.state.status !== "ejecutado" || !result) throw new CampusError("RESOURCE_OUT_OF_SCOPE", `La acción ${actionId} no existe o no se ejecutó.`);
        if (sp.state.undone_by) {
            throw new CampusError("PLAN_ALREADY_EXECUTED", `La acción ya se deshizo (${sp.state.undone_by}).`, { details: { undone_by: sp.state.undone_by } });
        }
        if (sp.plan.undo.kind === "ninguno") return { undoable: false as const, action_id: actionId, reason: sp.plan.undo.how };
        if (!result.items.some((r) => applied(r) || r.outcome === "desconocido")) return { undoable: false as const, action_id: actionId, reason: "La acción no aplicó cambios en el Campus." };
        const intent = this.intentOf(sp.plan.intent);
        await this.deps.read.scope.assertWriter(sp.plan.course_id);
        this.assertGrant(sp.plan.course_id, sp.plan.capability);
        const d = await intent.undo(sp.plan, result, this.ctx());
        if (d.kind === "ninguno") return { undoable: false as const, action_id: actionId, reason: d.reason };
        const until = result.undo.until ?? sp.plan.undo.until;
        if (until && this.now().getTime() > Date.parse(until)) {
            d.draft.warnings.unshift(`Pasó la ventana de deshacer (${until}): ${sp.plan.undo.how}`);
        } else if (until) {
            d.draft.warnings.unshift(`Ventana de deshacer hasta ${until}: ejecutalo antes.`);
        }
        const plan = await this.storeDraft(d.draft, client);
        await this.audit({ event: "undo_planned", action_id: actionId, undo_plan_id: plan.plan_id, client });
        return { undoable: true as const, action_id: actionId, undo_kind: sp.plan.undo.kind, plan };
    }

    // ---------- consultas ----------

    async status() {
        const s = (await this.switchState());
        const bv = brakeView(s, this.now(), this.brakeCfg);
        const lim = this.policy.limits;
        const intents = [...this.deps.intents.values()];
        return {
            profile_id: this.deps.profile.profile_id,
            read_profile: this.deps.profile.read_profile.profile_id,
            site_url: this.deps.profile.read_profile.site_url,
            enabled: this.policy.enabled && !s.disabled && (bv.state === "closed" || (bv.state === "half_open" && !bv.probe_in_progress)),
            write_policy_enabled: this.policy.enabled,
            switch: { disabled: s.disabled, changed_at: s.changed_at },
            brake: {
                state: bv.state,
                paused: s.paused,
                paused_at: s.paused_at,
                paused_until: bv.paused_until,
                paused_until_local: bv.paused_until ? this.localTime(bv.paused_until) : null,
                retry_after_seconds: bv.retry_after_seconds,
                probe_in_progress: bv.probe_in_progress,
                reason: s.paused_reason,
                consecutive_failures: bv.failures_in_window,
                threshold: this.brakeCfg.failure_threshold,
                failure_window_seconds: this.brakeCfg.failure_window_seconds,
                cooldown_seconds: this.brakeCfg.cooldown_seconds,
                last_failure: s.last_failure,
                last_recovery: s.last_recovery,
                recovery: this.deps.remote?.adminUrl ? { automatic: "tras el cooldown, con una escritura de prueba", manual: this.deps.remote.adminUrl } : { automatic: "tras el cooldown, con una escritura de prueba", manual: this.cli("resume") },
            },
            limits: lim,
            today: { day: s.day, actions: s.actions_today, messages: s.messages_today, remaining_actions: Math.max(0, lim.max_actions_per_day - s.actions_today), remaining_messages: Math.max(0, lim.max_messages_per_day - s.messages_today) },
            confirmation: {
                out_of_band_from_risk: this.policy.require_out_of_band_from_risk,
                sandbox_confirmation: this.policy.sandbox_confirmation,
                dialog: this.policy.confirmation.dialog && process.platform === "win32",
                dialog_timeout_seconds: this.policy.confirmation.dialog_timeout_seconds,
                terminal: `campus write approve <plan_id> --profile ${this.deps.profile.profile_id}`,
            },
            max_enabled_risk: MAX_ENABLED_RISK,
            notify_students_default: this.policy.notify_students_default,
            allow_participant_notifications: this.policy.allow_participant_notifications,
            courses: [...this.policy.courses].map(([course_id, grants]) => ({
                course_id,
                sandbox: this.policy.sandbox_course_ids.includes(course_id),
                capabilities: grants.map((g) => ({ capability: g.capability, enabled_on: g.enabled_on, intent_tools: intents.filter((i) => i.capability === g.capability).map((i) => `campus_plan_${i.name}`) })),
            })),
            // ADR-125: cualquier otro curso del alcance donde la cuenta tenga rol de profesor, gestor o superior.
            all_courses: {
                applies_to: "cursos sin entrada propia en courses, donde tu rol es de profesor, gestor o superior",
                write_roles: this.deps.profile.read_profile.write_role_shortnames,
                capabilities: this.policy.all_courses.map((g) => ({ capability: g.capability, enabled_on: g.enabled_on })),
            },
            intents: intents.map((i) => ({ tool: `campus_plan_${i.name}`, capability: i.capability })),
        };
    }

    /** Acciones ejecutadas según la auditoría (sin contenido). */
    async listActions(since?: string) {
        let from = 0;
        if (since) {
            const unix = parseSince(since, this.tz);
            if (unix === null) throw new CampusError("CONFIG_INVALID", "since debe ser AAAA-MM-DD o ISO 8601 con zona.");
            from = unix * 1000;
        }
        const events = (await this.deps.store.readAudit()).filter((e) => e.event === "execution" && typeof e.ts === "string" && Date.parse(e.ts) >= from);
        return {
            actions: events.map((e) => ({ ts: e.ts, action_id: e.action_id, plan_id: e.plan_id, intent: e.intent, risk: e.risk, course_id: e.course_id, status: e.status, partial: e.partial, confirmation: e.confirmation, functions: e.functions, items: e.items, undo: e.undo, undo_of: e.undo_of, client: e.client })),
            source: { system: "local", file: "write-audit.jsonl", retrieved_at: this.now().toISOString() },
            coverage: { complete: true, since: since ?? null },
            warnings: [] as string[],
        };
    }
}

/** Cada llamada del plan pasa ya su allowlist: un plan nunca guarda algo que el transporte rechazaría. */
function checkItem(item: PlanItem, siteUrl: string) {
    const c = item.call;
    if (c.kind === "form") {
        const p = c.params as { query?: Record<string, string>; fields?: Record<string, string> };
        if (!p.query || !p.fields) throw new CampusError("POLICY_DENIED", `${c.fn}: formulario sin query o campos.`);
        const spec = checkWriteForm(c.fn, p.fields);
        checkWriteFormQuery(spec, p.query);
        if (item.uploads) {
            const f = item.uploads.field;
            const u = item.uploads;
            const sizeOk = u.form_draft ? u.files.length + u.form_draft.remove.length >= 1 && u.files.length <= 20 && u.form_draft.remove.length <= 50 && u.form_draft.remove.every((n) => n.length > 0 && n.length <= 255 && !/[\\/\u0000-\u001f]/.test(n)) : u.files.length >= 1 && u.files.length <= 20;
            // Editar archivos (borrador del formulario) sólo en los formularios *_update_files; altas, con borrador nuevo.
            const uploadFields = (spec.upload_fields ?? []).map((x) => x.replace("{userid}", p.query?.userid ?? "\u0000"));
            if (u.option || u.prepare || !f || !uploadFields.includes(f) || f in p.fields || !sizeOk || !!u.form_draft !== (spec.id.endsWith("_update_files") || !!spec.form_draft_files)) throw new CampusError("POLICY_DENIED", `${c.fn}: archivo no admitido en este formulario.`);
        }
        return;
    }
    if (c.kind === "ajax") {
        checkWriteAjax(c.fn, c.params as Record<string, unknown>);
        return;
    }
    const spec = checkWriteRest(c.fn, flattenParams(c.params), siteUrl);
    if (spec.kind !== "write") throw new CampusError("POLICY_DENIED", `${c.fn} no es una escritura.`);
    if (item.uploads) {
        const u = item.uploads;
        const opts = (c.params.options as { name: string }[] | undefined) ?? [];
        const fns = u.prepare ? ["mod_forum_update_discussion_post"] : ["mod_forum_add_discussion", "mod_forum_add_discussion_post"];
        if (u.option !== "attachmentsid" || u.field !== undefined || !fns.includes(c.fn) || opts.some((o) => o.name === u.option) || (!u.files.length && !u.prepare) || (u.prepare && u.prepare.postid !== Number(c.params.postid))) {
            throw new CampusError("POLICY_DENIED", `${c.fn}: adjuntos no admitidos en esta llamada.`);
        }
    }
}

/** Nombre de la llamada para la auditoría (sin parámetros). */
export function callLabel(item: PlanItem): string {
    const c = item.call;
    if (c.kind === "form") return `form:${c.fn}`;
    if (c.kind === "ajax") return `ajax:${c.fn}#${String((c.params as { action?: unknown }).action ?? "")}`;
    return c.fn;
}

const applied = (r: ItemResult) => r.outcome === "verificado" || r.outcome === "con_diferencias";

/** Estado global de la ejecución a partir de los ítems (§6.3). */
export function overallStatus(items: ItemResult[]): { status: ExecutionStatus; partial: boolean } {
    // Un ítem con error cuenta como falla aunque la relectura muestre cambios (Moodle guardó una parte y rechazó).
    const failed = items.filter((r) => !applied(r) || r.error !== null);
    if (!failed.length) return { status: items.some((r) => r.outcome === "con_diferencias") ? "aplicado_con_diferencias" : "aplicado_verificado", partial: false };
    const status: ExecutionStatus = failed.some((r) => r.outcome === "desconocido")
        ? "aplicado_desconocido"
        : failed.some((r) => r.outcome === "rechazado" || r.error !== null)
          ? "rechazado_por_moodle"
          : failed.some((r) => r.outcome === "sin_efecto")
            ? "sin_efecto"
            : "aplicado_desconocido";
    return { status, partial: items.some(applied) };
}

/**
 * Un resultado que no es éxito verificado se devuelve como error tipado (con el resultado en
 * details), para que nunca se lea como «ok»: §1.2.8 y §12 (fallas silenciosas).
 */
export function resultError(r: ExecutionResult): CampusError | null {
    if (!r.partial && (r.status === "aplicado_verificado" || r.status === "aplicado_con_diferencias")) return null;
    const undo = r.items.some((i) => applied(i) || i.outcome === "desconocido") && r.undo.kind !== "ninguno" ? ` Para revertir lo aplicado: campus_undo_action(${r.action_id}).` : "";
    const details = { result: r };
    if (r.partial) {
        return new CampusError("PARTIAL_APPLIED", `Se aplicó una parte del plan (${r.items.filter(applied).length} de ${r.items.length} ítems) y después falló (${r.status}). No se reintentó.${undo}`, { details });
    }
    if (r.status === "rechazado_por_moodle") {
        const first = r.items.find((i) => i.error);
        return new CampusError("MOODLE_REJECTED", `Moodle rechazó la operación: ${first?.error?.message ?? "sin detalle"}`, { details, moodleErrorcode: first?.error?.moodle_errorcode ?? undefined });
    }
    if (r.status === "sin_efecto") return new CampusError("VERIFICATION_FAILED", "Moodle respondió, pero la relectura muestra que no cambió nada (sin_efecto). No es un éxito.", { details });
    return new CampusError("VERIFICATION_FAILED", `No se pudo confirmar el efecto (aplicado_desconocido). NO reintentes: revisá en el Campus o con campus_get_plan.${undo}`, { details });
}
