"use strict";
// journeys.js — the movement of a day that is an event of its own.
//
// The spine of a day holds stops; the way between two of them used to exist only as a derived gap
// (resolve-day buildTravelLegs: a straight line from A to B, mode null) and print as
// "2h 55m (at least 1821.0 km) to next." with no flight, airports or clock times. A flight, a
// train ride, a ferry ride and a drive of more than half an hour that ends at a different place are
// events of the day, so each is a JOURNEY drawn between the stops it joins:
//
//   booked      a flight / train / ferry from data/flights.json (presence.loadFlights) and, for a
//               hand-made timeline row that says "in transit", the travel timeline. The booking is
//               the evidence of the journey; the phone's trace corroborates it (the stop before it
//               and the stop after it lie far apart) and may CONTRADICT it (the user never left the stop
//               the flight was to leave from, or a stop sits mid-flight): a contradicted booking is
//               not drawn and is listed in `dropped`. A missing trace never drops a booking.
//   trace       a leg between two stops: more than DRIVE_MIN_MIN minutes, at different places
//               (at least DRIVE_MIN_KM apart), at a pace a ground vehicle keeps. Its mode comes from the
//               day's spine when that measured it, else from the pace the stops themselves imply. A leg
//               at flight pace (100 km or more at 350 km/h or faster) with no booking behind it (a past
//               booking leaves flights.json) is a "Flight" from the trace alone.
//
// Not journeys: a walk, an out-and-back that ends where it began, a hop already marked
// `position_jump` (a ship at sea logs a place each time the phone's reading moves), anything
// aboard a ship (a stop flagged `aboard`), a leg a booked
// journey already claims, a gap at a pace no ground vehicle keeps that is not flight pace either (the
// older line stands for that), and a vehicle pause (a stop is a stop; the legs either side
// of it are judged on their own, each against the half-hour bar).
//
// A journey is NOT a stop: the stop count and "N stops" header are unchanged. It replaces the
// generic "N min to next." line of its leg and never doubles it. Pure code over its inputs, so a
// replay of any stored day gives the same answer. JORI_JOURNEYS=0 turns it off.

const fs = require("node:fs");
const path = require("node:path");
const { haversineMeters } = require(path.join(__dirname, "known-stops.js"));
const { tzAbbr } = require(path.join(__dirname, "geo-timezone.js"));

const MIN = 60_000;
const DRIVE_MIN_MIN = 30;          // strictly longer than this
const DRIVE_MIN_KM = 3;            // ends at a different place: at least this far from where it began
const DRIVE_MIN_KMH = 10;          // slower than this is a walk or a wait, not a ride
const DRIVE_CERTAIN_KMH = 28;      // faster than this over the straight line can only be a vehicle
const GROUND_MAX_KMH = 150;        // faster than this is no ground vehicle without a booking behind it
const FLIGHT_KMH = 350, FLIGHT_MIN_KM = 100;   // the renderer's own flight test (legFlew), for a flight with no booking
const SAME_PLACE_M = 1000;
const LONG_UNMEASURED_MIN = 90;    // past this, a mode the spine did not measure is not named
const PASS_THROUGH_MIN = 10;       // an unnamed dwell shorter than this is a halt in traffic
// A booking the trace does not place (no stop before or after) claims the legs its booked hours, with this slack either side, overlap.
const CLAIM_LEAD_MS = 30 * MIN, CLAIM_TRAIL_MS = 20 * MIN;
// The stop a booked journey leaves from: the last one that began by its scheduled departure.
const BEFORE_SLACK_MS = 5 * MIN;
// The stop it arrives at: the first one that began no earlier than this before its scheduled arrival.
const AFTER_LEAD_MS = 45 * MIN;
const AFTER_MAX_LATE_MS = 12 * 3600_000;
// How far apart the two ends of a booked journey must lie for the trace to corroborate it, by kind.
const MIN_APART_M = { flight: 50_000, train: 10_000, ferry: 3_000, transit: 3_000 };
const USER_GIVEN = new Set(["user_confirmed", "confirmed_stop"]);
const BOOKED_TYPES = { flight: "flight", train: "train", ferry: "ferry" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const finite = Number.isFinite;
const stopMin = (s) => (finite(s.duration_min) ? s.duration_min : (s.end_ts_ms - s.start_ts_ms) / MIN);
const overlapMs = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);

// ---- local clocks ---------------------------------------------------------------------------

let AIRPORT_ZONES;
function airportZones() {
  if (AIRPORT_ZONES) return AIRPORT_ZONES;
  AIRPORT_ZONES = {};
  try {
    const { installRoot } = require(path.join(__dirname, "root.cjs"));
    const raw = JSON.parse(fs.readFileSync(path.join(installRoot(), "data", "airport-tz.json"), "utf8"));
    for (const [zone, codes] of Object.entries(raw.zones || {})) for (const c of codes || []) AIRPORT_ZONES[String(c).toUpperCase()] = zone;
  } catch { /* no table: the booking's own offset and the stops' zones speak */ }
  return AIRPORT_ZONES;
}

/** "HH:MM" and "YYYY-MM-DD" of an instant in a zone (Intl; a bad or missing zone gives null). */
function clockIn(ms, zone) {
  if (!zone || !finite(ms)) return null;
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return { hm: `${p.hour}:${p.minute}`, day: `${p.year}-${p.month}-${p.day}` };
  } catch { return null; }
}

/** The wall clock an ISO string carries in its own offset ("…T09:43:00-05:00" → 09:43), or null. */
function isoWall(iso) {
  // lang-regex-ok: the shape of a machine-written ISO timestamp, not language
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:[+-]\d{2}:\d{2})$/.exec(String(iso || ""));
  return m ? { day: m[1], hm: m[2] } : null;
}

// The clock of an instant where it happened: the zone the stop or airport sits in; else the booking's own
// offset (the airport's wall clock as the scan wrote it); else the day's zone.
function endClock(iso, ms, zone, fallbackZone) {
  const own = zone ? null : isoWall(iso);
  const wall = (zone ? clockIn(ms, zone) : null) || own || clockIn(ms, fallbackZone);
  const z = zone || (own ? null : fallbackZone) || null;
  return { hm: wall ? wall.hm : null, day: wall ? wall.day : null, tz: z, tz_abbr: z && finite(ms) ? tzAbbr(z, ms) : null };
}

// ---- helpers over stops ---------------------------------------------------------------------

function apartM(a, b) {
  if (!a || !b || !finite(a.lat) || !finite(a.lon) || !finite(b.lat) || !finite(b.lon)) return null;
  return haversineMeters(a.lat, a.lon, b.lat, b.lon);
}

function passThrough(s) {
  return stopMin(s) < PASS_THROUGH_MIN && !s.vehicle_pause && !s.excursion && !s.moved_place_unknown
    && !s.open_question_dwell && !s.movement_spared_reason && !USER_GIVEN.has(s.place && s.place.source);
}

function stopName(s) {
  const n = s && s.place && s.place.name;
  return typeof n === "string" && n.trim() ? n.trim() : null;
}

// ---- the trace's distance for a ground journey ----------------------------------------------

// Spine legs lying inside the window (a leg that began before the first stop or ends after the
// last runs THROUGH a stop and is two journeys, not this one), their metres as the renderer's
// travel line reads them: a street match shorter than 80% of the leg's straight line, or none, is
// a floor at the straight line.
function traceOver(spine, fromMs, toMs) {
  const legs = (Array.isArray(spine) ? spine : []).filter(n => n && n.type === "leg" && finite(n.start_ms) && finite(n.end_ms)
    && n.start_ms >= fromMs - MIN && n.end_ms <= toMs + MIN && n.end_ms > n.start_ms
    && overlapMs(fromMs, toMs, n.start_ms, n.end_ms) / (n.end_ms - n.start_ms) >= 0.5);
  if (!legs.length) return { legs, m: 0, floor: false };
  const partial = (l) => l.geometry !== "map_matched" || (l.routed_m || 0) < 0.8 * (l.straight_m || 0);
  let m = 0, floor = false;
  for (const l of legs) {
    const p = partial(l);
    m += p ? Math.max(l.routed_m || 0, l.straight_m || 0) : (l.routed_m || l.straight_m || 0);
    if (p) floor = true;
  }
  return { legs, m, floor };
}

// Where the vehicle stopped, when it stopped short of the next stop. An unnamed dwell under PASS_THROUGH_MIN is read as
// a halt in traffic and the drive runs on through it to the next stop. One that lies beside the next stop (the car
// park, a few steps from where the user went) that the trace drove up to, with nothing driven away from it before that
// stop, is where the drive ended: what lies between it and the next stop was done on foot, and the journey arrives
// there, not where the walk did (a drive of 47 minutes read as 58). Null when there is no such dwell or the drive up
// to it would no longer be a journey. JORI_JOURNEY_END_AT_PARK=0 keeps the next stop's start.
const PARK_BESIDE_M = 600;
function parkedBeforeNextStop(stops, ia, ib, from, b, spine) {
  if (process.env.JORI_JOURNEY_END_AT_PARK === "0") return null;
  const h = stops.slice(ia + 1, ib).find(s => { const d = apartM(s, b); return d != null && d <= PARK_BESIDE_M; });
  if (!h || !(h.start_ts_ms - from > DRIVE_MIN_MIN * MIN)) return null;
  const legs = Array.isArray(spine) ? spine : [];
  const drove = traceOver(legs, from, h.start_ts_ms).legs.some(l => l.mode === "driving" && !l.mode_uncertain);
  const drivesOn = legs.some(n => n && n.type === "leg" && n.mode !== "walking" && finite(n.start_ms) && finite(n.end_ms)
    && n.start_ms >= h.end_ts_ms - MIN && n.end_ms <= b.start_ts_ms + MIN);
  return drove && !drivesOn ? h : null;
}

// ---- the builder ----------------------------------------------------------------------------

/**
 * @param {object} i
 * @param {string} i.date            YYYY-MM-DD of the day
 * @param {number} i.dayStartMs      the day's window (its origin zone's midnight to midnight)
 * @param {number} i.dayEndMs
 * @param {string} [i.tz]            the day's display zone
 * @param {object[]} i.stops         resolve-day stops (start_ts_ms, end_ts_ms, lat, lon, place, tz, …)
 * @param {object[]} [i.legs]        resolve-day travel_legs (from, to, position_jump)
 * @param {object[]} [i.spine]       the day path's spine
 * @param {object[]} [i.bookings]    presence.loadFlights() rows (flight / train / ferry are read)
 * @param {object[]} [i.segments]    travel timeline rows (metro, arrive_at, depart_at, source, place_label)
 * @param {object[]} [i.calendar]    resolve-day calendar_busy ({summary,start,end,location,id?})
 * @returns {{journeys: object[], dropped: object[], in_journey: Object<string,string>, leg_journey: Object<string,string>}}
 *   in_journey   stop id → journey id, for a dwell the phone logged on the ground inside a corroborated booked
 *                journey (taxiing, the gate): not a place to ask about
 *   leg_journey  "<from stop id>|<to stop id>" → journey id, for each travel leg a journey replaces
 */
function buildJourneys(i) {
  const out = { journeys: [], dropped: [], in_journey: {}, leg_journey: {} };
  if (process.env.JORI_JOURNEYS === "0") return out;
  const stops = (i.stops || []).filter(s => s && finite(s.start_ts_ms) && finite(s.end_ts_ms)).sort((a, b) => a.start_ts_ms - b.start_ts_ms);
  const legs = i.legs || [];
  const dayTz = i.tz || null;
  const inDay = (ms) => finite(ms) && ms >= i.dayStartMs && ms < i.dayEndMs;

  // ---- booked journeys: the candidates ----
  const candidates = [];
  for (const b of i.bookings || []) {
    const kind = b && BOOKED_TYPES[String(b.type || "").toLowerCase()];
    if (!kind) continue;
    const dep = Date.parse(b.depart), arr = Date.parse(b.arrive || "");
    if (!finite(dep) || !finite(arr) || arr <= dep) continue;
    if (!(inDay(dep) || inDay(arr) || (dep < i.dayStartMs && arr >= i.dayEndMs))) continue;
    const carrier = b.airline || b.carrier || b.operator || null;
    const number = b.number != null ? String(b.number) : null;
    const lead = { flight: "", train: "Train", ferry: "Ferry" }[kind];
    const title = [lead, carrier, number].filter(Boolean).join(" ") || { flight: "Flight", train: "Train", ferry: "Ferry" }[kind];
    candidates.push({ kind, source: "booking", dep, arr, dep_iso: b.depart, arr_iso: b.arrive, title, carrier, number,
      confirmation: b.confirmation || null, from: b.from || null, to: b.to || null, from_city: b.from_city || null,
      to_city: b.to_city || null, calendar_event_id: b.calendar_event_id || null, ref: b.source_message_id || null });
  }
  // A hand-made timeline row that says "in transit" and has no booking behind it (the label is the user's own words, printed as written).
  for (const s of i.segments || []) {
    if (!s || String(s.metro || "").toLowerCase() !== "transit" || s.source === "flights") continue;
    const dep = Date.parse(s.arrive_at), arr = Date.parse(s.depart_at || "");
    if (!finite(dep) || !finite(arr) || arr <= dep || !(inDay(dep) || inDay(arr))) continue;
    candidates.push({ kind: "transit", source: "timeline", dep, arr, dep_iso: null, arr_iso: null,
      title: String(s.place_label || "").trim() || "In transit", carrier: null, number: null, confirmation: null,
      from: null, to: null, from_city: null, to_city: null, calendar_event_id: null, ref: s.ref || s.id || null });
  }

  // ---- booked journeys: judged against the trace ----
  const booked = [];
  for (const c of candidates.sort((a, b) => a.dep - b.dep)) {
    if (c.source === "timeline" && booked.some(x => overlapMs(c.dep, c.arr, x.dep, x.arr) > 0)) continue;   // a booking already says it
    const before = [...stops].reverse().find(s => s.start_ts_ms <= c.dep + BEFORE_SLACK_MS) || null;
    const beforeIdx = before ? stops.indexOf(before) : -1;
    const after = stops.find((s, k) => k > beforeIdx && s.start_ts_ms >= c.arr - AFTER_LEAD_MS) || null;
    const gap = before && after ? apartM(before, after) : null;
    const lateArrival = after && after.start_ts_ms - c.arr > AFTER_MAX_LATE_MS;
    let basis = "booking", why = null;
    if (gap != null && !lateArrival) {
      if (gap >= (MIN_APART_M[c.kind] || 3_000)) basis = "booking+trace";
      else why = `the trace has the user ${(gap / 1000).toFixed(1)} km from where it began when it was to end`;
    } else if (before && before.start_ts_ms <= c.dep && before.end_ts_ms >= c.arr) {
      why = "the user was at one stop from before the departure to after the arrival";
    }
    if (!why && basis === "booking") {
      const margin = Math.min(60 * MIN, 0.25 * (c.arr - c.dep));
      const mid = stops.find(s => s !== before && s.start_ts_ms >= c.dep + margin && s.end_ts_ms <= c.arr - margin && stopMin(s) >= 20);
      if (mid) why = `the user was at a stop (${mid.id}) in the middle of the booked hours`;
    }
    if (!why && c.source === "timeline" && basis !== "booking+trace") why = "a hand-made transit row the trace does not bear out";
    if (why) {
      out.dropped.push({ title: c.title, kind: c.kind, depart: new Date(c.dep).toISOString(), arrive: new Date(c.arr).toISOString(), reason: why });
      continue;
    }
    // The hours of the user's trace this journey covers: from where it left the stop it began at to where it reached the
    // stop it ended at when the trace bears it out (the arrival airport's own stop and the ride after it are not its);
    // else the booked hours with a little slack either side.
    const trace = basis === "booking+trace";
    booked.push({ ...c, basis, before, after: trace ? after : null, gap,
      claim: trace ? [before.end_ts_ms, after.start_ts_ms] : [c.dep - CLAIM_LEAD_MS, c.arr + CLAIM_TRAIL_MS] });
  }

  const journeys = [];
  for (const c of booked) {
    const zFrom = airportZones()[String(c.from || "").toUpperCase()] || (c.before && c.before.tz) || null;
    const zTo = airportZones()[String(c.to || "").toUpperCase()] || (c.after && c.after.tz) || null;
    const d = endClock(c.dep_iso, c.dep, zFrom, dayTz), a = endClock(c.arr_iso, c.arr, zTo, dayTz);
    const fromLabel = c.from || c.from_city || null, toLabel = c.to || c.to_city || null;
    const left = c.before && c.before.end_ts_ms >= c.dep - 60 * MIN && c.before.end_ts_ms <= c.dep + 6 * 3600_000 ? c.before.end_ts_ms : null;
    const landed = c.after && c.after.start_ts_ms >= c.arr - 60 * MIN && c.after.start_ts_ms <= c.arr + 6 * 3600_000 ? c.after.start_ts_ms : null;
    const j = {
      kind: c.kind, source: c.source, mode: c.kind, title: c.title, carrier: c.carrier, number: c.number, confirmation: c.confirmation,
      from: fromLabel, to: toLabel, route: fromLabel && toLabel ? `${fromLabel} to ${toLabel}` : null,
      start_ms: c.dep, end_ms: c.arr, duration_min: Math.round((c.arr - c.dep) / MIN),
      depart_hm: d.hm, depart_day: d.day, depart_tz: d.tz, depart_tz_abbr: d.tz_abbr,
      arrive_hm: a.hm, arrive_day: a.day, arrive_tz: a.tz, arrive_tz_abbr: a.tz_abbr,
      distance_km: c.gap != null ? Math.round(c.gap / 100) / 10 : null,
      distance_basis: c.gap != null ? "stops_straight_line" : null,
      evidence: c.basis, from_stop: c.before ? c.before.id : null, to_stop: c.after ? c.after.id : null,
      anchor_ms: c.before ? c.before.start_ts_ms : c.dep,
      // what the trace saw of it (the stop the user left at its end, the stop the user arrived at at its start): scheduled times are the booking's
      actual: left || landed ? { left_ms: left, arrived_ms: landed } : null,
      booking: { ref: c.ref, event_id: c.calendar_event_id },
      _inside: [], _legs: [],
    };
    // dwells the phone logged on the ground between the stop it left and the stop it reached (taxiing, the gate)
    // that the user did not name belong to the journey
    if (c.basis === "booking+trace") {
      for (let k = stops.indexOf(c.before) + 1; k < stops.indexOf(c.after); k++) {
        const sk = stops[k], margin = Math.min(60 * MIN, 0.25 * (c.arr - c.dep));
        const midFlight = sk.start_ts_ms >= c.dep + margin && sk.end_ts_ms <= c.arr - margin && stopMin(sk) >= 20;   // a real stop, not the gate
        if (!USER_GIVEN.has(sk.place && sk.place.source) && !midFlight) j._inside.push(sk.id);
      }
    }
    for (let m = 0; m + 1 < stops.length; m++) {
      const lf = stops[m].end_ts_ms, lt = stops[m + 1].start_ts_ms;
      if (lt > lf && overlapMs(lf, lt, c.claim[0], c.claim[1]) >= 0.5 * (lt - lf)) j._legs.push(`${stops[m].id}|${stops[m + 1].id}`);
    }
    journeys.push(j);
  }

  // ---- ground journeys from the trace ----
  const claimed = booked.map(c => c.claim);
  const real = stops.filter(s => !passThrough(s));
  for (let k = 0; k + 1 < real.length; k++) {
    const a = real[k], b = real[k + 1];
    const from = a.end_ts_ms, to = b.start_ts_ms;
    const durMin = (to - from) / MIN;
    if (!(durMin > DRIVE_MIN_MIN)) continue;
    if (a.aboard || b.aboard) continue;
    if (claimed.some(([c0, c1]) => overlapMs(from, to, c0, c1) >= 0.5 * (to - from))) continue;
    // every leg across the gap (a halt in traffic sits inside it): a position jump in any of them is a ship
    const ia = stops.indexOf(a), ib = stops.indexOf(b);
    const keys = [], across = [];
    for (let m = ia; m < ib; m++) { keys.push(`${stops[m].id}|${stops[m + 1].id}`); across.push(legs.find(l => l.from === stops[m].id && l.to === stops[m + 1].id)); }
    if (across.some(l => l && l.position_jump)) continue;
    const m = apartM(a, b);
    if (m == null || m < DRIVE_MIN_KM * 1000) continue;                       // not a different place
    const na = stopName(a), nb = stopName(b);
    if (na && nb && na === nb && m < 5 * SAME_PLACE_M) continue;              // the same place by name
    // the drive ends where the vehicle did (parkedBeforeNextStop): the journey's own end and length, the gap's stay as they were
    const park = parkedBeforeNextStop(stops, ia, ib, from, b, i.spine);
    const end = park ? park.start_ts_ms : to;
    const endMin = (end - from) / MIN;
    const trace = traceOver(i.spine, from, end);
    const km = Math.max(m, trace.m) / 1000;
    const kmh = km / (endMin / 60);
    if (kmh < DRIVE_MIN_KMH) continue;                                         // a walk or a wait
    // Faster than any ground vehicle: a flight when the ends are FLIGHT_MIN_KM apart at FLIGHT_KMH (the renderer's
    // own test, legFlew), with no booking behind it (a past booking leaves flights.json); else the older line stands.
    const flown = m >= FLIGHT_MIN_KM * 1000 && kmh >= FLIGHT_KMH;
    if (kmh > GROUND_MAX_KMH && !flown) continue;
    const driving = !flown && trace.legs.some(l => l.mode === "driving" && !l.mode_uncertain);
    const walked = !flown && trace.legs.length > 0 && trace.legs.every(l => l.mode === "walking" && l.geometry === "map_matched"
      && (l.routed_m || 0) >= 0.6 * (l.straight_m || 1) && !(l.hole_m > 0.3 * (l.straight_m || 1)));
    if (walked) continue;
    // A mode the pace alone names, over a long stretch, is not claimed: a train with no booking reads the same as a
    // slow drive, so past LONG_UNMEASURED_MIN minutes with no spine word the line says "Journey".
    const measured = driving || endMin <= LONG_UNMEASURED_MIN;
    const kind = flown ? "flight" : (!measured ? "journey" : (driving || kmh >= DRIVE_CERTAIN_KMH ? "drive" : "ride"));
    const ca = endClock(null, from, a.tz || null, dayTz), cb = endClock(null, end, b.tz || null, dayTz);
    journeys.push({
      kind, source: "trace", mode: kind, title: { drive: "Drive", ride: "Ride", flight: "Flight", journey: "Journey" }[kind], carrier: null, number: null, confirmation: null,
      from: na, to: nb, route: na && nb ? `${na} to ${nb}` : (na ? `from ${na}` : (nb ? `to ${nb}` : null)),
      start_ms: from, end_ms: end, duration_min: Math.round(endMin), ...(park ? { parked_at: park.id } : {}),
      depart_hm: ca.hm, depart_day: ca.day, depart_tz: ca.tz, depart_tz_abbr: ca.tz_abbr,
      arrive_hm: cb.hm, arrive_day: cb.day, arrive_tz: cb.tz, arrive_tz_abbr: cb.tz_abbr,
      distance_km: Math.round((flown ? m : (trace.m > 0 ? trace.m : m)) / 100) / 10,
      // a street match (or the spine's own metres) is a measurement; with neither, or a short match, a floor at the
      // straight line. A flight's straight line IS its distance.
      distance_floor: flown ? false : (trace.legs.length ? trace.floor : true),
      distance_basis: flown || !trace.legs.length ? "stops_straight_line" : "spine",
      evidence: "trace", from_stop: a.id, to_stop: b.id, anchor_ms: a.start_ts_ms, actual: null, booking: null,
      pace_kmh: Math.round(kmh * 10) / 10, mode_basis: driving ? "spine" : (kmh >= DRIVE_CERTAIN_KMH ? "pace" : "uncertain"),
      _inside: [], _legs: keys,
    });
  }

  // ---- ids, the calendar's events, and what each replaces ----
  journeys.sort((x, y) => x.start_ms - y.start_ms || x.end_ms - y.end_ms);
  const busy = (i.calendar || []).filter(e => e && e.summary && finite(Date.parse(e.start)) && finite(Date.parse(e.end)));
  const used = new Set();
  journeys.forEach((j, n) => {
    j.id = `j-${i.date}-${n + 1}`;
    j.calendar_events = [];
    for (const e of busy) {
      const key = `${e.summary}|${e.start}`;
      if (used.has(key)) continue;
      const es = Date.parse(e.start), ee = Date.parse(e.end);
      const inside = overlapMs(es, ee, j.start_ms, j.end_ms) / Math.max(1, ee - es) >= 0.5;
      const own = j.source === "booking" && ((j.booking.event_id && e.id === j.booking.event_id)
        || (Math.abs(es - j.start_ms) <= 10 * MIN && Math.abs(ee - j.end_ms) <= 10 * MIN));
      // the airport steps of a booked journey that come just before it (check-in, security)
      const step = j.source === "booking" && !inside && !own && ee <= j.start_ms + 5 * MIN && ee >= j.start_ms - 90 * MIN;
      if (!inside && !own && !step) continue;
      used.add(key);
      j.calendar_events.push({ summary: e.summary, start: e.start, end: e.end, location: e.location || null,
        ...(e.id ? { id: e.id } : {}), ...(own ? { own: true } : {}), ...(step ? { step: "before" } : {}) });
    }
    for (const sid of j._inside) out.in_journey[sid] = j.id;
    for (const k of j._legs) if (!out.leg_journey[k]) out.leg_journey[k] = j.id;
    delete j._inside; delete j._legs;
  });
  out.journeys = journeys;
  return out;
}

/** "Dec 23" of a YYYY-MM-DD. */
function shortDate(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ""));   // lang-regex-ok: a date stamp
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}` : String(day || "");
}

module.exports = { buildJourneys, shortDate, _internal: { traceOver, passThrough, isoWall, clockIn, endClock, airportZones,
  DRIVE_MIN_MIN, DRIVE_MIN_KM, DRIVE_MIN_KMH, DRIVE_CERTAIN_KMH, GROUND_MAX_KMH } };
