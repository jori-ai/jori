// trip-flights — flights with their airport side: terminals and gates, the
// connection into each flight, the lounge to use and the card that opens it,
// checked bags and a rental car to return first.
//
// The trip companion works all of this out in the database as soon as a flight is
// recorded or its live status changes; `tc_flight_brief(p_person, p_days)` returns
// it for one person (service role only). Everything in Jori that talks about a
// flight reads it here: the chat turn's <trip-plan> block, `trip flights` / the
// trip_flights tool, hum's harvest (lib/hum-intent.mjs), the claim check's travel
// timeline and the morning brief.
//
// Rules the callers rely on:
//   1. Never blocks. loadFlights() does not throw: a missing function (an older
//      trip schema), a failed read or an unknown person gives { ok: false, error }
//      and the caller carries on with what it had. "No flights" is only ever said
//      from ok: true.
//   2. Audience. The person is always the one the text is FOR ("owner" or a
//      tc_people id / email), and is resolved exactly, never defaulted: an unknown
//      person reads nothing. The database limits the answer to trips that person
//      is on, and gives card names only to people travelling.
//   3. "Usually Terminal 2" is where the flight has been going lately, not an
//      assignment. flightText() keeps the word; so must anything that rewrites it.
//   4. The trip app's server already pushes gate, delay, lounge, car-return and
//      connection-at-risk changes. This is context for a message Jori is already
//      preparing, never a reason for a second alert.

import { createRequire } from "node:module";
import * as db from "./trip-db.mjs";

const require = createRequire(import.meta.url);

export const AHEAD_DAYS = 3;
const MAX_DAYS = 60;

/** The tc_people id for an audience, or null. Exact match on id or email only. */
export function personFor(people, audience, owner = {}) {
  const same = (a, b) => Boolean(a && b) && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  const by = (v) => (people || []).find((p) => (p.emails || []).some((e) => same(e, v))) || (people || []).find((p) => same(p.id, v));
  const p = audience === "owner" ? by(owner.owner_email) || by(owner.owner_id) : by(audience);
  return p?.id || null;
}

const list = (v) => (Array.isArray(v) ? v : []);

/** The answer's flights, soonest first; anything that isn't a flight is left out. */
export function flightsFrom(answer) {
  return list(answer?.flights)
    .filter((f) => f && typeof f === "object" && Number.isFinite(Date.parse(f.dep)))
    .sort((a, b) => Date.parse(a.dep) - Date.parse(b.dep));
}

async function rpc(person, days, timeoutMs) {
  return require("./supabase-rest.js").request("/rest/v1/rpc/tc_flight_brief", {
    method: "POST", body: { p_person: person, p_days: days }, timeoutMs,
  });
}

/**
 * Flights in the next `days` for one audience. Never throws:
 *   { ok: true, person, flights, read_at } | { ok: false, flights: [], error }
 * `call` and `peopleOf` are injectable for tests.
 */
export async function loadFlights({ audience = "owner", days = AHEAD_DAYS, timeoutMs = 5000, call = rpc, peopleOf, owner } = {}) {
  try {
    const people = await (peopleOf ? peopleOf() : db.loadPeople({ timeoutMs }));
    const person = personFor(people, audience, owner || require("./instance.cjs").instance());
    if (!person) return { ok: false, flights: [], error: "that person isn't in the trip database" };
    const n = Math.min(MAX_DAYS, Math.max(1, Math.ceil(Number(days) || AHEAD_DAYS)));
    const answer = await call(person, n, timeoutMs);
    if (!Array.isArray(answer?.flights)) return { ok: false, flights: [], error: "the flight details came back in an unknown shape" };
    return { ok: true, person, flights: flightsFrom(answer), read_at: new Date().toISOString() };
  } catch (e) {
    const missing = e?.status === 404;
    return { ok: false, flights: [], missing, error: missing ? "this trip database has no flight details yet" : `the flight details couldn't be read (${String(e?.message || e).slice(0, 120)})` };
  }
}

/** The flight's local departure date, YYYY-MM-DD. */
export const departureDate = (f) => db.localParts(f.dep, f.dep_tz)?.date || null;

const duration = (m) => (m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${m} min`);

function terminal(t, usual) {
  if (!t) return "terminal not known yet";
  const name = String(t).length <= 2 ? `Terminal ${t}` : String(t);
  return usual ? `usually ${name} (not assigned yet)` : name;
}

function end(code, city, term, usual, gate) {
  const where = city && code ? `${city} (${code})` : city || code || "?";
  return `${where}, ${terminal(term, usual)}${gate ? `, gate ${gate}` : ""}`;
}

const STATE = { comfortable: "comfortable", tight: "tight", at_risk: "AT RISK", missed: "LIKELY MISSED" };

/** How the security line starts, so a caller can leave out a figure that moves every few minutes. */
export const SECURITY_LINE = "  Security line at ";

/**
 * The security line where the flight leaves from. Minutes only when the airport
 * measured them, always with the time they were read; otherwise the airport's own
 * page, and never a number. "" when there is neither.
 */
function securityText(f) {
  const s = f.security;
  if (!s) return "";
  const mins = [["PreCheck", s.precheck], ["regular", s.general]].filter(([, m]) => Number.isFinite(m)).map(([k, m]) => `${k} ${m} min`);
  const at = mins.length ? db.localParts(s.read_at, f.dep_tz)?.time : null;
  const where = f.from_city || f.from;
  if (at) return `${SECURITY_LINE}${where}: ${mins.join(", ")}, measured at ${at} local time (say when it was read)${s.source ? `; source ${s.source}` : ""}`;
  return s.source_url ? `${SECURITY_LINE}${where}: no live figure here, so give no minutes; waits are on ${s.source_url}` : "";
}

/** One flight in a few lines, every fact labelled. No confirmation codes. */
export function flightText(f) {
  const lines = [`${f.number || f.title || "Flight"}: ${f.dep_local || f.dep} ${end(f.from, f.from_city, f.from_terminal, f.from_terminal_usual, f.from_gate)} → ${f.arr_local || f.arr || "?"} ${end(f.to, f.to_city, f.to_terminal, f.to_terminal_usual, f.to_gate)}`];
  const now = [];
  if (f.status) now.push(`status ${String(f.status).replaceAll("_", " ")}`);
  if (f.delay_minutes > 0) now.push(`${f.delay_minutes} min late`);
  if (f.baggage) now.push(`baggage belt ${f.baggage}`);
  if (list(f.people).length) now.push(`travelling: ${f.people.join(", ")}`);
  if (Number.isInteger(f.checked_bags)) now.push(f.checked_bags ? `${f.checked_bags} checked bag${f.checked_bags > 1 ? "s" : ""}` : "no checked bags (nothing to drop off or collect)");
  if (now.length) lines.push(`  ${now.join("; ")}`);
  const c = f.connection;
  if (c) lines.push(`  Connection ${c.from_number ? `from ${c.from_number} ` : ""}at ${c.city || c.airport}: ${duration(c.minutes)}, about ${duration(c.needed)} needed, ${STATE[c.state] || c.state}${c.note ? `. ${c.note}` : ""}${c.tip ? ` ${c.tip}` : ""}`);
  const l = f.lounge;
  if (l) {
    const when = l.enter_local && l.leave_local ? `, ${l.enter_local} to ${l.leave_local}` : "";
    lines.push(`  Lounge${l.maybe ? " (only maybe)" : ""}: ${l.name}${l.place ? `, ${l.place}` : ""}${when}${l.reason ? `. ${l.reason}` : ""}${l.use ? `. To get in: ${l.use}` : ""}`);
  }
  if (l) {
    // Each backup lounge with its own card. One without a card says so: the
    // recommended lounge's card must never be read as opening it too.
    const others = list(l.other_lounges).length ? l.other_lounges : list(l.others).map((name) => ({ name }));
    for (const o of others) lines.push(`  Other lounge they can use: ${o.name}${o.place ? `, ${o.place}` : ""}. ${o.use ? `To get in: ${o.use}` : "Which card is not listed here and may be a different one"}`);
  }
  const s = securityText(f);
  if (s) lines.push(s);
  const r = f.car_return;
  if (r && !r.returned) lines.push(`  Rental car to return first: ${r.title || "car"}${r.return_by_local ? `, be there by ${r.return_by_local}` : ""}${r.due_local ? `, due ${r.due_local}` : ""}${r.where ? `, ${r.where}` : ""}${r.note ? `. ${r.note}` : ""}`);
  return lines.join("\n");
}

/** Flights as text, whole flights only, within `cap` characters ("" when there are none). */
export function flightsText(flights, { cap = 1800 } = {}) {
  const out = [];
  let size = 0;
  for (const f of flights) {
    const t = flightText(f);
    if (out.length && size + t.length > cap) { out.push(`(${flights.length - out.length} more; trip_flights has them all)`); break; }
    out.push(t); size += t.length + 1;
  }
  return out.join("\n");
}

const flat = (n) => String(n || "").replace(/\s+/g, "").toUpperCase(); // lang-regex-ok: flight number spacing

/** The brief for a flight known from elsewhere: same number, departing within 36 hours of it. */
export function matchFlight(flights, number, depMs) {
  return list(flights).find((f) => flat(f.number) && flat(f.number) === flat(number) && Math.abs(Date.parse(f.dep) - depMs) < 36 * 3600e3) || null;
}
