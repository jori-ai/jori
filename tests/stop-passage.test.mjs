// stop-passage.test.mjs — two questions the user got in one afternoon, both
// answerable from the data before asking (synthetic coordinates, similar geometry):
//
//   a short window  walk home from lunch → geometry alone: PASSAGE
//   a longer window  a sunset walk in a park → geometry INCONCLUSIVE
//                (a 7-minute GPS silence), the photos are read → walk
//
// Plus the guards: a real rest stays a stop, one photo + silence is not a rest.
// Run: node --test tests/stop-passage.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pointsFrom, classifyWindow, STOP_MIN } from "../lib/stop-passage.mjs";
import { buildState, judgeWindow } from "../lib/stop-passage-jev.mjs";

// Synthetic coordinates: metres east/north of an obviously fake origin, so the
// fixtures keep the real traces' geometry without pinning a real place.
const ORIGIN = [12.3456, -65.4321];
const M_PER_DEG = 6371000 * Math.PI / 180;
const fakePt = (e, n) => { const lat = ORIGIN[0] + n / M_PER_DEG; return [lat, ORIGIN[1] + e / (M_PER_DEG * Math.cos(lat * Math.PI / 180))]; };
const fakeAt = (e, n) => { const [lat, lon] = fakePt(e, n); return { lat, lon }; };
const fakeRow = (e, n) => { const [latitude, longitude] = fakePt(e, n); return { latitude, longitude }; };

const fix = (t, lat, lon, acc, activity) => ({ arrived_at: `2023-10-10T${t}Z`, latitude: lat, longitude: lon, accuracy_m: acc, activity });
const photo = (t, lat, lon, labels = []) => ({ taken_at: `2023-10-10T${t}Z`, latitude: lat, longitude: lon, self_captured: true, labels, media_type: "photo" });

// Raw rows from location_history (UTC; local = +3h). Duplicate uploads kept on purpose.
const LUNCH_TO_AIRBNB = [
  fix("11:42:15", ...fakePt(0, 0), 20, "stationary"),
  fix("11:44:18", ...fakePt(13.89, -2.57), 23, "stationary"),
  fix("11:44:33", ...fakePt(9.46, -2.93), 11, "stationary"),
  fix("11:47:59", ...fakePt(151.71, 1.42), 22, "walking"),
  fix("11:48:18", ...fakePt(174.27, -1.64), 19, "walking"),
  fix("11:48:21", ...fakePt(174.27, -1.64), 14, "walking"),
  fix("11:51:53", ...fakePt(337.04, 4.21), 15, "walking"),
  fix("11:55:44", ...fakePt(439.76, -114.04), 15, "walking"),
  fix("12:00:55", ...fakePt(636.46, -72.82), 12, "walking"),
  fix("12:00:55", ...fakePt(636.46, -72.82), 12, "walking"),
  fix("12:17:45", ...fakePt(637.57, -64.94), 5, "unknown"),
  fix("12:18:26", ...fakePt(852.68, -111.05), 1414, "stationary"), // cell tower — ignored
];

const SUNSET_FIXES = [
  fix("14:42:45", ...fakePt(548.43, -82.99), 15, "walking"),
  fix("14:48:53", ...fakePt(430.68, 24.61), 16, "walking"),
  fix("14:52:41", ...fakePt(339.43, 162.59), 23, "walking"),
  fix("14:54:59", ...fakePt(425.38, 258.09), 17, "walking"),
  fix("14:56:55", ...fakePt(426.06, 223.74), 8, "unknown"),
  fix("15:04:10", ...fakePt(-429.40, 887.72), 135, "walking"), // too loose — ignored
  fix("15:09:22", ...fakePt(112.61, 397.42), 41, "walking"),
  fix("15:09:25", ...fakePt(93.66, 404.35), 10, "walking"),
  fix("15:09:29", ...fakePt(92.45, 397.92), 5, "walking"),
  fix("15:10:29", ...fakePt(77.14, 403.83), 5, "unknown"),
  fix("15:10:32", ...fakePt(69.74, 431.73), 5, "unknown"),
  fix("15:13:24", ...fakePt(-148.63, 620.89), 63, "walking"),
  fix("15:23:34", ...fakePt(-2.28, 489.59), 5, "walking"),
  fix("15:30:04", ...fakePt(285.39, 259.80), 50, "walking"),
  fix("15:33:32", ...fakePt(356.23, 272.35), 49, "walking"),
  fix("15:36:14", ...fakePt(390.53, 258.10), 4, "walking"),
  fix("15:42:21", ...fakePt(428.13, 53.51), 19, "walking"),
  fix("15:48:00", ...fakePt(642.20, -97.36), 16, "walking"),
];
const SUNSET = ["afterglow", "dusk", "horizon", "ocean", "pier", "sea", "sky", "sunset", "water"];
const SUNSET_PHOTOS = [
  photo("15:10:15", ...fakePt(65.14, 419.84), SUNSET),
  photo("15:10:19", ...fakePt(64.77, 427.27), SUNSET),
  photo("15:10:24", ...fakePt(77.07, 424.04), SUNSET),
  photo("15:11:11", ...fakePt(108.37, 440.27), [...SUNSET, "beach", "shore"]),
  photo("15:11:22", ...fakePt(80.77, 441.86), [...SUNSET, "beach", "shore"]),
  photo("15:15:56", ...fakePt(-29.59, 555.43), []),
];

test("walk home from lunch (14:51–14:59) is a passage on geometry alone", () => {
  const points = pointsFrom({ fixes: LUNCH_TO_AIRBNB });
  const r = classifyWindow({ points, start: "2023-10-10T11:51:34Z", end: "2023-10-10T12:00:34Z" });
  assert.equal(r.verdict, "passage", r.reason);
  assert.ok(r.features.longest_hidden_min < STOP_MIN);
  assert.equal(r.features.moving_share, 1);
});

test("sunset walk (18:04–18:28) is inconclusive on geometry: a 7-min silence could hide a stop", () => {
  const points = pointsFrom({ fixes: SUNSET_FIXES, photos: SUNSET_PHOTOS });
  const r = classifyWindow({ points, start: "2023-10-10T15:04:25Z", end: "2023-10-10T15:28:50Z" });
  assert.equal(r.verdict, "inconclusive", r.reason);
  assert.ok(r.features.longest_rest_min < 2, "the photo stop at 18:10 is a pause, not a rest");
  assert.ok(r.features.longest_hidden_min >= STOP_MIN);
  assert.equal(r.features.photos_in_window, 6);
});

test("one photo followed by silence is not an observed rest", () => {
  // Photo 110 m past the last fix, then 8 quiet minutes ending 55 m further on.
  const points = pointsFrom({ fixes: [fix("09:59:00", 32.0, 34.0, 5, "walking"), fix("10:08:00", 32.0015, 34.0, 5, "walking")],
    photos: [photo("10:00:00", 32.001, 34.0)] });
  const r = classifyWindow({ points, start: "2023-10-10T09:59:30Z", end: "2023-10-10T10:07:30Z" });
  assert.equal(r.features.longest_rest_min, 0);
  assert.notEqual(r.verdict, "rest");
});

test("a real 20-minute sit stays a stop", () => {
  const fixes = [fix("08:59:00", 32.0, 34.0, 10, "walking")];
  for (let m = 2; m <= 22; m += 4) fixes.push(fix(`09:${String(m).padStart(2, "0")}:00`, 32.03, 34.02, 8, "stationary"));
  fixes.push(fix("09:25:00", 32.04, 34.03, 10, "walking"));
  const r = classifyWindow({ points: pointsFrom({ fixes }), start: "2023-10-10T09:01:00Z", end: "2023-10-10T09:21:00Z" });
  assert.equal(r.verdict, "rest");
});

test("too few points is inconclusive, never a passage", () => {
  const r = classifyWindow({ points: pointsFrom({ fixes: [fix("08:59:00", 32, 34, 5, "walking")] }), start: "2023-10-10T09:00:00Z", end: "2023-10-10T09:09:00Z" });
  assert.equal(r.verdict, "inconclusive");
});

test("Jev state carries the photos and movement in words, not raw coordinates", () => {
  const points = pointsFrom({ fixes: SUNSET_FIXES, photos: SUNSET_PHOTOS });
  const { features } = classifyWindow({ points, start: "2023-10-10T15:04:25Z", end: "2023-10-10T15:28:50Z" });
  const st = buildState({ start: "2023-10-10T15:04:25Z", end: "2023-10-10T15:28:50Z", tz: "Europe/Athens", features,
    areaName: "פארק לדוגמה", photos: SUNSET_PHOTOS, calendar: [], messages: [] });
  assert.equal(st.window.from, "18:04");
  assert.equal(st.photos.length, 6);
  assert.ok(st.photos[0].shows.includes("sunset"));
  assert.match(st.movement.motion_sensor, /moving/);
  assert.ok(!JSON.stringify(st).includes("32.05"), "no raw coordinates");
});

const fakeDecide = (pick, confidence, threshold = 0.9) => async (o) => {
  const it = o.interpret({ kind: { choice: pick } });
  if (confidence >= threshold) return { value: it.value, used: "jev", jev: { confidence } };
  return { value: await o.legacy(), used: "legacy", jev: { confidence } };
};

test("Jev walk at or above threshold → passage; stop/unclear/low confidence → ask", async () => {
  assert.equal((await judgeWindow({ id: "x", state: {}, decideImpl: fakeDecide("walk", 0.95) })).decision, "passage");
  assert.equal((await judgeWindow({ id: "x", state: {}, decideImpl: fakeDecide("walk", 0.7) })).decision, "ask");
  assert.equal((await judgeWindow({ id: "x", state: {}, decideImpl: fakeDecide("stop", 0.97) })).decision, "ask");
  assert.equal((await judgeWindow({ id: "x", state: {}, decideImpl: fakeDecide("unclear", 0.97) })).decision, "ask");
});

test("a window that runs straight into a stay reports it, so the caller can require it be recorded", () => {
  // The walk home: the rental stay starts seconds after the asked window.
  const points = pointsFrom({ fixes: LUNCH_TO_AIRBNB });
  const r = classifyWindow({ points, start: "2023-10-10T11:51:34Z", end: "2023-10-10T12:00:34Z" });
  assert.equal(r.verdict, "passage");
  assert.ok(r.features.arrival_stay, "arrival stay at the Airbnb reported");
  assert.equal(r.features.arrival_stay.start, "2023-10-10T12:00:55.000Z");
  // Leaving lunch ends ~7 min before the window: not an edge.
  assert.equal(r.features.departure_stay, null);
});

// One short stay, answered "Just passing through": two untagged
// fixes a few seconds apart mid-walk, then several quiet minutes ending a
// short way on. The old rule stretched that pair across the silence into
// a rest of several minutes.
const fix7 = (t, lat, lon, acc, activity) => ({ arrived_at: `2023-10-11T${t}Z`, latitude: lat, longitude: lon, accuracy_m: acc, activity });
const EVENING_WALK = [
  fix7("15:40:51", ...fakePt(640.19, -78.86), 11, "unknown"),
  fix7("15:40:54", ...fakePt(640.19, -78.86), 10, "stationary"),
  fix7("15:50:05", ...fakePt(414.37, -81.87), 20, "unknown"),
  fix7("15:54:25", ...fakePt(344.31, -209.04), 16, "walking"),
  fix7("15:55:34", ...fakePt(330.93, -220.66), 92, "walking"),
  fix7("15:55:38", ...fakePt(323.53, -232.10), 7, "unknown"),
  fix7("15:56:00", ...fakePt(311.23, -238.35), 7, "unknown"),
  fix7("16:05:31", ...fakePt(274.46, -372.06), 9, "walking"),
  fix7("16:13:22", ...fakePt(409.68, -135.29), 9, "walking"),
  fix7("16:13:26", ...fakePt(407.35, -120.11), 5, "walking"),
  fix7("16:15:43", ...fakePt(425.44, -88.65), 24, "unknown"),
  fix7("16:15:48", ...fakePt(415.05, -84.03), 11, "stationary"),
  fix7("16:17:54", ...fakePt(465.50, -36.24), 21, "walking"),
  fix7("16:20:01", ...fakePt(552.77, -101.33), 18, "walking"),
  fix7("16:22:02", ...fakePt(630.51, -65.14), 16, "walking"),
];

test("two fixes seconds apart do not stretch across a long silence into a rest", () => {
  const r = classifyWindow({ points: pointsFrom({ fixes: EVENING_WALK }), start: "2023-10-11T15:50:04Z", end: "2023-10-11T16:20:35Z" });
  assert.equal(r.verdict, "inconclusive", r.reason);
  assert.ok(r.features.longest_rest_min < STOP_MIN, `rest ${r.features.longest_rest_min}`);
  assert.ok(r.features.longest_hidden_min >= STOP_MIN, "the silence goes to Jev as possible standing time");
});

test("a stationary tag inside the run still lets the silence after it count as rest", () => {
  const fixes = EVENING_WALK.map((f) => (f.arrived_at.endsWith("15:56:00Z") ? { ...f, activity: "stationary" } : f));
  const r = classifyWindow({ points: pointsFrom({ fixes }), start: "2023-10-11T15:50:04Z", end: "2023-10-11T16:20:35Z" });
  assert.equal(r.verdict, "rest", r.reason);
});

test("a lone point between two silences can hide a stop across both (2023-10-11 print shop)", () => {
  // A walk of 160 m out, one fix at the counter, then a walk
  // of 184 m on. Pairwise each silence is 4.6 min; across the fix it is ~9.
  const fx = (t, lat, lon, acc, a) => ({ arrived_at: `2023-10-11T${t}Z`, latitude: lat, longitude: lon, accuracy_m: acc, activity: a });
  const points = pointsFrom({ fixes: [
    fx("06:22:42", ...fakePt(293.00, -39.08), 14, "walking"),
    fx("06:29:15", ...fakePt(206.01, -314.33), 16, "unknown"),
    fx("06:36:04", ...fakePt(283.93, -126.71), 16, "walking"),
    fx("06:44:44", ...fakePt(621.74, -70.88), 4, "walking"),
  ] });
  const r = classifyWindow({ points, start: "2023-10-11T06:24:01Z", end: "2023-10-11T06:40:24Z" });
  assert.notEqual(r.verdict, "passage", r.reason);
  assert.ok(r.features.longest_hidden_min >= STOP_MIN, JSON.stringify(r.features));
});

// ---------------------------------------------------------------------------
// The routine walk from home (2023-11-25): a 13-minute iOS visit in the middle
// of a short loop out of the house and back on foot was asked about ("where was
// this?"). homeLoopVerdict calls it part of the walk; while the walk is still
// out it holds, so nobody is asked mid-walk.
// ---------------------------------------------------------------------------
import { homeLoopVerdict } from "../lib/stop-passage.mjs";
import { createRequire } from "node:module";
const { homeLoopConfig } = createRequire(import.meta.url)("../lib/day-excursions.js");

{
  const LOOP_CFG = homeLoopConfig({ routineWalk: { homes: ["Home (Example)"], companion: "Dog" },
    entries: [{ name: "Home (Example)", kind: "home", ...fakeAt(20, -70) }] });
  const z = (hms) => `2023-11-24T${hms}Z`;
  const fx = (hms, e, n, acc, activity) => ({ arrived_at: z(hms), ...fakeRow(e, n), accuracy_m: acc, activity });
  const vr = (id, hms, dep, e, n, acc, place_type) => ({ id, arrived_at: z(hms), departed_at: dep ? z(dep) : null, ...fakeRow(e, n), accuracy_m: acc, place_type });
  const FIXES = [
    fx("21:45:59", 1.05, 8.27, 3, "unknown"), fx("21:46:54", 0, 0, 13, "unknown"), fx("21:49:10", 1.5, -2, 10, "stationary"),
    fx("22:25:31", 78.46, 53.18, 26, "walking"), fx("22:28:07", 123.69, 129.09, 15, "walking"), fx("22:37:07", 510.04, 308.41, 21, "walking"),
    fx("22:44:24", 309.66, 114.28, 14, "walking"), fx("22:47:05", 178.71, 54.24, 28, "walking"),
    fx("22:49:34", 63.84, 33.62, 25, "walking"), fx("22:52:20", 10.15, 7.57, 17, "unknown"),
  ];
  const VISITS = [
    vr("home-1", "21:32:38", "22:28:32", -4.7, -12.7, 2, "named"),
    vr("walk-1", "22:28:55", "22:42:07", 380.8, 53.2, 119, "address"),
    vr("home-2", "22:48:16", null, -2.3, -25.5, 21, "named"),
  ];
  const W = { start: z("22:28:55"), end: z("22:42:07"), visitId: "walk-1", cfg: LOOP_CFG };

  test("home loop: a visit on the routine walk is part of it (passage)", () => {
    const r = homeLoopVerdict({ ...W, fixes: FIXES, visits: VISITS, now: Date.parse(z("23:29:00")) });
    assert.equal(r && r.verdict, "passage", JSON.stringify(r));
    assert.match(r.reason, /walk from Home \(Example\) and back/);
    assert.ok(r.loop.away_m > 580 && r.loop.away_m < 610);
  });

  test("home loop: still out on the walk, the question waits (hold)", () => {
    const soFar = FIXES.filter(f => f.arrived_at <= z("22:44:30"));
    const r = homeLoopVerdict({ ...W, fixes: soFar, visits: VISITS.slice(0, 2), now: Date.parse(z("22:45:00")) });
    assert.equal(r && r.verdict, "hold", JSON.stringify(r));
    const late = homeLoopVerdict({ ...W, fixes: soFar, visits: VISITS.slice(0, 2), now: Date.parse(z("23:59:00")) });
    assert.equal(late, null, "past what a routine walk could be, it is judged as before");
  });

  test("home loop: a row out there that names its place, or no config, is not the walk", () => {
    const named = VISITS.concat([vr("cafe", "22:39:00", "22:41:00", 500, 80, 10, "user-confirmed")]);
    assert.equal(homeLoopVerdict({ ...W, fixes: FIXES, visits: named, now: Date.parse(z("23:29:00")) }), null);
    assert.equal(homeLoopVerdict({ ...W, cfg: null, fixes: FIXES, visits: VISITS }), null);
    const driven = FIXES.map(f => f.activity === "walking" ? { ...f, activity: "driving" } : f);
    assert.equal(homeLoopVerdict({ ...W, fixes: driven, visits: VISITS, now: Date.parse(z("23:29:00")) }), null);
  });
}

// ---------------------------------------------------------------------------
// A short stop must not be withdrawn on the strength of the leg in or out of it.
// 2023-12-01, a short errand: the phone's visit row said stationary 9.6 min, one fix
// sat at the shop, and the first driving fix OF THE DRIVE AWAY landed on the row's
// closing second 170 m on. Counted inside the window it read "covered 170 m, 100%
// moving" and the stop was withdrawn as a passage. Synthetic geometry again.
// ---------------------------------------------------------------------------
{
  const WIN = { start: "2023-10-10T09:00:00Z", end: "2023-10-10T09:08:30Z" };
  const CENTER = fakeAt(2, 3); // where the visit detector put the stay
  const SHOP_RUN = [
    fix("08:58:46", ...fakePt(296.01, 80.80), 2, "driving"),   // the way in (as far back as the real trace: the silences stay under 5 min)
    fix("09:03:40", ...fakePt(0, 0), 23, "unknown"),     // the window's own fix, at the shop
    fix("09:08:30", ...fakePt(-167.08, -52.05), 5, "driving"),    // the way out, on the closing second
  ];

  test("short stop: without the visit's centre the geometry reads it as before (nothing else changes)", () => {
    const r = classifyWindow({ points: pointsFrom({ fixes: SHOP_RUN }), ...WIN });
    assert.equal(r.verdict, "passage", "the old shape, kept for callers that have no centre");
    assert.equal(r.features.dwell_at_row, false);
    assert.equal(r.features.edge_fixes_set_aside, 0);
  });

  test("short stop: a fix of its own at the visit's spot makes the fix on the way out the leg, not the window", () => {
    const r = classifyWindow({ points: pointsFrom({ fixes: SHOP_RUN }), ...WIN, center: CENTER });
    assert.equal(r.verdict, "inconclusive", r.reason);
    assert.equal(r.features.dwell_at_row, true);
    assert.equal(r.features.edge_fixes_set_aside, 1);
    assert.equal(r.features.points_in_window, 1);
    assert.equal(r.features.spread_m, 0, "the drive away is not ground covered inside the stop");
    assert.equal(r.features.moving_share, null);
  });

  test("a drive is still a passage: its inside fix is a driving one, so there is no dwell", () => {
    const drive = [
      fix("08:58:50", ...fakePt(417.37, 136.05), 5, "driving"),
      fix("09:03:40", ...fakePt(0, 0), 8, "driving"),
      fix("09:08:30", ...fakePt(-391.39, -134.15), 5, "driving"),
    ];
    const r = classifyWindow({ points: pointsFrom({ fixes: drive }), ...WIN, center: CENTER });
    assert.equal(r.features.dwell_at_row, false);
    assert.equal(r.verdict, "passage", r.reason);
  });

  test("a walk past the spot is still a passage: a walking fix there is the walk itself", () => {
    const walk = [
      fix("08:59:10", ...fakePt(259.70, 69.91), 10, "walking"),
      fix("09:03:40", ...fakePt(0, 0), 10, "walking"),
      fix("09:07:30", ...fakePt(-244.73, -85.36), 10, "walking"),
    ];
    const r = classifyWindow({ points: pointsFrom({ fixes: walk }), ...WIN, center: CENTER });
    assert.equal(r.features.dwell_at_row, false);
    assert.equal(r.verdict, "passage", r.reason);
  });

  test("a walk in does not turn a dwell into a passage (2023-11-17 restaurant, confirmed by the user)", () => {
    const shop = [
      fix("08:59:00", ...fakePt(435.07, 141.07), 15, "walking"),
      fix("09:01:20", ...fakePt(79.64, 58.49), 16, "walking"),  // on the way in, 90 m off: a moving fix inside the window
      fix("09:05:55", ...fakePt(10, 20), 32, "unknown"),   // at the shop
      fix("09:08:30", ...fakePt(-189.27, 18.91), 22, "walking"),  // leaving, on the closing second
    ];
    const old = classifyWindow({ points: pointsFrom({ fixes: shop }), ...WIN });
    assert.equal(old.verdict, "passage", "geometry alone reads 100% of the tags moving");
    const r = classifyWindow({ points: pointsFrom({ fixes: shop }), ...WIN, center: CENTER });
    assert.equal(r.verdict, "inconclusive", r.reason);
    assert.match(r.reason, /visit detector/);
  });

  test("a rest the geometry observes is still a rest, centre or not", () => {
    const sit = [fix("08:59:30", ...fakePt(0, 0), 8, "stationary"), fix("09:03:30", ...fakePt(-2.25, 0.34), 8, "stationary"),
      fix("09:07:30", ...fakePt(-1.05, -0.31), 8, "stationary"), fix("09:11:00", ...fakePt(-308.70, -95.24), 10, "walking")];
    const r = classifyWindow({ points: pointsFrom({ fixes: sit }), ...WIN, center: CENTER });
    assert.equal(r.verdict, "rest");
  });

  test("Jev is told about the dwell only when there is one", () => {
    const withDwell = classifyWindow({ points: pointsFrom({ fixes: SHOP_RUN }), ...WIN, center: CENTER }).features;
    const without = classifyWindow({ points: pointsFrom({ fixes: SHOP_RUN }), ...WIN }).features;
    const a = buildState({ ...WIN, features: withDwell });
    const b = buildState({ ...WIN, features: without });
    assert.match(a.movement.phones_own_visit_detector, /recorded a stay here/);
    assert.equal(b.movement.phones_own_visit_detector, undefined);
  });
}
