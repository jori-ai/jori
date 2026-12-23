// booking-time — is a booking's start or end a real clock time, or only a date?
//
// Some mail prints a date and nothing else (an airline's pre-departure reminder:
// "Flight 57, Dec 23"). Read as a time it becomes midnight UTC, which is the
// afternoon before in the traveller's own zone: a flight on the wrong day, a
// clash with the leg before it. A time of 00:00 (the traveller's clock or UTC)
// and a bare date are therefore never treated as a real departure or arrival:
// they say "the day is known, the time is not". Everything that writes a time
// into the trip app from mail, and everything that checks bookings against each
// other, asks here first.

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/; // lang-regex-ok: ISO date shape
const WRITTEN_CLOCK = /^\d{4}-\d{2}-\d{2}[T ](\d{2}):(\d{2})(?::(\d{2}))?/; // lang-regex-ok: ISO date-time shape

const FMT = new Map();
function zoneParts(ms, tz) {
  let f = FMT.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    FMT.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
}

// "…Z", "…+00:00" or no offset at all: the string itself says UTC (or nothing), so a 00:00 reading is a date read as an instant.
const writtenInUtc = (s) => !/[+-]\d{2}:?\d{2}$/.test(s) || /[+-]00:?00$/.test(s); // lang-regex-ok: ISO offset suffix

const trimmed = (v) => String(v ?? "").trim();

/** "2026-12-23": a date and no time at all. */
export const isDateOnly = (v) => DATE_ONLY.test(trimmed(v));

/**
 * True when `value` (a date, a local "YYYY-MM-DD HH:MM", or an ISO instant with
 * or without an offset) is only a date, or a clock of exactly 00:00 as written,
 * in UTC, or on the wall of `tz` (when given). Empty or unreadable: false (that
 * is "missing", for the caller to say).
 */
export function isPlaceholderTime(value, tz = null) {
  const s = trimmed(value);
  if (!s) return false;
  if (DATE_ONLY.test(s)) return true;
  const m = s.match(WRITTEN_CLOCK);
  if (!m) return false;
  if (+m[1] === 0 && +m[2] === 0 && (m[3] === undefined || +m[3] === 0)) return true; // midnight as written (the airport's, or UTC)
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return false;
  const utc = new Date(ms);
  if (writtenInUtc(s) && utc.getUTCHours() === 0 && utc.getUTCMinutes() === 0 && utc.getUTCSeconds() === 0) return true; // midnight UTC: a date read as an instant (an instant written with another offset is a real clock there)
  if (tz) {
    try {
      const p = zoneParts(ms, tz);
      if (+p.hour === 0 && +p.minute === 0 && +p.second === 0) return true; // midnight on the traveller's own wall
    } catch { /* an unknown zone says nothing */ }
  }
  return false;
}

/** The calendar day `value` falls on: a bare date as it is, a written local time as written, an instant in `tz`. Null when unreadable. */
export function dayOfValue(value, tz = null) {
  const s = trimmed(value);
  if (!s) return null;
  if (DATE_ONLY.test(s)) return s;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  if (!tz) return s.slice(0, 10);
  try {
    const p = zoneParts(ms, tz);
    return `${p.year}-${p.month}-${p.day}`;
  } catch { return s.slice(0, 10); }
}

/**
 * The day a placeholder stands for: the date an email gave (a stored instant at
 * midnight UTC is that date read as UTC), else the day on the traveller's wall.
 */
export function placeholderDay(value, tz = null) {
  const s = trimmed(value);
  if (DATE_ONLY.test(s)) return s;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  const utc = new Date(ms);
  if (writtenInUtc(s) && utc.getUTCHours() === 0 && utc.getUTCMinutes() === 0 && utc.getUTCSeconds() === 0) return utc.toISOString().slice(0, 10);
  return dayOfValue(s, tz);
}
