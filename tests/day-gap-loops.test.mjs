// day-gap-loops.test.mjs — a walk or drive that IS the event gets an entry;
// one that only gets the user somewhere does not. Requirement: a drive to meet
// friends at a restaurant and the drive back are not entries; a drive or walk
// is only interesting when it is the event itself.
// Places are synthetic (tests/fixtures/fake-geo.mjs) with the real days' geometry.
//
// Run: node --test tests/day-gap-loops.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { detectGapLoops } = require(path.join(ROOT, "lib/day-excursions.js"));
const { at: fakeAt } = await import(path.join(ROOT, "tests/fixtures/fake-geo.mjs"));
const LL = (e, n) => { const p = fakeAt(e, n); return { lat: p.lat, lon: p.lon }; };
// Planar metres between two points, at the points' own latitude.
const metres = (p0, p1) => Math.hypot((p1.lat - p0.lat) * 111320,
  (p1.lon - p0.lon) * 111320 * Math.cos(((p0.lat + p1.lat) / 2) * Math.PI / 180));

const T = (hms) => Date.parse(`2023-10-09T${hms}+03:00`);
const FLAT = { ...LL(0, 0) };
const BEACH = { ...LL(-204.88, -697.74) };      // ~650 m north
const DINNER = { ...LL(-2355.40, -5032.23) };   // ~5 km

// A path as day-path legs: consecutive [time, point] pairs.
function pathOf(steps) {
  const legs = [];
  for (let i = 0; i < steps.length - 1; i++) {
    const [t0, p0] = steps[i], [t1, p1] = steps[i + 1];
    const m = metres(p0, p1);
    legs.push({ t0: T(t0), t1: T(t1), lat0: p0.lat, lon0: p0.lon, lat1: p1.lat, lon1: p1.lon, m });
  }
  return { segments: [{ legs }] };
}
const mid = (a, b) => ({ lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 });
const stop = (id, a, b, p, name) => ({ id, start_ts_ms: T(a), end_ts_ms: T(b), ...p,
  place: { name, source: "user_confirmed" }, photos: [] });
const noFeatures = { features: async () => [] };

test("walk out and back, a stay home, then the drive to dinner: one walk + the stay, no drive", async () => {
  const dayPath = pathOf([
    ["17:07:00", FLAT], ["17:12:00", FLAT], ["17:27:00", BEACH], ["17:39:00", mid(BEACH, FLAT)],
    ["17:52:00", FLAT], ["18:13:00", FLAT], ["18:24:00", mid(FLAT, DINNER)], ["18:36:00", DINNER],
  ]);
  const stops = [stop("s-1", "14:31:00", "17:07:00", FLAT, "The rented flat"),
                 stop("s-2", "18:36:00", "21:42:00", DINNER, "Example Bistro")];
  const { stops: out, loops } = await detectGapLoops(stops, dayPath, noFeatures);
  const walk = out.find(s => s.excursion);
  assert.ok(walk, "the walk is an entry");
  assert.equal(walk.excursion.mode, "walking");
  assert.ok(walk.start_ts_ms >= T("17:12:00") && walk.start_ts_ms <= T("17:20:00"));
  assert.equal(walk.end_ts_ms, T("17:52:00"));
  const back = out.find(s => s.returned_after_loop);
  assert.ok(back && back.start_ts_ms === T("17:52:00") && back.end_ts_ms === T("18:13:00"));
  assert.equal(out.filter(s => s.excursion).length, 1, "the drive to dinner is not an entry");
  assert.equal(loops.filter(l => l.emitted).length, 1);
});

test("a drive to a destination is never a loop", async () => {
  const dayPath = pathOf([["18:13:00", FLAT], ["18:24:00", mid(FLAT, DINNER)], ["18:36:00", DINNER]]);
  const stops = [stop("s-1", "14:31:00", "18:13:00", FLAT, "The rented flat"),
                 stop("s-2", "18:36:00", "21:42:00", DINNER, "Example Bistro")];
  const { stops: out } = await detectGapLoops(stops, dayPath, noFeatures);
  assert.equal(out.length, 2);
});

test("a drive that loops back home is a Drive entry", async () => {
  const FAR = { ...LL(-1788.02, -7475.79) };   // ~7 km
  const dayPath = pathOf([["09:47:00", FLAT], ["10:07:00", FAR], ["10:27:00", FLAT]]);
  const stops = [stop("s-1", "07:47:00", "09:47:00", FLAT, "The rented flat"),
                 stop("s-2", "12:00:00", "12:47:00", DINNER, "Lunch")];
  const { stops: out } = await detectGapLoops(stops, dayPath, noFeatures);
  const d = out.find(s => s.excursion);
  assert.equal(d.excursion.mode, "driving");
  assert.match(d.place.name, /^Drive/);
});

test("a walk the home stop swallowed is carved out of it (2023-10-08)", async () => {
  const SEAWALL = { ...LL(-347.96, 191.30) };
  const dayPath = pathOf([
    ["14:27:00", mid(FLAT, BEACH)], ["14:35:00", FLAT], ["17:41:00", FLAT], ["18:02:00", mid(FLAT, BEACH)],
    ["18:25:00", BEACH], ["18:50:30", SEAWALL], ["18:58:00", FLAT], ["19:02:00", FLAT],
  ]);
  const home = stop("s-1", "14:27:00", "18:47:00", FLAT, "The rented flat");
  const sliver = { ...stop("s-2", "18:50:00", "18:51:00", SEAWALL, "The Seawall Promenade"), duration_min: 1 };
  const later = stop("s-3", "18:58:00", "23:59:00", FLAT, "The rented flat");
  const { stops: out } = await detectGapLoops([home, sliver, later], dayPath, noFeatures);
  const walk = out.find(s => s.excursion);
  assert.ok(walk, "the evening walk is an entry");
  // left ~4 min before the 18:02 fix 325 m out — not at the 17:41 fix at home
  assert.ok(walk.start_ts_ms > T("17:57:00") && walk.start_ts_ms < T("17:59:00"));
  assert.equal(walk.end_ts_ms, T("18:58:00"));
  assert.equal(walk.place.name, "Walk to The Seawall Promenade");
  assert.equal(home.end_ts_ms, walk.start_ts_ms, "home gives the walk back");
  assert.ok(!out.includes(sliver), "the 1-minute sliver is part of the walk");
});

test("the walk IN to a stop is not a walk out of it", async () => {
  const dayPath = pathOf([["14:17:00", BEACH], ["14:27:00", FLAT], ["15:47:00", FLAT]]);
  const { stops: out } = await detectGapLoops([stop("s-1", "14:27:00", "15:47:00", FLAT, "The rented flat")],
                                             dayPath, noFeatures);
  assert.equal(out.length, 1);
});

// An evening walk from the overnight place to a waterfront.
// The place's stop had been handed the walk's two photos by nearest time,
// and the step out of the door was a zero-span leg at the loop's first instant.
test("a walk takes its own photos and its first step from the stop it leaves (2023-10-21)", async () => {
  const T17 = (hms) => Date.parse(`2023-10-21T${hms}+03:00`);
  const OUT = { ...LL(11.51, -189.77) };    // ~205 m, the first fix
  const SEA = { ...LL(-168.62, -297.90) };    // the seafront, where the photos were
  const PORT = { ...LL(-376.32, 312.92) };   // the turnaround
  const steps = [["19:43:50", FLAT], ["19:43:50", OUT], ["19:49:23", SEA], ["20:01:51", PORT],
                 ["20:11:03", mid(PORT, SEA)], ["20:22:42", FLAT]];
  const legs = [];
  for (let i = 0; i < steps.length - 1; i++) {
    const [t0, p0] = steps[i], [t1, p1] = steps[i + 1];
    legs.push({ t0: T17(t0), t1: T17(t1), lat0: p0.lat, lon0: p0.lon, lat1: p1.lat, lon1: p1.lon,
                m: metres(p0, p1) });
  }
  const photo = (uuid, hms) => ({ uuid, ts: new Date(T17(hms)).toISOString() });
  const flat = { id: "s-5", start_ts_ms: T17("15:47:20"), end_ts_ms: T17("19:43:50"), ...FLAT,
    place: { name: "The rented flat", source: "user_confirmed" },
    photos: [photo("P1700", "16:47:00"), photo("P2004a", "19:51:30"), photo("P2004b", "19:51:35")] };
  const after = { id: "s-p1", start_ts_ms: T17("20:22:42"), end_ts_ms: T17("22:51:00"), ...FLAT,
    place: { name: "The rented flat", source: "confirmed_stop" }, photos: [] };
  const { stops: out } = await detectGapLoops([flat, after], { segments: [{ legs }] },
    { ...noFeatures, hmFromMs: (ms) => new Date(ms + 3 * 3600_000).toISOString().slice(11, 16) });
  const walk = out.find(s => s.excursion);
  assert.ok(walk, "the walk is an entry");
  assert.deepEqual(walk.photos.map(p => p.uuid), ["P2004a", "P2004b"]);
  assert.deepEqual(flat.photos.map(p => p.uuid), ["P1700"], "the flat keeps only its own photo");
  assert.equal(walk.excursion.routed_m, Math.round(legs.reduce((t, l) => t + l.m, 0)),
    "the first step out of the door is part of the walk");
});

test("photos taken after the walk go with the return to the stop", async () => {
  const OUT = { ...LL(-94.61, -318.75) };        // ~310 m
  const PORT = { ...LL(-376.32, 312.92) };
  const dayPath = pathOf([["18:47:00", FLAT], ["18:57:00", OUT], ["19:07:00", PORT],
                          ["19:22:00", FLAT], ["20:47:00", FLAT]]);
  const photo = (uuid, hms) => ({ uuid, ts: new Date(T(hms)).toISOString() });
  const flat = { ...stop("s-1", "15:47:00", "20:47:00", FLAT, "The rented flat"),
    photos: [photo("A", "16:47:00"), photo("B", "19:07:00"), photo("C", "20:17:00")] };
  const { stops: out } = await detectGapLoops([flat], dayPath, noFeatures);
  const walk = out.find(s => s.excursion);
  const back = out.find(s => s.returned_after_loop);
  assert.ok(walk && back);
  assert.deepEqual(flat.photos.map(p => p.uuid), ["A"]);
  assert.deepEqual(walk.photos.map(p => p.uuid), ["B"]);
  assert.deepEqual(back.photos.map(p => p.uuid), ["C"]);
});

// ---- the steps read a loop (a phone drifting out and back while its owner sat still) ----------

const DRIFT = { ...LL(-1098.24, -1013.84) };   // 1.4 km off, and back

function driftDay() {
  const dayPath = pathOf([
    ["12:00:00", FLAT], ["11:57:00", FLAT], ["12:37:00", DRIFT], ["13:17:00", FLAT], ["13:27:00", FLAT],
  ]);
  const stops = [stop("s-1", "08:47:00", "11:57:00", FLAT, "The berth"), stop("s-2", "13:32:00", "19:47:00", FLAT, "The berth")];
  return { dayPath, stops };
}

test("a loop of fixes with next to no steps behind it is the phone drifting, not a walk", async () => {
  const { dayPath, stops } = driftDay();
  // without step readings the loop is a walk, as it always was
  const base = await detectGapLoops(structuredClone(stops), dayPath, noFeatures);
  assert.ok(base.stops.some(s => s.excursion), "no readings: the fixes alone make it a walk");
  // 190 steps over ~2.8 km of route: the loop is rejected, whatever the fixes say
  const drift = await detectGapLoops(structuredClone(stops), dayPath, { ...noFeatures, stepsIn: () => 190 });
  assert.equal(drift.stops.some(s => s.excursion), false);
  assert.ok(drift.loops.some(l => l.emitted === false && /drifted/.test(l.reason)));
  // thousands of steps: a real walk, kept
  const walked = await detectGapLoops(structuredClone(stops), dayPath, { ...noFeatures, stepsIn: () => 3600 });
  assert.ok(walked.stops.some(s => s.excursion));
  // a ride out and back takes few steps too, but at a pace above the drift bar (here ~5.6 km/h over the loop) it is not drift
  const ride = pathOf([["12:00:00", FLAT], ["11:57:00", FLAT], ["12:12:00", DRIFT], ["12:27:00", FLAT], ["13:27:00", FLAT]]);
  const rideStops = [stop("s-1", "08:47:00", "11:57:00", FLAT, "The berth"), stop("s-2", "13:32:00", "19:47:00", FLAT, "The berth")];
  const rode = await detectGapLoops(structuredClone(rideStops), ride, { ...noFeatures, stepsIn: () => 40 });
  assert.ok(rode.stops.some(s => s.excursion), "a ride's loop is kept");
  // an unread window (null) is never "no steps"
  const unread = await detectGapLoops(structuredClone(stops), dayPath, { ...noFeatures, stepsIn: () => null });
  assert.ok(unread.stops.some(s => s.excursion));
  // the off switch
  process.env.JORI_LOOP_STEPS = "0";
  try {
    const off = await detectGapLoops(structuredClone(stops), dayPath, { ...noFeatures, stepsIn: () => 190 });
    assert.ok(off.stops.some(s => s.excursion));
  } finally { delete process.env.JORI_LOOP_STEPS; }
});

// ---- a place the user named is a destination, however short ----------

test("a short place the user named on a drive is a stop of its own, not part of the drive", async () => {
  const SHOP = { ...LL(3974.54, -3616.12) };   // 5 km east
  const dayPath = pathOf([
    ["16:47:00", FLAT], ["17:57:00", FLAT], ["18:02:00", SHOP], ["18:10:00", SHOP],
    ["18:17:00", FLAT], ["19:37:00", FLAT],
  ]);
  const home = stop("s-1", "16:47:00", "18:03:00", FLAT, "The rented flat");
  const shop = { ...stop("s-2", "18:03:00", "18:11:00", SHOP, "Example Bakery"), duration_min: 8 };
  const later = stop("s-3", "18:17:00", "19:37:00", FLAT, "The rented flat");
  const run = (middle) => detectGapLoops(structuredClone([home, middle, later]), dayPath, noFeatures);
  // built from the user's answer about that window
  const { stops: out } = await run({ ...shop, from_saved_at: "lc-at-x" });
  assert.equal(out.some(s => s.excursion), false, "no drive block swallows it");
  assert.deepEqual(out.map(s => s.place.name), ["The rented flat", "Example Bakery", "The rented flat"]);
  // the same short stop nobody named is still part of the drive
  const { stops: unnamed } = await run(shop);
  assert.equal(unnamed.find(s => s.excursion).place.name, "Drive to Example Bakery");
  // the off switch absorbs a named one as before
  process.env.JORI_LOOP_NAMED_STOPS = "0";
  try {
    const { stops: off } = await run({ ...shop, from_saved_at: "lc-at-x" });
    assert.ok(off.some(s => s.excursion));
  } finally { delete process.env.JORI_LOOP_NAMED_STOPS; }
});
