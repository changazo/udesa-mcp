/**
 * Fechas de Moodle: segundos Unix. `0`, null o ausente significan "sin fecha", nunca 1970 (DATA-02).
 * Validación temporal civil compartida (Parte II §3.1): siempre valida año, mes, día y hora reales
 * ANTES de convertir a un instante, evitando desbordamientos silenciosos (p. ej. 2026-02-30 → 2026-03-02).
 */
export interface SourceDate {
    /** Valor tal como lo dio Moodle. */
    unix: number;
    iso_utc: string;
    /** Presentación en la zona del perfil, con offset. */
    local: string;
}

export function sourceDate(unix: unknown, timeZone: string): SourceDate | null {
    if (typeof unix !== "number" || !Number.isFinite(unix) || unix <= 0) return null;
    const d = new Date(unix * 1000);
    return { unix, iso_utc: d.toISOString(), local: formatLocal(d, timeZone) };
}

export function formatLocal(d: Date, timeZone: string): string {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
        timeZoneName: "longOffset",
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const offset = get("timeZoneName").replace("GMT", "") || "+00:00";
    return `${get("year").padStart(4, "0")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}${offset}`;
}

export function isValidTimeZone(tz: string): boolean {
    try {
        new Intl.DateTimeFormat("en", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/** Verifica que (year, month, day) exista realmente en el calendario gregoriano (años 0001–9999, sin desbordamientos). */
export function isValidCivilDate(year: number, month: number, day: number): boolean {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
    if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(0);
    d.setUTCFullYear(year, month - 1, day);
    d.setUTCHours(0, 0, 0, 0);
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** Verifica que (hour, minute, second) sea una hora civil válida (00:00:00–23:59:59). */
export function isValidCivilTime(hour: number, minute: number, second = 0): boolean {
    return (
        Number.isInteger(hour) &&
        Number.isInteger(minute) &&
        Number.isInteger(second) &&
        hour >= 0 &&
        hour <= 23 &&
        minute >= 0 &&
        minute <= 59 &&
        second >= 0 &&
        second <= 59
    );
}

/** Parsea un offset ISO (`Z` o `±HH:MM`) a minutos respecto de UTC; null si es inválido. */
export function parseOffsetMinutes(offset: string): number | null {
    if (offset === "Z") return 0;
    const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
    if (!m) return null;
    const hh = Number(m[2]);
    const mm = Number(m[3]);
    if (hh > 23 || mm > 59) return null;
    const total = hh * 60 + mm;
    return m[1] === "-" ? -total : total;
}

export interface CivilWallTime {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second?: number;
}

/**
 * Política ante una hora local ambigua por atraso de horario de verano (fall-back):
 * - `"earlier"` (por defecto): toma la primera ocurrencia (desfase previo al cambio), determinista;
 * - `"later"`: toma la segunda ocurrencia (desfase posterior);
 * - `"reject"`: rechaza la hora ambigua.
 * Las horas inexistentes por adelanto (spring-forward / gap) se rechazan SIEMPRE.
 */
export type DstAmbiguousPolicy = "earlier" | "later" | "reject";

export type LocalWallTimeResult =
    | { ok: true; unix: number; ms: number; ambiguous: boolean; offsetMs: number }
    | { ok: false; reason: "invalid_calendar" | "dst_gap" | "dst_ambiguous" | "invalid_timezone" };

function localPartsAt(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
    const f = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });
    const p = Object.fromEntries(
        f
            .formatToParts(new Date(ms))
            .filter((x) => x.type !== "literal")
            .map((x) => [x.type, Number(x.value)]),
    );
    return { year: p.year!, month: p.month!, day: p.day!, hour: p.hour!, minute: p.minute!, second: p.second! };
}

function offsetMsAt(ms: number, timeZone: string): number {
    const p = localPartsAt(ms, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * Resuelve una fecha-hora civil en la zona horaria indicada a un instante Unix.
 * Valida calendario real primero, rechaza saltos inexistentes de horario de verano (DST gap)
 * y aplica una política determinista y explícita para horas repetidas (por defecto `"earlier"`).
 */
export function resolveLocalWallTime(p: CivilWallTime, timeZone: string, ambiguousPolicy: DstAmbiguousPolicy = "earlier"): LocalWallTimeResult {
    const second = p.second ?? 0;
    if (!isValidCivilDate(p.year, p.month, p.day) || !isValidCivilTime(p.hour, p.minute, second)) {
        return { ok: false, reason: "invalid_calendar" };
    }
    if (!isValidTimeZone(timeZone)) {
        return { ok: false, reason: "invalid_timezone" };
    }
    const naiveDate = new Date(0);
    naiveDate.setUTCFullYear(p.year, p.month - 1, p.day);
    naiveDate.setUTCHours(p.hour, p.minute, second, 0);
    const naive = naiveDate.getTime();
    // Primero aproximar el instante UTC real (para zonas muy alejadas de UTC±0) y luego sondear ±3 h a cada lado.
    const rough = naive - offsetMsAt(naive, timeZone);
    const probePoints = [rough - 3 * 3_600_000, rough, rough + 3 * 3_600_000];
    const seen = new Set<number>();
    const matches: number[] = [];
    for (const pt of probePoints) {
        const off = offsetMsAt(pt, timeZone);
        const cand = naive - off;
        if (seen.has(cand)) continue;
        seen.add(cand);
        const back = localPartsAt(cand, timeZone);
        if (
            back.year === p.year &&
            back.month === p.month &&
            back.day === p.day &&
            back.hour === p.hour &&
            back.minute === p.minute &&
            back.second === second
        ) {
            matches.push(cand);
        }
    }
    if (matches.length === 0) return { ok: false, reason: "dst_gap" };
    matches.sort((a, b) => a - b);
    const ambiguous = matches.length > 1;
    if (ambiguous && ambiguousPolicy === "reject") return { ok: false, reason: "dst_ambiguous" };
    const chosen = ambiguous && ambiguousPolicy === "later" ? matches[matches.length - 1]! : matches[0]!;
    return { ok: true, unix: Math.floor(chosen / 1000), ms: chosen, ambiguous, offsetMs: naive - chosen };
}

/**
 * Parsea una fecha-hora ISO 8601 con zona explícita (`Z` o `±HH:MM`) validando calendario y hora reales
 * ANTES de convertir a segundos Unix (evita normalizaciones como `2026-02-30` → `2026-03-02`).
 */
export function parseIsoWithOffset(value: string, opts: { allowFraction?: boolean } = {}): number | null {
    const re =
        opts.allowFraction === false
            ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})$/
            : /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
    const m = re.exec(value);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = m[6] !== undefined ? Number(m[6]) : 0;
    const offsetMin = parseOffsetMinutes(m[7]!);
    if (offsetMin === null || !isValidCivilDate(year, month, day) || !isValidCivilTime(hour, minute, second)) return null;
    const d = new Date(0);
    d.setUTCFullYear(year, month - 1, day);
    d.setUTCHours(hour, minute, second, 0);
    const ms = d.getTime() - offsetMin * 60_000;
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Primer instante real de un día civil cuando 00:00 cae en un salto DST (p. ej. Santiago, La Habana). */
function startOfCivilDayOnDstGap(year: number, month: number, day: number, timeZone: string): number | null {
    const naive = new Date(0);
    naive.setUTCFullYear(year, month - 1, day);
    naive.setUTCHours(0, 0, 0, 0);
    const rough = naive.getTime() - offsetMsAt(naive.getTime(), timeZone);
    // Búsqueda binaria (resolución 1 segundo) entre 3 h antes y 4 h después de rough para el primer segundo del día civil.
    let lo = rough - 3 * 3_600_000;
    let hi = rough + 4 * 3_600_000;
    const onOrAfter = (ms: number) => {
        const lp = localPartsAt(ms, timeZone);
        if (lp.year !== year) return lp.year > year;
        if (lp.month !== month) return lp.month > month;
        return lp.day >= day;
    };
    if (!onOrAfter(hi) || onOrAfter(lo)) return null;
    while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2000) * 1000;
        if (onOrAfter(mid)) hi = mid;
        else lo = mid;
    }
    const lp = localPartsAt(hi, timeZone);
    return lp.year === year && lp.month === month && lp.day === day ? Math.floor(hi / 1000) : null;
}

/**
 * Interpreta `since` a segundos Unix. Una fecha sola (AAAA-MM-DD) es el inicio del día civil en la zona
 * del perfil (00:00, o el primer instante del día si la medianoche cae en un salto DST); una fecha-hora
 * sin offset se rechaza para no adivinar la zona. Valida calendario civil real.
 */
export function parseSince(value: string, timeZone: string): number | null {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (dateOnly) {
        const [year, month, day] = dateOnly.slice(1).map(Number) as [number, number, number];
        const r = resolveLocalWallTime({ year, month, day, hour: 0, minute: 0, second: 0 }, timeZone, "earlier");
        if (r.ok) return r.unix;
        if (r.reason === "dst_gap") return startOfCivilDayOnDstGap(year, month, day, timeZone);
        return null;
    }
    return parseIsoWithOffset(value, { allowFraction: true });
}
