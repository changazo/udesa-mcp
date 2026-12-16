import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CampusError } from "../../src/errors.js";
import { MemoryMetadataStore } from "../../src/session/metadata.js";
import { MemorySecretStore } from "../../src/session/secret-store.js";
import { createLogger } from "../../src/util/logger.js";
import { MemoryWebSessionSource } from "../../src/web/session.js";
import { createWriteApp } from "../../src/write/app.js";
import { isPublishedPluginfileUrl } from "../../src/write/intents/content.js";
import { parseWriteProfile } from "../../src/write/policy.js";
import { FileWriteStore, KvWriteStore, MemoryKv, type WriteStore } from "../../src/write/store.js";
import { SyntheticActivities } from "../fixtures/fake-activities.js";
import { SyntheticContent } from "../fixtures/fake-content.js";
import { COURSE, FakeMoodle, NOW_UNIX, SITE, STUDENT_A, STUDENT_B, syntheticProfile, USER_ID, VALID_TOKEN } from "../fixtures/fake-moodle.js";
import { SyntheticAttendance } from "../fixtures/fake-attendance.js";
import { SyntheticForums } from "../fixtures/fake-forum.js";
import { DUE, SyntheticW2, W2_ASSIGN, W2_ASSIGN_CMID } from "../fixtures/fake-w2.js";
import { SyntheticMarkers } from "../fixtures/fake-write.js";
import { connectWrite, FakeConfirmer, makeWriteHarness, parseTool, webSnapshot, writeProfileJson } from "../fixtures/write-harness.js";

/**
 * Parte II §5: Escrituras — detectar interrupciones sin repetir mutaciones, identidad de material,
 * operaciones con varios efectos, conflictos entre planes distintos y confirmación vigente al deshacer.
 */

interface SharedCluster {
    fake: FakeMoodle;
    markers: SyntheticMarkers;
    forums: SyntheticForums;
    w2: SyntheticW2;
    att: SyntheticAttendance;
    content: SyntheticContent;
    secrets: MemorySecretStore;
    clock: { ms: number };
    confirmer: FakeConfirmer;
    dir: string;
    kv: MemoryKv;
    makeInstance: (opts?: { backend?: "file" | "kv"; store?: WriteStore; fetchWrapper?: (base: typeof fetch) => typeof fetch }) => Promise<ReturnType<typeof createWriteApp>>;
}

async function createSharedCluster(policy: Record<string, unknown> = {}): Promise<SharedCluster> {
    const fake = new FakeMoodle();
    const markers = new SyntheticMarkers(fake);
    const forums = new SyntheticForums(fake);
    const w2 = new SyntheticW2(fake);
    const att = new SyntheticAttendance(fake, w2);
    const content = new SyntheticContent(fake, w2);
    const secrets = new MemorySecretStore();
    const clock = { ms: NOW_UNIX * 1000 };
    const confirmer = new FakeConfirmer();
    const dir = mkdtempSync(join(tmpdir(), "campus-rel-"));
    const kv = new MemoryKv();
    const profile = parseWriteProfile(
        writeProfileJson({
            courses: {
                [String(COURSE)]: ["synthetic_test", "course_visibility", "calendar_event", "create_content", "edit_activity"],
            },
            require_out_of_band_from_risk: "nunca",
            human_in_the_loop_from_risk: "nunca",
            ...policy,
        }),
        syntheticProfile(),
    );

    const makeInstance: SharedCluster["makeInstance"] = async (opts = {}) => {
        const baseFetch = forums.wrapFetch(markers.wrapFetch(fake.fetch));
        const store = opts.store ?? (opts.backend === "kv" ? new KvWriteStore(kv, "w:sintetico-escritura") : new FileWriteStore(dir));
        const app = createWriteApp({
            profile,
            secrets,
            metadata: new MemoryMetadataStore(),
            logger: createLogger(() => {}, "debug"),
            location: dir,
            store,
            fetch: opts.fetchWrapper ? opts.fetchWrapper(baseFetch) : baseFetch,
            now: () => new Date(clock.ms),
            confirmer,
            webSource: new MemoryWebSessionSource(webSnapshot()),
            webRenewHint: "renovar (test)",
        });
        await app.read.session.adoptCandidate(VALID_TOKEN, "native");
        return app;
    };

    return { fake, markers, forums, w2, att, content, secrets, clock, confirmer, dir, kv, makeInstance };
}

async function errOf(p: Promise<unknown>): Promise<CampusError> {
    try {
        await p;
    } catch (e) {
        if (e instanceof CampusError) return e;
        throw e;
    }
    throw new Error("Se esperaba un CampusError");
}

describe("Parte II §5.1–§5.3: comprobante por ítem ante interrupciones entre dos instancias", () => {
    for (const backend of ["file", "kv"] as const) {
        it(`[${backend}] corte después de verificar A y enviar B sin respuesta (C no despachado): instancia 2 ve A verificado, B incierto y C no enviado; no duplica ni re-habilita`, async () => {
            const cluster = await createSharedCluster();
            let marker2Dispatched = false;
            const inst1 = await cluster.makeInstance({
                backend,
                fetchWrapper: (base) => async (input, init) => {
                    const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
                    if (body.includes("wsfunction=local_sintetico_set_marker") && body.includes("markerid=2")) {
                        // Moodle aplica B, pero el proceso/red de instancia 1 muere antes de recibir respuesta ni guardar cierre.
                        await base(input, init);
                        marker2Dispatched = true;
                        throw new Error("PROCESS_CRASH_MID_DISPATCH");
                    }
                    return base(input, init);
                },
            });

            const planned = await inst1.engine.plan(
                "marcador_sintetico",
                {
                    course_id: COURSE,
                    changes: [
                        { marker_id: 1, value: "nuevo-A" },
                        { marker_id: 2, value: "nuevo-B" },
                        { marker_id: 4, value: "nuevo-C" },
                    ],
                },
                "test",
            );

            // Simular corte abrupto de la instancia 1 tras despachar B (sin guardar resultado final).
            const origDispatch = (inst1.engine as unknown as { dispatch: (item: unknown) => Promise<unknown> }).dispatch.bind(inst1.engine);
            let killed = false;
            (inst1.engine as unknown as { dispatch: (item: { item_id: string }) => Promise<unknown> }).dispatch = async (item) => {
                if (item.item_id === "i2") {
                    // Simula que el POST salió a Moodle (que aplicó B), y el proceso muere abruptamente sin volver al catch del motor.
                    await origDispatch(item).catch(() => undefined);
                    killed = true;
                    throw new Error("SIGKILL_SIMULADO");
                }
                return origDispatch(item);
            };
            // Envolvemos execute para simular pérdida brusca del proceso justo al lanzar SIGKILL_SIMULADO:
            // Como dispatch está dentro del try/catch del motor, cortamos también savePlanState/updatePlanState cuando `killed` es true
            // para reproducir un crash real del proceso en vuelo (sin persistir cierre).
            const s1 = inst1.store;
            const origUpdate = s1.updatePlanState?.bind(s1);
            const origSave = s1.savePlanState.bind(s1);
            if (origUpdate) {
                s1.updatePlanState = async (planId, fn) => {
                    if (killed) throw new Error("PROCESS_DEAD");
                    return origUpdate(planId, fn);
                };
            }
            s1.savePlanState = async (planId, state) => {
                if (killed) throw new Error("PROCESS_DEAD");
                return origSave(planId, state);
            };

            await expect(inst1.engine.execute(planned.plan_id, cluster.confirmer, "test")).rejects.toThrow();
            expect(marker2Dispatched).toBe(true);
            expect(cluster.markers.markers.get(1)!.value).toBe("nuevo-A");
            expect(cluster.markers.markers.get(2)!.value).toBe("nuevo-B");
            expect(cluster.markers.markers.get(4)!.value).toBe("v4"); // C nunca se despachó

            // Segunda instancia independiente sobre el MISMO almacén y Moodle.
            const inst2 = await cluster.makeInstance({ backend });
            const inspected = await inst2.engine.getPlan(planned.plan_id);
            expect(inspected.state.status).toBe("en_ejecucion");
            expect(inspected.receipt).toBeTruthy();
            expect(inspected.receipt!.pilot).toBe(true);
            const [rA, rB, rC] = inspected.receipt!.items;
            expect(rA).toMatchObject({
                item_id: "i1",
                send_diagnosis: "enviado_aceptado",
                effect_evidence: "verificado_por_relectura",
                reconciliation_status: "verificado",
                human_review_required: false,
            });
            expect(rB).toMatchObject({
                item_id: "i2",
                send_diagnosis: "intento_iniciado",
                effect_evidence: "no_verificado",
                reconciliation_status: "resultado_incierto",
                human_review_required: true,
                retryable_in_place: false,
            });
            expect(rC).toMatchObject({
                item_id: "i3",
                send_diagnosis: "no_enviado",
                effect_evidence: "no_enviado_antes_de_despacho",
                reconciliation_status: "no_enviado_con_evidencia",
                retryable_in_place: false,
            });

            // Incluso si pasa mucho tiempo (timestamp vencido), NUNCA se rehabilita la escritura del plan previo.
            cluster.clock.ms += 24 * 3600 * 1000;
            const callsBefore = cluster.fake.callsOf("local_sintetico_set_marker").length;
            const dupErr = await errOf(inst2.engine.execute(planned.plan_id, cluster.confirmer, "test"));
            expect(dupErr.code).toBe("PLAN_ALREADY_EXECUTED");
            expect(cluster.fake.callsOf("local_sintetico_set_marker").length).toBe(callsBefore);

            // Reconciliación de sólo lectura en instancia 2: confirma B por relectura sin escribir nada.
            const reconciled = await inst2.engine.getPlan(planned.plan_id, { reconcile: true });
            expect(cluster.fake.callsOf("local_sintetico_set_marker").length).toBe(callsBefore);
            expect(reconciled.reconciliation?.items.find((i) => i.item_id === "i1")?.reconciliation_status).toBe("verificado");
            expect(reconciled.reconciliation?.items.find((i) => i.item_id === "i2")?.reconciliation_status).toBe("verificado");
            expect(reconciled.reconciliation?.items.find((i) => i.item_id === "i3")?.reconciliation_status).toBe("no_enviado_con_evidencia");

            // Si la relectura de B falla durante la reconciliación, B permanece incierto y pendiente de revisión humana.
            cluster.fake.overrides.set("local_sintetico_get_markers", () => ({
                exception: "moodle_exception",
                errorcode: "dmlreadexception",
                message: "Error temporal en lectura",
            }));
            const unverified = await inst2.engine.getPlan(planned.plan_id, { reconcile: true });
            const bStill = unverified.reconciliation?.items.find((i) => i.item_id === "i2");
            expect(bStill).toMatchObject({
                reconciliation_status: "resultado_incierto",
                effect_evidence: "relectura_no_disponible",
                human_review_required: true,
                retryable_in_place: false,
            });
        });
    }

    it("si el almacén falla ANTES de registrar el intento de un ítem piloto, NO se emite ninguna mutación a Moodle", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });
        const planned = await inst.engine.plan(
            "marcador_sintetico",
            { course_id: COURSE, changes: [{ marker_id: 1, value: "nunca-enviado" }] },
            "test",
        );

        let calls = 0;
        const origUpdate = inst.store.updatePlanState!.bind(inst.store);
        inst.store.updatePlanState = async (planId, fn) => {
            calls++;
            // Fallar al registrar el intento previo al envío (después de pasar a en_ejecucion).
            if (calls >= 2) throw new CampusError("SERVICE_UNAVAILABLE", "Fallo simulado del almacén antes de enviar");
            return origUpdate(planId, fn);
        };

        const beforeWrites = cluster.fake.callsOf("local_sintetico_set_marker").length;
        const err = await errOf(inst.engine.execute(planned.plan_id, cluster.confirmer, "test"));
        expect(err.code).toBe("SERVICE_UNAVAILABLE");
        expect(cluster.fake.callsOf("local_sintetico_set_marker").length).toBe(beforeWrites);
        expect(cluster.markers.markers.get(1)!.value).toBe("inicial-a");
    });

    it("fallo al guardar el comprobante final con dos instancias: no recupera permiso de envío y la nueva instancia explica qué sigue incierto", async () => {
        const cluster = await createSharedCluster();
        const inst1 = await cluster.makeInstance({ backend: "kv" });
        const planned = await inst1.engine.plan(
            "marcador_sintetico",
            {
                course_id: COURSE,
                changes: [
                    { marker_id: 1, value: "v1-ok" },
                    { marker_id: 2, value: "v2-ok" },
                ],
            },
            "test",
        );

        const origUpdate = inst1.store.updatePlanState!.bind(inst1.store);
        inst1.store.updatePlanState = async (planId, fn) => {
            const cur = await inst1.store.loadPlan(planId);
            const candidate = cur ? fn(cur.state) : null;
            if (candidate?.status === "ejecutado") {
                throw new CampusError("SERVICE_UNAVAILABLE", "Fallo al guardar cierre final en KV");
            }
            return origUpdate(planId, fn);
        };

        const saveErr = await errOf(inst1.engine.execute(planned.plan_id, cluster.confirmer, "test"));
        expect(saveErr.code).toBe("SERVICE_UNAVAILABLE");
        expect(saveErr.message).toMatch(/no reintentes|incierto|comprobante/i);

        // Instancia 2 nunca vio la respuesta de Moodle: NO recupera permiso de envío y explica el estado del comprobante.
        const inst2 = await cluster.makeInstance({ backend: "kv" });
        const writesBefore = cluster.fake.callsOf("local_sintetico_set_marker").length;
        const retryErr = await errOf(inst2.engine.execute(planned.plan_id, cluster.confirmer, "test"));
        expect(retryErr.code).toBe("PLAN_ALREADY_EXECUTED");
        expect(cluster.fake.callsOf("local_sintetico_set_marker").length).toBe(writesBefore);

        const view = await inst2.engine.getPlan(planned.plan_id);
        expect(view.state.status).toBe("en_ejecucion");
        expect(view.receipt?.items.map((i) => i.reconciliation_status)).toEqual(["verificado", "verificado"]);
    });

    it("relectura de un rechazo no disponible: NO afirma ausencia de efecto sin evidencia y separa diagnóstico de envío de evidencia de efecto", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });
        const planned = await inst.engine.plan(
            "marcador_sintetico",
            { course_id: COURSE, changes: [{ marker_id: 1, value: "rechazado-sin-relectura" }] },
            "test",
        );

        // Moodle rechaza la escritura Y la relectura posterior falla.
        cluster.markers.next("exception");
        const origGet = cluster.fake.overrides.get("local_sintetico_get_markers")!;
        let writeHappened = false;
        const origSet = cluster.fake.overrides.get("local_sintetico_set_marker")!;
        cluster.fake.overrides.set("local_sintetico_set_marker", (p) => {
            writeHappened = true;
            return origSet(p);
        });
        cluster.fake.overrides.set("local_sintetico_get_markers", (p) => {
            if (writeHappened) {
                return { exception: "moodle_exception", errorcode: "dmlreadexception", message: "Lectura caída tras rechazo" };
            }
            return origGet(p);
        });

        const res = await inst.engine.execute(planned.plan_id, cluster.confirmer, "test");
        expect(res.status).toBe("aplicado_desconocido");
        const item = res.items[0]!;
        expect(item.outcome).toBe("desconocido");
        expect(item.send_diagnosis).toBe("rechazado_por_moodle");
        expect(item.effect_evidence).toBe("relectura_no_disponible");
        expect(item.reconciliation_status).toBe("resultado_incierto");
        expect(item.verification.note).toMatch(/no se pudo releer|no prueba ausencia de efecto/i);
    });

    it("resultado persistido con respuesta al cliente perdida: consultar en instancia 2 devuelve el resultado sin repetir mutaciones", async () => {
        const cluster = await createSharedCluster();
        const inst1 = await cluster.makeInstance({ backend: "kv" });
        const planned = await inst1.engine.plan(
            "marcador_sintetico",
            { course_id: COURSE, changes: [{ marker_id: 1, value: "persistido-ok" }] },
            "test",
        );
        const execResult = await inst1.engine.execute(planned.plan_id, cluster.confirmer, "test");
        expect(execResult.status).toBe("aplicado_verificado");
        const callsAfterFirst = cluster.fake.callsOf("local_sintetico_set_marker").length;

        // Cliente perdió la respuesta y consulta en instancia 2:
        const inst2 = await cluster.makeInstance({ backend: "kv" });
        const got = await inst2.engine.getPlan(planned.plan_id);
        expect(got.state.status).toBe("ejecutado");
        expect(got.result?.status).toBe("aplicado_verificado");
        expect(got.result?.action_id).toBe(execResult.action_id);

        const dup = await errOf(inst2.engine.execute(planned.plan_id, cluster.confirmer, "test"));
        expect(dup.code).toBe("PLAN_ALREADY_EXECUTED");
        expect(dup.details).toMatchObject({ is_new_execution: false });
        expect(cluster.fake.callsOf("local_sintetico_set_marker").length).toBe(callsAfterFirst);
    });

    it("caso con C ya ejecutado antes de que falle la verificación de B: C NO se muestra como no_enviado_con_evidencia", async () => {
        const h = await makeWriteHarness({
            policy: { courses: { [String(COURSE)]: ["calendar_event"] }, require_out_of_band_from_risk: "nunca", human_in_the_loop_from_risk: "nunca" },
        });
        // Crear un evento de 3 ocurrencias (para luego armar un deshacer multiítem no-piloto con 3 ítems: A, B, C).
        const createPlan = await h.app.engine.plan(
            "calendar_event",
            { course_id: COURSE, name: "Clase semanal", start: "2027-03-02T10:00", occurrences: 3 },
            "test",
        );
        const created = await h.app.engine.execute(createPlan.plan_id, h.confirmer, "test");
        expect(created.status).toBe("aplicado_verificado");

        const undo = await h.app.engine.planUndo(created.action_id, "test");
        if (!undo.undoable) throw new Error(undo.reason);
        expect(undo.plan.items).toHaveLength(3);

        // Todos los 3 ítems se despachan en bucle (no-piloto); al verificar el 2.º ítem (B), la lectura falla.
        const origGetEvents = h.fake.overrides.get("core_calendar_get_calendar_events")!;
        let verifyReads = 0;
        let deletesSent = 0;
        const origDelete = h.fake.overrides.get("core_calendar_delete_calendar_events")!;
        h.fake.overrides.set("core_calendar_delete_calendar_events", (p) => {
            deletesSent++;
            return origDelete(p);
        });
        h.fake.overrides.set("core_calendar_get_calendar_events", (p) => {
            if (deletesSent === 3) {
                verifyReads++;
                if (verifyReads === 2) {
                    return { exception: "moodle_exception", errorcode: "dmlreadexception", message: "Lectura fallida al verificar B" };
                }
            }
            return origGetEvents(p);
        });

        const res = await h.app.engine.execute(undo.plan.plan_id, h.confirmer, "test");
        expect(deletesSent).toBe(3); // A, B y C ya se despacharon los tres
        const [itemA, itemB, itemC] = res.items;
        expect(itemA?.reconciliation_status).toBe("verificado");
        expect(itemB?.reconciliation_status).toBe("resultado_incierto");
        expect(itemB?.effect_evidence).toBe("relectura_no_disponible");
        // C YA fue ejecutado: nunca debe aparecer como no_enviado_con_evidencia.
        expect(itemC?.send_diagnosis).toBe("enviado_aceptado");
        expect(itemC?.reconciliation_status).not.toBe("no_enviado_con_evidencia");
        expect(itemC?.reconciliation_status).toBe("verificado");
    });
});

describe("Parte II §5: concurrencia, CAS y conflictos entre dos planes distintos", () => {
    it("doble ejecución concurrente del mismo plan_id: sólo una escribe y la otra recibe PLAN_ALREADY_EXECUTED", async () => {
        const cluster = await createSharedCluster();
        const inst1 = await cluster.makeInstance({ backend: "kv" });
        const inst2 = await cluster.makeInstance({ backend: "kv" });
        const planned = await inst1.engine.plan(
            "marcador_sintetico",
            { course_id: COURSE, changes: [{ marker_id: 1, value: "unico" }] },
            "test",
        );

        const [r1, r2] = await Promise.allSettled([
            inst1.engine.execute(planned.plan_id, cluster.confirmer, "test"),
            inst2.engine.execute(planned.plan_id, cluster.confirmer, "test"),
        ]);
        const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
        const rejected = [r1, r2].filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "PLAN_ALREADY_EXECUTED" });
        expect(cluster.fake.callsOf("local_sintetico_set_marker")).toHaveLength(1);
    });

    it("CAS real bajo contención en KvWriteStore y FileWriteStore: no pierde actualizaciones concurrentes y el motor impide degradar estados terminales", async () => {
        // 1. KvWriteStore: forzar interleaving real entre dos updatePlanState concurrentes sobre el mismo plan_id.
        const kv = new MemoryKv();
        let evalAttempts = 0;
        let casCollisions = 0;
        let releaseFirstEval!: () => void;
        let firstReadDone!: () => void;
        const firstReadPromise = new Promise<void>((r) => {
            firstReadDone = r;
        });
        const gateFirstEval = new Promise<void>((r) => {
            releaseFirstEval = r;
        });
        let interceptedFirstGet = false;
        const origCmd = kv.cmd.bind(kv);
        kv.cmd = async <T = unknown>(args: (string | number)[]): Promise<T> => {
            const op = String(args[0] ?? "").toUpperCase();
            if (op === "GET" && String(args[1] ?? "").includes(":plan:") && !interceptedFirstGet) {
                interceptedFirstGet = true;
                const val = await origCmd<T>(args);
                firstReadDone();
                await gateFirstEval;
                return val;
            }
            if (op === "EVAL") {
                evalAttempts++;
                const res = await origCmd<T>(args);
                if (res === 0) casCollisions++;
                return res;
            }
            return origCmd<T>(args);
        };

        const kvStore = new KvWriteStore(kv, "w:cas-real");
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ store: kvStore });
        const planned = await inst.engine.plan("marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "cas-real" }] }, "test");

        const u1 = kvStore.updatePlanState(planned.plan_id, (cur) => ({ ...cur, note: `${cur.note ?? ""}[A]`, state_version: (cur.state_version ?? 0) + 1 }));
        await firstReadPromise;
        // u2 lee, actualiza y escribe ANTES de que u1 ejecute su EVAL: u1 debe chocar con CAS=0 y reintentar sobre la versión nueva.
        const u2 = kvStore.updatePlanState(planned.plan_id, (cur) => ({ ...cur, note: `${cur.note ?? ""}[B]`, state_version: (cur.state_version ?? 0) + 1 }));
        await u2;
        releaseFirstEval();
        await u1;

        expect(casCollisions).toBeGreaterThanOrEqual(1);
        expect(evalAttempts).toBeGreaterThanOrEqual(3);
        const afterKv = await kvStore.loadPlan(planned.plan_id);
        expect(afterKv?.state.note).toBe("[B][A]");
        expect(afterKv?.state.state_version).toBe(2);

        // 2. FileWriteStore: dos actualizaciones concurrentes en disco serializan vía lock sin perder ninguna.
        const fileStore = new FileWriteStore(mkdtempSync(join(tmpdir(), "campus-cas-file-")));
        const sp = (await kvStore.loadPlan(planned.plan_id))!;
        await fileStore.createPlan({ ...sp, state: { status: "pendiente", updated_at: sp.state.updated_at, state_version: 0 } });
        await Promise.all([
            fileStore.updatePlanState(planned.plan_id, (cur) => ({ ...cur, note: `${cur.note ?? ""}[1]`, state_version: (cur.state_version ?? 0) + 1 })),
            fileStore.updatePlanState(planned.plan_id, (cur) => ({ ...cur, note: `${cur.note ?? ""}[2]`, state_version: (cur.state_version ?? 0) + 1 })),
        ]);
        const afterFile = await fileStore.loadPlan(planned.plan_id);
        expect(afterFile?.state.state_version).toBe(2);
        expect(afterFile?.state.note).toContain("[1]");
        expect(afterFile?.state.note).toContain("[2]");

        // 3. Máquina de estados monótona en WriteEngine: nunca degrada «ejecutado» ni acepta receipt.seq no creciente.
        await inst.engine.execute(planned.plan_id, cluster.confirmer, "test");
        const setState = (inst.engine as unknown as { setState: (id: string, s: unknown, o?: { required?: boolean }) => Promise<{ changed: boolean; after: { status: string } }> }).setState.bind(inst.engine);
        const downgraded = await setState(planned.plan_id, { status: "en_ejecucion", updated_at: new Date(cluster.clock.ms).toISOString() });
        expect(downgraded.changed).toBe(false);
        expect(downgraded.after.status).toBe("ejecutado");
        await expect(setState(planned.plan_id, { status: "en_ejecucion", updated_at: new Date(cluster.clock.ms).toISOString() }, { required: true })).rejects.toMatchObject({ code: "PLAN_ALREADY_EXECUTED" });
    });

    it("FileWriteStore y KvWriteStore: recuperación de candados vencidos en Windows (sin «:» en el nombre) y renovación de TTL", async () => {
        // FileWriteStore: simular candado vencido cuyo owner incluso contiene «:» (regresión NTFS).
        const lockDir = mkdtempSync(join(tmpdir(), "campus-lock-ntfs-"));
        const fsStore = new FileWriteStore(lockDir);
        expect(await fsStore.acquireTargetLock("marker:101:1", "pl_old:with:colons", 60)).toBe(true);
        // Renovar con el dueño correcto funciona; con otro dueño falla.
        expect(await fsStore.renewTargetLock("marker:101:1", "pl_old:with:colons", 120)).toBe(true);
        expect(await fsStore.renewTargetLock("marker:101:1", "pl_other", 120)).toBe(false);

        // Retrotraer expires_at en el archivo .lock para simular TTL vencido y verificar recuperación limpia sin EINVAL.
        const locksFolder = join(lockDir, "targets");
        const lockFiles = readdirSync(locksFolder).filter((f) => f.endsWith(".lock"));
        expect(lockFiles).toHaveLength(1);
        const lockPath = join(locksFolder, lockFiles[0]!);
        const lockData = JSON.parse(readFileSync(lockPath, "utf8")) as { owner: string; expires_at: number };
        lockData.expires_at = Date.now() - 10_000;
        writeFileSync(lockPath, JSON.stringify(lockData), "utf8");

        expect(await fsStore.acquireTargetLock("marker:101:1", "pl_new_owner", 60)).toBe(true);
        await fsStore.releaseTargetLock("marker:101:1", "pl_new_owner");

        // KvWriteStore: renovación atómica sólo por el dueño vigente.
        const kvStore = new KvWriteStore(new MemoryKv(), "w:lock-renew");
        expect(await kvStore.acquireTargetLock("marker:101:1", "owner_1", 60)).toBe(true);
        expect(await kvStore.renewTargetLock("marker:101:1", "owner_1", 120)).toBe(true);
        expect(await kvStore.renewTargetLock("marker:101:1", "owner_2", 120)).toBe(false);
        await kvStore.releaseTargetLock("marker:101:1", "owner_1");
        expect(await kvStore.acquireTargetLock("marker:101:1", "owner_2", 60)).toBe(true);
    });

    it("conflictos entre DOS PLANES DISTINTOS sobre el mismo destino (con barrera entre precondiciones y primer envío): nunca mutan ambos concurrentemente", async () => {
        const cluster = await createSharedCluster();
        const inst1 = await cluster.makeInstance({ backend: "kv" });
        const inst2 = await cluster.makeInstance({ backend: "kv" });

        // Plan 1 y Plan 2 (distintos plan_id) apuntan al MISMO marcador 1, leídos con el mismo timemodified.
        const plan1 = await inst1.engine.plan("marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "plan-1" }] }, "test");
        const plan2 = await inst2.engine.plan("marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "plan-2" }] }, "test");
        expect(plan1.plan_id).not.toBe(plan2.plan_id);
        // El plan aclara que la exclusión por destino del MCP no cubre ediciones externas hechas fuera del MCP.
        expect(plan1.warnings.join(" ")).toMatch(/fuera del MCP/i);

        // Barrera en inst1 justo después de readVersions (antes del primer envío): mientras inst1 está en medio, inst2 intenta ejecutar plan2.
        let releaseBarrier!: () => void;
        let inst1EnteredDispatch!: () => void;
        const enteredPromise = new Promise<void>((r) => {
            inst1EnteredDispatch = r;
        });
        const barrierPromise = new Promise<void>((r) => {
            releaseBarrier = r;
        });

        const origDispatch1 = (inst1.engine as unknown as { dispatch: (item: unknown) => Promise<unknown> }).dispatch.bind(inst1.engine);
        (inst1.engine as unknown as { dispatch: (item: unknown) => Promise<unknown> }).dispatch = async (item) => {
            inst1EnteredDispatch();
            await barrierPromise;
            return origDispatch1(item);
        };

        const p1Exec = inst1.engine.execute(plan1.plan_id, cluster.confirmer, "test");
        await enteredPromise;

        // Mientras plan1 tiene el destino tomado, plan2 choca con el candado de destino y NO muta.
        const p2Err = await errOf(inst2.engine.execute(plan2.plan_id, cluster.confirmer, "test"));
        expect(p2Err.code).toBe("PLAN_STALE");
        expect(p2Err.details).toMatchObject({ reason: "target_lock_conflict" });

        releaseBarrier();
        const r1 = await p1Exec;
        expect(r1.status).toBe("aplicado_verificado");
        expect(cluster.markers.markers.get(1)!.value).toBe("plan-1");
        expect(cluster.fake.callsOf("local_sintetico_set_marker")).toHaveLength(1);
    });
});

describe("Parte II §5: identidad de material, bytes, carpetas candidatas y limpieza segura de borrador", () => {
    it("rechaza nombres idénticos antes de subir y diferencia verificación de metadatos vs hash de bytes (dos PDFs del mismo tamaño y distinto SHA-256)", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });
        const dirA = mkdtempSync(join(tmpdir(), "campus-pdf-a-"));
        const dirB = mkdtempSync(join(tmpdir(), "campus-pdf-b-"));
        const pdfA = join(dirA, "guia.pdf");
        const pdfB = join(dirB, "guia.pdf");
        // Dos PDFs con EXACTO mismo nombre y EXACTO mismo tamaño en bytes, pero contenido/SHA-256 distinto.
        const bytesA = Buffer.from("%PDF-1.4\n% contenido-AAAA-0001\n%%EOF\n");
        const bytesB = Buffer.from("%PDF-1.4\n% contenido-BBBB-0002\n%%EOF\n");
        expect(bytesA.length).toBe(bytesB.length);
        expect(createHash("sha256").update(bytesA).digest("hex")).not.toBe(createHash("sha256").update(bytesB).digest("hex"));
        writeFileSync(pdfA, bytesA);
        writeFileSync(pdfB, bytesB);

        // 1. Nombres idénticos en una carpeta siguen rechazándose antes de subir.
        const dupErr = await errOf(
            inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "folder", name: "Lecturas", file_paths: [pdfA, pdfB] }, "test"),
        );
        expect(dupErr.code).toBe("WRITE_NOT_ALLOWED");
        expect(cluster.content.drafts.size).toBe(0);

        // 2. Sin fileurl ni huella de contenido del servidor → clasificación explícita como verificación de metadatos (no hash de bytes).
        const metaPlan = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "resource", name: "Guía meta", file_path: pdfA }, "test");
        const metaRes = await inst.engine.execute(metaPlan.plan_id, cluster.confirmer, "test");
        expect(metaRes.status).toBe("aplicado_verificado");
        expect(metaRes.items[0]!.verification.file_verification_level).toBe("metadata");
        expect(metaRes.items[0]!.verification.note).toMatch(/metadatos/i);

        // 3. Con lectura posterior autorizada (fileurl del recurso publicado): si el servidor sirvió bytesB (mismo tamaño, distinto SHA-256!), detecta la discrepancia.
        const publishedPath = "/webservice/pluginfile.php/99/mod_resource/content/1/guia.pdf";
        const publishedUrl = `${SITE}${publishedPath}`;
        cluster.fake.extraFiles.set(publishedPath, bytesB);
        const origResources = cluster.fake.overrides.get("mod_resource_get_resources_by_courses")!;
        cluster.fake.overrides.set("mod_resource_get_resources_by_courses", (p) => {
            const res = origResources(p) as { resources: { coursemodule: number; course: number; contentfiles: { filename: string; filesize: number; fileurl?: string }[] }[]; warnings: unknown[] };
            return {
                ...res,
                resources: res.resources.map((r) => ({
                    ...r,
                    contentfiles: r.contentfiles.map((f) => ({ ...f, fileurl: publishedUrl })),
                })),
            };
        });

        const mismatchPlan = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "resource", name: "Guía hash distinto", file_path: pdfA }, "test");
        const mismatchRes = await inst.engine.execute(mismatchPlan.plan_id, cluster.confirmer, "test");
        expect(mismatchRes.status).toBe("aplicado_con_diferencias");
        expect(mismatchRes.items[0]!.verification.file_verification_level).toBe("byte_hash_verified");
        expect(mismatchRes.differences.some((d) => d.field.includes("sha256"))).toBe(true);

        // 4. Cuando la lectura autorizada devuelve exactamente bytesA → byte_hash_verified y aplicado_verificado.
        cluster.fake.extraFiles.set(publishedPath, bytesA);
        const okHashPlan = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "resource", name: "Guía hash ok", file_path: pdfA }, "test");
        const okHashRes = await inst.engine.execute(okHashPlan.plan_id, cluster.confirmer, "test");
        expect(okHashRes.status).toBe("aplicado_verificado");
        expect(okHashRes.items[0]!.verification.file_verification_level).toBe("byte_hash_verified");
        expect(okHashRes.items[0]!.verification.checked).toContain("sha256");
    });

    it("reconstrucción sin ID de Moodle con dos carpetas candidatas del mismo nombre: resultado incierto (nunca elige la primera)", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });
        const dir = mkdtempSync(join(tmpdir(), "campus-folder-amb-"));
        const f1 = join(dir, "clase1.pdf");
        writeFileSync(f1, "%PDF-1.4\nclase1\n");

        // Simular que la respuesta del POST de carpeta no devolvió cmid en Location y en el curso aparecieron DOS carpetas nuevas con el mismo nombre.
        const origModedit = cluster.fake.web.pages.get("/course/modedit.php")!;
        cluster.fake.web.pages.set("/course/modedit.php", (q, req) => {
            if (q.add === "folder" || (req.body ?? "").includes("_qf__mod_folder_mod_form")) {
                if (req.method === "GET") {
                    return {
                        body: `<html><body><form action="${SITE}/course/modedit.php" method="post"><input type="hidden" name="course" value="${q.course}"><input type="hidden" name="section" value="${q.section}"><input type="hidden" name="add" value="folder"><input type="hidden" name="sesskey" value="sesskey_sintetico_valido"><input type="hidden" name="_qf__mod_folder_mod_form" value="1"><input type="text" name="name" value=""><textarea name="introeditor[text]"></textarea><input type="hidden" name="introeditor[format]" value="1"><input type="hidden" name="files" value="111"><select name="visible"><option value="1" selected>1</option><option value="0">0</option></select><input type="checkbox" name="coursecontentnotification" value="1"><input type="submit" name="submitbutton" value="Guardar"></form></body></html>`,
                    };
                }
                const b = new URLSearchParams(req.body ?? "");
                const name = b.get("name") ?? "";
                const files = cluster.content.drafts.get(Number(b.get("files"))) ?? [];
                const contents = files.map((f) => ({ type: "file", filename: f.filename, filepath: "/", filesize: f.filesize }));
                cluster.w2.extraModules.push({ id: 9951, modname: "folder", name, section: 1, visible: false, contents });
                cluster.w2.extraModules.push({ id: 9952, modname: "folder", name, section: 1, visible: false, contents });
                // Redirección al curso (sin cmid en la URL): obliga a reconstruir por lectura.
                return { status: 303, body: null, headers: { location: `${SITE}/course/view.php?id=${COURSE}` } };
            }
            return origModedit(q, req);
        });

        const planned = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "folder", name: "Carpeta Repetida", file_paths: [f1] }, "test");
        const res = await inst.engine.execute(planned.plan_id, cluster.confirmer, "test");
        expect(res.status).toBe("aplicado_desconocido");
        expect(res.items[0]!.outcome).toBe("desconocido");
        expect(res.items[0]!.effect_evidence).toBe("identidad_ambigua");
        expect(res.items[0]!.reconciliation_status).toBe("resultado_incierto");
        expect(res.items[0]!.verification.note).toMatch(/ambigua|2 actividades/i);
    });

    it("limpieza de borrador ante fallo definitivo de publicación: limpia sólo el draftitemid del intento y no toca material ya publicado", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });
        const dir = mkdtempSync(join(tmpdir(), "campus-draft-clean-"));
        const pubPath = join(dir, "publicado.pdf");
        const failPath = join(dir, "fallido.pdf");
        writeFileSync(pubPath, "%PDF-1.4\npublicado\n");
        writeFileSync(failPath, "%PDF-1.4\nfallido\n");

        // 1. Publicar primero un recurso existente válido.
        const pubPlan = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "resource", name: "Ya publicado", file_path: pubPath }, "test");
        const pubRes = await inst.engine.execute(pubPlan.plan_id, cluster.confirmer, "test");
        expect(pubRes.status).toBe("aplicado_verificado");
        const publishedCmid = pubRes.moodle_ids.cmid![0]!;
        const publishedSnapshot = JSON.stringify(cluster.content.resources.get(publishedCmid));

        // 2. Registrar llamadas de limpieza de borrador (`core_files_delete_draft_files`).
        const deletedDrafts: { draftitemid: number; filename: string }[] = [];
        cluster.fake.overrides.set("core_files_delete_draft_files", (p) => {
            const draftitemid = Number(p.draftitemid);
            const filename = String(p["files[0][filename]"] ?? "");
            deletedDrafts.push({ draftitemid, filename });
            cluster.content.drafts.delete(draftitemid);
            return { parentpaths: ["/"], warnings: [] };
        });

        // Forzar fallo definitivo del formulario al publicar el segundo recurso (200 con error de validación, NO WriteUncertainError).
        const origModedit = cluster.fake.web.pages.get("/course/modedit.php")!;
        cluster.fake.web.pages.set("/course/modedit.php", (q, req) => {
            if (req.method === "POST" && new URLSearchParams(req.body ?? "").get("name") === "Segundo recurso") {
                return { body: `<html><body><form><input type="hidden" name="_qf__mod_resource_mod_form" value="1"><span class="error" id="id_error_name">Nombre rechazado</span></form></body></html>` };
            }
            return origModedit(q, req);
        });

        const failPlan = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "resource", name: "Segundo recurso", file_path: failPath }, "test");
        const failRes = await inst.engine.execute(failPlan.plan_id, cluster.confirmer, "test");
        expect(failRes.status).toBe("rechazado_por_moodle");
        // Limpió exactamente el borrador del segundo intento (`888002`, `fallido.pdf`) y dejó intacto el recurso ya publicado.
        expect(deletedDrafts).toEqual([{ draftitemid: 888_002, filename: "fallido.pdf" }]);
        expect(JSON.stringify(cluster.content.resources.get(publishedCmid))).toBe(publishedSnapshot);
    });
});

describe("Parte II §5: múltiples efectos (evento recurrente), confirmación vigente al deshacer y freno", () => {
    it("evento recurrente: declara si el listado de IDs es completo y el deshacer enumera y verifica todas las ocurrencias reales", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });

        const planned = await inst.engine.plan(
            "calendar_event",
            { course_id: COURSE, name: "Clase práctica", start: "2027-03-02T10:00", occurrences: 3 },
            "test",
        );
        const res = await inst.engine.execute(planned.plan_id, cluster.confirmer, "test");
        expect(res.status).toBe("aplicado_verificado");
        const multi = res.items[0]!.verification.multi_effect;
        expect(multi).toBeDefined();
        expect(multi!.expected_count).toBe(3);
        expect(multi!.observed_count).toBe(3);
        expect(multi!.ids_complete).toBe(true);
        expect(multi!.confirmed_ids).toHaveLength(3);

        // El deshacer enumera las 3 ocurrencias reales y verifica el borrado de cada una.
        const undo = await inst.engine.planUndo(res.action_id, "test");
        if (!undo.undoable) throw new Error(undo.reason);
        expect(undo.plan.items).toHaveLength(3);
        const undoRes = await inst.engine.execute(undo.plan.plan_id, cluster.confirmer, "test");
        expect(undoRes.status).toBe("aplicado_verificado");
        expect(cluster.w2.events.size).toBe(0);
    });

    it("presentación de deshacer: relee el nombre vigente del destino y requiere previsualización nueva si cambia antes de ejecutar", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });

        const createdPlan = await inst.engine.plan(
            "create_content",
            { course_id: COURSE, section: 1, type: "page", name: "Borrador inicial", content: "Contenido" },
            "test",
        );
        const created = await inst.engine.execute(createdPlan.plan_id, cluster.confirmer, "test");
        expect(created.status).toBe("aplicado_verificado");
        const cmid = created.moodle_ids.cmid![0]!;

        // Alguien renombró la página en Moodle después de crearla.
        const mod = cluster.w2.extraModules.find((m) => m.id === cmid)!;
        mod.name = "PARCIAL IMPORTANTE";

        // Al armar el deshacer, relee y muestra el NOMBRE VIGENTE («PARCIAL IMPORTANTE»), no el viejo.
        const undo = await inst.engine.planUndo(created.action_id, "test");
        if (!undo.undoable) throw new Error(undo.reason);
        expect(undo.plan.summary).toContain("PARCIAL IMPORTANTE");
        expect(undo.plan.warnings.join(" ")).toMatch(/cambió de nombre/i);

        // Si vuelve a cambiar entre la vista previa del deshacer y la ejecución, rechaza con PLAN_STALE (requiere previsualización nueva).
        mod.name = "OTRO NOMBRE NUEVO";
        const staleErr = await errOf(inst.engine.execute(undo.plan.plan_id, cluster.confirmer, "test"));
        expect(staleErr.code).toBe("PLAN_STALE");
        // No se borró el módulo.
        expect(cluster.w2.extraModules.some((m) => m.id === cmid)).toBe(true);
    });

    it("el freno conserva sus reglas: fallos locales repetidos sobre un mismo objetivo y conflictos PLAN_STALE no abren pausa global", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });

        // Repetir 4 rechazos con la misma huella de objetivo (mismo marcador, misma etapa, mismo código) → cuenta 1 vez, NO abre pausa global (umbral 3).
        for (let i = 0; i < 4; i++) {
            const p = await inst.engine.plan("marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: `fail-${i}` }] }, "test");
            cluster.markers.next("exception");
            const r = await inst.engine.execute(p.plan_id, cluster.confirmer, "test");
            expect(r.status).toBe("rechazado_por_moodle");
        }
        const statusAfterLocal = await inst.engine.status();
        expect(statusAfterLocal.brake.state).toBe("closed");
        expect(statusAfterLocal.brake.consecutive_failures).toBe(1);

        // Además, un rechazo por PLAN_STALE (precondición/conflicto) no suma fallos al freno.
        const pStale = await inst.engine.plan("marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 2, value: "stale" }] }, "test");
        cluster.markers.markers.get(2)!.timemodified++;
        expect((await errOf(inst.engine.execute(pStale.plan_id, cluster.confirmer, "test"))).code).toBe("PLAN_STALE");
        expect((await inst.engine.status()).brake.consecutive_failures).toBe(1);
    });

    it("piloto real con campus_plan_visibility: soporta comprobante paso a paso y exclusión por destino entre dos planes", async () => {
        const cluster = await createSharedCluster();
        const inst1 = await cluster.makeInstance({ backend: "kv" });
        const inst2 = await cluster.makeInstance({ backend: "kv" });

        const p1 = await inst1.engine.plan("visibility", { course_id: COURSE, course_module_ids: [W2_ASSIGN_CMID], visible: false }, "test");
        const p2 = await inst2.engine.plan("visibility", { course_id: COURSE, course_module_ids: [W2_ASSIGN_CMID], visible: false }, "test");

        const r1 = await inst1.engine.execute(p1.plan_id, cluster.confirmer, "test");
        expect(r1.status).toBe("aplicado_verificado");
        const view1 = await inst2.engine.getPlan(p1.plan_id);
        expect(view1.receipt?.pilot).toBe(true);
        expect(view1.receipt?.items[0]?.reconciliation_status).toBe("verificado");

        // p2 sobre el mismo destino ya detecta cambio de precondición dentro de la exclusión por destino → PLAN_STALE sin escribir.
        expect((await errOf(inst2.engine.execute(p2.plan_id, cluster.confirmer, "test"))).code).toBe("PLAN_STALE");
    });
});

describe("Parte II §5 — regresiones adversariales (MCP, red incierta, seguridad de URLs, activity_files, freno y deshacer)", () => {
    it("MCP extremo a extremo: campus_get_plan({ reconcile: true }) en plan pendiente, obsoleto e interrumpido, y fail-closed ante AUTH_REQUIRED / IDENTITY_MISMATCH", async () => {
        const h = await makeWriteHarness({
            policy: {
                courses: { [String(COURSE)]: ["synthetic_test"] },
                require_out_of_band_from_risk: "nunca",
                human_in_the_loop_from_risk: "nunca",
            },
        });
        const client = await connectWrite(h);

        // 1. Plan pendiente: reconcile=true informa plan_executable: true sin contradecirlo.
        const pendPlan = parseTool((await client.callTool({
            name: "campus_plan_marcador_sintetico",
            arguments: { course_id: COURSE, changes: [{ marker_id: 1, value: "pendiente-ok" }] },
        })) as { content: unknown });
        const pendView = parseTool((await client.callTool({
            name: "campus_get_plan",
            arguments: { plan_id: pendPlan.plan_id, reconcile: true },
        })) as { content: unknown });
        expect(pendView.state.status).toBe("pendiente");
        expect(pendView.reconciliation.plan_executable).toBe(true);

        // 2. Plan obsoleto (precondición cambia antes de ejecutar): nunca queda con comprobante «en_curso».
        h.markers.markers.get(1)!.timemodified++;
        const staleRes = await client.callTool({ name: "campus_execute_plan", arguments: { plan_id: pendPlan.plan_id } });
        expect(staleRes.isError).toBe(true);
        const obsView = parseTool((await client.callTool({
            name: "campus_get_plan",
            arguments: { plan_id: pendPlan.plan_id, reconcile: true },
        })) as { content: unknown });
        expect(obsView.state.status).toBe("obsoleto");
        expect(obsView.receipt).toBeNull();
        expect(obsView.reconciliation.plan_executable).toBe(false);

        // 3. Plan interrumpido con envío iniciado y sin efecto aún en Moodle: reconcile=true mantiene resultado_incierto + human_review_required.
        const midPlan = parseTool((await client.callTool({
            name: "campus_plan_marcador_sintetico",
            arguments: { course_id: COURSE, changes: [{ marker_id: 2, value: "corte-sin-efecto" }] },
        })) as { content: unknown });
        const origDispatch = (h.app.engine as unknown as { dispatch: (item: unknown) => Promise<unknown> }).dispatch.bind(h.app.engine);
        let dead = false;
        (h.app.engine as unknown as { dispatch: (item: unknown) => Promise<unknown> }).dispatch = async () => {
            // Simula corte del proceso justo después de persistir intento_iniciado, antes de que Moodle aplique el cambio.
            dead = true;
            throw new Error("CRASH_BEFORE_APPLY");
        };
        const origUpdate = h.app.store.updatePlanState.bind(h.app.store);
        h.app.store.updatePlanState = async (id, fn) => {
            if (dead) throw new Error("PROCESS_DEAD");
            return origUpdate(id, fn);
        };
        await client.callTool({ name: "campus_execute_plan", arguments: { plan_id: midPlan.plan_id } });
        dead = false;
        (h.app.engine as unknown as { dispatch: (item: unknown) => Promise<unknown> }).dispatch = origDispatch;
        h.app.store.updatePlanState = origUpdate;

        const stillUncertain = parseTool((await client.callTool({
            name: "campus_get_plan",
            arguments: { plan_id: midPlan.plan_id, reconcile: true },
        })) as { content: unknown });
        expect(stillUncertain.reconciliation.plan_executable).toBe(false);
        expect(stillUncertain.reconciliation.items[0]).toMatchObject({
            item_id: "i1",
            effect_evidence: "sin_efecto_verificado",
            reconciliation_status: "resultado_incierto",
            human_review_required: true,
        });

        // 4. Fail-closed en reconcile=true: ante IDENTITY_MISMATCH o AUTH_REQUIRED devuelve error, NUNCA lo degrada a relectura_no_disponible.
        const origSiteInfo = h.fake.overrides.get("core_webservice_get_site_info");
        h.fake.overrides.set("core_webservice_get_site_info", () => ({
            sitename: "UdeSA Sintético",
            siteurl: SITE,
            userid: 999_999,
            username: "otro.docente",
            fullname: "Otro Docente",
            functions: [],
        }));
        const idFail = await client.callTool({ name: "campus_get_plan", arguments: { plan_id: midPlan.plan_id, reconcile: true } });
        expect(idFail.isError).toBe(true);
        expect(parseTool(idFail as { content: unknown }).error.code).toBe("IDENTITY_MISMATCH");

        h.fake.overrides.set("core_webservice_get_site_info", () => ({
            exception: "moodle_exception",
            errorcode: "invalidtoken",
            message: "Token vencido",
        }));
        const authFail = await client.callTool({ name: "campus_get_plan", arguments: { plan_id: midPlan.plan_id, reconcile: true } });
        expect(authFail.isError).toBe(true);
        expect(parseTool(authFail as { content: unknown }).error.code).toBe("AUTH_REQUIRED");
        if (origSiteInfo) h.fake.overrides.set("core_webservice_get_site_info", origSiteInfo);
        else h.fake.overrides.delete("core_webservice_get_site_info");
    });

    it("WriteUncertainError real (HTTP 502): separa enviado_sin_respuesta, mantiene incierto si reconcile=ausente, confirma si luego aparece, y marca identidad_ambigua en 2 carpetas", async () => {
        // 1. Piloto con HTTP 502 sin aplicar en Moodle: resultado_incierto; si luego aplica en Moodle, reconcile=true lo confirma.
        const cluster = await createSharedCluster();
        let fail502 = true;
        const inst = await cluster.makeInstance({
            backend: "file",
            fetchWrapper: (base) => async (input, init) => {
                const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
                if (fail502 && body.includes("wsfunction=local_sintetico_set_marker")) {
                    return new Response("Bad Gateway", { status: 502 });
                }
                return base(input, init);
            },
        });
        const planned = await inst.engine.plan("marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "via-502" }] }, "test");
        const res = await inst.engine.execute(planned.plan_id, cluster.confirmer, "test");
        expect(res.status).toBe("aplicado_desconocido");
        expect(res.items[0]).toMatchObject({
            send_diagnosis: "enviado_sin_respuesta",
            reconciliation_status: "resultado_incierto",
        });

        // Reconciliación con cambio todavía ausente: sigue incierto + revisión humana.
        fail502 = false;
        const recAbsent = await inst.engine.getPlan(planned.plan_id, { reconcile: true });
        expect(recAbsent.reconciliation?.items[0]).toMatchObject({
            reconciliation_status: "resultado_incierto",
            human_review_required: true,
        });

        // Si el POST rezagado terminó aplicándose en Moodle, reconcile=true lo confirma como verificado sin reescribir.
        cluster.markers.markers.get(1)!.value = "via-502";
        const recPresent = await inst.engine.getPlan(planned.plan_id, { reconcile: true });
        expect(recPresent.reconciliation?.items[0]).toMatchObject({
            effect_evidence: "verificado_por_relectura",
            reconciliation_status: "verificado",
            human_review_required: false,
        });

        // 2. Carpeta con WriteUncertainError (502) y dos carpetas candidatas del mismo nombre → effect_evidence: identidad_ambigua.
        const dir = mkdtempSync(join(tmpdir(), "campus-502-folder-"));
        const f1 = join(dir, "doc.pdf");
        writeFileSync(f1, "%PDF-1.4\ndoc\n");
        const instAmb = await cluster.makeInstance({
            backend: "file",
            fetchWrapper: (base) => async (input, init) => {
                const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
                if (url.includes("/course/modedit.php") && (init?.method ?? "GET").toUpperCase() === "POST") {
                    cluster.w2.extraModules.push({ id: 9971, modname: "folder", name: "Carpeta 502", section: 1, visible: false, contents: [{ type: "file", filename: "doc.pdf", filepath: "/", filesize: 13 }] });
                    cluster.w2.extraModules.push({ id: 9972, modname: "folder", name: "Carpeta 502", section: 1, visible: false, contents: [{ type: "file", filename: "doc.pdf", filepath: "/", filesize: 13 }] });
                    return new Response("Bad Gateway", { status: 502 });
                }
                return base(input, init);
            },
        });
        const origModedit = cluster.fake.web.pages.get("/course/modedit.php")!;
        cluster.fake.web.pages.set("/course/modedit.php", (q, req) => {
            if (q.add === "folder" && req.method === "GET") {
                return {
                    body: `<html><body><form action="${SITE}/course/modedit.php" method="post"><input type="hidden" name="course" value="${q.course}"><input type="hidden" name="section" value="${q.section}"><input type="hidden" name="add" value="folder"><input type="hidden" name="sesskey" value="sesskey_sintetico_valido"><input type="hidden" name="_qf__mod_folder_mod_form" value="1"><input type="text" name="name" value=""><textarea name="introeditor[text]"></textarea><input type="hidden" name="introeditor[format]" value="1"><input type="hidden" name="files" value="111"><select name="visible"><option value="1" selected>1</option><option value="0">0</option></select><input type="checkbox" name="coursecontentnotification" value="1"><input type="submit" name="submitbutton" value="Guardar"></form></body></html>`,
                };
            }
            return origModedit(q, req);
        });
        const ambPlan = await instAmb.engine.plan("create_content", { course_id: COURSE, section: 1, type: "folder", name: "Carpeta 502", file_paths: [f1] }, "test");
        const ambRes = await instAmb.engine.execute(ambPlan.plan_id, cluster.confirmer, "test");
        expect(ambRes.status).toBe("aplicado_desconocido");
        expect(ambRes.items[0]).toMatchObject({
            send_diagnosis: "enviado_sin_respuesta",
            effect_evidence: "identidad_ambigua",
            reconciliation_status: "resultado_incierto",
        });
    });

    it("AUTH_REQUIRED en ítem 1 libera claim y vuelve a pendiente; en ítem 2 conserva ítem 1 verificado y NO libera claim; fallo en acquireTargetLock libera candados previos y claim", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });

        // 1. AUTH_REQUIRED en ítem 1 (nada aplicado): suelta claim y vuelve a pendiente sin receipt «en_curso».
        const p1 = await inst.engine.plan(
            "marcador_sintetico",
            { course_id: COURSE, changes: [{ marker_id: 1, value: "auth-i1" }, { marker_id: 2, value: "auth-i2" }] },
            "test",
        );
        const origSet = cluster.fake.overrides.get("local_sintetico_set_marker")!;
        cluster.fake.overrides.set("local_sintetico_set_marker", () => ({
            exception: "moodle_exception",
            errorcode: "invalidtoken",
            message: "Token rechazado",
        }));
        expect((await errOf(inst.engine.execute(p1.plan_id, cluster.confirmer, "test"))).code).toBe("AUTH_REQUIRED");
        expect(await inst.store.isClaimed(p1.plan_id)).toBe(false);
        const viewAfterI1 = await inst.engine.getPlan(p1.plan_id);
        expect(viewAfterI1.state.status).toBe("pendiente");
        expect(viewAfterI1.receipt).toBeNull();

        // 2. Renovar el token (nuevo token aceptado) y devolver invalidtoken en ítem 2: ítem 1 queda verificado y claim NO se libera.
        const renewedToken = "11112222333344445555666677778888";
        cluster.fake.validTokens.set(renewedToken, USER_ID);
        await inst.read.session.adoptCandidate(renewedToken, "native");
        let calls = 0;
        cluster.fake.overrides.set("local_sintetico_set_marker", (params) => {
            calls++;
            if (calls === 2) {
                return { exception: "moodle_exception", errorcode: "invalidtoken", message: "Token venció en ítem 2" };
            }
            return origSet(params);
        });
        const rPartial = await inst.engine.execute(p1.plan_id, cluster.confirmer, "test");
        expect(rPartial.partial).toBe(true);
        expect(rPartial.items[0]?.outcome).toBe("verificado");
        expect(rPartial.items[1]?.error?.code).toBe("AUTH_REQUIRED");
        expect(await inst.store.isClaimed(p1.plan_id)).toBe(true);
        cluster.fake.overrides.set("local_sintetico_set_marker", origSet);
        const renewedToken2 = "22223333444455556666777788889999";
        cluster.fake.validTokens.set(renewedToken2, USER_ID);
        await inst.read.session.adoptCandidate(renewedToken2, "native");

        // 3. Fallo del almacén durante acquireTargetLock del 2.º destino: libera 1.er candado y claim sin dejar fugas.
        const pLockErr = await inst.engine.plan(
            "marcador_sintetico",
            { course_id: COURSE, changes: [{ marker_id: 1, value: "lock-1" }, { marker_id: 2, value: "lock-2" }] },
            "test",
        );
        const origAcquire = inst.store.acquireTargetLock.bind(inst.store);
        let acqCount = 0;
        inst.store.acquireTargetLock = async (key, owner, ttl) => {
            acqCount++;
            if (acqCount === 2) throw new CampusError("SERVICE_UNAVAILABLE", "Error temporal en lock 2");
            return origAcquire(key, owner, ttl);
        };
        expect((await errOf(inst.engine.execute(pLockErr.plan_id, cluster.confirmer, "test"))).code).toBe("SERVICE_UNAVAILABLE");
        inst.store.acquireTargetLock = origAcquire;
        // Ni el claim ni el primer candado quedaron tomados:
        expect(await inst.store.isClaimed(pLockErr.plan_id)).toBe(false);
        expect(await inst.store.acquireTargetLock(`marker:${COURSE}:1`, "probe_clean", 30)).toBe(true);
        await inst.store.releaseTargetLock(`marker:${COURSE}:1`, "probe_clean");
    });

    it("freno: rechazos con relectura fallida siguen contando hacia el umbral, y una prueba half_open con target_lock_conflict suelta el turno sin abrir nueva pausa", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });

        // 1. Tres objetivos distintos que devuelven rechazo de Moodle Y fallan al releer → abren el freno (umbral 3).
        const origGet = cluster.fake.overrides.get("local_sintetico_get_markers")!;
        const origSet = cluster.fake.overrides.get("local_sintetico_set_marker")!;
        let failReadAfterWrite = false;
        cluster.fake.overrides.set("local_sintetico_set_marker", (p) => {
            failReadAfterWrite = true;
            return origSet(p);
        });
        cluster.fake.overrides.set("local_sintetico_get_markers", (p) => {
            if (failReadAfterWrite) {
                return { exception: "moodle_exception", errorcode: "dmlreadexception", message: "Lectura caída tras rechazo" };
            }
            return origGet(p);
        });

        for (const markerId of [1, 2, 4]) {
            failReadAfterWrite = false;
            const p = await inst.engine.plan("marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: markerId, value: `rej-${markerId}` }] }, "test");
            cluster.markers.next("exception");
            const r = await inst.engine.execute(p.plan_id, cluster.confirmer, "test");
            expect(r.status).toBe("aplicado_desconocido");
            expect(r.items[0]?.send_diagnosis).toBe("rechazado_por_moodle");
            expect(r.items[0]?.effect_evidence).toBe("relectura_no_disponible");
        }
        failReadAfterWrite = false;
        cluster.fake.overrides.set("local_sintetico_get_markers", origGet);
        cluster.fake.overrides.set("local_sintetico_set_marker", origSet);

        expect((await inst.engine.status()).brake.state).toBe("open");

        // 2. Avanzar 2 horas → freno pasa a half_open. Si el plan de prueba choca con target_lock_conflict,
        //    suelta el turno de prueba limpiamente sin abrir un nuevo cooldown.
        cluster.clock.ms += 2 * 3600 * 1000 + 1000;
        expect((await inst.engine.status()).brake.state).toBe("half_open");

        const pProbe = await inst.engine.plan("marcador_sintetico", { course_id: COURSE, changes: [{ marker_id: 1, value: "probe-ok" }] }, "test");
        await inst.store.acquireTargetLock(`marker:${COURSE}:1`, "external_plan_lock", 60);
        const conflictErr = await errOf(inst.engine.execute(pProbe.plan_id, cluster.confirmer, "test"));
        expect(conflictErr.code).toBe("PLAN_STALE");
        expect(conflictErr.details).toMatchObject({ reason: "target_lock_conflict" });
        await inst.store.releaseTargetLock(`marker:${COURSE}:1`, "external_plan_lock");

        // El turno de prueba se liberó (no quedó colgado en probe_in_progress ni volvió a open):
        const stAfterConflict = await inst.engine.status();
        expect(stAfterConflict.brake.state).toBe("half_open");
        expect(stAfterConflict.brake.probe_in_progress).toBe(false);

        // Ahora el plan de prueba sí puede ejecutarse y cerrar el freno:
        const probeRes = await inst.engine.execute(pProbe.plan_id, cluster.confirmer, "test");
        expect(probeRes.status).toBe("aplicado_verificado");
        expect((await inst.engine.status()).brake.state).toBe("closed");
    });

    it("piloto real con extension, submission_lock y solapamiento visibility sección ↔ actividad en esa sección", async () => {
        const cluster = await createSharedCluster({
            courses: { [String(COURSE)]: ["grant_extension", "lock_submissions", "course_visibility"] },
        });
        const inst1 = await cluster.makeInstance({ backend: "kv" });
        const inst2 = await cluster.makeInstance({ backend: "kv" });

        // 1. extension y submission_lock producen comprobante piloto.
        const extPlan = await inst1.engine.plan(
            "extension",
            { course_id: COURSE, assignment_id: W2_ASSIGN, participant_ids: [STUDENT_A], until: new Date((DUE + 86_400) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") },
            "test",
        );
        expect((await inst1.engine.execute(extPlan.plan_id, cluster.confirmer, "test")).status).toBe("aplicado_verificado");
        expect((await inst2.engine.getPlan(extPlan.plan_id)).receipt?.pilot).toBe(true);

        const lockPlan = await inst1.engine.plan(
            "submission_lock",
            { course_id: COURSE, assignment_id: W2_ASSIGN, participant_ids: [STUDENT_B], locked: true },
            "test",
        );
        expect((await inst1.engine.execute(lockPlan.plan_id, cluster.confirmer, "test")).status).toBe("aplicado_verificado");
        expect((await inst2.engine.getPlan(lockPlan.plan_id)).receipt?.pilot).toBe(true);

        // 2. visibility de sección 1 choca con visibility del cmid W2_ASSIGN_CMID (dentro de sección 1).
        const secPlan = await inst1.engine.plan("visibility", { course_id: COURSE, section_numbers: [1], visible: false }, "test");
        const cmPlan = await inst2.engine.plan("visibility", { course_id: COURSE, course_module_ids: [W2_ASSIGN_CMID], visible: false }, "test");

        let entered!: () => void;
        let release!: () => void;
        const enteredP = new Promise<void>((r) => {
            entered = r;
        });
        const barrierP = new Promise<void>((r) => {
            release = r;
        });
        const origDispatch = (inst1.engine as unknown as { dispatch: (item: unknown) => Promise<unknown> }).dispatch.bind(inst1.engine);
        (inst1.engine as unknown as { dispatch: (item: unknown) => Promise<unknown> }).dispatch = async (item) => {
            entered();
            await barrierP;
            return origDispatch(item);
        };

        const secExec = inst1.engine.execute(secPlan.plan_id, cluster.confirmer, "test");
        await enteredP;
        const cmConflict = await errOf(inst2.engine.execute(cmPlan.plan_id, cluster.confirmer, "test"));
        expect(cmConflict.code).toBe("PLAN_STALE");
        expect(cmConflict.details).toMatchObject({ reason: "target_lock_conflict" });
        release();
        expect((await secExec).status).toBe("aplicado_verificado");
    });

    it("allowlist cerrada de pluginfile, bloqueo de redirección a borrador privado y nota explícita en verificación parcial de carpeta", async () => {
        // 1. Allowlist estricta en isPublishedPluginfileUrl:
        expect(isPublishedPluginfileUrl(`${SITE}/webservice/pluginfile.php/42/mod_resource/content/1/guia.pdf`, SITE, "mod_resource")).toBe(true);
        expect(isPublishedPluginfileUrl(`${SITE}/webservice/pluginfile.php/42/mod_folder/content/0/doc.pdf`, SITE, "mod_folder")).toBe(true);
        // Bloquea componente equivocado, borrador directo, percent-encoding, query ?file=, private, traversal y otro origen:
        expect(isPublishedPluginfileUrl(`${SITE}/webservice/pluginfile.php/42/mod_folder/content/1/guia.pdf`, SITE, "mod_resource")).toBe(false);
        expect(isPublishedPluginfileUrl(`${SITE}/webservice/pluginfile.php/42/user/draft/999/guia.pdf`, SITE, "mod_resource")).toBe(false);
        expect(isPublishedPluginfileUrl(`${SITE}/webservice/pluginfile.php/42/user/%64raft/999/guia.pdf`, SITE, "mod_resource")).toBe(false);
        expect(isPublishedPluginfileUrl(`${SITE}/webservice/pluginfile.php/42/mod_resource/content/1/x.pdf?file=/1/user/draft/9/a.pdf`, SITE, "mod_resource")).toBe(false);
        expect(isPublishedPluginfileUrl(`${SITE}/webservice/pluginfile.php/42/user/private/1/guia.pdf`, SITE, "mod_resource")).toBe(false);
        expect(isPublishedPluginfileUrl(`${SITE}/webservice/pluginfile.php/42/mod_resource/content/..%2F..%2Fuser/draft/1/a.pdf`, SITE, "mod_resource")).toBe(false);
        expect(isPublishedPluginfileUrl(`https://otro.example/webservice/pluginfile.php/42/mod_resource/content/1/guia.pdf`, SITE, "mod_resource")).toBe(false);

        // 2. Redirección 302 desde URL publicada hacia /user/draft/: transport.download la bloquea y cae a verificación de metadatos sin descargar borrador.
        const cluster = await createSharedCluster();
        let draftFetched = false;
        const redirectFrom = "/webservice/pluginfile.php/42/mod_resource/content/1/redir.pdf";
        const redirectTo = `${SITE}/webservice/pluginfile.php/1/user/draft/777/privado.pdf`;
        const inst = await cluster.makeInstance({
            backend: "file",
            fetchWrapper: (base) => async (input, init) => {
                const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
                if (url.includes(redirectFrom)) {
                    return new Response(null, { status: 302, headers: { location: redirectTo } });
                }
                if (url.includes("/user/draft/")) {
                    draftFetched = true;
                    return new Response("SECRETO", { status: 200 });
                }
                return base(input, init);
            },
        });
        const origResources = cluster.fake.overrides.get("mod_resource_get_resources_by_courses")!;
        cluster.fake.overrides.set("mod_resource_get_resources_by_courses", (p) => {
            const res = origResources(p) as { resources: { contentfiles: { filename: string; filesize: number }[] }[]; warnings: unknown[] };
            return {
                ...res,
                resources: res.resources.map((r) => ({
                    ...r,
                    contentfiles: r.contentfiles.map((f) => ({ ...f, fileurl: `${SITE}${redirectFrom}` })),
                })),
            };
        });
        const dir = mkdtempSync(join(tmpdir(), "campus-redir-"));
        const redirPdf = join(dir, "redir.pdf");
        writeFileSync(redirPdf, "%PDF-1.4\nredir\n");
        const pRedir = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "resource", name: "Recurso redir", file_path: redirPdf }, "test");
        const rRedir = await inst.engine.execute(pRedir.plan_id, cluster.confirmer, "test");
        expect(draftFetched).toBe(false);
        expect(rRedir.status).toBe("aplicado_verificado");
        expect(rRedir.items[0]?.verification.file_verification_level).toBe("metadata");

        // 3. Carpeta con 2 archivos: 1 con hash distinto y 1 sin fileurl → reporta discrepancia Y nota nombrando el archivo sin verificar por bytes.
        const aPath = join(dir, "uno.pdf");
        const bPath = join(dir, "dos.pdf");
        const bytesA = Buffer.from("%PDF-1.4\nUNO-REAL-111\n");
        const bytesWrong = Buffer.from("%PDF-1.4\nUNO-MALO-999\n");
        writeFileSync(aPath, bytesA);
        writeFileSync(bPath, "%PDF-1.4\nDOS-REAL-222\n");
        const pubFolderUrl = "/webservice/pluginfile.php/55/mod_folder/content/0/uno.pdf";
        cluster.fake.extraFiles.set(pubFolderUrl, bytesWrong);
        const origModedit = cluster.fake.web.pages.get("/course/modedit.php")!;
        cluster.fake.web.pages.set("/course/modedit.php", (q, req) => {
            if (q.add === "folder" || (req.body ?? "").includes("_qf__mod_folder_mod_form")) {
                if (req.method === "GET") {
                    return {
                        body: `<html><body><form action="${SITE}/course/modedit.php" method="post"><input type="hidden" name="course" value="${q.course}"><input type="hidden" name="section" value="${q.section}"><input type="hidden" name="add" value="folder"><input type="hidden" name="sesskey" value="sesskey_sintetico_valido"><input type="hidden" name="_qf__mod_folder_mod_form" value="1"><input type="text" name="name" value=""><textarea name="introeditor[text]"></textarea><input type="hidden" name="introeditor[format]" value="1"><input type="hidden" name="files" value="111"><select name="visible"><option value="1" selected>1</option><option value="0">0</option></select><input type="checkbox" name="coursecontentnotification" value="1"><input type="submit" name="submitbutton" value="Guardar"></form></body></html>`,
                    };
                }
                const b = new URLSearchParams(req.body ?? "");
                const files = cluster.content.drafts.get(Number(b.get("files"))) ?? [];
                cluster.w2.extraModules.push({
                    id: 9981,
                    modname: "folder",
                    name: b.get("name") ?? "",
                    section: 1,
                    visible: false,
                    contents: files.map((f) => ({
                        type: "file",
                        filename: f.filename,
                        filepath: "/",
                        filesize: f.filesize,
                        ...(f.filename === "uno.pdf" ? { fileurl: `${SITE}${pubFolderUrl}` } : {}),
                    })),
                });
                return { status: 303, body: null, headers: { location: `${SITE}/mod/folder/view.php?id=9981` } };
            }
            return origModedit(q, req);
        });
        const pFolder = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "folder", name: "Carpeta parcial", file_paths: [aPath, bPath] }, "test");
        const rFolder = await inst.engine.execute(pFolder.plan_id, cluster.confirmer, "test");
        expect(rFolder.status).toBe("aplicado_con_diferencias");
        expect(rFolder.differences.some((d) => d.field === "file_sha256:uno.pdf")).toBe(true);
        expect(rFolder.items[0]?.verification.note).toMatch(/dos\.pdf/);
    });

    it("activity_files: reemplazo de igual nombre y tamaño sin hash queda aplicado_desconocido (nunca verificado), con hash detecta viejo vs nuevo, y fallo en form_draft limpia sólo el archivo nuevo", async () => {
        const h = await makeWriteHarness({
            policy: {
                courses: { [String(COURSE)]: ["edit_activity"] },
                require_out_of_band_from_risk: "nunca",
                human_in_the_loop_from_risk: "nunca",
            },
        });
        const acts = new SyntheticActivities(h.fake, h.w2);
        const dir = mkdtempSync(join(tmpdir(), "campus-af-rel-"));
        const bytesOld = Buffer.from("%PDF-1.4\nVERSION-VIEJA-01\n");
        const bytesNew = Buffer.from("%PDF-1.4\nVERSION-NUEVA-02\n");
        expect(bytesOld.length).toBe(bytesNew.length);
        const newPdf = join(dir, "apunte.pdf");
        writeFileSync(newPdf, bytesNew);

        const resMod = acts.add({
            kind: "resource",
            name: "Apunte semanal",
            intro: "",
            files: [{ filename: "apunte.pdf", filesize: bytesOld.length }],
        });

        // 1. Sin fileurl disponible: mismo nombre y mismo tamaño que el anterior → NO afirma aplicado_verificado (queda aplicado_desconocido).
        const pMeta = await h.app.engine.plan("activity_files", { course_id: COURSE, course_module_id: resMod.id, add_file_paths: [newPdf] }, "test");
        const rMeta = await h.app.engine.execute(pMeta.plan_id, h.confirmer, "test");
        expect(rMeta.status).toBe("aplicado_desconocido");
        expect(rMeta.items[0]?.verification.file_verification_level).toBe("metadata");
        expect(rMeta.items[0]?.verification.note).toMatch(/mismo nombre y tamaño/i);

        // 2. Con fileurl sirviendo los bytes VIEJOS → detecta discrepancia de SHA-256 (aplicado_con_diferencias).
        const pubPath = "/webservice/pluginfile.php/77/mod_resource/content/2/apunte.pdf";
        h.fake.extraFiles.set(pubPath, bytesOld);
        const origContents = h.fake.overrides.get("core_course_get_contents")!;
        h.fake.overrides.set("core_course_get_contents", (p) => {
            const sections = origContents(p) as { modules: { id: number; contents?: { filename?: string; fileurl?: string }[] }[] }[];
            return sections.map((s) => ({
                ...s,
                modules: s.modules.map((m) =>
                    m.id === resMod.id
                        ? { ...m, contents: (m.contents ?? []).map((f) => ({ ...f, fileurl: `${SITE}${pubPath}` })) }
                        : m,
                ),
            }));
        });
        const pWrong = await h.app.engine.plan("activity_files", { course_id: COURSE, course_module_id: resMod.id, add_file_paths: [newPdf] }, "test");
        const rWrong = await h.app.engine.execute(pWrong.plan_id, h.confirmer, "test");
        expect(rWrong.status).toBe("aplicado_con_diferencias");
        expect(rWrong.differences.some((d) => d.field === "file_sha256:apunte.pdf")).toBe(true);

        // 3. Con fileurl sirviendo los bytes NUEVOS → byte_hash_verified y aplicado_verificado.
        h.fake.extraFiles.set(pubPath, bytesNew);
        const pOk = await h.app.engine.plan("activity_files", { course_id: COURSE, course_module_id: resMod.id, add_file_paths: [newPdf] }, "test");
        const rOk = await h.app.engine.execute(pOk.plan_id, h.confirmer, "test");
        expect(rOk.status).toBe("aplicado_verificado");
        expect(rOk.items[0]?.verification.file_verification_level).toBe("byte_hash_verified");

        // 4. Fallo definitivo en form_draft (carpeta): limpia SÓLO el archivo recién agregado y no borra los preexistentes del borrador.
        const folderMod = acts.add({
            kind: "folder",
            name: "Carpeta existente",
            intro: "",
            files: [{ filename: "existente.pdf", filesize: 12 }],
        });
        const extraFile = join(dir, "nuevo-fallido.pdf");
        writeFileSync(extraFile, "%PDF-1.4\nfallido\n");
        const deletedFromDraft: string[] = [];
        const origDelDraft = h.fake.overrides.get("core_files_delete_draft_files");
        h.fake.overrides.set("core_files_delete_draft_files", (p) => {
            for (let i = 0; p[`files[${i}][filename]`]; i++) deletedFromDraft.push(String(p[`files[${i}][filename]`]));
            return origDelDraft ? origDelDraft(p) : { parentpaths: ["/"], warnings: [] };
        });
        const origModedit = h.fake.web.pages.get("/course/modedit.php")!;
        h.fake.web.pages.set("/course/modedit.php", (q, req) => {
            if (req.method === "POST" && Number(q.update ?? new URLSearchParams(req.body ?? "").get("update")) === folderMod.id) {
                return { body: `<html><body><form><input type="hidden" name="_qf__mod_folder_mod_form" value="1"><span class="error" id="id_error_name">Rechazo de prueba</span></form></body></html>` };
            }
            return origModedit(q, req);
        });
        const pFailDraft = await h.app.engine.plan("activity_files", { course_id: COURSE, course_module_id: folderMod.id, add_file_paths: [extraFile] }, "test");
        const rFailDraft = await h.app.engine.execute(pFailDraft.plan_id, h.confirmer, "test");
        expect(rFailDraft.status).toBe("rechazado_por_moodle");
        expect(deletedFromDraft).toEqual(["nuevo-fallido.pdf"]);
    });

    it("múltiples efectos y deshacer: ids_complete=false, deshacer de evento recurrente tras borrado parcial y renombre, y create_content borrado antes de planUndo", async () => {
        const cluster = await createSharedCluster();
        const inst = await cluster.makeInstance({ backend: "file" });

        // 1. Evento recurrente donde Moodle sólo crea 2 de 3 ocurrencias → ids_complete=false.
        const origCreateEvents = cluster.fake.overrides.get("core_calendar_create_calendar_events")!;
        cluster.fake.overrides.set("core_calendar_create_calendar_events", (p) => {
            // Simular que Moodle creó sólo 2 ocurrencias aunque se pidieron 3.
            return origCreateEvents({ ...p, "events[0][repeats]": "2" });
        });
        const pPartialEv = await inst.engine.plan(
            "calendar_event",
            { course_id: COURSE, name: "Serie incompleta", start: "2027-04-06T10:00", occurrences: 3 },
            "test",
        );
        const rPartialEv = await inst.engine.execute(pPartialEv.plan_id, cluster.confirmer, "test");
        expect(rPartialEv.status).toBe("aplicado_con_diferencias");
        expect(rPartialEv.items[0]?.verification.multi_effect).toMatchObject({
            expected_count: 3,
            observed_count: 2,
            ids_complete: false,
        });
        cluster.fake.overrides.set("core_calendar_create_calendar_events", origCreateEvents);

        // 2. Evento recurrente completo (3 ocurrencias) + un evento ajeno con el mismo nombre:
        //    se borra manualmente la ocurrencia #1 y se renombra la #2 antes de planUndo.
        //    El deshacer debe encontrar #2 y #3 vía confirmed_ids, advertir el renombre, y NO tocar el evento ajeno!
        cluster.w2.events.clear();
        const pFull = await inst.engine.plan(
            "calendar_event",
            { course_id: COURSE, name: "Clase teórica", start: "2027-05-04T10:00", occurrences: 3 },
            "test",
        );
        const rFull = await inst.engine.execute(pFull.plan_id, cluster.confirmer, "test");
        expect(rFull.status).toBe("aplicado_verificado");
        const ids = rFull.items[0]!.verification.multi_effect!.confirmed_ids;
        expect(ids).toHaveLength(3);

        // Agregar evento ajeno con el mismo nombre para probar que nunca se usa fallback por nombre.
        const unrelatedId = 77_777;
        cluster.w2.events.set(unrelatedId, {
            id: unrelatedId,
            name: "Clase teórica",
            description: "",
            courseid: COURSE,
            groupid: 0,
            eventtype: "course",
            timestart: Date.parse("2027-05-04T10:00:00-03:00") / 1000,
            timeduration: 3600,
            visible: 1,
            repeatid: 0,
        });
        // Borrar manualmente la ocurrencia #1 y renombrar la #2:
        cluster.w2.events.delete(ids[0]!);
        cluster.w2.events.get(ids[1]!)!.name = "EXAMEN REPROGRAMADO";

        const undoEv = await inst.engine.planUndo(rFull.action_id, "test");
        if (!undoEv.undoable) throw new Error(undoEv.reason);
        expect(undoEv.plan.items).toHaveLength(2);
        expect(undoEv.plan.items.map((i) => i.target.event_id).sort((a, b) => Number(a) - Number(b))).toEqual([ids[1], ids[2]].sort((a, b) => a! - b!));
        expect(undoEv.plan.warnings.join(" ")).toMatch(/cambiaron de nombre|EXAMEN REPROGRAMADO/i);
        expect(undoEv.plan.summary).toContain("EXAMEN REPROGRAMADO");
        const undoEvRes = await inst.engine.execute(undoEv.plan.plan_id, cluster.confirmer, "test");
        expect(undoEvRes.status).toBe("aplicado_verificado");
        // Sólo borró #2 y #3; el evento ajeno sigue intacto.
        expect(cluster.w2.events.has(unrelatedId)).toBe(true);
        expect(cluster.w2.events.size).toBe(1);

        // 3. create_content borrado en Moodle antes de planUndo → { undoable: false }.
        const pPage = await inst.engine.plan("create_content", { course_id: COURSE, section: 1, type: "page", name: "Página efímera", content: "Hola" }, "test");
        const rPage = await inst.engine.execute(pPage.plan_id, cluster.confirmer, "test");
        expect(rPage.status).toBe("aplicado_verificado");
        const cmid = rPage.moodle_ids.cmid![0]!;
        const idx = cluster.w2.extraModules.findIndex((m) => m.id === cmid);
        cluster.w2.extraModules.splice(idx, 1);

        const undoDeleted = await inst.engine.planUndo(rPage.action_id, "test");
        expect(undoDeleted.undoable).toBe(false);
        if (!undoDeleted.undoable) {
            expect(undoDeleted.reason).toMatch(/borrada|confirmar/i);
        }
    });
});
