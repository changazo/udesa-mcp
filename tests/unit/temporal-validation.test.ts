import { describe, expect, it } from "vitest";
import { CampusError } from "../../src/errors.js";
import { isValidCivilDate, isValidCivilTime, parseIsoWithOffset, parseSince, resolveLocalWallTime } from "../../src/util/time.js";
import { checkWriteForm } from "../../src/write/functions.js";
import { parseLocalDateTime as parseForumLocalDateTime } from "../../src/write/local-time.js";
import { parseLocalDateTime as parseWriteLocalDateTime } from "../../src/write/intents/w2.js";
import { COURSE } from "../fixtures/fake-moodle.js";
import { makeHarness } from "../fixtures/harness.js";
import { makeWriteHarness } from "../fixtures/write-harness.js";

/** Parte II §3.1: validación temporal civil compartida (lecturas + escrituras, DST, bisiestos, rangos). */

const AR_TZ = "America/Argentina/Buenos_Aires";
const NY_TZ = "America/New_York";

describe("Parte II §3.1: invariantes civiles compartidas", () => {
    it("rechaza fechas inexistentes (30/2, 31/4, 29/2 no bisiesto) y acepta 29/2 bisiesto", () => {
        expect(isValidCivilDate(2026, 2, 30)).toBe(false);
        expect(isValidCivilDate(2026, 4, 31)).toBe(false);
        expect(isValidCivilDate(2025, 2, 29)).toBe(false);
        expect(isValidCivilDate(1900, 2, 29)).toBe(false);
        expect(isValidCivilDate(2024, 2, 29)).toBe(true);
        expect(isValidCivilDate(2028, 2, 29)).toBe(true);
        expect(isValidCivilDate(2000, 2, 29)).toBe(true);

        expect(isValidCivilTime(0, 0, 0)).toBe(true);
        expect(isValidCivilTime(23, 59, 59)).toBe(true);
        expect(isValidCivilTime(24, 0, 0)).toBe(false);
        expect(isValidCivilTime(12, 60, 0)).toBe(false);
    });

    it("parseSince rechaza desbordamientos de calendario (fecha corta y con offset) y preserva el control del 2/3 y medianoche local", () => {
        // Control válido del 2 de marzo:
        const march2 = parseSince("2026-03-02", AR_TZ);
        expect(march2).toBe(Date.parse("2026-03-02T03:00:00Z") / 1000);
        // 30 de febrero NO debe desbordarse al 2 de marzo ni aceptarse con offset explícito:
        expect(parseSince("2026-02-30", AR_TZ)).toBeNull();
        expect(parseSince("2026-02-30T00:00:00-03:00", AR_TZ)).toBeNull();
        expect(parseSince("2026-02-30T03:00:00Z", AR_TZ)).toBeNull();
        expect(parseSince("2026-04-31", AR_TZ)).toBeNull();
        expect(parseSince("2026-04-31T10:00:00-03:00", AR_TZ)).toBeNull();
        expect(parseSince("2025-02-29", AR_TZ)).toBeNull();
        expect(parseSince("2025-02-29T12:00:00Z", AR_TZ)).toBeNull();
        // Offset fuera de rango también se rechaza:
        expect(parseIsoWithOffset("2026-03-02T10:00:00+25:00")).toBeNull();
        expect(parseIsoWithOffset("2026-03-02T10:00:00-03:75")).toBeNull();
        // Variantes válidas preservadas: 29/2 bisiesto, medianoche local, offset explícito y fracción de segundos:
        expect(parseSince("2024-02-29", AR_TZ)).toBe(Date.parse("2024-02-29T03:00:00Z") / 1000);
        expect(parseSince("2028-02-29", AR_TZ)).toBe(Date.parse("2028-02-29T03:00:00Z") / 1000);
        expect(parseSince("2028-02-29T00:00:00-03:00", AR_TZ)).toBe(Date.parse("2028-02-29T03:00:00Z") / 1000);
        expect(parseSince("2026-03-02T12:30:15.500Z", AR_TZ)).toBe(Date.parse("2026-03-02T12:30:15Z") / 1000);
        expect(parseSince("2026-03-02T10:00:00", AR_TZ)).toBeNull(); // sin zona se sigue rechazando
    });

    it("DST: rechaza hora inexistente (spring-forward gap) y aplica política determinista en hora repetida (fall-back) sin cambiar la zona del perfil", () => {
        // America/New_York adelanta el reloj el 2026-03-08 de 01:59 EST a 03:00 EDT → 02:30 no existe.
        const gap = resolveLocalWallTime({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, NY_TZ);
        expect(gap).toEqual({ ok: false, reason: "dst_gap" });
        expect(parseWriteLocalDateTime("2026-03-08T02:30", NY_TZ)).toBeNull();
        expect(() => parseForumLocalDateTime("2026-03-08T02:30", NY_TZ, "display_start")).toThrow(CampusError);

        // America/New_York atrasa el reloj el 2026-11-01 de 01:59 EDT (-04:00) a 01:00 EST (-05:00) → 01:30 ocurre dos veces.
        const earlier = resolveLocalWallTime({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NY_TZ, "earlier");
        const later = resolveLocalWallTime({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NY_TZ, "later");
        const rejected = resolveLocalWallTime({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NY_TZ, "reject");
        expect(earlier.ok && earlier.ambiguous).toBe(true);
        expect(later.ok && later.ambiguous).toBe(true);
        if (earlier.ok && later.ok) {
            expect(earlier.unix).toBe(Date.parse("2026-11-01T05:30:00Z") / 1000); // -04:00 (primera ocurrencia)
            expect(later.unix).toBe(Date.parse("2026-11-01T06:30:00Z") / 1000); // -05:00 (segunda ocurrencia)
            expect(later.unix - earlier.unix).toBe(3600);
        }
        expect(rejected).toEqual({ ok: false, reason: "dst_ambiguous" });
        // Por defecto, los parsers de escritura usan política determinista "earlier":
        expect(parseWriteLocalDateTime("2026-11-01T01:30", NY_TZ)).toBe(Date.parse("2026-11-01T05:30:00Z") / 1000);
        expect(parseForumLocalDateTime("2026-11-01T01:30", NY_TZ, "display_start").unix).toBe(Date.parse("2026-11-01T05:30:00Z") / 1000);
    });

    it("parseLocalDateTime de escrituras (w2 y local-time) rechaza 30/2, 31/4, 29/2 no bisiesto (local y con offset) y acepta 29/2 bisiesto", () => {
        for (const bad of ["2026-02-30T10:00", "2026-02-30T10:00:00-03:00", "2026-04-31T09:00", "2026-04-31T09:00:00Z", "2025-02-29T00:00", "2025-02-29T00:00:00-03:00"]) {
            expect(parseWriteLocalDateTime(bad, AR_TZ), bad).toBeNull();
        }
        expect(parseWriteLocalDateTime("2028-02-29T00:00", AR_TZ)).toBe(Date.parse("2028-02-29T03:00:00Z") / 1000);
        expect(parseWriteLocalDateTime("2028-02-29T00:00:00-03:00", AR_TZ)).toBe(Date.parse("2028-02-29T03:00:00Z") / 1000);
        expect(parseWriteLocalDateTime("2026-03-02T00:00", AR_TZ)).toBe(Date.parse("2026-03-02T03:00:00Z") / 1000);
        expect(parseForumLocalDateTime("2028-02-29T00:00", AR_TZ, "x").unix).toBe(Date.parse("2028-02-29T03:00:00Z") / 1000);
    });
});

describe("Parte II §3.1: rechazo en lecturas y planificación de escrituras (cero planes ejecutables con fechas inexistentes)", () => {
    it("lecturas de calendario, actualizaciones y avisos rechazan 30/2, 31/4, 29/2 no bisiesto y rangos invertidos", async () => {
        const h = await makeHarness();
        const codeOf = async (p: Promise<unknown>) => p.then(() => "OK", (e) => (e instanceof CampusError ? e.code : "OTHER"));

        expect(await codeOf(h.app.service.listEvents({ course_id: COURSE, from: "2026-02-30", to: "2026-03-10" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.listEvents({ course_id: COURSE, from: "2026-04-31", to: "2026-05-10" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.listEvents({ course_id: COURSE, from: "2025-02-29", to: "2025-03-05" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.listEvents({ course_id: COURSE, from: "2026-03-10", to: "2026-03-02" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.getCourseUpdates({ course_id: COURSE, since: "2026-02-30" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.getCourseUpdates({ course_id: COURSE, since: "2026-02-30T10:00:00-03:00" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.listAnnouncements({ course_id: COURSE, since: "2026-02-30" }))).toBe("POLICY_DENIED");

        // Control válido: 2/3 y 29/2 bisiesto se aceptan.
        expect(await codeOf(h.app.service.getCourseUpdates({ course_id: COURSE, since: "2026-03-02" }))).toBe("OK");
        expect(await codeOf(h.app.service.getCourseUpdates({ course_id: COURSE, since: "2024-02-29" }))).toBe("OK");
    });

    it("planificación de evento de calendario rechaza fechas inexistentes (local y con offset) sin guardar plan ni emitir mutación", async () => {
        const w = await makeWriteHarness({ policy: { courses: { [String(COURSE)]: ["calendar_event"] } } });
        const beforeWrites = w.app.transport.writesSent;
        await expect(
            w.app.engine.plan("calendar_event", { course_id: COURSE, name: "Clase inválida 1", start: "2027-02-30T10:00" }, "test"),
        ).rejects.toMatchObject({ code: "WRITE_NOT_ALLOWED" });
        await expect(
            w.app.engine.plan("calendar_event", { course_id: COURSE, name: "Clase inválida 2", start: "2027-02-30T10:00:00-03:00" }, "test"),
        ).rejects.toMatchObject({ code: "WRITE_NOT_ALLOWED" });
        await expect(
            w.app.engine.plan("calendar_event", { course_id: COURSE, name: "Clase inválida 3", start: "2027-04-31T10:00" }, "test"),
        ).rejects.toMatchObject({ code: "WRITE_NOT_ALLOWED" });
        await expect(
            w.app.engine.plan("calendar_event", { course_id: COURSE, name: "Clase inválida 4", start: "2027-02-29T10:00" }, "test"),
        ).rejects.toMatchObject({ code: "WRITE_NOT_ALLOWED" });

        // Ningún plan ejecutable quedó guardado ni se emitió ninguna mutación.
        expect(await w.app.engine.pending()).toHaveLength(0);
        expect(w.app.transport.writesSent).toBe(beforeWrites);

        // Control válido: el 2/3 real y 29/2 bisiesto sí arman plan con el instante exacto.
        const okPlan = await w.app.engine.plan("calendar_event", { course_id: COURSE, name: "Control 2/3", start: "2027-03-02T10:00:00-03:00" }, "test");
        expect(okPlan.plan_id).toMatch(/^pl_/);
        const leapPlan = await w.app.engine.plan("calendar_event", { course_id: COURSE, name: "Control bisiesto", start: "2028-02-29T10:00" }, "test");
        expect(leapPlan.plan_id).toMatch(/^pl_/);
    });

    it("bordes civiles y DST: años extremos, segundos intercalares, husos con saltos de 30 min / medianoche y huso inválido", () => {
        // Años fuera de 1..9999 y quirk de Date.UTC(0..99)
        expect(isValidCivilDate(-1, 1, 1)).toBe(false);
        expect(isValidCivilDate(0, 1, 1)).toBe(false);
        expect(isValidCivilDate(10000, 1, 1)).toBe(false);
        expect(isValidCivilDate(100, 2, 29)).toBe(false); // 100 no es bisiesto (divisible por 100, no por 400)
        expect(isValidCivilDate(400, 2, 29)).toBe(true);
        expect(isValidCivilDate(9999, 12, 31)).toBe(true);
        expect(parseIsoWithOffset("2026-06-30T23:59:60Z")).toBeNull(); // segundo intercalar rechazado

        // Huso horario inválido devuelve razón tipada en vez de lanzar RangeError no controlado
        expect(resolveLocalWallTime({ year: 2026, month: 3, day: 2, hour: 10, minute: 0 }, "Invalid/Zone")).toEqual({ ok: false, reason: "invalid_timezone" });
        expect(parseSince("2026-03-02", "Invalid/Zone")).toBeNull();

        // Husos no múltiplos de 60 min y DST de 30 min (Lord Howe: +10:30 ↔ +11:00)
        const kolkata = resolveLocalWallTime({ year: 2026, month: 3, day: 2, hour: 10, minute: 0 }, "Asia/Kolkata");
        expect(kolkata.ok && kolkata.unix).toBe(Date.parse("2026-03-02T04:30:00Z") / 1000);
        const chatham = resolveLocalWallTime({ year: 2026, month: 6, day: 1, hour: 12, minute: 45 }, "Pacific/Chatham");
        expect(chatham.ok && chatham.unix).toBe(Date.parse("2026-06-01T00:00:00Z") / 1000);
        // Australia/Lord_Howe adelanta 30 min el primer domingo de octubre (2026-10-04 02:00 → 02:30): 02:15 no existe
        expect(resolveLocalWallTime({ year: 2026, month: 10, day: 4, hour: 2, minute: 15 }, "Australia/Lord_Howe")).toEqual({ ok: false, reason: "dst_gap" });

        // Fecha corta en zona con salto DST a medianoche: America/Santiago 2026-09-06 (00:00 → 01:00) y America/Havana 2026-03-08 (00:00 → 01:00)
        expect(parseSince("2026-09-06", "America/Santiago")).toBe(Date.parse("2026-09-06T04:00:00Z") / 1000);
        expect(parseSince("2026-03-08", "America/Havana")).toBe(Date.parse("2026-03-08T05:00:00Z") / 1000);
        // Pero una hora local explícita dentro de ese hueco sí se rechaza:
        expect(resolveLocalWallTime({ year: 2026, month: 9, day: 6, hour: 0, minute: 15 }, "America/Santiago")).toEqual({ ok: false, reason: "dst_gap" });
        expect(parseWriteLocalDateTime("1999-12-31T10:00", AR_TZ)).toBeNull();
        expect(parseWriteLocalDateTime("2100-01-01T10:00", AR_TZ)).toBeNull();
    });

    it("campus_get_attendance rechaza fechas civiles inexistentes y rangos invertidos antes de llamar a Moodle", async () => {
        const h = await makeHarness();
        const codeOf = async (p: Promise<unknown>) => p.then(() => "OK", (e) => (e instanceof CampusError ? e.code : "OTHER"));
        // Precalentar verificación de curso para contar llamadas limpias
        await h.app.service.listEvents({ course_id: COURSE });
        const callsBefore = h.fake.calls.length;
        expect(await codeOf(h.app.service.getAttendance({ course_id: COURSE, include_history: true, from: "2026-02-30", to: "2026-03-10" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.getAttendance({ course_id: COURSE, include_history: true, from: "2026-04-31", to: "2026-05-10" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.getAttendance({ course_id: COURSE, include_history: true, from: "2025-02-29", to: "2025-03-05" }))).toBe("POLICY_DENIED");
        expect(await codeOf(h.app.service.getAttendance({ course_id: COURSE, include_history: true, from: "2026-09-10", to: "2026-09-01" }))).toBe("POLICY_DENIED");
        expect(h.fake.calls.length).toBe(callsBefore);
    });

    it("checkWriteForm rechaza selectores <prefijo>[day|month|year] con fecha inexistente y acepta bisiesto válido", () => {
        expect(() =>
            checkWriteForm("attendance_session_add", {
                "sessiondate[day]": "30",
                "sessiondate[month]": "2",
                "sessiondate[year]": "2026",
                "sestime[starthour]": "10",
                "sestime[startminute]": "0",
                "sestime[endhour]": "12",
                "sestime[endminute]": "0",
                "sdescription[text]": "",
                "sdescription[format]": "1",
            }),
        ).toThrow(/fecha civil inexistente/i);

        expect(() =>
            checkWriteForm("attendance_session_add", {
                "sessiondate[day]": "29",
                "sessiondate[month]": "2",
                "sessiondate[year]": "2028",
                "sestime[starthour]": "10",
                "sestime[startminute]": "0",
                "sestime[endhour]": "12",
                "sestime[endminute]": "0",
                "sdescription[text]": "",
                "sdescription[format]": "1",
            }),
        ).not.toThrow();
    });
});
