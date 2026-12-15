// daily-summary-travel-line.test.mjs — the line between two stops gives the
// distance the trace covered, not the straight line between the stops' points.
//
// 2026-10-16, Old Port: the 4:43am drive to Ben Gurion to pick Noa up and back to
// the flat printed "56 min (233 m) to next." Both ends were the flat, so the
// straight line was 233 m; the spine's leg (driving, 34.6 km, not street-matched)
// was right there.
//
// Run: node --test tests/daily-summary-travel-line.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { _internal } = require("../lib/daily-summary-render.js");
const { travelHtml } = _internal;

const U = (hms) => Date.parse(`2026-10-16T${hms}Z`);
const flatNight = { id: "s-a", end: "04:43", end_ts_ms: U("01:43:10"), tz: "Asia/Jerusalem" };
const flatMorning = { id: "s-b", start: "05:39", start_ts_ms: U("02:39:30"), tz: "Asia/Jerusalem" };
const leg = { from: "s-a", to: "s-b", duration_min: 56, distance_km: 0.233, mode: null };
const spineLeg = (extra = {}) => ({ type: "leg", id: "l0", mode: "driving", mode_uncertain: false,
  start_ms: U("01:43:10"), end_ms: U("02:39:30"), routed_m: 0, straight_m: 34568, geometry: "straight_line", ...extra });
const day = (legs) => ({ date: "2026-10-16", tz: "Asia/Jerusalem", path: { spine: legs } });
const text = (html) => html.replace(/<[^>]+>/g, "");

test("an out-and-back drive reads the trace's distance, as a floor, with its mode", () => {
  const line = text(travelHtml(leg, flatNight, flatMorning, day([spineLeg()])));
  assert.match(line, /Drove 56 min \(at least 34\.6 km\) to next\./);
  assert.doesNotMatch(line, /233 m/);
});

test("a street-matched leg is a measurement, not a floor", () => {
  const line = text(travelHtml(leg, flatNight, flatMorning, day([spineLeg({ routed_m: 33100, geometry: "map_matched" })])));
  assert.match(line, /Drove 56 min \(33\.1 km\) to next\./);
});

test("an uncertain ride keeps the mode-neutral line", () => {
  const line = text(travelHtml(leg, flatNight, flatMorning, day([spineLeg({ mode: "riding", mode_uncertain: true })])));
  assert.match(line, /· 56 min \(at least 34\.6 km\) to next\./);
  assert.doesNotMatch(line, /Drove/);
});

test("with no spine leg the old straight-line figure stands", () => {
  const line = text(travelHtml(leg, flatNight, flatMorning, day([])));
  assert.match(line, /56 min \(233 m\) to next\./);
});

test("a street match far shorter than the leg's straight line is a floor at the straight line", () => {
  // 2026-10-17 rebuild: Nana's to August matched 623 m of a 4.9 km drive.
  const a = { id: "s-c", end: "17:48", end_ts_ms: U("14:48:36"), tz: "Asia/Jerusalem" };
  const b = { id: "s-d", start: "17:57", start_ts_ms: U("14:57:27"), tz: "Asia/Jerusalem" };
  const l2 = spineLeg({ id: "l2", start_ms: U("14:48:36"), end_ms: U("14:57:27"), routed_m: 623, straight_m: 4929, geometry: "map_matched" });
  const line = text(travelHtml({ from: "s-c", to: "s-d", duration_min: 9, distance_km: 4.776 }, a, b, day([l2])));
  assert.match(line, /Drove 9 min \(at least 4\.9 km\) to next\./);
  process.env.JORI_TRAVEL_PARTIAL_FLOOR = "0";
  try {
    assert.match(text(travelHtml({ from: "s-c", to: "s-d", duration_min: 9, distance_km: 4.776 }, a, b, day([l2]))), /\(623 m\)/);
  } finally { delete process.env.JORI_TRAVEL_PARTIAL_FLOOR; }
});

test("each half of a drive around a stop inside it keeps the drive's mode, at least the straight line", () => {
  // The Ben Gurion pickup 05:02-05:18 sits inside the 04:43-05:39 leg.
  const airport = { id: "s-a1", start: "05:02", start_ts_ms: U("02:02:16"), end: "05:18", end_ts_ms: U("02:18:48"), tz: "Asia/Jerusalem" };
  const out = text(travelHtml({ from: "s-a", to: "s-a1", duration_min: 19, distance_km: 12.508 }, flatNight, airport, day([spineLeg()])));
  assert.match(out, /Drove 19 min \(at least 12\.5 km\) to next\./);
  const back = text(travelHtml({ from: "s-a1", to: "s-b", duration_min: 21, distance_km: 12.477 }, airport, flatMorning, day([spineLeg()])));
  assert.match(back, /Drove 21 min \(at least 12\.5 km\) to next\./);
});

test("a gap does not claim a drive that runs through the stop before it", () => {
  // 2026-10-24: the 22:11-23:08 drive home ran through the drop-off at Nana's,
  // 22:29-22:34, a stop the spine never saw; Nana's to the flat printed all 24 km.
  const V = (hms) => Date.parse(`2026-10-23T${hms}Z`);
  const riki = { id: "s-4", start_ts_ms: V("16:27:00"), end: "21:59", end_ts_ms: V("18:59:00"), tz: "Asia/Jerusalem" };
  const nana = { id: "s-a2", start: "22:29", start_ts_ms: V("19:29:00"), end: "22:34", end_ts_ms: V("19:34:00"), tz: "Asia/Jerusalem" };
  const flat = { id: "s-5", start: "23:08", start_ts_ms: V("20:08:00"), end_ts_ms: V("21:00:00"), tz: "Asia/Jerusalem" };
  const home = spineLeg({ id: "l3", mode: "riding", mode_uncertain: true, start_ms: V("19:11:00"), end_ms: V("20:08:00"), routed_m: 0, straight_m: 23981 });
  const back = text(travelHtml({ from: "s-a2", to: "s-5", duration_min: 34, distance_km: 8.6 }, nana, flat, day([home])));
  assert.match(back, /34 min \(at least 8\.6 km\) to next\./);
  assert.doesNotMatch(back, /24\.0 km/);
  const there = text(travelHtml({ from: "s-4", to: "s-a2", duration_min: 30, distance_km: 10.5 }, riki, nana, day([home])));
  assert.match(there, /30 min \(10\.5 km\) to next\./);   // under half the leg: unchanged
  process.env.JORI_TRAVEL_THROUGH_STOP = "0";
  try {
    assert.match(text(travelHtml({ from: "s-a2", to: "s-5", duration_min: 34, distance_km: 8.6 }, nana, flat, day([home]))), /at least 24\.0 km/);
  } finally { delete process.env.JORI_TRAVEL_THROUGH_STOP; }
});

// ── the travel line spans the short dwells the email does not print ─────────
//
// travel_legs join each stop to the next one in the whole day; two printed stops
// with halts in traffic between them had no leg of their own, so a long drive
// between an afternoon at the flat and an evening stop printed no line at all.

{
const { buildSkeleton } = require("../lib/daily-summary-render.js");
const { legOverHidden } = _internal;
const TZ = "Europe/Paris";
const UH = (hms) => Date.parse(`2026-05-04T${hms}Z`);
const named = (id, start, end, s, e, name) => ({ id, start, end, start_ts_ms: UH(s), end_ts_ms: UH(e),
  duration_min: Math.round((UH(e) - UH(s)) / 60000), tz: TZ, companions: [], photos: [],
  place: { name, source: "user_confirmed", confidence: 1 } });
const halt = (id, start, end, s, e) => ({ id, start, end, start_ts_ms: UH(s), end_ts_ms: UH(e),
  duration_min: Math.round((UH(e) - UH(s)) / 60000), tz: TZ, companions: [], photos: [], pattern: "browse",
  place: { name: "Example Road", source: "spine_dwell", confidence: 0.85 } });

const STOPS = [
  named("s-1", "15:54", "18:00", "13:54:00", "16:00:00", "The Example Flat"),
  halt("s-2", "18:12", "18:24", "16:12:00", "16:24:00"),
  halt("s-3", "18:42", "19:06", "16:42:00", "17:06:00"),
  named("s-4", "20:41", "22:55", "18:41:00", "20:55:00", "Example Hall"),
];
const LEGS = [
  { from: "s-1", to: "s-2", duration_min: 12, distance_km: 1.4, mode: null },
  { from: "s-2", to: "s-3", duration_min: 18, distance_km: 6.1, mode: null },
  { from: "s-3", to: "s-4", duration_min: 95, distance_km: 47.8, mode: null },
];
// The trace drove the whole gap; nothing in it was a walk.
const drive = (id, s, e, m) => ({ type: "leg", id, mode: "driving", mode_uncertain: false,
  start_ms: UH(s), end_ms: UH(e), routed_m: m, straight_m: m * 0.8, geometry: "map_matched" });
const SPINE = [drive("l1", "16:00:00", "16:12:00", 1400), drive("l2", "16:24:00", "16:42:00", 6100),
  drive("l3", "17:06:00", "18:41:00", 47800)];
const hidDay = (legs) => ({ date: "2026-05-04", tz: TZ, tzs: [TZ], stops: STOPS, travel_legs: legs, path: { spine: SPINE } });
const flat = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("the leg over hidden stops runs from one printed stop's end to the next one's start", () => {
  const leg = legOverHidden(STOPS, LEGS, "s-1", "s-4");
  assert.equal(leg.duration_min, 161);
  assert.ok(Math.abs(leg.distance_km - 55.3) < 1e-9);
  assert.equal(leg.over_hidden, 2);
});

test("neighbours in the whole day, a missing link, or the wrong order give no leg", () => {
  assert.equal(legOverHidden(STOPS, LEGS, "s-1", "s-2"), undefined);
  assert.equal(legOverHidden(STOPS, LEGS.filter(l => l.from !== "s-2"), "s-1", "s-4"), undefined);
  assert.equal(legOverHidden(STOPS, LEGS, "s-4", "s-1"), undefined);
});

test("the email prints a travel line for the gap the hidden halts sit in", () => {
  const html = flat(buildSkeleton(hidDay(LEGS), {}));
  assert.doesNotMatch(html, /Example Road/, "the short halts are not printed as stops");
  assert.match(html, /6:00pm · Drove 2h 41m \(55\.3 km\) to next\./);
});

test("JORI_TRAVEL_OVER_HIDDEN=0 prints no line there", () => {
  process.env.JORI_TRAVEL_OVER_HIDDEN = "0";
  try {
    assert.doesNotMatch(flat(buildSkeleton(hidDay(LEGS), {})), /to next/);
  } finally {
    delete process.env.JORI_TRAVEL_OVER_HIDDEN;
  }
});
}

// The spine's pace words have no flight, so the hop between two airports arrived
// as `driving` at flight pace and the line read "Drove" with a floor distance.
const HOP_FROM = (t) => ({ id: "s-a", end: "16:48", end_ts_ms: t, tz: "Asia/Jerusalem" });
const HOP_TO = (t) => ({ id: "s-b", start: "19:30", start_ts_ms: t, tz: "Asia/Jerusalem" });

test("a leg flown between two airports says Flew, with the straight line as its distance", () => {
  const t0 = U("21:48:00"), t1 = t0 + 162 * 60000;
  const hop = { from: "s-a", to: "s-b", duration_min: 162, distance_km: 1888.6, mode: null };
  const line = text(travelHtml(hop, HOP_FROM(t0), HOP_TO(t1), day([spineLeg({ start_ms: t0, end_ms: t1, straight_m: 1888623 })])));
  assert.match(line, /Flew 2h 42m \(1888\.6 km\) to next\./);
  assert.doesNotMatch(line, /Drove|at least/);
});

test("a long slow drive stays a drive", () => {
  const t0 = U("06:00:00"), t1 = t0 + 10 * 3600000;
  const hop = { from: "s-a", to: "s-b", duration_min: 600, distance_km: 900, mode: null };
  const line = text(travelHtml(hop, HOP_FROM(t0), HOP_TO(t1), day([spineLeg({ start_ms: t0, end_ms: t1, straight_m: 900000 })])));
  assert.match(line, /Drove 10h \(at least 900\.0 km\) to next\./);
});

test("a short hop at a flight's pace is not a flight under 100 km", () => {
  const t0 = U("06:00:00"), t1 = t0 + 10 * 60000;
  const hop = { from: "s-a", to: "s-b", duration_min: 10, distance_km: 60, mode: null };
  const line = text(travelHtml(hop, HOP_FROM(t0), HOP_TO(t1), day([spineLeg({ start_ms: t0, end_ms: t1, straight_m: 60000 })])));
  assert.doesNotMatch(line, /Flew/);
});

test("JORI_TRAVEL_FLIGHT=0 restores the old wording", () => {
  process.env.JORI_TRAVEL_FLIGHT = "0";
  try {
    const t0 = U("21:48:00"), t1 = t0 + 162 * 60000;
    const hop = { from: "s-a", to: "s-b", duration_min: 162, distance_km: 1888.6, mode: null };
    const line = text(travelHtml(hop, HOP_FROM(t0), HOP_TO(t1), day([spineLeg({ start_ms: t0, end_ms: t1, straight_m: 1888623 })])));
    assert.match(line, /Drove 2h 42m \(at least 1888\.6 km\)/);
  } finally {
    delete process.env.JORI_TRAVEL_FLIGHT;
  }
});


// ---- a day aboard a ship (or any stay whose phone position jumps or drifts) --------------------
//
//  - a hop between two stops the user named that no ground vehicle makes in the minutes between
//    them, that the phone saw nothing of and no booked flight explains, is marked `position_jump`
//    and prints no travel line (it read "42 min (at least 162.1 km) to next." between a night at
//    sea and the arrival in port);
//  - a walk whose route distance neither the minutes nor the steps in them allow prints no distance;
//  - the walking-pace stat counts only the ground the phone saw, not what the router bridged
//    across a quiet stay.
{
const resolve = require("../lib/resolve-day.js");
const { matchedSeenKm, positionJumpLeg, flightBookedAcross } = resolve._internal;

const U = (hms) => Date.parse(`2026-12-01T${hms}Z`);
// 1 degree of latitude is 111.2 km
const at = (km) => ({ lat: 24.9 - km / 111.2, lon: -80.26 });
function stop(id, name, source, s, e, km) {
  return { id, start: s.slice(0, 5), end: e.slice(0, 5), start_ts_ms: U(s), end_ts_ms: U(e),
    place: { name, source }, ...at(km), tz: "America/Toronto" };
}

// the spine's bridged hole across the gap: no fix, no street-matched ground
const hole = (a, b, extra = {}) => ({ type: "leg", id: "l0", mode: "walking", start_ms: a.end_ts_ms, end_ms: b.start_ts_ms,
  routed_m: 0, straight_m: 162050, hole_m: 162050, geometry: "straight_line", fixes: 0, ...extra });

test("two stops the user named, 162 km apart across 42 minutes the phone saw nothing of, are marked a position jump", () => {
  const night = stop("s-1", "Aboard, at sea", "confirmed_stop", "05:00:00", "12:01:00", 0);
  const port = stop("s-2", "The harbor", "user_confirmed", "12:43:00", "13:05:00", 162);
  const path = { spine: [hole(night, port)] };
  const [leg] = resolve.buildTravelLegs([night, port], path);
  assert.equal(leg.duration_min, 42);
  assert.equal(leg.position_jump, true);
  // the leg's minutes and distance stay as the stops give them
  assert.ok(leg.distance_km > 160 && leg.distance_km < 165);
  // a hop the phone logged fixes on is a journey (a fast train), and so is a day with no spine to say otherwise
  const seen = { spine: [hole(night, port, { fixes: 12, routed_m: 150000 })] };
  assert.equal(resolve.buildTravelLegs([night, port], seen)[0].position_jump, undefined);
  assert.equal(resolve.buildTravelLegs([night, port])[0].position_jump, undefined);
  assert.equal(resolve.buildTravelLegs([night, port], { spine: [] })[0].position_jump, undefined);
});

test("a drive, a flight, a guessed name, a short hop and the switch each keep their line", () => {
  const mk = (src, kmApart, minutes) => {
    const a = stop("s-a", "A", src[0], "10:00:00", "11:00:00", 0);
    const bStart = new Date(U("11:00:00") + minutes * 60000).toISOString().slice(11, 19);
    const b = stop("s-b", "B", src[1], bStart, "23:00:00", kmApart);
    return { a, b, gapMs: b.start_ts_ms - a.end_ts_ms, apartM: kmApart * 1000, path: { spine: [hole(a, b)] } };
  };
  const jump = (x) => positionJumpLeg(x.a, x.b, x.gapMs, x.apartM, x.path);
  const named = ["confirmed_stop", "user_confirmed"];
  // a real drive: 60 km in 42 minutes is 86 km/h
  let x = mk(named, 60, 42); assert.equal(jump(x), false);
  // a flight: 800 km in 70 minutes is 685 km/h, past the flight pace
  x = mk(named, 800, 70); assert.equal(jump(x), false);
  // a name only the resolver guessed on one end
  x = mk(["confirmed_stop", "google_places"], 162, 42); assert.equal(jump(x), false);
  // under 5 km is noise, however short the gap
  x = mk(named, 3, 1); assert.equal(jump(x), false);
  // a flight booked across the gap keeps its line (a regional hop, ~230 km/h gate to gate, phone in airplane mode)
  x = mk(named, 162, 42);
  const booked = [{ type: "flight", depart: new Date(U("11:00:00") - 20 * 60000).toISOString(), arrive: new Date(U("11:00:00") + 60 * 60000).toISOString() }];
  assert.equal(positionJumpLeg(x.a, x.b, x.gapMs, x.apartM, x.path, booked), false);
  assert.equal(positionJumpLeg(x.a, x.b, x.gapMs, x.apartM, x.path, [{ type: "car_rental", depart: booked[0].depart, arrive: booked[0].arrive }]), true);
  assert.equal(flightBookedAcross(U("11:00:00"), U("11:42:00"), [{ type: "flight", depart: "2026-12-02T10:00:00Z", arrive: "2026-12-02T12:00:00Z" }]), false);
  // the jump itself, and the off switch
  x = mk(named, 162, 42); assert.equal(jump(x), true);
  process.env.JORI_TRAVEL_POSITION_JUMP = "0";
  try { assert.equal(jump(x), false); } finally { delete process.env.JORI_TRAVEL_POSITION_JUMP; }
});

// ---- the pace stat counts only what the phone saw -----------------------------------------------

test("matched ground the router bridged across a quiet stay is not the walking pace's numerator", () => {
  const dayPath = { stats: { matched_km: 6.1 }, spine: [
    { type: "leg", routed_m: 4978, hole_m: 4524 },     // four quiet hours bridged by the router
    { type: "leg", routed_m: 906, hole_m: 0 },
    { type: "leg", routed_m: 208, hole_m: 0 },
    { type: "leg", routed_m: 0, hole_m: 162000 },       // a hole with no matched ground at all
    { type: "dwell" },
  ] };
  assert.equal(matchedSeenKm(dayPath), 1.6);
  // a hole larger than its route cannot take the leg below nothing
  assert.equal(matchedSeenKm({ stats: { matched_km: 1 }, spine: [{ type: "leg", routed_m: 500, hole_m: 900 }] }), 0);
  // no spine: the stat keeps matched_km
  assert.equal(matchedSeenKm({ stats: { matched_km: 6.1 } }), 6.1);
  process.env.JORI_PACE_SEEN_ONLY = "0";
  try { assert.equal(matchedSeenKm(dayPath), 6.1); } finally { delete process.env.JORI_PACE_SEEN_ONLY; }
});
}

// ---- the email draws no line for a position jump, and no distance a walk's clock and steps contradict ----
{
const { movementHtml, printedWalkMeters } = _internal;
const text = (h) => h.replace(/<[^>]+>/g, "");
const U = (hms) => Date.parse(`2026-12-01T${hms}Z`);

test("a leg marked position_jump prints no travel line; an unmarked one keeps it", () => {
  const a = { id: "s-1", end: "12:01", end_ts_ms: U("17:01:00"), tz: "America/Toronto" };
  const b = { id: "s-2", start: "12:43", start_ts_ms: U("17:43:00"), tz: "America/Toronto" };
  const l = { from: "s-1", to: "s-2", duration_min: 42, distance_km: 162.1, mode: null };
  const d = { date: "2026-12-01", tz: "America/Toronto", path: { spine: [] } };
  assert.match(text(travelHtml(l, a, b, d)), /42 min .*to next\./);
  assert.equal(travelHtml({ ...l, position_jump: true }, a, b, d), "");
});

const W0 = U("15:57:11"), W1 = U("16:02:53");   // five and a half minutes
const walker = (id, e) => ({ id, start_ts_ms: e, end_ts_ms: e, start: "00:00", end: "00:00", tz: "America/Toronto", place: { name: id, source: "user_confirmed" } });
const from = { ...walker("s-from", W0), end_ts_ms: W0, start_ts_ms: W0 - 20 * 60000 };
const to = { ...walker("s-to", W1), start_ts_ms: W1, end_ts_ms: W1 + 20 * 60000 };
const leg = { type: "leg", id: "l0", mode: "walking", start_ms: W0, end_ms: W1, routed_m: 906, straight_m: 605, walked_m: 906,
  geometry: "map_matched", holes: [], hole_m: 0, fixes: 6, streets: ["First Street"], steps: 432 };
const stepsOf = (perMin) => ({ total: 5000, covered: { from_ms: W0 - 3600000, to_ms: W1 + 3600000 },
  per_min: { from_ms: Math.floor(W0 / 60000) * 60000, counts: perMin } });
const day = (steps) => ({ date: "2026-12-01", tz: "America/Toronto", stops: [from, to], steps, path: { spine: [leg], stats: {} } });

test("0.6 miles in five minutes beside 432 steps prints no distance, and the header does not count it", () => {
  const d = day(stepsOf([86, 86, 86, 86, 86, 86]));
  const line = text(movementHtml(d, from, to));
  assert.doesNotMatch(line, /miles/);
  assert.match(line, /between stops/);
  assert.match(line, /steps/);
  assert.equal(printedWalkMeters(d, [from, to]), 0);
});

test("a short walk between two stops at one place names no streets and no distance; a longer one keeps its line", () => {
  const near = (e) => ({ ...e, lat: 10.1, lon: 20.2 });
  const A = near(from), B = { ...near(to), lat: 10.1004 };          // 44 m apart
  const stroll = { ...leg, routed_m: 200, straight_m: 150, walked_m: 200, steps: 567 };
  const d = (l, b = B) => ({ ...day(null), stops: [A, b], path: { spine: [l], stats: {} } });
  const line = text(movementHtml(d(stroll), A, B));
  assert.match(line, /between stops, 567 steps/);
  assert.doesNotMatch(line, /miles|along/);
  assert.equal(printedWalkMeters(d(stroll), [A, B]), 0);
  // a route over 250 m, or stops 60 m or more apart, is a walk with a line
  assert.match(text(movementHtml(d({ ...stroll, routed_m: 300, walked_m: 300 }), A, B)), /Walked 0\.2 miles along First Street/);
  const far = { ...B, lat: 10.1011 };                               // 120 m apart
  assert.match(text(movementHtml(d(stroll, far), A, far)), /Walked 0\.1 miles along First Street/);
  process.env.JORI_WALK_SAME_PLACE = "0";
  try { assert.match(text(movementHtml(d(stroll), A, B)), /Walked 0\.1 miles along First Street/); }
  finally { delete process.env.JORI_WALK_SAME_PLACE; }
});

test("the same route over steps that can cover it keeps its distance", () => {
  const d = day(stepsOf([190, 190, 190, 190, 190, 190]));   // ~1,100 steps over the same minutes
  const line = text(movementHtml(d, from, to));
  assert.match(line, /Walked 0\.6 miles/);
  assert.ok(printedWalkMeters(d, [from, to]) > 800);
});

test("with no step readings the route's distance stands, and the switch restores it", () => {
  assert.match(text(movementHtml(day(null), from, to)), /Walked 0\.6 miles/);
  process.env.JORI_WALK_STEPS_CEILING = "0";
  try { assert.match(text(movementHtml(day(stepsOf([86, 86, 86, 86, 86, 86])), from, to)), /Walked 0\.6 miles/); }
  finally { delete process.env.JORI_WALK_STEPS_CEILING; }
});

// The phone left behind while the user walked: a gap with no leg and no route has only the steps to say
// how far, so the line says what they measured (times the day's stride, "about") and the header counts it.
const strideLeg = { type: "leg", id: "l-away", mode: "walking", start_ms: W0 - 5 * 3600000, end_ms: W0 - 4 * 3600000, routed_m: 800, straight_m: 700, walked_m: 770,
  geometry: "map_matched", holes: [], hole_m: 0, fixes: 40, streets: ["Elsewhere Street"], steps: 1100 };
const gapDay = (perMin, spine = [strideLeg]) => ({ date: "2026-12-01", tz: "America/Toronto", stops: [from, to], steps: stepsOf(perMin), path: { spine, stats: {} } });

test("a gap no leg or route covers, with a walk's steps in it, says what the steps measured, and the header counts it", () => {
  const d = gapDay([120, 120, 120, 120, 120, 120, 120]);     // 684 steps in the gap's 5.7 minutes
  const line = text(movementHtml(d, from, to));
  assert.match(line, /Walked about 0\.3 miles, about 6 min, 684 steps\./);
  assert.doesNotMatch(line, /between stops/);
  const info = {};
  const m = printedWalkMeters(d, [from, to], info);
  assert.ok(m > 450 && m < 520, `header metres ${m}`);
  assert.equal(Math.round(info.estimated_m), Math.round(m), "the total is partly an estimate, so the header says about");
});

test("a gap with few steps, or a day with no stride to measure them by, keeps the plain line", () => {
  assert.match(text(movementHtml(gapDay([4, 4, 4, 4, 4, 4, 4]), from, to)), /6 min between stops\./);   // under a walk's pace
  assert.match(text(movementHtml(gapDay([120, 120, 120, 120, 120, 120, 120], []), from, to)), /6 min between stops\./);   // no stride
  assert.equal(printedWalkMeters(gapDay([4, 4, 4, 4, 4, 4, 4]), [from, to]), 0);
});

test("JORI_WALK_GAP_STEPS=0 restores the plain line", () => {
  process.env.JORI_WALK_GAP_STEPS = "0";
  try {
    assert.match(text(movementHtml(gapDay([120, 120, 120, 120, 120, 120, 120]), from, to)), /6 min between stops\./);
    assert.equal(printedWalkMeters(gapDay([120, 120, 120, 120, 120, 120, 120]), [from, to]), 0);
  } finally { delete process.env.JORI_WALK_GAP_STEPS; }
});

}

// the drive into a stop held at wake is as long as the drive, not as long as the night: a late drive home
// ends at the house at 00:41, the user sleeps there, and the house stop is drawn from the wake
// (holdStartsAtWake); buildTravelLegs measured the leg to that held start ("Drove 7h 43m").
{
const resolve = require("../lib/resolve-day.js");
const { buildTravelLegs } = resolve;
const { holdStartsAtWake } = resolve._internal;

const U = (hms) => Date.parse(`2026-12-01T${hms}Z`);
const hm = (ms) => new Date(ms).toISOString().slice(11, 16);
// a venue name the resolver guessed (a stop the user answered for is never held: sleepExempt)
const SOURCE = "osm_overpass";

function airport() {
  return { id: "s-a", start: "00:00", end: "00:14", start_ts_ms: U("00:00:00"), end_ts_ms: U("00:14:00"),
    place: { name: "The airport", source: SOURCE }, lat: 26.07, lon: -80.14 };
}
function house() {
  return { id: "s-b", start: "00:41", end: "10:01", start_ts_ms: U("00:41:00"), end_ts_ms: U("10:01:00"),
    place: { name: "The house", source: SOURCE }, lat: 25.88, lon: -80.18 };
}
// the night: asleep 02:35 to 07:56, the house the user slept at is still where they woke
const asleep = { from_ms: U("02:35:00"), to_ms: U("07:56:00") };

test("the drive home that ends before the night is the leg, not the hours to the morning", () => {
  const a = airport();
  const b = house();
  const held = holdStartsAtWake([a, b], [], asleep);
  assert.equal(held.length, 1);
  assert.equal(b.start_held_at_wake, true);
  assert.equal(b.start_before_wake_hold_ms, U("00:41:00"));
  const [leg] = buildTravelLegs([a, b]);
  assert.equal(leg.duration_min, 27);
  assert.equal(leg.from, "s-a");
  assert.equal(leg.to, "s-b");
  // the stop itself is still drawn from the wake
  assert.equal(hm(b.start_ts_ms), "07:56");
});

test("a held start whose earlier start lies before the last stop ended keeps the old measure", () => {
  const a = airport();
  const b = house();
  b.start_ts_ms = U("00:10:00");
  b.start = "00:10";
  holdStartsAtWake([a, b], [], asleep);
  assert.equal(b.start_before_wake_hold_ms, U("00:10:00"));
  const [leg] = buildTravelLegs([a, b]);
  assert.equal(leg.duration_min, 462);
});

test("a stop never held at wake is measured to its own start", () => {
  const a = airport();
  const b = house();
  const [leg] = buildTravelLegs([a, b]);
  assert.equal(leg.duration_min, 27);
  b.start_ts_ms = U("08:30:00");
  assert.equal(buildTravelLegs([a, b])[0].duration_min, 496);
});

test("the switch measures to the held start again", () => {
  const a = airport();
  const b = house();
  holdStartsAtWake([a, b], [], asleep);
  process.env.JORI_TRAVEL_LEG_HELD_ARRIVAL = "0";
  try {
    assert.equal(buildTravelLegs([a, b])[0].duration_min, 462);
  } finally {
    delete process.env.JORI_TRAVEL_LEG_HELD_ARRIVAL;
  }
});

}

// --- a walk in a stop the email does not draw, inside a journey's gap, still prints ----------------
// The case (synthetic places): an hour-long drive, the car left in a 9-minute unnamed dwell beside the office, a walk
// round the block (1,000 steps), then the office. The dwell is too short to draw and the journey was the gap's whole
// line, so the walk printed nowhere while the day's step count held it; the journey also ran on to the office's start.
const { buildJourneys } = require("../lib/journeys.js");
const render = require("../lib/daily-summary-render.js");
const GTZ = "Etc/GMT+5";   // UTC-05:00 all year
const gms = (hm) => Date.parse(`2026-12-05T${hm}:00-05:00`);
const gtext = (html) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ");
function gstop(id, s, e, name, lat, lon, extra = {}) {
  return { id, start: s, end: e, start_ts_ms: gms(s), end_ts_ms: gms(e), duration_min: Math.round((gms(e) - gms(s)) / 60000), lat, lon, tz: GTZ,
    place: { name, source: "user_confirmed" }, companions: [],
    provenance: { title: name, certainty: "known", title_kind: "venue", tier: "CONFIRMED" }, ...extra };
}
function parkedDayRender(over = {}) {
  const B = [10.25, 20.2];
  const stops = [gstop("s1", "00:05", "07:31", "Home", 10.0, 20.0),
    gstop("k", "08:09", "08:18", null, B[0] + 0.0014, B[1], { place: { name: null, source: "unknown" }, provenance: { title: null, certainty: "none", title_kind: "unknown", tier: "WEAK_GUESS" } }),
    gstop("s2", "08:22", "17:00", "Office", B[0], B[1])];
  const legs = stops.slice(0, -1).map((a, i) => ({ from: a.id, to: stops[i + 1].id,
    duration_min: Math.round((stops[i + 1].start_ts_ms - a.end_ts_ms) / 60000), distance_km: 10, mode: null }));
  const spine = [{ type: "leg", id: "l0", mode: "driving", mode_uncertain: false, start_ms: gms("07:31"), end_ms: gms("08:09"), routed_m: 0, straight_m: 36000, geometry: "straight_line" }];
  const j = buildJourneys({ date: "2026-12-05", dayStartMs: gms("00:00"), dayEndMs: gms("00:00") + 86400000, tz: GTZ, stops, legs, spine, bookings: [], segments: [], calendar: [] });
  const steps = { walks: [{ kind: "in_stop", stop_id: "k", start_ms: gms("08:05"), end_ms: gms("08:17"), mins: 12, steps: 1000 }] };
  return { date: "2026-12-05", tz: GTZ, tzs: [GTZ], stops, travel_legs: legs, calendar_busy: [], unmatched_calendar_events: [],
    map_url: "https://example.test/map.png", path: { spine, stats: {} }, journeys: j.journeys, steps, ...over };
}

test("a walk held by a stop the email hides prints after the journey that spans it", () => {
  const d = parkedDayRender();
  assert.equal(d.journeys.length, 1);
  assert.equal(d.journeys[0].parked_at, "k");
  const t = gtext(render.buildSkeleton(d, {}));
  assert.match(t, /Drive · Home to Office Arrives 8:09am · 38 min/);
  // the part of the walk inside its own stop's window: the minutes before are the car's
  assert.match(t, /Walk 8:09 to 8:17am · 8 min · 667 steps/);
  assert.ok(t.indexOf("Arrives 8:09am") < t.indexOf("Walk 8:09") && t.indexOf("Walk 8:09") < t.indexOf("8:22am · Office"), t);
});

test("the markdown day carries the walk, and the header's miles count it once it has a distance", () => {
  const d = parkedDayRender();
  assert.match(render.buildMarkdown(d, {}), /\*Walk 8:09 to 8:17am · 8 min · 667 steps\*/);
  // give the day a stride (a mapped walk block of 1,000 m over 1,250 steps: 0.8 m a step)
  const withStride = parkedDayRender({ stops: [...parkedDayRender().stops,
    { id: "w", start_ts_ms: gms("18:00"), end_ts_ms: gms("18:30"), excursion: { routed_m: 1000, steps: 1250 } }] });
  const { printedWalkMeters, gapWalks } = render._internal;
  const drawn = withStride.stops.filter(s => s.id !== "k" && s.id !== "w");
  const w = gapWalks(withStride, drawn[0], drawn[1], drawn);
  assert.equal(w.length, 1);
  assert.ok(printedWalkMeters(withStride, drawn) >= 667 * 0.8 - 1, "the walk's metres reach the header's total");
});

test("a walk of a drawn stop, or one outside the gap, is not printed twice or out of place", () => {
  const { gapWalks } = render._internal;
  const d = parkedDayRender();
  const drawn = d.stops.filter(s => s.id !== "k");
  // filed under a stop that IS drawn: the stop's own list prints it
  assert.equal(gapWalks({ ...d, steps: { walks: [{ ...d.steps.walks[0], stop_id: "s2" }] } }, drawn[0], drawn[1], drawn).length, 0);
  // a walk whose stop lies outside this gap
  assert.equal(gapWalks({ ...d, steps: { walks: [{ ...d.steps.walks[0], start_ms: gms("20:00"), end_ms: gms("20:12") }] } }, drawn[0], drawn[1], drawn).length, 0);
  // off switch
  const old = process.env.JORI_JOURNEY_GAP_WALKS;
  process.env.JORI_JOURNEY_GAP_WALKS = "0";
  try { assert.equal(gapWalks(d, drawn[0], drawn[1], drawn).length, 0); } finally { if (old === undefined) delete process.env.JORI_JOURNEY_GAP_WALKS; else process.env.JORI_JOURNEY_GAP_WALKS = old; }
});
