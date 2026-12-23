// resolve-day-2023-10-09.test.mjs — three defects in a daily summary email,
// each pinned here. The user's review noted:
//
//   1) a venue appears twice, though it was one stop
//   3) an event appears as unlabeled; if the resolver is not confident it is
//      a separate location, it should not list it as one
//   5) an unlabeled stop should have carried the name of the place the user
//      was at, with the people they were with
//
// Run: node --test tests/resolve-day-2023-10-09.test.mjs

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
const PT = (e, n) => { const p = fakeAt(e, n); return [p.lat, p.lon]; };
const LLG = (e, n) => { const p = fakeAt(e, n); return { lat: p.lat, lng: p.lon }; };

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { addSpineDwells, dropUnrestedStops, unnameGuesses } =
  require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const T = (hms) => Date.parse(`2023-10-09T${hms}+03:00`);
const FLAT = { ...LL(0.0, 0.0) };
const CORNER = { ...LL(210.31, -157.31) };

// ---------------------------------------------------------------------------
// 1. A borrowed name MOVES when the answer was about the new window.
// ---------------------------------------------------------------------------

const corvinaPlace = { name: "Café Corvina - coffee this morning", source: "user_confirmed", confidence: 1 };
const confirmedRow = { id: "7b99f410", name: corvinaPlace.name, start_ms: T("08:51:57"), end_ms: T("09:11:07") };

function corvinaDay(remnantEnd) {
  // The cluster that carried the answer, after the spine clipped it to its tail.
  const remnant = {
    id: "s-2", start: "08:01", end: "x", start_ts_ms: T("08:01:56"), end_ts_ms: T(remnantEnd),
    ...LL(-44.71, 12.22), place: { ...corvinaPlace }, photos: [],
    confirmed_row: { ...confirmedRow }, clipped_by_spine: true,
  };
  const spine = { spine: [{ id: "d1", type: "dwell", major: true,
    start_ms: T("08:51:57"), end_ms: T("09:11:07"),
    place: { ...CORNER, name: corvinaPlace.name, tier: "user-confirmed" } }] };
  return { stops: [remnant], spine };
}

test("the answer leaves a short remnant it was never about", () => {
  const { stops, spine } = corvinaDay("08:02:56");
  const added = addSpineDwells(stops, spine);
  const named = stops.filter(s => s.place && s.place.name === corvinaPlace.name);
  assert.equal(named.length, 1, "Corvina is one stop, not two");
  assert.equal(named[0].start_ts_ms, T("08:51:57"));
  assert.deepEqual(added[0].moved_from, { id: "s-2", dropped: true });
});

test("a longer remnant stays, but no longer carries the name", () => {
  const { stops, spine } = corvinaDay("08:27:00");
  addSpineDwells(stops, spine);
  const remnant = stops.find(s => s.id === "s-2");
  assert.ok(remnant, "26 minutes is kept");
  assert.equal(remnant.place.name, null);
  assert.equal(stops.filter(s => s.place.name === corvinaPlace.name).length, 1);
});

test("a twin whose answer still overlaps its own window keeps it (copy, not move)", () => {
  const { stops, spine } = corvinaDay("08:57:00");   // remnant overlaps the confirmed row
  addSpineDwells(stops, spine);
  assert.equal(stops.find(s => s.id === "s-2").place.name, corvinaPlace.name);
});

// ---------------------------------------------------------------------------
// 3. An unrested window between two stays at the same place is not a stop.
// ---------------------------------------------------------------------------

// Three precise fixes drifting ~250 m — no rest anywhere in the window.
const WALK_PINGS = [
  { ts: T("14:53:00"), ...LL(-165.98, 41.56), acc: 12, kind: "transit", activity: "walking" },
  { ts: T("15:07:00"), ...LL(-338.02, 116.82), acc: 10, kind: "transit", activity: "walking" },
  { ts: T("15:31:00"), ...LL(-52.00, 11.10), acc: 14, kind: "transit", activity: "walking" },
];
const gap = { id: "s-6", start: "14:53", end: "15:33", start_ts_ms: T("14:53:00"),
  end_ts_ms: T("15:33:00"), duration_min: 40, ...LL(-231.88, 35.56), photos: [],
  place: { name: null, source: "unknown", confidence: 0 } };
const home = (id, a, b) => ({ id, start_ts_ms: T(a), end_ts_ms: T(b), ...FLAT, photos: [],
  place: { name: "The Harbor Flat", source: "user_confirmed", confidence: 1 } });

test("out and back from the flat is not an 'unlabeled' stop", () => {
  const stops = [home("s-5", "14:31:00", "14:53:00"), { ...gap }, home("s-7", "15:37:00", "15:56:00")];
  const out = dropUnrestedStops(stops, WALK_PINGS);
  assert.equal(out.stops.length, 2);
  assert.ok(!out.stops.some(s => s.id === "s-6"));
  assert.match(out.dropped[0].reason, /same place/);
});

test("the same window between two DIFFERENT places is still a question", () => {
  const elsewhere = { ...home("s-7", "15:37:00", "15:56:00"), ...LL(-1069.65, 863.60) };
  const out = dropUnrestedStops([home("s-5", "14:31:00", "14:53:00"), { ...gap }, elsewhere], WALK_PINGS);
  assert.ok(out.stops.some(s => s.id === "s-6" && s.unrested));
});

// ---------------------------------------------------------------------------
// 5. A geocoder name the calendar independently names is corroborated.
// ---------------------------------------------------------------------------

const dinnerStop = (calendar) => ({ id: "s-10", ...LL(3218.26, -4283.44),
  place: { name: "Wells", source: "google_places", confidence: 0.7 }, calendar_event: calendar });
const hosts = { summary: "the Wells", location: "Wells Hall", location_match: true, physical: true };

test("Wells + 'Friends @ Wells Hall' keeps its name", () => {
  const s = dinnerStop(hosts);
  assert.deepEqual(unnameGuesses([s]), []);
  assert.equal(s.place.name, "Wells");
  assert.equal(s.place.source, "calendar_corroborated");
});

test("a guess with no corroborating event is still unnamed", () => {
  const s = dinnerStop(null);
  assert.deepEqual(unnameGuesses([s]), ["Wells"]);
  assert.equal(s.place.name, null);
});

test("an event at a different venue does not launder a guess", () => {
  const s = dinnerStop({ ...hosts, location: "Port Cafe Hall", location_match: true });
  assert.deepEqual(unnameGuesses([s]), ["Wells"]);
});

// ---------------------------------------------------------------------------
// 6. Silence is stillness at a stop's edges too (a stop's logged span ran
//    shorter than the trace). The user wants the longer stay.
// ---------------------------------------------------------------------------

const { extendThroughSilence } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;
const Y = { ...LL(3218.26, -4283.44) };
const STAY_PINGS = [
  { ts: T("18:26:00"), ...LL(3096.13, -2923.18), acc: 5, kind: "transit" },   // 1.6 km, driving
  { ts: T("18:31:00"), ...LL(3535.45, -4286.86), acc: 5, kind: "transit" },   // 345 m
  { ts: T("20:50:00"), ...Y, acc: null, kind: "photo" },                        // still at the table
  { ts: T("21:45:00"), ...LL(3596.02, -5119.87), acc: 5, kind: "transit" },   // 813 m, driving
];
const dinner = () => ({ id: "s-10", start_ts_ms: T("18:41:00"), end_ts_ms: T("20:47:00"), ...Y,
  place: { name: "Wells Hall", source: "calendar_corroborated" } });

test("the dinner runs until the trace shows him leaving", () => {
  const s = dinner();
  const out = extendThroughSilence([s], STAY_PINGS);
  assert.equal(out.length, 1);
  assert.ok(s.end_ts_ms > T("21:42:00") && s.end_ts_ms < T("21:45:00"), "left ~21:42");
  assert.ok(s.start_ts_ms > T("18:31:00") && s.start_ts_ms < T("18:33:00"), "arrived ~18:32");
});

test("it never runs into the next stop", () => {
  const s = dinner();
  const nextStop = { id: "s-11", start_ts_ms: T("21:17:00"), end_ts_ms: T("22:17:00"), ...LL(3596.02, -5119.87),
    place: { name: "elsewhere" } };
  extendThroughSilence([s, nextStop], STAY_PINGS);
  assert.ok(s.end_ts_ms <= T("21:17:00"));
});

test("a fix elsewhere soon after the stop leaves it alone", () => {
  const s = dinner();
  extendThroughSilence([s], [{ ts: T("20:51:00"), ...LL(3596.02, -5119.87), acc: 5, kind: "transit" }]);
  assert.equal(s.end_ts_ms, T("20:47:00"));
});

// ---------------------------------------------------------------------------
// 7. A walk the user described is a slot, even with no GPS stop under it.
//    The user wants a described walk to appear in the daily summary.
// ---------------------------------------------------------------------------

const { addDescribedNonStops } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;
const WALK = "Evening walk with Rover to the beach";
const ncRow = (id, a, d, lat, lon) => ({ id, place_type: "non-stop", place_name: WALK,
  arrived_at: new Date(T(a)).toISOString(), departed_at: new Date(T(d)).toISOString(),
  latitude: lat, longitude: lon, companions: ["Paige"] });

test("two rows of one described walk become one slot, absorbing the unnamed turnaround", () => {
  const turnaround = { id: "s-8", start_ts_ms: T("17:22:00"), end_ts_ms: T("17:28:00"), ...LL(454.95, -470.21),
    place: { name: null, source: "unknown" }, photos: [{ uuid: "p" }] };
  const stops = [home("s-5", "14:31:00", "17:12:00"), turnaround];
  const added = addDescribedNonStops(stops, [ncRow("a", "17:12:00", "17:22:00", ...PT(353.51, -326.71)),
                                             ncRow("b", "17:40:00", "17:52:00", ...PT(158.63, -68.73))]);
  assert.equal(added.length, 1);
  const w = stops.find(s => s.user_non_stop);
  assert.equal(w.place.name, WALK);
  assert.equal(w.start_ts_ms, T("17:12:00"));
  assert.equal(w.end_ts_ms, T("17:52:00"));
  assert.ok(!stops.includes(turnaround));
  assert.equal(w.photos.length, 1, "the turnaround's photo travels with the walk");
});

test("a described window a settled stop already covers adds nothing", () => {
  const stops = [home("s-5", "16:47:00", "18:17:00")];
  assert.equal(addDescribedNonStops(stops, [ncRow("a", "17:12:00", "17:22:00", ...PT(353.51, -326.71))]).length, 0);
});

test("a fix at the place extends the stop even when he left right after it", () => {
  const s = home("s-5", "14:31:00", "15:56:00");
  extendThroughSilence([s], [
    { ts: T("16:22:00"), ...FLAT, acc: 13, kind: "transit" },
    { ts: T("17:12:00"), ...LL(8.32, -14.80), acc: null, kind: "clvisit" },
    { ts: T("17:15:00"), ...LL(279.45, -226.70), acc: 15, kind: "transit" },
  ]);
  assert.equal(s.end_ts_ms, T("17:12:00"));
});
