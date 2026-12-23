// trip-db — the trip plans, read from the trip companion's database.
//
// The trip companion (its iPhone app and its website) keeps every trip in this
// installation's own Supabase project: tc_trips (the trip), tc_days (one row per
// day; data.plan is the day as the site shows it, data.city / data.tz), tc_items
// (the stops: start_time / end_time columns, data.plan with t1/t2, title, why and
// kv notes), tc_reservations (bookings) and tc_trip_members + tc_people (who is
// on which trip). It is THE record of what is planned on a trip. The travel
// timeline (travel_segments) says where the user sleeps; the calendar is a copy
// the trip tools write from this database; neither is the plan.
//
// Every reader in Jori goes through this module, so the assembly (order, legs,
// deleted rows, HTML clean-up, bookings joined to their stops) is done once.
//
// Three rules the callers rely on:
//   1. Fail loudly. A read error, a missing service key, or zero trips/days
//      throws TripDbError. "Nothing planned" is only ever said from a successful
//      read, never from a failed one (the anon key would read nothing through RLS,
//      which is how "it isn't planned" could come back from a broken read).
//   2. Audience. listTrips/day/find take `audience`: "owner" (every trip) or a
//      person (tc_people id or one of their emails), who sees only the trips they
//      are a member of. Unknown person → no trips. The CALLER sets it from who the
//      output is for; a model never picks it.
//   3. Retrieval only. find() is plain substring search over the plan text, for
//      handing candidates to a model; what a hit means is the model's call.
//
// Writing is the other module's job: lib/trip-write.mjs (bin/trip create, edit-stop, add-booking, ...;
// docs/trip-writes.md). This one only reads.
//
// Pure half: assembleDay, findInTrips, clean, tripsFor (tested in
// tests/trip-db.test.mjs). I/O half: load() over lib/supabase-rest.js request().

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export class TripDbError extends Error {}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…" };

/** Text from the plan rows: tags stripped, entities decoded, whitespace folded. */
export function clean(s) {
  if (s == null) return "";
  if (Array.isArray(s)) return s.map(clean).filter(Boolean).join(" ");
  return String(s)
    .replace(/<[^>]*>/g, " ") // lang-regex-ok: HTML markup structure
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))) // lang-regex-ok: HTML entity
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))) // lang-regex-ok: HTML entity
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m) // lang-regex-ok: HTML entity
    .replace(/\s+/g, " ") // lang-regex-ok: whitespace
    .trim();
}

const hm = (s) => (s && /^\d{1,2}:\d{2}/.test(s) ? s.slice(0, 5).padStart(5, "0") : null); // lang-regex-ok: HH:MM shape

// Building a formatter costs far more than using one, and a load formats every
// booking, so there is one per zone.
const formatters = new Map();
function formatterFor(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(tz, f);
  }
  return f;
}

/** Local wall clock (YYYY-MM-DD, HH:MM) of an instant in a zone. */
export function localParts(iso, tz) {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return null;
  const p = Object.fromEntries(formatterFor(tz || "UTC").formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** One stop from a tc_items row (data.plan when the site wrote it, else the columns). */
export function stopFrom(item) {
  const d = item.data || {};
  const p = d.plan || null;
  const kv = (p?.kv || []).map(([k, v]) => [clean(k), clean(v)]).filter(([k, v]) => k && v);
  const title = clean(p?.title) || clean(d.hotel?.name) || clean(d.flight?.title) || clean(d.title) || clean(d.note) || `${item.kind || "stop"} ${item.id}`;
  const t1 = hm(p?.t1) || hm(item.start_time);
  const t2 = hm(p?.t2) || hm(item.end_time);
  const out = {
    id: item.id,
    day: item.day_id || String(item.id).slice(0, 10),
    start: t1,
    end: t2,
    title,
    kind: item.kind || p?.type || null,
    firmness: item.firmness || null,
    status: item.status || null,
    priority: p?.prio || d.priority || null,
    why: clean(p?.why) || null,
    notes: kv,
    note: clean(d.note) || null,
    link: p?.link || null,
    latlng: Array.isArray(p?.ll) ? p.ll : null,
    place_id: item.place_id || null,
  };
  // The app writes start_time; the site writes plan.t1. When both exist and
  // differ, say so rather than pick one silently.
  if (hm(p?.t1) && hm(item.start_time) && hm(p.t1) !== hm(item.start_time)) out.time_conflict = { plan: hm(p.t1), app: hm(item.start_time) };
  return out;
}

/** A booking, in its own local time. */
export function bookingFrom(r) {
  const s = localParts(r.starts_at, r.start_tz);
  const e = localParts(r.ends_at, r.end_tz || r.start_tz);
  return {
    id: r.id, kind: r.kind, status: r.status, title: clean(r.title), provider: clean(r.provider) || null,
    confirmation: r.confirmation || null, item_id: r.item_id || null,
    date: s?.date || null, start: s?.time || null, start_tz: r.start_tz || null,
    end_date: e?.date || null, end: e?.time || null,
    cancel_by: r.cancel_by || null, notes: clean(r.notes) || null,
  };
}

/**
 * The day as one record: header from tc_days.data.plan (or data), stops in order
 * (sort, then id) with the legs placed before the stop they lead to, and the
 * bookings of that day attached to their stop (item_id) or listed on the day.
 * `books` is the trip's bookings already converted, for a caller with many days.
 */
export function assembleDay(dayRow, items, reservations = [], books = reservations.filter((r) => !r.deleted).map(bookingFrom)) {
  const d = dayRow.data || {};
  const p = d.plan || {};
  const its = items
    .filter((it) => !it.deleted && (it.day_id || String(it.id).slice(0, 10)) === dayRow.id)
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || String(a.id).localeCompare(String(b.id)));
  const ids = new Set(its.map((it) => it.id));
  const legs = p.legs || [];
  const legText = (lg) => clean(typeof lg.leg === "string" ? lg.leg : lg.leg?.text || lg.leg?.title || JSON.stringify(lg.leg || ""));
  const byItem = new Map();
  for (const b of books) if (b.item_id && ids.has(b.item_id)) byItem.set(b.item_id, [...(byItem.get(b.item_id) || []), b]);
  const stops = [];
  for (const it of its) {
    for (const lg of legs) if (lg.before === it.id) stops.push({ leg: legText(lg) });
    const s = stopFrom(it);
    if (byItem.has(it.id)) s.bookings = byItem.get(it.id);
    stops.push(s);
  }
  for (const lg of legs) if (lg.before == null || !ids.has(lg.before)) stops.push({ leg: legText(lg) });
  const dayBookings = books.filter((b) => !(b.item_id && ids.has(b.item_id)) && b.date === dayRow.date);
  const night = d.night || p.night || null;
  return {
    trip: dayRow.trip_id,
    date: dayRow.date,
    day_number: d.dayNumber ?? p.n ?? null,
    city: clean(d.city || p.pill) || null,
    tz: d.tz || null,
    title: clean(d.title || p.title) || null,
    intro: clean(d.intro || p.intro) || null,
    weather: clean(d.weather || p.weather) || null,
    night: night ? { name: clean(night.name || night.title), detail: clean(night.detail || night.paras) || null, tag: clean(night.nightOf || night.tag) || null } : null,
    stops,
    bookings: dayBookings,
    updated_at: dayRow.updated_at || null,
  };
}

/** Trips this audience may see. */
export function tripsFor(trips, members, people, audience = "owner") {
  if (audience === "owner") return trips;
  const a = String(audience || "").trim().toLowerCase();
  if (!a) return [];
  const person = people.find((p) => p.id.toLowerCase() === a || (p.emails || []).some((e) => e.toLowerCase() === a));
  if (!person) return [];
  const mine = new Set(members.filter((m) => m.person_id === person.id).map((m) => m.trip_id));
  return trips.filter((t) => mine.has(t.id));
}

const fold = (s) => clean(s).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase(); // lang-regex-ok: accent folding for retrieval

/**
 * Plain substring retrieval over every stop, day header and booking. Each word of
 * the query must appear somewhere in the same record (any order). Returns hits
 * with their day and time; ranking and meaning are the caller's model's job.
 */
export function findInTrips(data, query, { from, to } = {}) {
  const words = fold(query).split(" ").filter((w) => w.length > 1);
  if (!words.length) return [];
  const hit = (text) => { const f = fold(text); return words.every((w) => f.includes(w)); };
  const out = [];
  for (const day of data.days) {
    if ((from && day.date < from) || (to && day.date > to)) continue;
    if (hit([day.title, day.intro, day.city, day.night?.name].join(" "))) out.push({ trip: day.trip, date: day.date, where: "day", title: day.title, text: day.intro });
    for (const s of day.stops) {
      if (s.leg) { if (hit(s.leg)) out.push({ trip: day.trip, date: day.date, where: "leg", text: s.leg }); continue; }
      const text = [s.title, s.why, s.note, ...s.notes.map(([k, v]) => `${k}: ${v}`)].join(" ");
      if (hit(text)) out.push({ trip: day.trip, date: day.date, where: "stop", id: s.id, start: s.start, end: s.end, title: s.title, priority: s.priority });
    }
    for (const b of day.bookings) if (hit([b.title, b.provider, b.notes].join(" "))) out.push({ trip: day.trip, date: day.date, where: "booking", start: b.start, title: b.title, status: b.status });
  }
  return out;
}

// ── I/O ──────────────────────────────────────────────────────────────────────

const CACHE_MS = 60_000;
let memo = null;

function cacheFile() {
  if (process.env.JORI_TRIP_DB_CACHE) return process.env.JORI_TRIP_DB_CACHE;
  try { return require("./root.cjs").installTools("data", ".cache", "trip-db.json"); } catch { return null; }
}

async function fetchAll() {
  const { requestAll } = require("./supabase-rest.js");
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) throw new TripDbError("SUPABASE_SERVICE_ROLE_KEY missing: the trip database can't be read (the anon key reads nothing through its row rules)");
  const get = (q) => requestAll(q, { timeoutMs: 15000 });
  const [trips, days, items, reservations, members, people, places] = await Promise.all([
    get("/rest/v1/tc_trips?select=id,name,starts,ends,travellers,updated_at&order=starts"),
    get("/rest/v1/tc_days?select=id,trip_id,date,data,updated_at&order=date,id"),
    get("/rest/v1/tc_items?select=id,trip_id,day_id,place_id,sort,start_time,end_time,kind,firmness,status,data,deleted,updated_at&deleted=eq.false&order=id"),
    get("/rest/v1/tc_reservations?select=id,trip_id,kind,status,title,provider,confirmation,starts_at,start_tz,ends_at,end_tz,cancel_by,notes,item_id,deleted&deleted=eq.false&order=starts_at"),
    get("/rest/v1/tc_trip_members?select=trip_id,person_id&order=trip_id"),
    get("/rest/v1/tc_people?select=id,name,emails&order=id"),
    get("/rest/v1/tc_places?select=id,lat,lng&order=id").catch(() => []),
  ]);
  if (!trips.length) throw new TripDbError("the trip database answered with no trips (a read problem, not an empty plan)");
  if (!days.length) throw new TripDbError("the trip database answered with no days (a read problem, not an empty plan)");
  return { trips, days, items, reservations, members, people, places, read_at: new Date().toISOString() };
}

async function readAndKeep(file, fetcher) {
  const raw = await fetcher();
  memo = { at: Date.now(), raw };
  if (file) { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(raw)); } catch {} }
  return raw;
}

function within(promise, ms) {
  if (!ms) return promise;
  let timer;
  promise.catch(() => {}); // a read that fails after the caller stopped waiting
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000}s`)), ms); })])
    .finally(() => clearTimeout(timer));
}

/**
 * Raw rows, read once a minute. On a failed read the last good copy on disk is
 * used and marked `stale` (with its read time), so an answer can say how old it
 * is; with no copy the error is thrown. `maxWaitMs`: a read still running then
 * counts as failed for this caller, and is kept for the next one when it ends.
 */
export async function loadRaw({ fresh = false, maxWaitMs = 0, fetcher = fetchAll } = {}) {
  if (!fresh && memo && Date.now() - memo.at < CACHE_MS) return memo.raw;
  const file = cacheFile();
  try {
    return await within(readAndKeep(file, fetcher), maxWaitMs);
  } catch (e) {
    if (file) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        raw.stale = `the trip database didn't answer (${e.message}); this is the copy read at ${raw.read_at}`;
        return raw;
      } catch {}
    }
    throw e instanceof TripDbError ? e : new TripDbError(`the trip database didn't answer: ${e.message}`);
  }
}

/** The people alone, for a caller that must not wait for the whole plan. */
export async function loadPeople({ timeoutMs = 5000 } = {}) {
  if (memo && Date.now() - memo.at < CACHE_MS) return memo.raw.people;
  return require("./supabase-rest.js").requestAll("/rest/v1/tc_people?select=id,name,emails&order=id", { timeoutMs });
}

const groupBy = (rows, key) => {
  const m = new Map();
  for (const x of rows) { const k = key(x); if (m.has(k)) m.get(k).push(x); else m.set(k, [x]); }
  return m;
};

/** Trips (with every day assembled) for an audience. */
export async function load({ audience = "owner", fresh = false, maxWaitMs = 0 } = {}) {
  return forAudience(await loadRaw({ fresh, maxWaitMs }), audience);
}

/** The raw rows as trips and days, limited to one audience. Built per call: nothing assembled is kept, so nothing can reach another person. */
export function forAudience(raw, audience) {
  const trips = tripsFor(raw.trips, raw.members, raw.people, audience);
  const ids = new Set(trips.map((t) => t.id));
  const dayKey = (trip, day) => `${trip}\n${day}`;
  const items = groupBy(raw.items, (i) => dayKey(i.trip_id, i.day_id || String(i.id).slice(0, 10)));
  const books = new Map([...groupBy(raw.reservations.filter((r) => ids.has(r.trip_id) && !r.deleted), (r) => r.trip_id)].map(([trip, rows]) => [trip, rows.map(bookingFrom)]));
  const days = raw.days.filter((d) => ids.has(d.trip_id)).map((d) => assembleDay(d, items.get(dayKey(d.trip_id, d.id)) || [], [], books.get(d.trip_id) || []));
  placeCoords(days, raw.places);
  const bookings = raw.reservations.filter((r) => ids.has(r.trip_id)).map((r) => ({ trip: r.trip_id, ...bookingFrom(r) }));
  return {
    trips: trips.map((t) => ({ id: t.id, name: clean(t.name), starts: t.starts, ends: t.ends, travellers: (t.travellers || []).map((x) => x.name || x.id) })),
    days, bookings, read_at: raw.read_at, stale: raw.stale || null,
  };
}

/** A stop with no pin on the page (plan.ll) takes its place's coordinates (tc_places). */
export function placeCoords(days, places = []) {
  const at = new Map((places || []).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)).map((p) => [p.id, [p.lat, p.lng]]));
  for (const d of days) for (const s of d.stops) if (!s.leg && !s.latlng && s.place_id && at.has(s.place_id)) s.latlng = at.get(s.place_id);
  return days;
}

export async function listTrips(opts) { const d = await load(opts); return { trips: d.trips, read_at: d.read_at, stale: d.stale }; }

/** Every trip day on `date` (YYYY-MM-DD), optionally one trip's. */
export async function day(date, { trip, ...opts } = {}) {
  const d = await load(opts);
  return { days: d.days.filter((x) => x.date === date && (!trip || x.trip === trip)), trips: d.trips, read_at: d.read_at, stale: d.stale };
}

export async function find(query, { trip, from, to, ...opts } = {}) {
  const d = await load(opts);
  const data = { days: d.days.filter((x) => !trip || x.trip === trip) };
  return { hits: findInTrips(data, query, { from, to }), trips: d.trips, read_at: d.read_at, stale: d.stale };
}

export async function bookings({ trip, status, from, to, ...opts } = {}) {
  const d = await load(opts);
  return {
    bookings: d.bookings.filter((b) => (!trip || b.trip === trip) && (!status || b.status === status) && (!from || (b.date || "") >= from) && (!to || (b.date || "") <= to)),
    read_at: d.read_at, stale: d.stale,
  };
}

/** The trip under way on `date`, else the next one starting within `aheadDays`. */
export function tripNear(trips, date, aheadDays = 14) {
  const now = trips.find((t) => t.starts <= date && date <= t.ends);
  if (now) return { trip: now, under_way: true };
  const limit = new Date(Date.parse(`${date}T00:00:00Z`) + aheadDays * 86400e3).toISOString().slice(0, 10);
  const next = trips.filter((t) => t.starts > date && t.starts <= limit).sort((a, b) => a.starts.localeCompare(b.starts))[0];
  return next ? { trip: next, under_way: false } : null;
}

// ── Text for people and models ──────────────────────────────────────────────

export function dayText(day, { full = true } = {}) {
  const head = `${day.date}${day.city ? ` · ${day.city}` : ""}${day.title ? ` — ${day.title}` : ""}${day.tz ? ` (times are ${day.tz})` : ""}`;
  const lines = [head];
  for (const s of day.stops) {
    if (s.leg) { if (full) lines.push(`    ↳ ${s.leg}`); continue; }
    const t = s.start ? `${s.start}${s.end ? `–${s.end}` : ""}` : "(no time)";
    let line = `  ${t}  ${s.title}`;
    if (s.priority) line += ` [${s.priority}]`;
    if (s.bookings?.length) line += ` {${s.bookings.map((b) => `${b.kind} ${b.status}`).join(", ")}}`;
    if (s.time_conflict) line += ` ⚠ app says ${s.time_conflict.app}`;
    lines.push(line);
    if (full) {
      for (const [k, v] of s.notes) lines.push(`      ${k}: ${v}`);
      if (s.note) lines.push(`      Note: ${s.note}`);
    }
  }
  for (const b of day.bookings) lines.push(`  ${b.start || "--:--"}  [booking] ${b.title} (${b.kind}, ${b.status})`);
  if (day.night?.name) lines.push(`  Night: ${day.night.name}${day.night.tag ? ` (${day.night.tag})` : ""}`);
  return lines.join("\n");
}

export function sourceLine(res) {
  return `Source: trip database (read ${res.read_at})${res.stale ? `. WARNING: ${res.stale}` : ""}`;
}
