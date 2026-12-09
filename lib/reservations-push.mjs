// reservations-push — the bookings flights-scan keeps in data/flights.json,
// sent to a trip app's reservations ingest (a Supabase edge function on this
// installation's own project) so its Reservations tab follows the user's email.
//
// Pure halves (mapEntry, planPush, deriveId) and one I/O half (pushReservations).
// The ingest finds a booking again by an id it derives from kind + confirmation
// + flight number (or route) + UTC start date; deriveId mirrors it. Rows the app
// already holds under another id (a booking typed in by hand, or imported with a
// different confirmation code) are matched here first, by flight number and day
// or by hotel name and check-in day, and sent with that row's id, so nothing is
// added twice. On a matched row only what the email knows better is sent
// (times, status, seats, a confirmation the row lacks); curated titles and
// places stay. A cancellation is sent only for a booking the app already has
// under that very confirmation, and a stay that overlaps a same-named stay
// starting on another day is held back and reported, never merged by guess.
//
// Config: agent/local/config/reservations-push.json (off by default):
//   enabled        true to push
//   function       edge-function name (default "reservations-ingest")
//   travellers     {"<first name, lower case>": "<traveller id>"}
//   place_tz       {"<city or area as it appears in a stay's location/address>": "<IANA zone>"}
//   airline_codes  {"<airline name, lower case>": "<IATA code>"} for bare flight numbers
// Auth: SUPABASE_SERVICE_ROLE_KEY from .env (lib/load-env.js); URL: instance supabaseUrl().

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const DEFAULTS = {
  enabled: false,
  function: "reservations-ingest",
  travellers: {},
  place_tz: {},
  airline_codes: {},
};

// Airline name → IATA code for a bare flight number ("72"): the installation's own list (config `airline_codes`).


const STATUS = { confirmed: "confirmed", changed: "confirmed", canceled: "cancelled", cancelled: "cancelled", refunded: "cancelled" };
const DAY = 86400e3;

const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40); // lang-regex-ok: id slug, same as the ingest's
const upper = (s) => (s == null || s === "" ? null : String(s).trim().toUpperCase());
const utcMs = (iso) => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? t : null; };
const localClock = (iso) => (iso ? String(iso).slice(0, 16).replace("T", " ") : null);
const hasOffset = (iso) => /([zZ]|[+-]\d\d:?\d\d)$/.test(String(iso || "")); // lang-regex-ok: ISO timestamp shape

/** "72" + an airline whose code is "XY" → "XY 72"; "XY735" → "XY 735"; "XY 1126" stays. */
export function flightNumber(number, airline, extraCodes = {}) {
  const n = String(number || "").trim().toUpperCase().replace(/\s+/g, ""); // lang-regex-ok: flight-number structure
  if (!n) return null;
  const m = n.match(/^([A-Z0-9]{2})(\d{1,4}[A-Z]?)$/); // lang-regex-ok: flight-number structure
  if (m && /[A-Z]/.test(m[1])) return `${m[1]} ${m[2]}`; // lang-regex-ok: flight-number structure
  if (/^\d{1,4}$/.test(n)) { // lang-regex-ok: flight-number structure
    const code = lowerKeys(extraCodes)[String(airline || "").trim().toLowerCase()];
    return code ? `${code} ${n}` : n;
  }
  return n;
}
const numKey = (s) => String(s || "").toUpperCase().replace(/\s+/g, ""); // lang-regex-ok: flight-number structure
const lowerKeys = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase(), v]));

/** The ingest's id for a new row (app/server/reservations-ingest deriveId). */
export function deriveId(r) {
  const date = (r.starts_at_utc || r.ends_at_utc || "").slice(0, 10).replaceAll("-", "");
  const leg = r.details?.number ? slug(r.details.number) : (r.start_place?.code && r.end_place?.code)
    ? slug(`${r.start_place.code}-${r.end_place.code}`) : "";
  const conf = upper(r.confirmation);
  const parts = [r.kind, conf ? slug(conf) : null, leg || null, date || null];
  if (!conf) parts.push(slug(r.title ?? "untitled"));
  return parts.filter(Boolean).join("-");
}

function travellerIds(names, map) {
  const m = lowerKeys(map);
  return (names || []).map((n) => {
    const first = String(n).trim().split(/\s+/)[0].toLowerCase(); // lang-regex-ok: whitespace split of a passenger-list name
    return m[first] || first;
  }).filter(Boolean);
}

function placeTz(texts, map) {
  const hay = texts.filter(Boolean).join(" ").toLowerCase();
  const hit = Object.keys(map || {}).sort((a, b) => b.length - a.length).find((k) => hay.includes(k.toLowerCase()));
  return hit ? map[hit] : null;
}

function addTime(r, side, iso, tz) {
  if (!iso) return;
  r[`${side}_at_utc`] = new Date(utcMs(iso)).toISOString();
  if (tz && hasOffset(iso)) { r[`${side}_local`] = localClock(iso); r[side === "starts" ? "start_tz" : "end_tz"] = tz; }
  else r[`${side}_at`] = iso;
}

/**
 * One flights.json entry → one ingest booking (plus `starts_at_utc`, used only
 * here for ids and matching; stripped before sending). null when it has no start.
 */
export function mapEntry(e, { zones = {}, cfg = DEFAULTS } = {}) {
  if (!e || !e.depart || utcMs(e.depart) == null) return null;
  const status = STATUS[String(e.status || "confirmed").toLowerCase()] || "confirmed";
  const source = { via: "email", ...(e.source_message_id ? { message_id: String(e.source_message_id) } : {}), ...(e.subject ? { subject: e.subject } : {}) };
  const travellers = travellerIds(e.passengers, cfg.travellers);
  const r = { status, confirmation: upper(e.confirmation), source };
  if (travellers.length) r.travellers = travellers;

  if (e.type === "flight") {
    const number = flightNumber(e.number, e.airline, cfg.airline_codes);
    Object.assign(r, { kind: "flight", title: number || `${e.from}-${e.to}`, provider: e.airline || undefined });
    addTime(r, "starts", e.depart, zones[e.from]);
    addTime(r, "ends", e.arrive, zones[e.to]);
    r.start_place = { code: e.from, city: e.from_city || undefined };
    r.end_place = { code: e.to, city: e.to_city || undefined };
    const details = { number: number || undefined, airline: e.airline || undefined };
    if (Array.isArray(e.seats) && e.seats.length && travellers.length) {
      details.seats = Object.fromEntries(travellers.map((t, i) => [t, e.seats[i]]).filter(([, s]) => s));
    }
    if (e.cabin) details.cabin = e.cabin;
    r.details = clean(details);
  } else if (e.type === "accommodation") {
    const rental = /^HM[A-Z0-9]{8}$/.test(r.confirmation || "") // lang-regex-ok: a home-rental platform's confirmation-code shape
      || ["airbnb", "vrbo", "homeaway"].some((p) => String(e.provider || "").toLowerCase().includes(p));
    const title = e.name || e.provider || "Stay";
    Object.assign(r, { kind: rental ? "rental" : "hotel", title });
    if (e.provider && e.provider !== title) r.provider = e.provider;
    const tz = placeTz([e.location, e.address, e.name], cfg.place_tz);
    const offset = String(e.depart).slice(19) || "";
    const end = e.return || (e.checkout ? `${e.checkout}T12:00:00${offset}` : null);
    addTime(r, "starts", e.depart, tz);
    addTime(r, "ends", end, tz);
    r.start_place = clean({ name: e.name, city: e.location || undefined, address: e.address || undefined });
    if (e.guests) r.details = { guests: String(e.guests) };
  } else if (e.type === "car_rental") {
    const where = String(e.pickup_location || "").split(",")[0].trim();
    Object.assign(r, { kind: "car", title: [e.provider, where].filter(Boolean).join(", ") || "Car rental", provider: e.provider || undefined });
    const tz = placeTz([e.pickup_location], cfg.place_tz);
    addTime(r, "starts", e.depart, tz);
    addTime(r, "ends", e.return, tz);
    r.start_place = clean({ name: e.pickup_location });
    if (e.dropoff_location) r.end_place = clean({ name: e.dropoff_location });
    r.details = clean({ company: e.provider, class: e.vehicle });
  } else {
    return null;
  }
  return clean(r);
}

function clean(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ""));
}

/** The trip whose dates (3 days either side, like the ingest) hold the start; the closest if several. */
export function matchTrip(trips, startMs) {
  const fits = (trips || []).filter((t) => Date.parse(t.starts) - 3 * DAY <= startMs && startMs <= Date.parse(t.ends) + 4 * DAY);
  fits.sort((a, b) => Math.abs(Date.parse(a.starts) - startMs) - Math.abs(Date.parse(b.starts) - startMs));
  return fits[0] || null;
}

const STAY = new Set(["hotel", "rental"]);
const sameGroup = (a, b) => a === b || (STAY.has(a) && STAY.has(b));
const STOP = new Set(["hotel", "hotels", "the", "and", "by", "group", "suites", "resort", "inn", "apartment", "apartments", "hospitality", "collection"]);
function nameTokens(s) {
  return new Set(String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w))); // lang-regex-ok: token overlap between two hotel names, no meaning read
}
/** Two stay names share a word that is not a place's name (two hotels in one city share the city). */
const sharesName = (a, b, places = new Set()) => {
  const x = nameTokens(a);
  for (const w of nameTokens(b)) if (x.has(w) && !places.has(w)) return true;
  return false;
};

function localDate(iso, tz) {
  const ms = utcMs(iso);
  if (ms == null) return null;
  if (!tz) return String(iso).slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/**
 * What to send. existing: the trip's live tc_reservations rows. Returns
 * { send: [booking], held: [{title, reason}], skipped: [{title, reason}] }.
 */
export function planPush(entries, { existing = [], trips = [], zones = {}, cfg = DEFAULTS, now = Date.now() } = {}) {
  const held = [], skipped = [], picks = [];
  const live = existing.filter((x) => !x.deleted);
  const places = new Set();
  for (const x of live) for (const w of nameTokens(x.start_place?.city)) places.add(w);
  for (const e of entries || []) for (const w of nameTokens(`${e?.location || ""} ${e?.from_city || ""} ${e?.to_city || ""}`)) places.add(w);

  for (const e of entries || []) {
    const r = mapEntry(e, { zones, cfg });
    if (!r) { skipped.push({ title: e?.name || e?.number || e?.confirmation, reason: "no start time" }); continue; }
    const startMs = utcMs(r.starts_at_utc);
    const endMs = utcMs(r.ends_at_utc) ?? startMs;
    if (endMs < now) { skipped.push({ title: r.title, reason: "already over" }); continue; }
    const trip = matchTrip(trips, startMs);
    if (!trip) { skipped.push({ title: r.title, reason: "no trip covers its dates" }); continue; }
    r.trip_id = trip.id;
    const everyone = (trip.travellers || []).map((t) => t.id).filter(Boolean);
    if (r.travellers && everyone.length && r.travellers.length === everyone.length && everyone.every((t) => r.travellers.includes(t))) {
      r.travellers = []; // empty = everyone on the trip
    }
    if (r.details?.seats && !Object.keys(r.details.seats).length) delete r.details.seats;

    const id = deriveId(r);
    const rows = live.filter((x) => x.trip_id === trip.id && sameGroup(x.kind, r.kind));
    const byConf = r.confirmation && rows.find((x) => upper(x.confirmation) === r.confirmation &&
      (r.kind !== "flight" || numKey(x.details?.number) === numKey(r.details?.number)) &&
      (r.kind === "flight" ? Math.abs(utcMs(x.starts_at) - startMs) <= 1.5 * DAY : localDate(x.starts_at, x.start_tz) === localDate(r.starts_at_utc, x.start_tz)));
    const exact = live.find((x) => x.id === id) || byConf || null;

    if (r.status === "cancelled") {
      if (!exact) { skipped.push({ title: r.title, reason: `cancelled ${r.confirmation || ""}, not in the app`.trim() }); continue; }
      picks.push({ r, row: exact, cancel: true });
      continue;
    }
    if (exact) { picks.push({ r, row: exact }); continue; }

    if (r.kind === "flight") {
      const twin = rows.find((x) => r.details?.number && numKey(x.details?.number) === numKey(r.details.number) &&
        Math.abs(utcMs(x.starts_at) - startMs) <= 1.5 * DAY);
      if (twin) { picks.push({ r, row: twin }); continue; }
    } else if (STAY.has(r.kind)) {
      const named = rows.filter((x) => sharesName(x.title, r.title, places) || sharesName(x.provider, r.title, places));
      const sameDay = named.find((x) => localDate(x.starts_at, x.start_tz) === localDate(r.starts_at_utc, x.start_tz || r.start_tz));
      if (sameDay) { picks.push({ r, row: sameDay }); continue; }
      const overlap = named.find((x) => utcMs(x.starts_at) < endMs && startMs < (utcMs(x.ends_at) ?? utcMs(x.starts_at)));
      if (overlap) {
        held.push({ title: r.title, confirmation: r.confirmation, reason: `overlaps "${overlap.title}" (${overlap.id}), which starts on another day` });
        continue;
      }
    }
    picks.push({ r, id });
  }

  // A confirmation code the app already holds a different code for, on another
  // leg of the same booking, is disputed: it is not written over the app's gaps.
  const disputed = new Map();
  for (const p of picks) {
    if (p.row?.confirmation && p.r.confirmation && upper(p.row.confirmation) !== p.r.confirmation) disputed.set(p.r.confirmation, upper(p.row.confirmation));
  }

  const send = [], seen = new Set();
  for (const p of picks) {
    let b;
    if (p.cancel) b = { id: p.row.id, trip_id: p.row.trip_id || p.r.trip_id, kind: p.row.kind, status: "cancelled", source: p.r.source };
    else if (p.row) {
      b = update(p.row, p.r);
      if (b.confirmation && disputed.has(b.confirmation)) {
        held.push({ title: p.r.title, confirmation: b.confirmation, reason: `confirmation not filled in on ${p.row.id}: another leg of this booking is ${disputed.get(b.confirmation)} in the app` });
        delete b.confirmation;
      }
    } else b = { id: p.id, ...p.r };
    if (seen.has(b.id)) { held.push({ title: p.r.title, confirmation: p.r.confirmation, reason: `a second booking for ${b.id} in flights.json` }); continue; }
    seen.add(b.id);
    delete b.starts_at_utc; delete b.ends_at_utc;
    send.push(b);
  }
  return { send, held, skipped };
}

/** The fields an email may change on a row the app already holds. */
function update(row, r) {
  const out = { id: row.id, trip_id: row.trip_id || r.trip_id, kind: row.kind, status: r.status, source: r.source };
  const details = {};
  if (r.confirmation && !row.confirmation) out.confirmation = r.confirmation;
  else if (r.confirmation && upper(row.confirmation) !== r.confirmation) {
    details.references = [row.details?.references, `${r.confirmation} (email)`].filter(Boolean).join("; ");
    if (String(row.details?.references || "").includes(r.confirmation)) delete details.references;
  }
  const times = (o) => { for (const k of ["starts_local", "start_tz", "starts_at", "ends_local", "end_tz", "ends_at"]) if (r[k]) o[k] = r[k]; };
  if (r.kind === "flight") {
    times(out);
    if (r.details?.seats) details.seats = r.details.seats;
    if (r.details?.cabin) details.cabin = r.details.cabin;
    if (r.details?.number && !row.details?.number) details.number = r.details.number;
  } else if (STAY.has(r.kind)) {
    // A stay's clock times in an email are often a default (noon); only a new day is news.
    const tz = row.start_tz || r.start_tz;
    const moved = localDate(row.starts_at, tz) !== localDate(r.starts_at_utc, tz) ||
      (r.ends_at_utc && row.ends_at && localDate(row.ends_at, row.end_tz || tz) !== localDate(r.ends_at_utc, row.end_tz || tz));
    if (moved) times(out);
  } else {
    times(out);
  }
  if (r.travellers?.length && !(row.travellers || []).length) out.travellers = r.travellers;
  if (Object.keys(details).length) out.details = details;
  return out;
}

// ── I/O ─────────────────────────────────────────────────────────────────────

/**
 * Plan and POST. Returns { ok, dry_run, plan, results, error }. Never throws:
 * the caller (flights-scan) only logs it.
 */
export async function pushReservations(entries, { dryRun = false, timeoutMs = 45000, fetchImpl = fetch, log = () => {} } = {}) {
  const { localConfig, supabaseUrl } = require("./instance.cjs");
  const cfg = { ...DEFAULTS, ...localConfig("reservations-push", DEFAULTS) };
  if (!cfg.enabled) return { ok: true, skipped: "disabled (agent/local/config/reservations-push.json)" };
  require("./load-env.js").loadEnv();
  const base = process.env.SUPABASE_URL || supabaseUrl();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return { ok: false, error: "no Supabase URL or service key" };
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const get = async (p) => {
      const res = await fetchImpl(`${base}/rest/v1/${p}`, { headers, signal: ctl.signal });
      if (!res.ok) throw new Error(`GET ${p.split("?")[0]}: HTTP ${res.status}`);
      return res.json();
    };
    const trips = await get("tc_trips?select=id,starts,ends,travellers");
    const existing = trips.length
      ? await get(`tc_reservations?select=id,trip_id,kind,status,title,provider,confirmation,start_place,starts_at,ends_at,start_tz,end_tz,details,travellers,deleted&trip_id=in.(${trips.map((t) => encodeURIComponent(t.id)).join(",")})`)
      : [];
    const { loadAirportTz } = await import("./flights-scan.mjs");
    const plan = planPush(entries, { existing, trips, zones: loadAirportTz(), cfg });
    for (const h of plan.held) log(`held back: ${h.title} ${h.confirmation || ""} — ${h.reason}`);
    if (!plan.send.length) return { ok: true, dry_run: dryRun, plan, results: [] };
    const res = await fetchImpl(`${base}/functions/v1/${cfg.function}`, {
      method: "POST", headers, signal: ctl.signal, body: JSON.stringify({ reservations: plan.send, dry_run: dryRun }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, dry_run: dryRun, plan, error: `ingest HTTP ${res.status}: ${String(body.error || "").slice(0, 200)}` };
    return { ok: body.ok !== false, dry_run: dryRun, plan, results: body.results || [] };
  } catch (e) {
    return { ok: false, dry_run: dryRun, error: String(e?.name === "AbortError" ? `timed out after ${timeoutMs} ms` : e?.message || e).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

/** One log line: "china26: 1 created, 2 updated, 9 unchanged". */
export function summarize(results) {
  const by = {};
  for (const r of results || []) {
    const t = r.trip_id || "(no trip)";
    by[t] = by[t] || {};
    const a = r.ok ? r.action : "error";
    by[t][a] = (by[t][a] || 0) + 1;
  }
  return Object.entries(by).map(([t, c]) => `${t}: ${Object.entries(c).map(([a, n]) => `${n} ${a}`).join(", ")}`).join("; ") || "nothing sent";
}
