import { describe, expect, it } from "vitest";
import { CampusError } from "../../src/errors.js";
import { COURSE, NOW_UNIX, OTHER_COURSE, USER_ID } from "../fixtures/fake-moodle.js";
import { SyntheticW2 } from "../fixtures/fake-w2.js";
import { makeHarness } from "../fixtures/harness.js";

/**
 * Parte II §4: lecturas parciales honestas con cobertura estructurada por componente,
 * regresiones de calendario grupal / actualizaciones no soportadas y continuación verificable
 * ante fallo en medio de la paginación de anuncios.
 */

async function codeOf(p: Promise<unknown>) {
    try {
        await p;
        return "NO_ERROR";
    } catch (e) {
        return e instanceof CampusError ? e.code : `OTHER:${(e as Error).message}`;
    }
}

describe("Parte II §4: campus_list_resources con cobertura por componente", () => {
    it("si Moodle devuelve páginas y enlaces pero falla archivos: conserva ambos y marca files como failed (NO vacío)", async () => {
        const h = await makeHarness();
        h.fake.overrides.set("mod_resource_get_resources_by_courses", () => ({
            exception: "moodle_exception",
            errorcode: "nopermissions",
            message: "No se puede leer mod_resource",
        }));
        const r = await h.app.service.listResources(COURSE);
        expect(r.data.pages.length).toBeGreaterThan(0);
        expect(r.data.urls.length).toBeGreaterThan(0);
        expect(r.data.files).toEqual([]);
        expect(r.coverage.complete).toBe(false);
        expect(r.coverage.has_more).toBe(false);
        expect(r.coverage.next_cursor).toBeNull();
        expect(r.coverage.components).toMatchObject({
            pages: { status: "complete", count: r.data.pages.length },
            urls: { status: "complete", count: r.data.urls.length },
            files: { status: "failed", count: null, error_code: "MOODLE_PERMISSION_DENIED" },
        });
        expect(r.source.wsfunctions).toEqual(["mod_page_get_pages_by_courses", "mod_url_get_urls_by_courses"]);
        expect(r.warnings.join(" ")).toMatch(/archivos.*NO significa que no haya/i);
    });

    it("distingue vacío confirmado (empty_confirmed) de fallo (failed)", async () => {
        const h = await makeHarness();
        h.fake.overrides.set("mod_url_get_urls_by_courses", () => ({ urls: [], warnings: [] }));
        const r = await h.app.service.listResources(COURSE);
        expect(r.coverage.complete).toBe(true);
        expect(r.coverage.components).toMatchObject({
            pages: { status: "complete" },
            urls: { status: "empty_confirmed", count: 0 },
            files: { status: "complete" },
        });
    });

    it("si las tres fuentes fallan, devuelve error tipado sin contenido", async () => {
        const h = await makeHarness();
        const fail = () => ({ exception: "moodle_exception", errorcode: "dmlreadexception", message: "DB error" });
        h.fake.overrides.set("mod_page_get_pages_by_courses", fail);
        h.fake.overrides.set("mod_url_get_urls_by_courses", fail);
        h.fake.overrides.set("mod_resource_get_resources_by_courses", fail);
        expect(await codeOf(h.app.service.listResources(COURSE))).toBe("MOODLE_ERROR");
    });

    it("si falla la autorización global o el token es rechazado en una subconsulta, cierra acceso sin exponer resultados", async () => {
        const h = await makeHarness();
        expect(await codeOf(h.app.service.listResources(OTHER_COURSE))).toBe("POLICY_DENIED");

        h.fake.overrides.set("mod_resource_get_resources_by_courses", () => ({
            exception: "moodle_exception",
            errorcode: "invalidtoken",
            message: "Invalid token",
        }));
        expect(await codeOf(h.app.service.listResources(COURSE))).toBe("AUTH_REQUIRED");
    });

    it("si una fuente da NETWORK_ERROR y otra falla con IDENTITY_MISMATCH, aborta cerrado sin exponer resultados parciales", async () => {
        const h = await makeHarness();
        const { createApp } = await import("../../src/app.js");
        const { createLogger } = await import("../../src/util/logger.js");
        const origFetch = h.fake.fetch;
        const app = createApp({
            profile: h.profile,
            secrets: h.secrets,
            metadata: h.metadata,
            logger: createLogger(() => {}),
            fetch: async (input, init) => {
                const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
                if (body.includes("mod_url_get_urls_by_courses")) return new Response("Service Unavailable", { status: 503 });
                return origFetch(input, init);
            },
        });
        // Simular rechazo de identidad al intentar leer archivos
        const origCall = app.session.transport.call.bind(app.session.transport);
        app.session.transport.call = async (fn, params, schema) => {
            if (fn === "mod_resource_get_resources_by_courses") {
                throw new CampusError("IDENTITY_MISMATCH", "La cuenta autenticada cambió durante la lectura.");
            }
            return origCall(fn, params, schema);
        };
        expect(await codeOf(app.service.listResources(COURSE))).toBe("IDENTITY_MISMATCH");
    });
});

describe("Parte II §4: campus_get_course_overview conserva tipos ya leídos ante NETWORK_ERROR", () => {
    it("si falla un tipo por error de red (NETWORK_ERROR) conserva los tipos ya leídos y registra cobertura por componente", async () => {
        const h = await makeHarness();
        // Provocar 503 persistente sólo para modname=quiz (el transporte agota reintentos → NETWORK_ERROR).
        const origFetch = h.fake.fetch;
        const appWithNetFail = await (async () => {
            const { createApp } = await import("../../src/app.js");
            const { createLogger } = await import("../../src/util/logger.js");
            const a = createApp({
                profile: h.profile,
                secrets: h.secrets,
                metadata: h.metadata,
                logger: createLogger(() => {}),
                fetch: async (input, init) => {
                    const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
                    if (body.includes("core_courseformat_get_overview_information") && body.includes("modname=quiz")) {
                        return new Response("Service Unavailable", { status: 503 });
                    }
                    return origFetch(input, init);
                },
            });
            return a;
        })();

        const r = await appWithNetFail.service.getCourseOverview({ course_id: COURSE });
        expect(r.data.types.map((t) => t.modname)).toEqual(["assign"]);
        expect(r.coverage.complete).toBe(false);
        expect(r.coverage.components?.assign).toMatchObject({ status: "complete" });
        expect(r.coverage.components?.quiz).toMatchObject({ status: "failed", error_code: "NETWORK_ERROR" });
        expect(r.warnings.join(" ")).toMatch(/No se pudo leer el resumen de «quiz» \(NETWORK_ERROR\)/);
    });

    it("si falla el único tipo pedido o todos los tipos, devuelve error tipado sin lista vacía", async () => {
        const h = await makeHarness();
        h.fake.overrides.set("core_courseformat_get_overview_information", () => ({
            exception: "moodle_exception",
            errorcode: "dmlreadexception",
            message: "fallo",
        }));
        expect(await codeOf(h.app.service.getCourseOverview({ course_id: COURSE, modname: "assign" }))).toBe("MOODLE_ERROR");
        expect(await codeOf(h.app.service.getCourseOverview({ course_id: COURSE }))).toBe("MOODLE_ERROR");
    });

    it("curso sin actividades resumibles marca complete=true sin inventar wsfunctions; AUTH_REQUIRED en un tipo cierra acceso", async () => {
        const h = await makeHarness();
        h.fake.overrides.set("core_course_get_contents", () => [
            { id: 100, section: 0, name: "General", visible: 1, uservisible: true, summary: "", summaryformat: 1, modules: [] },
        ]);
        const empty = await h.app.service.getCourseOverview({ course_id: COURSE });
        expect(empty.coverage.complete).toBe(true);
        expect(empty.data.types).toEqual([]);
        expect(empty.source.wsfunctions).toEqual(["core_course_get_contents"]);

        const h2 = await makeHarness();
        h2.fake.overrides.set("core_courseformat_get_overview_information", (p) => {
            if (p.modname === "quiz") {
                return { exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" };
            }
            return undefined;
        });
        expect(await codeOf(h2.app.service.getCourseOverview({ course_id: COURSE }))).toBe("AUTH_REQUIRED");
    });
});

describe("Parte II §4: regresiones de calendario grupal y actualizaciones no soportadas", () => {
    it("calendario: si falla la vista mensual de grupos, conserva eventos generales, marca coverage.complete=false y propaga cobertura parcial a listPending", async () => {
        const h = await makeHarness();
        const w2 = new SyntheticW2(h.fake);
        await h.app.session.verify(); // refrescar lista de funciones tras adjuntar SyntheticW2
        w2.events.set(7002, {
            id: 7002,
            name: "Entrega general",
            description: "",
            courseid: COURSE,
            groupid: 0,
            userid: USER_ID,
            repeatid: 0,
            eventtype: "course",
            timestart: NOW_UNIX + 5 * 86_400,
            timeduration: 3600,
        });
        h.fake.overrides.set("core_calendar_get_calendar_monthly_view", () => ({
            exception: "moodle_exception",
            errorcode: "dmlreadexception",
            message: "Error en vista mensual",
        }));
        const ev = await h.app.service.listEvents({ course_id: COURSE });
        expect(ev.data.events.length).toBeGreaterThan(0);
        expect(ev.coverage.complete).toBe(false);
        expect(ev.coverage.components).toMatchObject({
            course_events: { status: "complete" },
            group_events: { status: "failed", error_code: "MOODLE_ERROR" },
        });
        expect(ev.warnings.join(" ")).toMatch(/eventos de grupo/i);

        // Consumidor existente: listPending y listAttendanceSessions no ocultan cobertura parcial de listEvents como completa.
        const pending = await h.app.service.listPending({});
        expect(pending.coverage.complete).toBe(false);
        expect(pending.warnings.join(" ")).toMatch(/eventos/i);
        expect(pending.warnings.join(" ")).not.toContain("..");

        const att = await h.app.service.listAttendanceSessions({ course_id: COURSE });
        expect(att.coverage.complete).toBe(false);
        expect(att.coverage.components?.group_events?.status).toBe("failed");

        // Si falla la lista de grupos (no la vista mensual), la advertencia identifica el paso real y no declara wsfunctions fallidas.
        h.fake.overrides.set("core_group_get_course_groups", () => ({
            exception: "moodle_exception",
            errorcode: "dmlreadexception",
            message: "Error grupos",
        }));
        const evGroupsFail = await h.app.service.listEvents({ course_id: COURSE });
        expect(evGroupsFail.coverage.complete).toBe(false);
        expect(evGroupsFail.warnings.join(" ")).toMatch(/lista de grupos del curso/);
        expect(evGroupsFail.source.wsfunctions).toEqual(["core_calendar_get_calendar_events"]);

        // listPending falla cerrado ante IDENTITY_MISMATCH (nunca lo degrada a fallo parcial).
        const hId = await makeHarness();
        const origCall = hId.app.session.transport.call.bind(hId.app.session.transport);
        hId.app.session.transport.call = async (fn, params, schema) => {
            if (fn === "mod_assign_get_assignments") throw new CampusError("IDENTITY_MISMATCH", "Cuenta inesperada");
            return origCall(fn, params, schema);
        };
        expect(await codeOf(hId.app.service.listPending({}))).toBe("IDENTITY_MISMATCH");
    });

    it("actualizaciones: si Moodle devuelve >5 advertencias de módulos no soportados, marca complete=false y NO trunca coverage.detail.omitted", async () => {
        const h = await makeHarness();
        const moodleWarnings = Array.from({ length: 8 }, (_, i) => ({
            item: "module",
            itemid: 9500 + i,
            warningcode: "moduleunsupported",
            message: `El módulo ${9500 + i} no admite consulta de actualizaciones`,
        }));
        h.fake.overrides.set("core_course_get_updates_since", () => ({
            instances: [],
            warnings: moodleWarnings,
        }));
        const r = await h.app.service.getCourseUpdates({ course_id: COURSE, since: "2026-09-01" });
        expect(r.coverage.complete).toBe(false);
        expect(r.coverage.components?.unsupported_or_warned_modules).toMatchObject({ status: "failed", count: 8 });
        // Las advertencias de texto se acotan, pero la cobertura estructurada conserva las 8 entradas sin truncar.
        expect(r.coverage.detail?.omitted).toHaveLength(8);
        expect(r.warnings.join(" ")).toMatch(/8 advertencias en total/);
    });
});

describe("Parte II §4: continuación verificable ante fallo en listAnnouncements", () => {
    it("fallo en la segunda página (donde está el único aviso buscado): conserva prefijo de página 1, emite retry_cursor vinculado y reanuda sin repetir ni omitir", async () => {
        const h = await makeHarness();
        // 30 discusiones: las 25 de página 0 son viejas, la discusión buscada (#29) está en página 1.
        const recentUnix = Math.floor(Date.now() / 1000) + 1000;
        const target = h.fake.discussions[29]!;
        let failPage1 = true;
        h.fake.overrides.set("mod_forum_get_forum_discussions", (params) => {
            const page = Number(params.page);
            if (page === 1 && failPage1) {
                return { exception: "moodle_exception", errorcode: "dmlreadexception", message: "Error temporal en página 2" };
            }
            return { discussions: h.fake.discussions.slice(page * 25, (page + 1) * 25), warnings: [] };
        });

        // Primera llamada: lee página 0 (25 avisos), falla en página 1 → NO descarta los 25 avisos y devuelve retry_cursor separado de next_cursor.
        const first = await h.app.service.listAnnouncements({ course_id: COURSE, limit: 50 });
        expect(first.data.announcements).toHaveLength(25);
        expect(first.coverage.complete).toBe(false);
        expect(first.coverage.has_more).toBeNull();
        expect(first.coverage.next_cursor).toBeNull();
        expect(first.coverage.cursor_kind).toBe("retry_after_failure");
        expect(first.coverage.retry_cursor).toBeTruthy();
        expect(first.coverage.components?.announcements).toMatchObject({ status: "partial", count: 25, error_code: "MOODLE_ERROR" });

        // El cursor está vinculado a curso, foro, límite y filtro since: cambiar cualquiera es rechazado.
        expect(await codeOf(h.app.service.listAnnouncements({ course_id: OTHER_COURSE, cursor: first.coverage.retry_cursor! }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.listAnnouncements({ course_id: COURSE, cursor: first.coverage.retry_cursor!, limit: 10 }))).toBe("POLICY_DENIED");
        expect(
            await codeOf(
                h.app.service.listAnnouncements({
                    course_id: COURSE,
                    cursor: first.coverage.retry_cursor!,
                    since: new Date(recentUnix * 1000).toISOString().slice(0, 10),
                }),
            ),
        ).toBe("POLICY_DENIED");

        // Reintentar mientras página 2 sigue fallando (sin prefijo nuevo) propaga el error tipado.
        expect(await codeOf(h.app.service.listAnnouncements({ course_id: COURSE, cursor: first.coverage.retry_cursor! }))).toBe("MOODLE_ERROR");

        // Reanudar cuando la página 2 se recupera: devuelve los 5 avisos restantes (incluyendo el buscado), sin duplicar ni omitir, y NO afirma complete=true desde el inicio.
        failPage1 = false;
        const resumed = await h.app.service.listAnnouncements({ course_id: COURSE, cursor: first.coverage.retry_cursor!, limit: 50 });
        expect(resumed.data.announcements).toHaveLength(5);
        expect(resumed.data.announcements.map((a) => a.ref.discussion_id)).toContain(target.discussion);
        expect(resumed.coverage.has_more).toBe(false);
        expect(resumed.coverage.complete).toBe(false); // tramo reanudado ≠ cobertura completa desde el inicio
        expect(resumed.coverage.cursor_kind).toBeNull();
        expect(resumed.warnings.join(" ")).toMatch(/no certifica por sí solo cobertura completa/i);

        const combinedIds = [...first.data.announcements, ...resumed.data.announcements].map((a) => a.ref.discussion_id);
        expect(combinedIds).toHaveLength(30);
        expect(new Set(combinedIds).size).toBe(30);
    });

    it("si los offsets cambian entre el fallo y la reanudación, deduplica el borde repetido y marca inconsistent=true", async () => {
        const h = await makeHarness();
        let stage: "fail_p1" | "shifted_p1" = "fail_p1";
        const all = [...h.fake.discussions]; // 30 discusiones
        h.fake.overrides.set("mod_forum_get_forum_discussions", (params) => {
            const page = Number(params.page);
            if (stage === "fail_p1") {
                if (page === 0) return { discussions: all.slice(0, 25), warnings: [] };
                return { exception: "moodle_exception", errorcode: "dmlreadexception", message: "fallo p1" };
            }
            // Se insertó un aviso nuevo arriba: el último elemento de p0 (all[24]) ahora aparece primero en p1.
            return { discussions: [all[24]!, ...all.slice(25, 30)], warnings: [] };
        });

        const first = await h.app.service.listAnnouncements({ course_id: COURSE, limit: 50 });
        expect(first.data.announcements).toHaveLength(25);
        stage = "shifted_p1";

        const resumed = await h.app.service.listAnnouncements({ course_id: COURSE, cursor: first.coverage.retry_cursor!, limit: 50 });
        expect(resumed.coverage.inconsistent).toBe(true);
        expect(resumed.coverage.complete).toBe(false);
        // El aviso de borde (all[24]) NO se duplica en el segundo tramo:
        expect(resumed.data.announcements.map((a) => a.ref.discussion_id)).not.toContain(all[24]!.discussion);
        expect(resumed.data.announcements).toHaveLength(5);
        expect(resumed.warnings.join(" ")).toMatch(/corrimiento de offsets/i);
    });

    it("fallo en la primera página (sin prefijo previo) sigue devolviendo error tipado, nunca lista vacía", async () => {
        const h = await makeHarness();
        h.fake.overrides.set("mod_forum_get_forum_discussions", () => ({
            exception: "moodle_exception",
            errorcode: "dmlreadexception",
            message: "Error en página 1",
        }));
        expect(await codeOf(h.app.service.listAnnouncements({ course_id: COURSE, limit: 50 }))).toBe("MOODLE_ERROR");
    });

    it("borrado anterior en corte offset > 0 realinea por borde sin omitir el siguiente aviso ni duplicar, y rechaza cursores manipulados", async () => {
        const h = await makeHarness();
        const all = [...h.fake.discussions]; // 30 discusiones
        let deletedEarlier = false;
        h.fake.overrides.set("mod_forum_get_forum_discussions", (params) => {
            const page = Number(params.page);
            const src = deletedEarlier ? [all[0]!, all[1]!, ...all.slice(3)] : all; // se borró all[2] antes de la reanudación
            return { discussions: src.slice(page * 25, (page + 1) * 25), warnings: [] };
        });

        const page1 = await h.app.service.listAnnouncements({ course_id: COURSE, limit: 10 });
        expect(page1.data.announcements).toHaveLength(10);
        expect(page1.coverage.next_cursor).toBeTruthy();
        expect(page1.coverage.cursor_kind).toBe("pagination");

        deletedEarlier = true;
        const page2 = await h.app.service.listAnnouncements({ course_id: COURSE, cursor: page1.coverage.next_cursor! });
        expect(page2.coverage.inconsistent).toBe(true);
        // El aviso #11 (all[10]) NO se pierde pese al corrimiento hacia atrás tras borrar all[2]:
        expect(page2.data.announcements[0]!.ref.discussion_id).toBe(all[10]!.discussion);
        const ids = [...page1.data.announcements, ...page2.data.announcements].map((a) => a.ref.discussion_id);
        expect(new Set(ids).size).toBe(ids.length);

        // Cursores manipulados (tipos faltantes, offset fuera de página, campos extra) se rechazan con POLICY_DENIED
        const encode = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
        for (const bad of [
            encode({ v: 1, c: COURSE, f: 300, p: 0, o: null, s: null, l: 10 }),
            encode({ v: 1, c: COURSE, f: 300, o: 0, s: null, l: 10 }),
            encode({ v: 1, c: COURSE, f: 300, p: 0, o: 99, s: null, l: 10 }),
            encode({ v: 1, c: COURSE, f: 300, p: 0, o: 0, s: null, l: 10, extra: 1 }),
        ]) {
            expect(await codeOf(h.app.service.listAnnouncements({ course_id: COURSE, cursor: bad }))).toBe("POLICY_DENIED");
        }
    });
});
