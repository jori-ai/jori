// trip-calendars — the trips that keep a calendar of their own, and which of
// them an event belongs to.
//
// A trip's settings (tc_content, kind "config") may name a calendar
// (data.calendar.calendar_id). bin/jori-calendar files a booking for such a trip
// on that calendar instead of the owner's. The match is code's, not a model's:
// the trip already holds the booking's confirmation number, or the event falls
// on the trip's dates.
//
// Reading: the database, and after each good read a copy in data/.cache for when
// it can't be reached. `ok` is false only when the trips could not be read and
// there is no copy; the caller must then not guess. An installation without a
// database key or without the trip tables has no trips: ok, and an empty list.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const HOUR = 3600e3;

/** Pure: the rows as [{id, calendar, starts, ends, refs}]. */
export function tripsWithCalendars({ configs = [], trips = [], reservations = [] }) {
  const out = [];
  for (const c of configs) {
    const calendar = String(c?.data?.calendar?.calendar_id || "").trim();
    const t = calendar && trips.find((x) => x.id === c.trip_id);
    if (!t || out.some((x) => x.id === t.id)) continue;
    out.push({
      id: t.id, calendar, starts: t.starts, ends: t.ends,
      refs: reservations.filter((r) => r.trip_id === t.id && r.confirmation && !r.deleted).map((r) => String(r.confirmation)),
    });
  }
  return out;
}

const bare = (ref) => String(ref || "").toLowerCase().replace(/[^a-z0-9]/g, ""); // lang-regex-ok: a machine identifier

/**
 * Pure: the trip an event belongs to, or null. A known confirmation number
 * decides; otherwise any overlap with the trip's dates. The dates are the
 * trip's local ones, so they are read wide enough for every time zone.
 */
export function tripCalendarFor({ bookingRef, from, to }, trips) {
  const ref = bare(bookingRef);
  const known = ref && trips.find((t) => t.refs.some((r) => bare(r) === ref));
  if (known) return known;
  const a = Date.parse(from || "");
  const b = Number.isFinite(Date.parse(to || "")) ? Date.parse(to) : a;
  if (!Number.isFinite(a)) return null;
  return trips.find((t) => {
    const lo = Date.parse(`${t.starts}T00:00:00Z`) - 14 * HOUR;
    const hi = Date.parse(`${t.ends}T00:00:00Z`) + 36 * HOUR;
    return a < hi && Math.max(a, b) >= lo;
  }) || null;
}

async function fromDatabase(rest) {
  const configs = await rest.requestAll("/rest/v1/tc_content?select=trip_id,data&kind=eq.config&order=trip_id");
  const ids = configs.filter((c) => c?.data?.calendar?.calendar_id).map((c) => c.trip_id);
  if (!ids.length) return [];
  const among = `in.(${ids.map((i) => encodeURIComponent(`"${i}"`)).join(",")})`;
  const [trips, reservations] = await Promise.all([
    rest.requestAll(`/rest/v1/tc_trips?select=id,starts,ends&id=${among}&order=id`),
    rest.requestAll(`/rest/v1/tc_reservations?select=trip_id,confirmation,deleted&trip_id=${among}&order=id`),
  ]);
  return tripsWithCalendars({ configs, trips, reservations });
}

/** {ok, trips}. `file` (JORI_TRIP_CALENDARS_FILE) stands in for the database; "unreadable" for a failed read. */
export async function tripCalendars({ file = process.env.JORI_TRIP_CALENDARS_FILE, rest, cache } = {}) {
  if (file) {
    try { return { ok: true, trips: JSON.parse(fs.readFileSync(file, "utf8")) }; } catch { return { ok: false, trips: [] }; }
  }
  if (!rest) {
    if (process.env.NODE_TEST_CONTEXT) return { ok: true, trips: [] }; // a test never reads the real trips
    try { require("./load-env.js").loadEnv(); } catch { /* no .env: the key may still be in the environment */ }
    rest = require("./supabase-rest.js");
  }
  cache = cache || path.join(require("./root.cjs").installRoot(), "data/.cache/trip-calendars.json");
  try {
    const trips = await fromDatabase(rest);
    try {
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.writeFileSync(`${cache}.${process.pid}`, JSON.stringify(trips), { mode: 0o600 });
      fs.renameSync(`${cache}.${process.pid}`, cache);
    } catch { /* the copy is only for a bad day */ }
    return { ok: true, trips };
  } catch (e) {
    try { return { ok: true, trips: JSON.parse(fs.readFileSync(cache, "utf8")) }; } catch { /* no copy */ }
    const none = /SERVICE_ROLE_KEY missing|PGRST205|42P01/.test(String(e?.message)); // lang-regex-ok: machine error codes
    return { ok: none, trips: [] };
  }
}
