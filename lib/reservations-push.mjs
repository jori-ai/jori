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
//   pet_mail       true to fill the pet on flights from pet travel mail (data/pet-mail.json, planPetPush)
//   pet_method     how the pet travels when the row does not say (default "cabin")
//   pet_skip_trips trip ids the pet is not on: a pet mail never marks it joining there
//   pet_hold_trips trip ids whose rows a pet mail may not change yet: reported as held
// Auth: SUPABASE_SERVICE_ROLE_KEY from .env (lib/load-env.js); URL: instance supabaseUrl().

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const DEFAULTS = {
  enabled: false,
  function: "reservations-ingest",
  travellers: {},
  place_tz: {},
  airline_codes: {},
  review: false,
  pet_name: "",
  photos_cmd: "",
  pet_mail: false,
  pet_method: "cabin",
  pet_skip_trips: [],
  pet_hold_trips: [],
};

// Airline name → IATA code for a bare flight number ("72"): the installation's own list (config `airline_codes`).


const STATUS = { confirmed: "confirmed", changed: "confirmed", canceled: "cancelled", cancelled: "cancelled", refunded: "cancelled",
  pending: "pending", waitlisted: "waitlisted" };
// flights.json types beyond flight / accommodation / car_rental: the ingest's kind of the same name.
const GROUND = new Set(["train", "ferry", "bus", "transfer"]);
const OUTING = new Set(["tour", "event", "restaurant"]);
// Kinds that can start a trip of their own at the ingest (a car, table or ticket alone never does).
export const TRIP_STARTERS = new Set(["flight", "hotel", "rental", "train", "ferry", "bus"]);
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
    // "600 Terminal Drive, ... (Fort Lauderdale Airport)": the place's name, not its street.
    const pick = String(e.pickup_location || "");
    const named = pick.match(/\(([^)]+)\)\s*$/); // lang-regex-ok: a trailing parenthesised name, no meaning read
    const where = (named ? named[1] : pick.split(",")[0]).trim();
    Object.assign(r, { kind: "car", title: [e.provider, where].filter(Boolean).join(", ") || "Car rental", provider: e.provider || undefined });
    const tz = placeTz([e.pickup_location], cfg.place_tz);
    addTime(r, "starts", e.depart, tz);
    addTime(r, "ends", e.return, tz);
    r.start_place = carPlace(e.pickup_location);
    if (e.dropoff_location) r.end_place = carPlace(e.dropoff_location);
    r.details = clean({ company: e.provider, car: e.vehicle_class ? e.vehicle : undefined, class: e.vehicle_class || e.vehicle, mileage: e.mileage, contact: e.phone,
      pickup_desk: [e.hours, e.instructions].filter(Boolean).join(". ") || undefined });
  } else if (GROUND.has(e.type)) {
    const number = e.number ? String(e.number).trim() : "";
    const operator = e.operator || e.provider || "";
    const fromName = e.from_name || e.from_city || e.from || "";
    const toName = e.to_name || e.to_city || e.to || "";
    Object.assign(r, { kind: e.type, title: [operator, number].filter(Boolean).join(" ") || `${fromName} → ${toName}`, provider: operator || undefined });
    addTime(r, "starts", e.depart, placeTz([e.from_city, e.from_name], cfg.place_tz));
    addTime(r, "ends", e.arrive, placeTz([e.to_city, e.to_name], cfg.place_tz));
    r.start_place = clean({ name: e.from_name || undefined, code: e.from || undefined, city: e.from_city || undefined });
    r.end_place = clean({ name: e.to_name || undefined, code: e.to || undefined, city: e.to_city || undefined });
    const details = { number: number || undefined, class: e.class || undefined, coach: e.coach || undefined };
    if (Array.isArray(e.seats) && e.seats.length) {
      details.seats = travellers.length ? Object.fromEntries(travellers.map((t, i) => [t, e.seats[i]]).filter(([, s]) => s)) : e.seats.join(", ");
    }
    r.details = clean(details);
  } else if (OUTING.has(e.type)) {
    Object.assign(r, { kind: e.type, title: e.name || e.provider || e.type, provider: e.provider && e.provider !== e.name ? e.provider : undefined });
    const tz = placeTz([e.location, e.address, e.name], cfg.place_tz);
    addTime(r, "starts", e.depart, tz);
    addTime(r, "ends", e.return || e.arrive, tz);
    r.start_place = clean({ name: e.name, city: e.location || undefined, address: e.address || undefined });
    r.details = clean({ party_size: e.party_size ? String(e.party_size) : (e.guests ? String(e.guests) : undefined), seats: Array.isArray(e.seats) && e.seats.length ? e.seats.join(", ") : undefined });
  } else {
    return null;
  }
  if (e.cancel_by && utcMs(e.cancel_by) != null) r.cancel_by = new Date(utcMs(e.cancel_by)).toISOString();
  addBookingFacts(r, e);
  if (r.details && !Object.keys(r.details).length) delete r.details;
  return clean(r);
}

/** "600 Terminal Dr, Town, ST 33315 (Town Airport)" → {name: "Town Airport", address: "600 Terminal Dr, Town, ST 33315"};
 *  "Town Airport, 600 Terminal Dr, ..." → {name: "Town Airport", address: the rest}. */
export function carPlace(text) {
  const t = String(text || "").trim();
  if (!t) return undefined;
  const named = t.match(/^(.*?)\s*\(([^)]+)\)\s*$/); // lang-regex-ok: a trailing parenthesised name, no meaning read
  if (named) return clean({ name: named[2].trim(), address: named[1].trim() || undefined });
  const [first, ...rest] = t.split(",").map((x) => x.trim());
  return clean({ name: first, address: rest.length ? rest.join(", ") : undefined });
}

/** What every kind may carry beyond its times and places: where it was booked, the
 *  price, the policy, other references, a phone and notes (only what the email printed). */
export function addBookingFacts(r, e) {
  const str = (v) => (v == null ? "" : String(v).trim());
  if (str(e.booked_via)) r.booked_via = str(e.booked_via);
  if (str(e.cancellation)) r.cancellation = str(e.cancellation);
  const amount = Number(e.cost_amount);
  if (Number.isFinite(amount) && amount > 0) {
    const currency = str(e.currency).toUpperCase() || undefined;
    r.cost = clean({ amount, currency, usd: currency === "USD" ? amount : undefined, paid: str(e.paid) || undefined, note: str(e.cost_note) || undefined });
  } else if (str(e.cost_note)) r.cost = { note: str(e.cost_note) };
  const details = { ...(r.details || {}) };
  if (str(e.references)) details.references = str(e.references);
  if (r.kind !== "car") {
    if (str(e.phone)) details[STAY.has(r.kind) ? "phone" : "contact"] = str(e.phone);
    if (str(e.hours)) details.hours = str(e.hours);
    if (str(e.instructions)) details[STAY.has(r.kind) ? "access" : "meeting_point"] = str(e.instructions);
  }
  if (Object.keys(details).length) r.details = details;
  if (str(e.notes)) r.notes = str(e.notes);
}

function clean(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ""));
}

/** The trips whose dates (3 days before, 4 after, like the ingest) hold the start, closest first. */
export function tripsHolding(trips, startMs, { slack = true } = {}) {
  // Without slack (cars, tickets, tables): inside the trip's dates or within a day of
  // its first or last day (half a day more for time zones). The ingest stretches an
  // automatic trip to hold it.
  const [before, after] = slack ? [3 * DAY, 4 * DAY] : [1.5 * DAY, 2.5 * DAY];
  const fits = (trips || []).filter((t) => Date.parse(t.starts) - before <= startMs && startMs <= Date.parse(t.ends) + after);
  return fits.sort((a, b) => Math.abs(Date.parse(a.starts) - startMs) - Math.abs(Date.parse(b.starts) - startMs));
}
/** The trip whose dates hold the start; the closest if several. */
export function matchTrip(trips, startMs) {
  return tripsHolding(trips, startMs)[0] || null;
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
    // A car, ticket or table cannot start a trip and joins one only inside its dates
    // or within a day of either end (the ingest then stretches an automatic trip to
    // hold it). Further out it is not sent at all (the ingest would file it by its
    // looser slack).
    const starter = TRIP_STARTERS.has(r.kind);
    const fits = tripsHolding(trips, startMs, { slack: starter });
    const trip = fits[0];
    if (!trip && !starter) { skipped.push({ title: r.title, reason: "no trip holds its dates" }); continue; }
    if (!trip) {
      // No trip yet: sent without a trip_id, so the ingest starts one (or files it under
      // a trip it knows better). pushReservations holds these back while the ingest
      // cannot start trips. A cancellation of something the app never had is nothing.
      if (r.status === "cancelled") { skipped.push({ title: r.title, reason: `cancelled ${r.confirmation || ""}, not in the app`.trim() }); continue; }
      const id = deriveId(r);
      const row = live.find((x) => x.id === id);
      picks.push(row ? { r, row } : { r, id, orphan: true });
      continue;
    }
    // trip_id only when one trip alone holds the dates; otherwise the ingest decides.
    r.trip_id = trip.id;
    const sure = fits.length === 1;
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
    if (!sure) r.unsure_trip = true;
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

  const send = [], seen = new Set(), orphans = [];
  for (const p of picks) {
    let b;
    if (p.cancel) b = { id: p.row.id, trip_id: p.row.trip_id || p.r.trip_id, kind: p.row.kind, status: "cancelled", source: p.r.source };
    else if (p.row) {
      b = update(p.row, p.r);
      if (b.confirmation && disputed.has(b.confirmation)) {
        held.push({ title: p.r.title, confirmation: b.confirmation, reason: `confirmation not filled in on ${p.row.id}: another leg of this booking is ${disputed.get(b.confirmation)} in the app` });
        delete b.confirmation;
      }
    } else {
      b = { id: p.id, ...p.r };
      if (p.r.unsure_trip) delete b.trip_id;
    }
    delete b.unsure_trip;
    if (seen.has(b.id)) { held.push({ title: p.r.title, confirmation: p.r.confirmation, reason: `a second booking for ${b.id} in flights.json` }); continue; }
    seen.add(b.id);
    delete b.starts_at_utc; delete b.ends_at_utc;
    if (p.orphan) orphans.push(b.id);
    send.push(b);
  }
  return { send, held, skipped, orphans };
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

// ── The pet, from pet travel mail ───────────────────────────────────────────

const PET_RANK = { not_requested: 0, requested: 1, confirmed: 2 };
/** The pet's legs: flights only (the notification service and the airlines' mail are about flights). */
const PET_KINDS = new Set(["flight"]);

/**
 * Pet travel status per booking code (flights-scan petStatusByCode) → updates
 * of the app's rows. Matched by confirmation code (or a code in the row's
 * references), on live flight rows only; nothing new is ever created from a pet
 * mail. Returns { send: [{id, trip_id, kind, pet}], held, skipped }.
 *  - no row with the code yet → held (the signal is kept and tried again next run);
 *  - a flight already over, or a row the pet is already marked on as well or better → skipped;
 *  - a row the user marked the pet off (joining false), or a trip in pet_skip_trips → skipped, never joined;
 *  - a trip in pet_hold_trips → held, not sent.
 * A pet already confirmed is never moved back to requested; a method or carrier
 * reference already on the row is kept.
 */
export function planPetPush(byCode, { existing = [], cfg = DEFAULTS, now = Date.now() } = {}) {
  const send = [], held = [], skipped = [];
  if (!cfg.pet_mail) return { send, held, skipped };
  const skipTrips = new Set(cfg.pet_skip_trips || []), holdTrips = new Set(cfg.pet_hold_trips || []);
  const live = existing.filter((x) => !x.deleted && x.status !== "cancelled" && PET_KINDS.has(x.kind));
  const hasCode = (x, code) => upper(x.confirmation) === code || String(x.details?.references || "").toUpperCase().split(/[^A-Z0-9]+/).includes(code); // lang-regex-ok: splitting a list of booking codes
  for (const [code, s] of byCode instanceof Map ? byCode : new Map(Object.entries(byCode || {}))) {
    const rows = live.filter((x) => hasCode(x, code));
    const label = `${cfg.pet_name || "pet"} ${s.status} on ${code}`;
    if (!rows.length) { held.push({ title: label, confirmation: code, reason: "no flight with this code in the app yet" }); continue; }
    for (const row of rows) {
      const end = utcMs(row.ends_at) ?? utcMs(row.starts_at);
      if (end != null && end < now) { skipped.push({ title: `${label}: ${row.title}`, reason: "already over" }); continue; }
      if (row.trip_id && skipTrips.has(row.trip_id)) { skipped.push({ title: `${label}: ${row.title}`, reason: `not travelling on ${row.trip_id}` }); continue; }
      const cur = row.pet || {};
      if (cur.joining === false) { skipped.push({ title: `${label}: ${row.title}`, reason: "marked not joining in the app" }); continue; }
      if (cur.joining === true && (PET_RANK[cur.carrier_status] ?? 0) >= PET_RANK[s.status]) {
        skipped.push({ title: `${label}: ${row.title}`, reason: `already ${cur.carrier_status}` }); continue;
      }
      if (row.trip_id && holdTrips.has(row.trip_id)) { held.push({ title: `${label}: ${row.title}`, confirmation: code, reason: `${row.trip_id} is on pet_hold_trips` }); continue; }
      const pet = { joining: true, carrier_status: (PET_RANK[cur.carrier_status] ?? 0) > PET_RANK[s.status] ? cur.carrier_status : s.status };
      if (!cur.method) pet.method = cfg.pet_method || "cabin";
      if (!cur.carrier_ref) pet.carrier_ref = code;
      send.push({ id: row.id, trip_id: row.trip_id ?? null, kind: row.kind, pet, pet_source: s.message_id || null });
    }
  }
  return { send, held, skipped };
}

/** Pet updates folded into the booking plan: onto the same row's update when one is going, else on their own. */
export function foldPet(plan, pets) {
  const byId = new Map(plan.send.map((b) => [b.id, b]));
  for (const p of pets.send) {
    const { pet_source, ...u } = p;
    const b = byId.get(u.id);
    if (b) b.pet = { ...(b.pet || {}), ...u.pet };
    else { if (u.trip_id == null) delete u.trip_id; plan.send.push(u); byId.set(u.id, u); }
  }
  plan.held.push(...pets.held);
  plan.skipped.push(...pets.skipped);
  plan.pets = pets.send.length;
  return plan;
}

// ── I/O ─────────────────────────────────────────────────────────────────────

/**
 * Plan and POST. Returns { ok, dry_run, plan, results, error }. Never throws:
 * the caller (flights-scan) only logs it.
 */
export async function pushReservations(entries, { dryRun = false, timeoutMs = 45000, fetchImpl = fetch, log = () => {}, pets = null } = {}) {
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
    const trips = await get("tc_trips?select=id,name,starts,ends,travellers");
    const existing = trips.length
      ? await get(`tc_reservations?select=id,trip_id,kind,status,title,provider,confirmation,start_place,starts_at,ends_at,start_tz,end_tz,details,travellers,pet,deleted&trip_id=in.(${trips.map((t) => encodeURIComponent(t.id)).join(",")})`)
      : [];
    const { loadAirportTz } = await import("./flights-scan.mjs");
    const plan = planPush(entries, { existing, trips, zones: loadAirportTz(), cfg });
    if (pets && cfg.pet_mail) {
      const { petStatusByCode } = await import("./flights-scan.mjs");
      foldPet(plan, planPetPush(petStatusByCode(pets), { existing, cfg }));
    }
    for (const h of plan.held) log(`held back: ${h.title} ${h.confirmation || ""} — ${h.reason}`);
    const post = async (reservations, dry) => {
      const res = await fetchImpl(`${base}/functions/v1/${cfg.function}`, {
        method: "POST", headers, signal: ctl.signal, body: JSON.stringify({ reservations, dry_run: dry }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`ingest HTTP ${res.status}: ${String(body.error || "").slice(0, 200)}`);
      return body;
    };
    // Bookings no trip holds go without a trip_id: an ingest that starts trips
    // (its reply lists `trips_created`) files them. One that cannot would save
    // them under no trip, so a dry run asks first and they wait until it can.
    if (!dryRun && plan.orphans?.length) {
      const probe = await post(plan.send.filter((b) => plan.orphans.includes(b.id)), true);
      const placed = new Set((probe.results || []).filter((r) => r.ok && r.trip_id).map((r) => r.id));
      const waiting = plan.orphans.filter((id) => !placed.has(id));
      if (waiting.length) {
        for (const id of waiting) {
          const b = plan.send.find((x) => x.id === id);
          plan.held.push({ title: b?.title, confirmation: b?.confirmation, reason: "no trip holds its dates and the ingest does not start trips yet" });
          log(`held back: ${b?.title} ${b?.confirmation || ""} — no trip holds its dates and the ingest does not start trips yet`);
        }
        plan.send = plan.send.filter((b) => !waiting.includes(b.id));
      }
    }
    if (!plan.send.length) return { ok: true, dry_run: dryRun, plan, results: [], trips, existing };
    const body = await post(plan.send, dryRun);
    return { ok: body.ok !== false, dry_run: dryRun, plan, results: body.results || [], trips_created: body.trips_created || [], trip_changes: body.trip_changes || [], trips, existing };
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

/** Trips a push started, or created / changed / cancelled a booking in: the ones whose
 *  photos may need filling. Errors and unchanged rows don't count. */
export function changedTrips(out) {
  const ids = new Set();
  for (const t of out?.trips_created || []) if (!t.error && t.id) ids.add(t.id);
  for (const r of out?.results || []) if (r.ok && r.trip_id && ["created", "updated", "cancelled"].includes(r.action)) ids.add(r.trip_id);
  return [...ids];
}
