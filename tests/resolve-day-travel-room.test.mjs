// resolve-day-travel-room.test.mjs — two places are never the same minute.
//
// The incident: an evening cluster at home was cut on its rests into a home
// stop and a restaurant stop that began at a set time. A rest-cut stop ends
// on the first fix elsewhere, and that fix stood at the restaurant's table, so
// the summary had the user leave home and sit down to dinner some distance away
// in the same minute. Home's last fix was well before. leaveRoomToTravel gives
// the walk back out of home's silent tail, and only out of a silent tail.
//
// Run: node --test tests/resolve-day-travel-room.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { at as fakeAt } from "./fixtures/fake-geo.mjs";
// Synthetic places (tests/fixtures/fake-geo.mjs): `e` metres east and `n` north
// of an obviously fake origin, keeping the distances between the points.
const LL = (e, n, suf = "") => { const p = fakeAt(e, n); return { [`lat${suf}`]: p.lat, [`lon${suf}`]: p.lon }; };
const LLR = (e, n) => { const p = fakeAt(e, n); return { latitude: p.lat, longitude: p.lon }; };
const LLG = (e, n) => { const p = fakeAt(e, n); return { lat: p.lat, lng: p.lon }; };

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { leaveRoomToTravel } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const U = (hms) => Date.parse(`2023-10-24T${hms}Z`);   // UTC+3
const FLAT = { ...LL(0.0, 0.0) };
const BISTRO_AT = { ...LL(187.90, -0.09) };
const p = (hms, at, acc = 15) => ({ ts: U(hms), lat: at.lat, lon: at.lon, acc });

// The evening's fixes, from location_history.
const PINGS = [
  p("16:06:36", { ...LL(11.02, -6.38) }, 27),
  p("16:06:54", { ...LL(34.71, 19.49) }, 14),
  p("16:09:36", FLAT, 15),
  p("17:00:13", BISTRO_AT, 12),
  p("18:50:47", BISTRO_AT, 5),
  p("19:03:38", { ...LL(104.45, -39.57) }, 23),
];

const stop = (id, name, at, from, to) => ({
  id, start: from, end: to, start_ts_ms: U(from), end_ts_ms: U(to),
  duration_min: Math.round((U(to) - U(from)) / 60000), lat: at.lat, lon: at.lon,
  place: { name, source: "confirmed_stop" },
});

test("a silent tail gives back the walk to the next place", () => {
  const flat = stop("s-4-r1", "The Harbor Flat", FLAT, "16:06:36", "17:00:13");
  const bistro = stop("s-7", "Bistro Example", BISTRO_AT, "17:00:13", "19:03:38");
  const out = leaveRoomToTravel([flat, bistro], PINGS);
  assert.equal(out.length, 1);
  const walkMin = (bistro.start_ts_ms - flat.end_ts_ms) / 60000;
  assert.ok(walkMin >= 2 && walkMin <= 3, `about two minutes on foot for 175 m, got ${walkMin}`);
  assert.equal(bistro.start_ts_ms, U("17:00:13"), "the next place keeps its own first fix");
  assert.ok(flat.end_ts_ms > U("16:09:36"), "never before the last fix at the flat");
  assert.equal(flat.duration_min, Math.round((flat.end_ts_ms - flat.start_ts_ms) / 60000));
});

test("a fix at the place keeps the stay; nothing is trimmed past evidence", () => {
  const flat = stop("s-4-r1", "The Harbor Flat", FLAT, "16:06:36", "17:00:13");
  const bistro = stop("s-7", "Bistro Example", BISTRO_AT, "17:00:13", "19:03:38");
  const out = leaveRoomToTravel([flat, bistro], [...PINGS, p("16:59:40", FLAT, 8)]);
  assert.equal(out.length, 0);
  assert.equal(flat.end_ts_ms, U("17:00:13"));
});

test("one place, room already, a walk block, or a ride's distance: left alone", () => {
  // the same place twice
  const a = stop("a", "The Harbor Flat", FLAT, "15:54:00", "16:54:00");
  const b = stop("b", "The Harbor Flat", { ...LL(8.55, -8.72) }, "16:54:00", "17:54:00");
  assert.equal(leaveRoomToTravel([a, b], PINGS).length, 0);
  // already five minutes apart
  const c = stop("c", "The Harbor Flat", FLAT, "16:06:36", "16:55:00");
  const d = stop("d", "Bistro Example", BISTRO_AT, "17:00:13", "19:03:38");
  assert.equal(leaveRoomToTravel([c, d], PINGS).length, 0);
  // a walk block is movement, not a place
  const e = stop("e", "The Harbor Flat", FLAT, "16:06:36", "17:00:13");
  const w = { ...stop("w", "Walk around Portside", BISTRO_AT, "17:00:13", "17:24:00"), excursion: { routed_m: 900 } };
  assert.equal(leaveRoomToTravel([e, w], PINGS).length, 0);
  // 8.6 km apart with 28 minutes between: a drive fits, nothing to give back
  const quinn = stop("quinn", "Visiting Quinn", { ...LL(3244.10, 8594.20) }, "13:13:00", "14:56:00");
  const home = stop("home", "The Harbor Flat", FLAT, "15:24:00", "15:39:00");
  assert.equal(leaveRoomToTravel([quinn, home], []).length, 0);
});

// A drive to an airport (a fix every five minutes across the gap) was cut back
// once the airport was a stop, because the straight-line distance "needs" 30
// minutes. The fixes across the gap ARE the travel, so nothing is given back;
// a silent gap still is.
test("a gap with a fix every five minutes is travel he was seen doing", () => {
  const T = (hms) => Date.parse(`2023-11-01T${hms}Z`);
  const flat = { ...LL(6.99, -3.81) };
  const airport = { ...LL(11228.84, 4335.05) };
  const mk = (id, name, at, from, to) => ({
    id, start: from, end: to, start_ts_ms: T(from), end_ts_ms: T(to),
    duration_min: Math.round((T(to) - T(from)) / 60000), lat: at.lat, lon: at.lon,
    place: { name, source: "confirmed_stop" },
  });
  const drive = [
    { ts: T("03:34:47"), ...LL(289.72, 8.38), acc: 30 },
    { ts: T("03:39:58"), ...LL(1708.23, 995.43), acc: 5 },
    { ts: T("03:44:59"), ...LL(2991.63, 234.87), acc: 5 },
    { ts: T("03:49:59"), ...LL(7328.44, 3932.78), acc: 5 },
    { ts: T("03:54:59"), ...LL(13378.94, 5514.33), acc: 5 },
  ];
  const f = mk("s-1", "The Harbor Flat", flat, "03:08:13", "03:34:47");
  const a = mk("s-a1", "Example Airport", airport, "03:54:59", "04:10:34");
  assert.equal(leaveRoomToTravel([f, a], drive).length, 0);
  assert.equal(f.end_ts_ms, T("03:34:47"), "the flat keeps the fix that proved he had left");

  // the same two stops with the middle of the drive unrecorded: a silent gap, so it still gives back
  const f2 = mk("s-1", "The Harbor Flat", flat, "03:08:13", "03:34:47");
  const a2 = mk("s-a1", "Example Airport", airport, "03:54:59", "04:10:34");
  const holes = [drive[0], drive[4]];
  assert.equal(leaveRoomToTravel([f2, a2], holes).length, 1);
  assert.ok(f2.end_ts_ms < T("03:34:47"));
});

// A stop's START never runs back into the trip from the previous place
// (extendThroughSilence). Lunch a few km from the overnight place, last fix at the restaurant,
// nothing usable until the arrival back: lunch's end ran on and
// the place's start back to "last fix at lunch + the ride", the same minute, so
// the summary had lunch end and the afternoon at home begin in the same minute, the
// ride gone. leaveRoomToTravel could not give it back: lunch's end then sat seconds
// after its own last fix plus the ride. The start's lower bound is now the previous
// end plus the trip's minutes (travelRoomMs, the formula leaveRoomToTravel uses).
const { extendThroughSilence } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;
const LLP = (e, n) => { const q = fakeAt(e, n); return { lat: q.lat, lon: q.lon }; };
const UM = (hms) => Date.parse(`2023-03-14T${hms}Z`);
const LUNCH = LLP(0, 0);
const FLAT_M = LLP(3340.30, 729.82);            // ~3.3 km away
const pm = (hms, at, acc = 15, activity = "unknown") => ({ ts: UM(hms), lat: at.lat, lon: at.lon, acc, activity });

const PINGS_M = [
  pm("12:22:30", LUNCH), pm("12:39:00", LUNCH), pm("12:54:57", LUNCH, 13),
  pm("13:04:47", LLP(469.60, -481.44), 84),       // too loose to place him
  pm("13:14:39", FLAT_M, 10),               // the flat's arrival
  pm("13:16:34", LLP(3275.91, 661.48), 20, "walking"),
  pm("14:24:00", FLAT_M), pm("17:04:00", FLAT_M),
];

const stopm = (id, name, at, from, to) => ({
  id, start: from, end: to, start_ts_ms: UM(from), end_ts_ms: UM(to),
  duration_min: Math.round((UM(to) - UM(from)) / 60000), lat: at.lat, lon: at.lon,
  place: { name, source: "user_confirmed" },
});

function run(env) {
  const old = process.env.JORI_SILENCE_TRAVEL_ROOM;
  if (env == null) delete process.env.JORI_SILENCE_TRAVEL_ROOM; else process.env.JORI_SILENCE_TRAVEL_ROOM = env;
  try {
    const lunch = stopm("s-3", "The Restaurant", LUNCH, "12:22:00", "13:03:00");
    const flat = stopm("s-4", "Home", FLAT_M, "13:14:39", "17:07:00");
    extendThroughSilence([lunch, flat], PINGS_M);
    leaveRoomToTravel([lunch, flat], PINGS_M);
    return { lunch, flat };
  } finally {
    if (old == null) delete process.env.JORI_SILENCE_TRAVEL_ROOM; else process.env.JORI_SILENCE_TRAVEL_ROOM = old;
  }
}

test("the ride home keeps its minutes between lunch and the flat", () => {
  const { lunch, flat } = run(null);
  const gapMin = (flat.start_ts_ms - lunch.end_ts_ms) / 60000;
  assert.ok(gapMin >= 9, `about ten minutes for a 3.3 km ride, got ${gapMin.toFixed(1)}`);
  assert.ok(flat.start_ts_ms >= UM("13:13:39"), "the flat starts no earlier than its own row");
  assert.ok(lunch.end_ts_ms >= UM("12:54:57"), "lunch runs at least to its last fix");
  assert.equal(flat.duration_min, Math.round((flat.end_ts_ms - flat.start_ts_ms) / 60000));
});

test("JORI_SILENCE_TRAVEL_ROOM=0 restores the old bound (the two touch)", () => {
  const { lunch, flat } = run("0");
  assert.ok(flat.start_ts_ms - lunch.end_ts_ms < 60_000, "the old pass let the flat start where lunch ended");
});

test("within one place there is no trip, so a start still runs back to the previous end", () => {
  const A = LLP(0, 0);
  const pings = [pm("08:54:00", A), pm("09:34:00", A), pm("10:34:00", LLP(16.65, -32.24))];
  const first = stopm("s-1", "Home", A, "08:54:00", "09:35:00");
  const second = stopm("s-2", "Home", LLP(16.65, -32.24), "10:35:00", "12:00:00");
  extendThroughSilence([first, second], pings);
  assert.ok(second.start_ts_ms - first.end_ts_ms <= 60_000, "the quiet hour is stillness at the same place, no trip left between");
});

test("a start still runs back through silence after a far place when the gap holds the trip", () => {
  const far = LLP(0, 0), home = LLP(3340.30, 729.82);
  const pings = [pm("08:54:00", far), pm("09:24:00", far), pm("10:54:00", home), pm("12:00:00", home)];
  const a = stopm("s-1", "Somewhere", far, "08:54:00", "09:25:00");
  const b = stopm("s-2", "Home", home, "11:14:00", "12:54:00");
  extendThroughSilence([a, b], pings);
  assert.ok(b.start_ts_ms <= UM("10:54:00"), "the fix at home at 10:54 is direct evidence");
  assert.ok(b.start_ts_ms - a.end_ts_ms >= 9 * 60_000, "and the trip keeps its minutes");
});

// A visit row's departure can run minutes past the last fix at the place. Home's last
// fix comes some minutes before its row's departure, and seconds later a walking fix
// a couple hundred metres down the street: the fixes across the gap saw the walk, but not the departure,
// so they are not travel seen from its start. Home gives back its walk to the market
// (at walking pace) out of its silent tail, never past its last fix.
const UW = (hms) => Date.parse(`2023-03-18T${hms}Z`);
const HOME_W = LLP(0, 0), MARKET_W = LLP(-788.12, -859.62);
const pw = (hms, at, acc = 15, activity = "walking") => ({ ts: UW(hms), lat: at.lat, lon: at.lon, acc, activity });
const WALK_PINGS = [
  pw("09:42:12", LLP(3.98, -4.83), 17),
  pw("09:45:58", LLP(-2.86, -3.15), 10, "unknown"),
  pw("09:51:19", LLP(-107.39, -149.03), 16),
  pw("09:51:57", LLP(-137.54, -163.61), 8),
  pw("09:56:17", LLP(-327.89, -349.20), 14),
  pw("10:01:42", LLP(-661.31, -797.23), 21),
];
const stopw = (id, name, at, from, to) => ({
  id, start: from, end: to, start_ts_ms: UW(from), end_ts_ms: UW(to),
  duration_min: Math.round((UW(to) - UW(from)) / 60000), lat: at.lat, lon: at.lon,
  place: { name, source: "named_location" },
});

function walkOut(env) {
  const old = process.env.JORI_TRAVEL_SEEN_DEPARTURE;
  if (env == null) delete process.env.JORI_TRAVEL_SEEN_DEPARTURE; else process.env.JORI_TRAVEL_SEEN_DEPARTURE = env;
  try {
    const home = stopw("s-3", "Home", HOME_W, "09:42:12", "09:51:07");
    const market = stopw("s-4", "The Market", MARKET_W, "10:00:47", "11:07:54");
    const out = leaveRoomToTravel([home, market], WALK_PINGS);
    return { home, market, out };
  } finally {
    if (old == null) delete process.env.JORI_TRAVEL_SEEN_DEPARTURE; else process.env.JORI_TRAVEL_SEEN_DEPARTURE = old;
  }
}

test("a walking fix too far from the place to reach since its end means the departure was not seen", () => {
  const { home, market, out } = walkOut(null);
  assert.equal(out.length, 1);
  const walkMin = (market.start_ts_ms - home.end_ts_ms) / 60000;
  assert.ok(walkMin >= 13 && walkMin <= 14.5, `about 14 minutes on foot for 1.15 km, got ${walkMin.toFixed(1)}`);
  assert.ok(home.end_ts_ms > UW("09:45:58"), "never before the last fix at home");
  assert.equal(market.start_ts_ms, UW("10:00:47"), "the next place keeps its own start");
  assert.equal(home.duration_min, Math.round((home.end_ts_ms - home.start_ts_ms) / 60000));
});

test("a fix at the place after that time still keeps the stay", () => {
  const home = stopw("s-3", "Home", HOME_W, "09:42:12", "09:51:07");
  const market = stopw("s-4", "The Market", MARKET_W, "10:00:47", "11:07:54");
  assert.equal(leaveRoomToTravel([home, market], [...WALK_PINGS, pw("09:50:40", LLP(2.14, -6.39), 9, "unknown")]).length, 0);
  assert.equal(home.end_ts_ms, UW("09:51:07"));
});

test("a first fix a walker could reach since the end is travel seen from its start", () => {
  // the same walk, the first fix away 90 seconds after home's end (169 m clear of its accuracy, under 7 km/h)
  const pings = WALK_PINGS.map(q => (q.ts === UW("09:51:19") ? { ...q, ts: UW("09:52:37") } : q))
    .filter(q => q.ts !== UW("09:51:57"));
  const home = stopw("s-3", "Home", HOME_W, "09:42:12", "09:51:07");
  const market = stopw("s-4", "The Market", MARKET_W, "10:00:47", "11:07:54");
  assert.equal(leaveRoomToTravel([home, market], pings).length, 0);
});

test("JORI_TRAVEL_SEEN_DEPARTURE=0 keeps the old test (the gap's fixes are the travel)", () => {
  const { home, out } = walkOut("0");
  assert.equal(out.length, 0);
  assert.equal(home.end_ts_ms, UW("09:51:07"));
});

// A trip the allowance cannot cover at a plausible speed is not trimmed. A ship at sea
// gives the phone no position, so the stop after the port sat far away with a minute between
// them; trimming the port stay by the 30-minute cap invented a leg ("30 min (N km) to next") and
// made everyone on it a late arrival. A trip the cap can hold at a driving speed is still trimmed.
test("a stop 108 km away with a minute between is not trimmed for travel", () => {
  const port = stop("s-1", "The Pier", FLAT, "13:54:00", "14:54:00");
  const sea = stop("s-2", "The Ferry, at sea", { ...LL(-13633.51, -111066.60) }, "14:55:00", "19:54:00");
  const out = leaveRoomToTravel([port, sea], [p("14:24:00", FLAT)]);
  assert.equal(out.length, 0);
  assert.equal(port.end_ts_ms, U("14:54:00"), "the port stay keeps its end");
});

test("a stop 30 km away with a minute between is still trimmed: a drive the cap can hold", () => {
  const home = stop("s-1", "The Harbor Flat", FLAT, "13:54:00", "14:54:00");
  const far = stop("s-2", "The Far Shop", { ...LL(-3678.25, -30518.14) }, "14:55:00", "15:54:00");
  const out = leaveRoomToTravel([home, far], [p("14:24:00", FLAT)]);
  assert.equal(out.length, 1);
  assert.ok(home.end_ts_ms < U("14:54:00"), "the stay gives back the room");
});
