// resolve-day-walking-venues.test.mjs — two stops that vanished from the
// summary: the last drive of a day (to a store on one, to a beach on
// another) never registered, though both were clearly visible on the map.
//
// Both were found, resolved, and then deleted by two rules that each assumed the
// user was on foot:
//
//   1. markMovementByPace — a stop whose average pace clears 1.8 km/h is
//      "walking through". Calibrated on places where you SIT (a flat
//      0.08, a brasserie 0.74, cocktails 0.91 km/h). A Store and a beach are
//      places you walk around for the whole visit, so both cleared it: 3.09 and
//      3.39 km/h. Supermarket cleared it too (3.23) and survived only because the user
//      had confirmed it by hand — the filter had narrowed to deleting exactly
//      the stops the user had not already told us about.
//
//   2. reconcileStopTimeline — charged the 5.9 km hop from a stay to the beach at
//      walking pace, demanded 96 minutes, found 78, and took the missing 18 out
//      of the beach. An 18-minute stop became 1 minute, which then failed the
//      renderer's 30-minute main-stop test. Deleted twice over.
//
// Run: node --test tests/resolve-day-walking-venues.test.mjs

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
const { _internal } = require(path.join(ROOT, "lib/resolve-day.js"));
const { markMovementByPace, reconcileStopTimeline, crossingPaceMPerH,
        contradictedByTrace, widenToBackingVisits, dropShortStops, mergeSplitVisits,
        RECONCILE_PACE_M_PER_H } = _internal;
const { _internal: render } = require(path.join(ROOT, "lib/daily-summary-render.js"));

const ms = (hhmm) => Date.parse(`2023-08-19T${hhmm}:00-03:47`);

// A leg of the routed trace: a straight hop with a known time interval.
function leg(t0, t1, lat0, lon0, lat1, lon1, m) {
  return { t0: ms(t0), t1: ms(t1), lat0, lon0, lat1, lon1, m };
}

const HOME = [...PT(-356.28, -5903.02)];
const BEACH = [...PT(-50.7, -55.62)];

// An evening: drive from a park to a beach town, walk the beach,
// drive home. The walk covers ~1 km and ends where it began.
function beachEveningPath() {
  return {
    segments: [{
      legs: [
        // the drive out — 5.9 km in 11 minutes
        leg("17:37", "17:48", HOME[0], HOME[1], BEACH[0], BEACH[1], 6800),
        // the beach itself: out along the sand and back to the same spot
        leg("17:48", "17:58", BEACH[0], BEACH[1], ...PT(404.08, 9.4), 510),
        leg("17:58", "18:07", ...PT(404.08, 9.4), ...PT(-45.14, -61.62), 510),
        // the drive home
        leg("18:07", "18:20", BEACH[0], BEACH[1], HOME[0], HOME[1], 6800),
      ],
    }],
  };
}

function beachStop() {
  return {
    id: "s-beach", start: "17:48", end: "18:07",
    start_ts_ms: ms("17:48"), end_ts_ms: ms("18:07"), duration_min: 18,
    ...LL(0.0, 0.0), pattern: "browse",
    place: { name: "Venue Example", source: "osm_overpass", confidence: 0.8 },
    photos: [], companions: [],
  };
}

function homeStop() {
  return {
    id: "s-home", start: "07:12", end: "16:30",
    start_ts_ms: ms("07:12"), end_ts_ms: ms("16:30"), duration_min: 558,
    lat: HOME[0], lon: HOME[1], pattern: "dwell",
    place: { name: "Villa Example", source: "named_location", confidence: 0.95 },
    photos: [], companions: [],
  };
}

test("a walk that returns to where it started is a place, not a pass-through", () => {
  const stops = [beachStop()];
  const { demoted, kept } = markMovementByPace(stops, beachEveningPath());

  assert.equal(stops[0].is_movement, undefined, "the beach must survive the pace test");
  assert.equal(demoted.length, 0);
  assert.equal(kept.length, 1);
  // it really did clear the old threshold — this is not a pace that got quieter
  assert.ok(kept[0].kmh >= 1.8, `expected walking pace, got ${kept[0].kmh}`);
  assert.match(kept[0].reason, /returned to within|doubling back/);
});

test("a genuine pass-through is still deleted", () => {
  // The case the pace test was built for (a city day): a continuous walk
  // with a venue invented in the middle of it. Same pace, same duration as the
  // beach — but the user walks in, keeps walking, and comes out the far side.
  const through = {
    ...beachStop(), id: "s-through",
    place: { name: "Bistrot Example", source: "osm_overpass", confidence: 0.5 },
  };
  const dayPath = {
    segments: [{
      legs: [
        leg("17:37", "17:48", ...PT(-1085.93, -55.63), ...PT(-50.7, -55.62), 1100),
        leg("17:48", "17:58", ...PT(-50.7, -55.62), ...PT(470.8, -55.62), 520),
        leg("17:58", "18:07", ...PT(470.8, -55.62), ...PT(982.3, -55.62), 520),
        leg("18:07", "18:20", ...PT(982.3, -55.62), ...PT(2138.72, -55.61), 1150),
      ],
    }],
  };
  const { demoted } = markMovementByPace([through], dayPath);
  assert.equal(through.is_movement, true, "walking that goes somewhere is still movement");
  assert.equal(demoted.length, 1);
});

test("gridlock between two drives is not promoted into a stop", () => {
  // 3 km/h average, bracketed by fast driving — but the window itself contains a
  // 40 km/h leg, so the user never left the car.
  const crawl = {
    ...beachStop(), id: "s-crawl", lat: 25.9, lon: -80.15,
    place: { name: "Some Shop", source: "osm_overpass", confidence: 0.5 },
  };
  const dayPath = {
    segments: [{
      legs: [
        leg("17:37", "17:48", HOME[0], HOME[1], 25.9, -80.15, 6000),
        leg("17:48", "18:05", 25.9, -80.15, ...PT(1805.4, -2601.24), 300),
        leg("18:05", "18:07", ...PT(1805.4, -2601.24), ...PT(2694.82, -1800.92), 1400),  // 42 km/h
        leg("18:07", "18:20", ...PT(2694.82, -1800.92), HOME[0], HOME[1], 6000),
      ],
    }],
  };
  markMovementByPace([crawl], dayPath);
  assert.equal(crawl.is_movement, true, "a traffic crawl must not become a venue");
});

test("a stop the user named is never demoted, whatever its pace", () => {
  // Supermarket, 2023-08-18: 3.23 km/h — faster than the stop that was deleted.
  const market = {
    ...beachStop(), id: "s-market",
    place: { name: "Supermarket", source: "user_confirmed", confidence: 1 },
  };
  markMovementByPace([market], beachEveningPath());
  assert.notEqual(market.is_movement, true);
});

test("the reconciler bills a drive at driving pace, not walking pace", () => {
  const path5900m = beachEveningPath();
  const pace = crossingPaceMPerH(path5900m, ms("16:30"), ms("17:48"));
  assert.ok(pace > RECONCILE_PACE_M_PER_H,
    `observed driving must beat the walking floor, got ${pace} m/h`);

  const stops = [homeStop(), beachStop()];
  reconcileStopTimeline(stops, path5900m);
  const beach = stops.find(s => s.id === "s-beach");
  assert.equal(beach.duration_min, 18,
    "78 minutes of slack covers a 5.9 km drive — nothing to reconcile");
  assert.equal(beach.start, "17:48");
});

test("with no trace in the gap the reconciler still assumes walking", () => {
  // Evidence, not optimism: silence must not buy a stop a free pass.
  const emptyPath = { segments: [{ legs: [] }] };
  assert.equal(crossingPaceMPerH(emptyPath, ms("16:30"), ms("17:48")),
               RECONCILE_PACE_M_PER_H);
});

test("a 3-second GPS artifact does not become the crossing speed", () => {
  // The real 2023-08-19 trace carries a 3s/195m leg (234 km/h) and a
  // zero-duration 510m one. Reading either as "how fast the user could travel" let the
  // reconciler wave through timelines that are actually impossible.
  const dayPath = {
    segments: [{
      legs: [
        { ...leg("16:47", "16:47", HOME[0], HOME[1], BEACH[0], BEACH[1], 510), t1: ms("16:47") },
        leg("16:47", "16:48", HOME[0], HOME[1], ...PT(-306.28, -5802.96), 195),   // 3s-equivalent artifact
        leg("16:57", "17:17", HOME[0], HOME[1], ...PT(471.68, -4802.27), 1600),  // 4.8 km/h, real
      ],
    }],
  };
  // 195 m in 60 s is 11.7 km/h; the artifact leg is exactly at the minimum
  // duration, so what must NOT survive is the zero-duration 510 m leg.
  const pace = crossingPaceMPerH(dayPath, ms("16:47"), ms("17:17"));
  assert.ok(Number.isFinite(pace), "a zero-duration leg must not yield Infinity");
  assert.ok(pace <= 130_000, `capped at ground speed, got ${pace}`);
});

test("the overlap is paid by the stop the trace contradicts, not the weaker name", () => {
  // A home stop claimed until late evening while an outdoor stop ran
  // earlier with every fix several km away. A well-named
  // stop, so trust alone handed the whole long overlap to the outdoor stop and
  // crushed it to the 60-second floor.
  const home = { ...homeStop(), end_ts_ms: ms("22:19"), end: "22:19", duration_min: 907 };
  const beach = beachStop();
  const dayPath = beachEveningPath();

  assert.equal(contradictedByTrace(dayPath, home, beach), "a",
    "no fix supports home during 17:48-18:14; every fix supports the beach");

  const stops = [home, beach];
  reconcileStopTimeline(stops, dayPath);
  assert.equal(beach.start_ts_ms, ms("17:48"), "the beach keeps its full window");
  assert.equal(beach.end_ts_ms, ms("18:07"));
  assert.ok(home.end_ts_ms < ms("17:48"), "home gives up the end it could not support");
});

test("both rules together put the beach back in the narrative", () => {
  const stops = [homeStop(), beachStop()];
  const dayPath = beachEveningPath();
  markMovementByPace(stops, dayPath);
  reconcileStopTimeline(stops, dayPath);
  const beach = stops.find(s => s.id === "s-beach");
  assert.equal(render.isMainStop(beach), true,
    "the stop the summary said did not exist");
});

// ---------------------------------------------------------------------------
// The second Store — a cluster's span is a floor, not a measurement
// ---------------------------------------------------------------------------
//
// Two visits to stores of one chain, a fairly short time in each. iOS logged the second visit
// as 14 minutes; the clustering only saw fixes across a shorter span and
// produced 8, which fell under SHORT_STOP_MIN and was absorbed into its
// neighbour. The stop existed in two places at once and the shorter one won.

const branchStop = () => ({
  id: "s-branch", start: "18:41", end: "18:49",
  start_ts_ms: ms("18:41"), end_ts_ms: ms("18:49"), duration_min: 8,
  ...LL(9732.6, -1997.88), pattern: "dwell",   // 176m from the CLVisit anchor
  place: { name: "Pancake House Example", source: "osm_overpass", confidence: 0.5 },
  photos: [], companions: [],
});
const branchVisit = {
  ...LL(9603.37, -1877.94), name: "21211 Main Blvd", ptype: "address",
  start_ms: ms("18:36"), end_ms: ms("18:51"), mins: 14,
};

test("a CLVisit row widens the cluster it belongs to, and the stop survives", () => {
  const stops = [homeStop(), branchStop()];
  const widened = widenToBackingVisits(stops, { visits: [branchVisit] });
  const av = stops.find(s => s.id === "s-branch");

  assert.equal(widened.length, 1);
  assert.equal(av.start_ts_ms, ms("18:36"), "iOS knew when the user arrived");
  assert.equal(av.duration_min, 15);
  assert.equal(av.backed_by_visit, true);
  // and now it clears the short-stop floor instead of being absorbed
  assert.ok(dropShortStops(stops).includes(av), "the second Store survives");
});

test("176m of CLVisit anchor error does not count as a different place", () => {
  // The real gap between this cluster's centroid and iOS's anchor for the same
  // visit. A 150m radius rejected it; the anchor is a single raw coordinate
  // whose own accuracy has been measured at 106m, so 176m is noise.
  const { haversineMeters } = require(path.join(ROOT, "lib/known-stops.js"));
  const d = haversineMeters(...PT(9732.6, -1997.88), branchVisit.lat, branchVisit.lon);
  assert.ok(d > 150 && d < 250, `expected ~176m, got ${Math.round(d)}m`);

  // ...but a genuinely different place still is one.
  const far = { ...branchVisit, ...LL(10033.76, -2299.72) };
  const stops = [branchStop()];
  assert.equal(widenToBackingVisits(stops, { visits: [far] }).length, 0,
    "a row 500m away is not this stop's row");
});

test("an overnight container never widens an errand", () => {
  // A row ran into the NEXT evening and overlapped an outdoor
  // stop. A row that covers a different stop is a container, not this window.
  const overnight = { lat: HOME[0], lon: HOME[1], name: "Villa Example", ptype: "named",
                      start_ms: ms("05:47"), end_ms: ms("23:59"), mins: 1079 };
  const stops = [homeStop(), beachStop()];
  const widened = widenToBackingVisits(stops, { visits: [overnight] });
  assert.equal(widened.length, 0, "a row spanning another stop may not widen anything");
  assert.equal(stops.find(s => s.id === "s-beach").duration_min, 18);
});

test("a flight is surfaced as a conflict, never trimmed away", () => {
  // 2023-08-16: "Somewhere else" -> "Airport Lounge, Example Airport", 1449 km
  // apart. Billed at walking pace the reconciler demanded 23,547 minutes of
  // travel and took 23,328 of them out of the earlier stop.
  const earlier = { ...homeStop(), id: "s-earlier" };
  const faraway = {
    id: "s-faraway", start: "17:47", end: "18:47",
    start_ts_ms: ms("17:47"), end_ts_ms: ms("18:47"), duration_min: 60,
    ...LL(3483377.48, 5673705.21), pattern: "dwell",
    place: { name: "Airport Lounge, Example Airport", source: "osm_overpass", confidence: 0.8 },
    photos: [], companions: [],
  };
  const stops = [earlier, faraway];
  const before = earlier.end_ts_ms;
  const { adjustments, conflicts } = reconcileStopTimeline(stops, beachEveningPath());

  assert.equal(adjustments.length, 0, "nothing may be trimmed across an ocean");
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0].reason, /ground travel/);
  assert.equal(earlier.end_ts_ms, before, "the earlier stop keeps its hours");
});

test("two branches of the same chain are two stops, not one split visit", () => {
  // Two shops several km and a few minutes
  // apart. mergeSplitVisits matched on the name alone and folded them into one.
  const t1 = {
    id: "s-t1", start: "17:58", end: "18:21",
    start_ts_ms: ms("17:58"), end_ts_ms: ms("18:21"), duration_min: 23,
    ...LL(2358.24, -3481.31),
    place: { name: "Store", source: "user_confirmed", confidence: 1 },
    photos: [], companions: [],
  };
  const t2 = {
    ...t1, id: "s-t2", start: "18:37", end: "18:51",
    start_ts_ms: ms("18:37"), end_ts_ms: ms("18:51"), duration_min: 14,
    ...LL(9603.37, -1877.94),
  };
  assert.equal(mergeSplitVisits([t1, t2]).length, 2, "8 km apart is two stores");

  // ...but a genuine split visit (same place, recorded twice) still merges.
  const near = { ...t2, ...LL(2372.7, -3491.31) };
  assert.equal(mergeSplitVisits([t1, near]).length, 1, "same place, one visit");
});

test("two visits to one place are NOT merged across a stop somewhere else (2023-10-11 Airbnb/bakery)", () => {
  const { mergeSplitVisits } = require("../lib/resolve-day.js")._internal;
  const at = (h, m) => Date.parse(`2023-10-11T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+03:00`);
  const st = (id, name, a, b, [lat, lon]) => ({ id, place: { name, source: "user_confirmed" }, start_ts_ms: a, end_ts_ms: b, lat, lon, photos: [], companions: [] });
  const out = mergeSplitVisits([
    st("a1", "the airbnb", at(6, 53), at(8, 6), PT(0.0, 0.0)),
    st("mb", "מאפיית דוגמה", at(8, 32), at(9, 16), PT(134.55, 217.7)),
    st("pt", "Print shop", at(9, 18), at(9, 34), PT(-97.84, 447.66)),
    st("a2", "the airbnb", at(9, 34), at(10, 34), PT(0.0, 0.0)),
  ]);
  assert.deepEqual(out.map(s => s.id), ["a1", "mb", "pt", "a2"]);
  assert.equal(out[0].end_ts_ms, at(8, 6));
});

// ---------------------------------------------------------------------------
// vehicleBracketed: a real stop between two city drives was called traffic.
//
// Two measured defects on one day shape, both of which read a stop as movement
// and sent its photos to the stop before it:
//   (a) the drive in was ONE city-street leg, 1647 m in 4 min 18 s = 23.0 km/h,
//       under the 25 km/h vehicle line, so "arrived by vehicle" was false;
//   (b) the drive away began ~33 s before the window's end, and legsIn() hands
//       back every leg that merely OVERLAPS the window, so that departure was
//       counted as the user driving inside the window ("gridlock") before the
//       bracket was even looked at.
// ---------------------------------------------------------------------------
const msS = (hms) => Date.parse(`2023-08-19T${hms}-03:47`);
const legS = (t0, t1, a, b, m) => ({ t0: msS(t0), t1: msS(t1), lat0: a[0], lon0: a[1], lat1: b[0], lon1: b[1], m });
const W0 = "10:50:11", W1 = "11:09:00";             // the ~19-minute window
const bracketStop = () => ({
  id: "s-bracket", start: "10:50", end: "11:09", start_ts_ms: msS(W0), end_ts_ms: msS(W1),
  duration_min: 19, ...LL(0.0, 0.0), pattern: "browse",
  place: { name: "Cafe Example", source: "osm_overpass", confidence: 0.6 },
  photos: [], companions: [],
});
// On foot inside the window: 256 m at 5.1 km/h, then 390 m at 2.3 km/h.
const footB = () => legS("10:50:30", "10:53:31", PT(0, 0), PT(180, 150), 256);
const footC = (end = "11:08:10", m = 390) => legS("10:58:00", end, PT(180, 150), PT(420, 260), m);
// The drive in: a 2 s artifact leg, then 1647 m in 258 s = 23.0 km/h.
const slowCityDriveIn = () => [
  legS("10:45:28", "10:45:30", PT(-800, -1700), PT(-800, -1500), 199),
  legS("10:45:30", "10:49:48", PT(-800, -1500), PT(0, 0), 1647),
];
const fastDriveIn = () => [legS("10:45:00", "10:49:00", PT(-1000, -2000), PT(0, 0), 2667)];   // 40 km/h
const pathOf = (...legs) => ({ segments: [{ legs: legs.flat() }] });
const runBracket = (dayPath) => {
  const s = bracketStop();
  const out = markMovementByPace([s], dayPath);
  return { s, out };
};
const assertSpared = ({ s, out }) => {
  assert.notEqual(s.is_movement, true, "a real stop between two drives must stay a stop");
  assert.match(s.movement_spared_reason, /arrived by vehicle and left by vehicle/);
  assert.equal(out.kept.length, 1);
  assert.equal(out.demoted.length, 0);
};
const assertDemoted = ({ s, out }) => {
  assert.equal(s.is_movement, true);
  assert.equal(s.movement_spared_reason, undefined);
  assert.equal(out.demoted.length, 1);
};

test("a stop between a 23 km/h city drive in and a drive away that starts ~33 s before the window ends is kept", () => {
  // One slow street leg in, on-foot legs inside, then a 989 m leg at
  // 29.4 km/h starting 33 s before the end and a 752 m leg at 25.5 km/h.
  const dayPath = pathOf(
    slowCityDriveIn(), footB(), footC(),
    legS("11:08:27", "11:10:28", PT(420, 260), PT(1160, 880), 989),
    legS("11:10:28", "11:12:14", PT(1160, 880), PT(1760, 1300), 752),
  );
  const r = runBracket(dayPath);
  assertSpared(r);
  assert.ok(r.s.pace_kmh >= 1.8, "it really did clear the walking-pace test");
  assert.equal(_internal.vehicleBracketed(dayPath, msS(W0), msS(W1)), true);
});

test("only the departure rule is needed: a fast drive in, a departure leg that starts in the window's last seconds", () => {
  // Old failure (b) alone: the 29.4 km/h departure counted as a leg INSIDE the window.
  const dayPath = pathOf(
    fastDriveIn(), footB(), footC(),
    legS("11:08:27", "11:10:28", PT(420, 260), PT(1160, 880), 989),
  );
  assertSpared(runBracket(dayPath));
});

test("only the slow-leg rule is needed: a 23 km/h street leg in, a plain fast drive away", () => {
  // Old failure (a) alone: 1647 m at 23.0 km/h is under the 25 km/h line.
  const dayPath = pathOf(
    slowCityDriveIn(), footB(), footC(),
    legS("11:09:00", "11:13:00", PT(420, 260), PT(1700, 1700), 3000),     // 45 km/h, after the window
  );
  assertSpared(runBracket(dayPath));
});

test("an arrival leg that ends seconds inside the window is the arrival, not the window", () => {
  // Mirror of (b): the drive in ends 30 s after the window's start.
  const dayPath = pathOf(
    legS("10:47:00", "10:50:41", PT(-1000, -2000), PT(0, 0), 2300),       // 37 km/h, 30 s of it inside
    footB(), footC(),
    legS("11:09:00", "11:13:00", PT(420, 260), PT(1700, 1700), 3000),
  );
  assertSpared(runBracket(dayPath));
});

test("a drive in that is short and slow (600 m at 20 km/h) is not a vehicle leg", () => {
  // Under 25 km/h AND under a kilometre: a jog or a crowded pavement, not a car.
  const dayPath = pathOf(
    legS("10:47:00", "10:48:48", PT(-300, -500), PT(0, 0), 600),
    footB(), footC(),
    legS("11:09:00", "11:13:00", PT(420, 260), PT(1700, 1700), 3000),
  );
  const r = runBracket(dayPath);
  assertDemoted(r);
  assert.equal(_internal.vehicleBracketed(dayPath, msS(W0), msS(W1)), false);
});

test("a fast leg just under a kilometre (990 m at 17.8 km/h) is not a vehicle leg either", () => {
  const dayPath = pathOf(
    legS("10:46:00", "10:49:20", PT(-500, -800), PT(0, 0), 990),          // 990 m in 200 s = 17.8 km/h
    footB(), footC(),
    legS("11:09:00", "11:13:00", PT(420, 260), PT(1700, 1700), 3000),
  );
  assert.equal(_internal.vehicleBracketed(dayPath, msS(W0), msS(W1)), false);
});

test("a long leg below the slow line (13 km/h over 2 km) is not a vehicle leg", () => {
  const dayPath = pathOf(
    legS("10:40:56", "10:50:10", PT(-1300, -1500), PT(0, 0), 2000),       // 12.99 km/h
    footB(), footC(),
    legS("11:09:00", "11:13:00", PT(420, 260), PT(1700, 1700), 3000),
  );
  const r = runBracket(dayPath);
  assertDemoted(r);
});

test("a slow vehicle leg only on one side is not a bracket", () => {
  // Arrived by a 23 km/h street drive, but nothing vehicle-like leaves.
  const dayPath = pathOf(
    slowCityDriveIn(), footB(), footC(),
    legS("11:09:00", "11:17:00", PT(420, 260), PT(900, 700), 700),        // 5.3 km/h: walking on
  );
  assertDemoted(runBracket(dayPath));
});

test("gridlock inside the window is still not a stop, even with a slow-vehicle arrival", () => {
  // A 42 km/h leg WHOLLY inside the window means the user never left the car.
  const dayPath = pathOf(
    slowCityDriveIn(),
    footB(),
    legS("10:54:00", "10:56:00", PT(180, 150), PT(1400, 600), 1400),      // 42 km/h, wholly inside
    legS("10:58:00", "11:08:10", PT(1400, 600), PT(1750, 700), 390),
    legS("11:09:00", "11:13:00", PT(1750, 700), PT(1700, 1700), 3000),
  );
  const r = runBracket(dayPath);
  assertDemoted(r);
  assert.equal(_internal.vehicleBracketed(dayPath, msS(W0), msS(W1)), false);
});

test("a departure leg with 60% of it inside the window is the window's own driving: gridlock, not a stop", () => {
  // 300 s leg at 45 km/h starting 180 s before the end: most of it is INSIDE.
  const dayPath = pathOf(
    fastDriveIn(), footB(), footC("11:05:30"),
    legS("11:06:00", "11:11:00", PT(420, 260), PT(1700, 1700), 3750),
  );
  const r = runBracket(dayPath);
  assertDemoted(r);
  assert.equal(_internal.vehicleBracketed(dayPath, msS(W0), msS(W1)), false);
});

test("the same departure with only 40% inside the window is the departure: the stop is kept", () => {
  // 300 s leg starting 120 s before the end.
  const dayPath = pathOf(
    fastDriveIn(), footB(), footC("11:06:30"),
    legS("11:07:00", "11:12:00", PT(420, 260), PT(1700, 1700), 3750),
  );
  assertSpared(runBracket(dayPath));
});

test("a window whose only on-foot leg is mostly outside it is read as before, not abstained on", () => {
  // No leg of the window's own (the one walking leg is 27% inside): the guard falls
  // back to what overlaps, so a slow leg still lets the bracket decide...
  const dayPath = pathOf(
    fastDriveIn(),
    legS("11:06:00", "11:17:00", PT(0, 0), PT(500, 300), 700),            // 3.8 km/h walk, 180 s of 660 s inside
    legS("11:17:00", "11:22:00", PT(500, 300), PT(1700, 1700), 3750),
  );
  assert.equal(_internal.vehicleBracketed(dayPath, msS(W0), msS(W1)), true);
  // ...and a fast fringe leg with nothing on foot is still driving, not a stop.
  const drivingOnly = pathOf(
    fastDriveIn(),
    legS("11:07:00", "11:12:00", PT(0, 0), PT(1700, 1700), 3750),         // 45 km/h, 40% inside
  );
  assert.equal(_internal.vehicleBracketed(drivingOnly, msS(W0), msS(W1)), false);
});

// --- a drive the phone mostly did not see is still a drive ---------------------------
// The case (synthetic places): home until 18:10, dinner 18.3 km away from 19:09, the drive between
// them seen only as holes (the map-matcher was down, so the day path carries no routed `legs`, only
// the jumps between fixes). crossingPaceMPerH read legs alone, found none, and fell to the walking
// floor: 297 minutes demanded for a 59-minute gap, and the reconciler took 211 minutes out of the
// afternoon at home and cut the dinner to one minute. The holes say how fast the user could go:
// 4 to 5 km in five minutes.

const hpMs = (hhmm) => Date.parse(`2023-12-18T${hhmm}:00-04:47`);
const HP_HOME = fakeAt(0, 0);
const HP_DINNER = fakeAt(18300, 220);

// A hpHole as day-path writes it: its bounding fixes' times and the metres between them.
const hpHole = (t0, t1, m) => ({ start_ms: hpMs(t0), end_ms: hpMs(t1), m });

// The drive: 18:12 to 18:46, every five minutes a jump of 4 to 5 km.
function hpDriveHoles() {
  return [hpHole("18:12", "18:17", 4000), hpHole("18:17", "18:22", 5000), hpHole("18:22", "18:27", 5000), hpHole("18:27", "18:32", 4000)];
}

const hpStop = (id, name, from, to, p, source) => ({
  id, start: from, end: to, start_ts_ms: hpMs(from), end_ts_ms: hpMs(to),
  duration_min: Math.round((hpMs(to) - hpMs(from)) / 60000),
  lat: p.lat, lon: p.lon, pattern: "dwell",
  place: { name, source, confidence: 0.9 }, photos: [], companions: [],
});
const hpHomeStop = () => hpStop("s-home", "Home Example", "13:50", "18:10", HP_HOME, "user_confirmed");
const hpDinnerStop = () => hpStop("s-dinner", "Dinner Example", "19:09", "19:38", HP_DINNER, "osm_overpass");

const hpNoLegs = (holes) => ({ segments: [{ legs: [], holes }] });

test("holes with no routed legs give the pace he drove, not the walking floor", () => {
  const pace = crossingPaceMPerH(hpNoLegs(hpDriveHoles()), hpMs("18:10"), hpMs("19:09"));
  assert.ok(pace > RECONCILE_PACE_M_PER_H * 5, `expected a drive's pace, got ${pace} m/h`);
  assert.ok(pace <= 130_000, `capped at ground speed, got ${pace}`);
});

test("a drive seen only as holes does not eat the stops either side of it", () => {
  const stops = [hpHomeStop(), hpDinnerStop()];
  const { adjustments } = reconcileStopTimeline(stops, hpNoLegs(hpDriveHoles()));
  assert.equal(adjustments.length, 0, "59 minutes covers an 18 km drive: nothing to reconcile");
  assert.equal(stops[0].end, "18:10");
  assert.equal(stops[0].duration_min, 260);
  assert.equal(stops[1].start, "19:09");
  assert.equal(stops[1].duration_min, 29);
});

test("the same gap with no holes and no legs is still billed as a walk", () => {
  // Evidence, not optimism: silence must not buy a hpStop a free pass.
  assert.equal(crossingPaceMPerH(hpNoLegs([]), hpMs("18:10"), hpMs("19:09")), RECONCILE_PACE_M_PER_H);
  const stops = [hpHomeStop(), hpDinnerStop()];
  const { adjustments } = reconcileStopTimeline(stops, hpNoLegs([]));
  assert.equal(adjustments.length, 1);
  assert.ok(stops[0].duration_min < 260, "the earlier hpStop pays for a crossing nothing shows");
});

test("a slow hpHole is no evidence of a drive", () => {
  // a phone left quiet for an hour 3 km on: 3 km/h, under the floor
  const slow = [hpHole("18:17", "19:17", 3000)];
  assert.equal(crossingPaceMPerH(hpNoLegs(slow), hpMs("18:10"), hpMs("19:09")), RECONCILE_PACE_M_PER_H);
});

test("a hpHole under a minute long is a deferred upload, not a speed", () => {
  const artifact = [{ start_ms: hpMs("18:17"), end_ms: hpMs("18:17") + 20_000, m: 2000 }];
  assert.equal(crossingPaceMPerH(hpNoLegs(artifact), hpMs("18:10"), hpMs("19:09")), RECONCILE_PACE_M_PER_H);
});

test("a hpHole outside the gap is not read", () => {
  const elsewhere = [hpHole("20:47", "20:52", 5000)];
  assert.equal(crossingPaceMPerH(hpNoLegs(elsewhere), hpMs("18:10"), hpMs("19:09")), RECONCILE_PACE_M_PER_H);
});

test("a glitch of 5 km in a minute is capped at ground speed", () => {
  const glitch = [hpHole("18:17", "18:18", 5000)];
  const pace = crossingPaceMPerH(hpNoLegs(glitch), hpMs("18:10"), hpMs("19:09"));
  assert.equal(pace, 130_000);
});

test("JORI_CROSSING_HOLES=0 reads the routed legs alone", () => {
  const old = process.env.JORI_CROSSING_HOLES;
  process.env.JORI_CROSSING_HOLES = "0";
  try {
    assert.equal(crossingPaceMPerH(hpNoLegs(hpDriveHoles()), hpMs("18:10"), hpMs("19:09")), RECONCILE_PACE_M_PER_H);
  } finally {
    if (old === undefined) delete process.env.JORI_CROSSING_HOLES; else process.env.JORI_CROSSING_HOLES = old;
  }
});
