// resolve-day-non-stop-walk.test.mjs — one city day (synthetic places).
//
// The summary said Restaurant Example → "walked 10 miles" → Bakery chain, and the Bakery chain block
// carried every photo of the afternoon. Two bugs:
//   1. The Library (136 min) was flagged `user_non_stop` because a
//      22-min `[ask-gate same-stay]` row overlapped it — a row that says the user
//      was STILL there — and dropUndescribedNonStops deleted it.
//   2. The Old Town walk was four "not a stop" clusters; each was dropped
//      (correctly) and nothing replaced them, so the walk had no slot.
//
// Run: node --test tests/resolve-day-non-stop-walk.test.mjs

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
const { classifyStops, _internal } = require(path.join(ROOT, "lib/resolve-day.js"));
const { dropUndescribedNonStops } = _internal;

const T = (hhmm) => Date.parse(`2023-10-16T${hhmm}:00Z`);
const iso = (hhmm) => `2023-10-16T${hhmm}:00+00:00`;

function segStop(startHm, endHm, lat, lon, name) {
  return { start_ts_ms: T(startHm), end_ts_ms: T(endHm), centroid: { lat, lon },
           primary: { name, source: "osm_overpass", confidence: 0.5 } };
}

test("a same-stay non-stop row does not erase the stay it continues", () => {
  const [lib] = classifyStops([segStop("12:02", "14:18", ...PT(136.48, 130.80), "הספרייה לדוגמה")], {
    date: "2023-10-16", knownStopsEntries: [],
    userConfirmed: [{ id: "2fb30916", place_type: "non-stop", place_name: "(photo-inferred)",
      arrived_at: iso("13:25"), departed_at: iso("13:48"), ...LLR(0.0, 0.0),
      notes: "[ask-gate same-stay] continues f6875322 from 2023-10-16T13:01:06+00:00" }],
  });
  assert.equal(lib.user_non_stop, false);
});

test("a non-stop row covering a sliver of a long stop does not flag it", () => {
  const [lib] = classifyStops([segStop("12:02", "14:18", ...PT(136.48, 130.80), "Library")], {
    date: "2023-10-16", knownStopsEntries: [],
    userConfirmed: [{ id: "x", place_type: "non-stop", place_name: null,
      arrived_at: iso("13:57"), departed_at: iso("14:18"), ...LLR(121.57, 147.38), notes: "" }],
  });
  assert.equal(lib.user_non_stop, false);
});

test("a non-stop row covering most of a stop still flags it", () => {
  const [cafe] = classifyStops([segStop("09:44", "10:35", ...PT(1868.21, -1265.98), "Coffee chain")], {
    date: "2023-10-16", knownStopsEntries: [],
    userConfirmed: [{ id: "332e59da", place_type: "non-stop", place_name: null,
      arrived_at: iso("09:27"), departed_at: iso("10:33"), ...LLR(1771.86, -1374.71), notes: "" }],
  });
  assert.equal(cafe.user_non_stop, true);
});

function stop(id, s, e, extra = {}) {
  return { id, start: s, end: e, start_ts_ms: T(s), end_ts_ms: T(e), duration_min: (T(e) - T(s)) / 60000,
           ...LL(1728.92, -1386.20), place: { name: id, source: "osm_overpass" }, photos: [], ...extra };
}

// A walking-pace path through the window (≈4 km/h).
function walkPath(from, to) {
  const legs = [];
  for (let t = T(from); t < T(to); t += 5 * 60_000) {
    legs.push({ t0: t, t1: t + 5 * 60_000, m: 330, ...LL(1747.71, -1017.19, "0"), ...LL(1728.92, -1386.20, "1") });
  }
  return { segments: [{ legs }] };
}

test("a long run of non-stops becomes a walk block that keeps its photos", async () => {
  const lunch = stop("lunch", "06:52", "08:47", { place: { name: "Restaurant Example", source: "user_confirmed" } });
  const bakery = stop("bakery", "11:03", "11:51", { place: { name: "Bakery chain", source: "spine_dwell" },
    photos: [{ uuid: "old-city", ts: "2023-10-16T09:17:00Z" }, { uuid: "cake", ts: "2023-10-16T11:27:00Z" }] });
  const stops = [
    lunch,
    stop("w1", "09:41", "09:42", { user_non_stop: true }),
    stop("cafe", "09:44", "10:35", { user_non_stop: true, photos: [{ uuid: "gate", ts: "2023-10-16T10:07:00Z" }] }),
    stop("w3", "10:39", "11:03", { user_non_stop: true }),
    bakery,
  ];
  const userConfirmed = [
    { place_type: "non-stop", place_name: null, arrived_at: iso("09:11"), departed_at: iso("09:27"), notes: "[passage-auto jev] jev: walk (1.00)" },
    { place_type: "non-stop", place_name: null, arrived_at: iso("09:27"), departed_at: iso("10:33"), notes: "" },
  ];
  const { dropped, walks } = await dropUndescribedNonStops(stops, {
    userConfirmed, dayPath: walkPath("09:11", "11:03"),
    resolvePoint: () => ({ neighborhood: "Old Town" }), features: async () => [], hm: (ms) => new Date(ms).toISOString().slice(11, 16),
  });
  assert.equal(dropped.length, 3);
  assert.equal(walks.length, 1);
  const walk = stops.find(s => s.excursion && s.excursion.non_stop_run);
  assert.ok(walk, "walk block emitted");
  assert.equal(walk.place.name, "Walk around Old Town");
  assert.equal(walk.start, "09:11");   // widened to the first non-stop row
  assert.equal(walk.end, "11:03");
  assert.deepEqual(stops.map(s => s.id), ["lunch", walk.id, "bakery"]);
  assert.deepEqual(walk.photos.map(p => p.uuid).sort(), ["gate", "old-city"]);
  assert.deepEqual(bakery.photos.map(p => p.uuid), ["cake"]);
});

// 2023-10-23: the fixes between two venues. A short
// walk back to the car, the drive to a mall (the phone's motion
// sensor says "driving"), then parked. A short sliver chained to the mall
// non-stop row across the drive and shipped as a "Walk around ..." title.
const T19 = (hms) => Date.parse(`2023-10-23T${hms}Z`);
const DRIVE_FIXES = [
  ["14:52:45", ...PT(390.75, -982.21), 4, "stationary", "visit"],
  ["14:52:52", ...PT(326.32, -937.19), 23, "walking"], ["14:57:09", ...PT(509.24, -1085.89), 4, "walking"],
  ["15:01:25", ...PT(441.53, -876.72), 5, "driving"], ["15:07:21", ...PT(-515.99, -588.27), 50, "driving"],
  ["15:09:33", ...PT(-787.48, -572.99), 5, "driving"], ["15:12:21", ...PT(-189.51, 1219.66), 5, "driving"],
  ["15:17:22", ...PT(714.49, 2949.91), 5, "driving"], ["15:23:46", ...PT(711.99, 3270.07), 5, "driving"],
  ["15:24:11", ...PT(1566.03, 3257.74), 5, "stationary", "visit"], ["15:28:47", ...PT(1566.03, 3257.74), 5, "driving"],
  ["15:33:37", ...PT(185.50, -1063.48), null, null, "visit"],      // photo-synthesized row, tagged at the market
  ["15:35:05", ...PT(1260.15, 3159.79), 28, "walking"],
].map(([t, lat, lon, acc, activity, kind]) => ({ ts: T19(t), lat, lon, acc, activity, kind: kind || "transit" }));

function stop19(id, s, e, extra = {}) {
  return { id, start: s, end: e, start_ts_ms: T19(`${s}:00`), end_ts_ms: T19(`${e}:00`),
           duration_min: (T19(`${e}:00`) - T19(`${s}:00`)) / 60000,
           ...LL(515.72, -1101.85), place: { name: id, source: "osm_overpass" }, photos: [], ...extra };
}

test("a run of non-stops chained across a drive is not a walk block (2023-10-23)", async () => {
  const lunchA = stop19("lunchA", "12:45", "14:49", { place: { name: "Sabich Example", source: "user_confirmed" } });
  const arena = stop19("arena", "15:48", "19:07", { place: { name: "Example Stadium", source: "user_confirmed" } });
  const stops = [lunchA, stop19("sliver", "14:52", "14:53", { user_non_stop: true }), arena];
  const userConfirmed = [
    { place_type: "non-stop", place_name: null, arrived_at: "2023-10-23T14:52:45+00:00", departed_at: "2023-10-23T15:01:35+00:00",
      notes: "[passage-auto geometry] no rest" },
    { place_type: "non-stop", place_name: null, arrived_at: "2023-10-23T15:24:11+00:00", departed_at: "2023-10-23T15:35:05+00:00",
      notes: "[passage-auto geometry] no rest" },
  ];
  const { dropped, walks } = await dropUndescribedNonStops(stops, {
    userConfirmed, dayPath: { segments: [{ legs: [] }] }, pings: DRIVE_FIXES,
    resolvePoint: () => ({ neighborhood: "שכונת דוגמה" }), features: async () => [], hm: (ms) => new Date(ms).toISOString().slice(11, 16),
  });
  assert.equal(walks.length, 0);
  assert.deepEqual(stops.map(s => s.id), ["lunchA", "arena"]);
  assert.equal(dropped.length, 1);
  assert.ok(dropped[0].not_a_walk && dropped[0].not_a_walk.walked_share < 0.1, JSON.stringify(dropped[0]));
});

test("walked share: a crawl in traffic the phone called driving is not walked", () => {
  const { walkedShareOfFixes } = _internal;
  const crawl = [["12:11:01", ...PT(1723.23, -853.28), "unknown"], ["12:18:55", ...PT(1634.15, -1089.37), "driving"],
                 ["12:26:36", ...PT(1247.42, -768.58), "driving"], ["12:33:38", ...PT(1058.77, -555.03), "driving"]]
    .map(([t, lat, lon, activity]) => ({ ts: T19(t), lat, lon, acc: 5, activity, kind: "transit" }));
  assert.ok(walkedShareOfFixes(crawl, T19("12:11:00"), T19("12:34:00")) < 0.2);
  const walk = crawl.map(p => ({ ...p, activity: "walking" }));
  assert.equal(walkedShareOfFixes(walk, T19("12:11:00"), T19("12:34:00")), 1);
  assert.equal(walkedShareOfFixes(null, 0, Infinity), null);           // no fixes handed in: no opinion
  assert.equal(walkedShareOfFixes(walk.slice(0, 2), T19("12:11:00"), T19("12:34:00")), null);  // under 500 m
});

test("walking fixes keep the walk block", async () => {
  const lunch = stop("lunch", "06:52", "08:47", { place: { name: "Restaurant Example", source: "user_confirmed" } });
  const bakery = stop("bakery", "11:03", "11:51", { place: { name: "Bakery chain", source: "spine_dwell" } });
  const stops = [lunch, stop("cafe", "09:44", "10:35", { user_non_stop: true }), bakery];
  const pings = [];
  for (let t = T("09:11"), i = 0; t <= T("11:03"); t += 2 * 60_000, i++) {
    const leg = i % 20 < 10 ? i % 20 : 20 - (i % 20);   // up the street and back, ~130 m every 2 min
    const o = fakeAt(0, 0);
    pings.push({ ts: t, lat: o.lat + 0.0012 * leg, lon: o.lon, acc: 8, activity: i === 0 ? "driving" : "walking", kind: "transit" });
  }
  const { walks } = await dropUndescribedNonStops(stops, {
    userConfirmed: [{ place_type: "non-stop", place_name: null, arrived_at: iso("09:11"), departed_at: iso("10:33"), notes: "" }],
    dayPath: walkPath("09:11", "11:03"), pings,
    resolvePoint: () => ({ neighborhood: "Old Town" }), features: async () => [], hm: (ms) => new Date(ms).toISOString().slice(11, 16),
  });
  assert.equal(walks.length, 1);
});

test("a short lone non-stop is still just dropped", async () => {
  const stops = [stop("a", "07:47", "08:47"), stop("x", "09:15", "09:22", { user_non_stop: true }), stop("b", "09:47", "10:47")];
  const { dropped, walks } = await dropUndescribedNonStops(stops, {
    userConfirmed: [], dayPath: walkPath("08:47", "09:47"), resolvePoint: () => null, features: async () => [],
  });
  assert.equal(dropped.length, 1);
  assert.equal(walks.length, 0);
  assert.deepEqual(stops.map(s => s.id), ["a", "b"]);
});

test("a Hebrew name matches itself, so its twin stops merge (2023-10-16 Example dish)", () => {
  const { mergeDuplicateStops } = _internal;
  const a = stop("c1", "14:22", "15:49", { ...LL(16.63, -1041.97), place: { name: "מאפה לדוגמה", source: "user_confirmed" } });
  const b = stop("s8", "15:52", "15:54", { ...LL(157.39, -1058.30), place: { name: "מאפה לדוגמה", source: "user_confirmed" } });
  const out = mergeDuplicateStops([a, b], null);
  assert.equal(out.length, 1);
  assert.equal(out[0].end_ts_ms, T("15:54"));
});

test("the spine does not drop a stop as 'elsewhere' when elsewhere is the same named place", () => {
  const { applySpineVerdicts } = _internal;
  const st = stop("s9", "14:22", "15:54", { ...LL(157.39, -1058.30), place: { name: "מאפה לדוגמה", source: "user_confirmed" },
    photos: [{ uuid: "meal", ts: "2023-10-16T14:34:24Z" }] });
  const dayPath = { spine: [{ type: "dwell", id: "d6", start_ms: T("14:22"), end_ms: T("15:54"),
    place: { name: "מאפה לדוגמה", ...LL(16.63, -1041.97) } }] };
  const { stops, dropped } = applySpineVerdicts([st], dayPath);
  assert.equal(dropped.length, 0);
  assert.equal(stops[0].photos.length, 1);
});

// A day: the walk home from a falafel stand held two non-stop windows 45 min
// apart. Each run widened over the other's non-stop
// row, so both started at the same time and the day shipped
// two overlapping walks, a "not a stop" span and a longer walk.
test("two runs the widening carries onto the same time are one walk (2023-10-25)", async () => {
  const falafel = stop("falafel", "11:11", "11:31", { place: { name: "פלאפל דוגמה", source: "user_confirmed" } });
  const flat = stop("flat", "14:00", "17:23", { place: { name: "The Harbor Flat", source: "confirmed_stop" } });
  const stops = [
    falafel,
    stop("w4", "11:31", "12:00", { user_non_stop: true }),
    stop("w5", "12:32", "14:00", { user_non_stop: true, companions: ["Paige", "Otis"],
      photos: [{ uuid: "walk", ts: "2023-10-16T12:44:00Z" }] }),
    flat,
  ];
  const userConfirmed = [
    { place_type: "non-stop", place_name: null, arrived_at: iso("11:31"), departed_at: iso("12:04"), notes: "" },
    { place_type: "non-stop", place_name: null, arrived_at: iso("12:32"), departed_at: iso("12:49"), notes: "[passage-auto jev] jev: walk (0.96)" },
  ];
  const { dropped, walks } = await dropUndescribedNonStops(stops, {
    userConfirmed, dayPath: walkPath("11:31", "14:00"),
    resolvePoint: () => ({ neighborhood: "Harbor City Center" }), features: async () => [], hm: (ms) => new Date(ms).toISOString().slice(11, 16),
  });
  assert.equal(walks.length, 1, JSON.stringify(walks));
  assert.equal(dropped.length, 2);
  const walk = stops.find(s => s.excursion && s.excursion.non_stop_run);
  assert.equal(walk.start, "11:31");
  assert.equal(walk.end, "14:00");
  assert.equal(walk.excursion.absorbed.length, 2);
  assert.deepEqual(walk.companions, ["Paige", "Otis"]);
  assert.deepEqual(walk.photos.map(p => p.uuid), ["walk"]);
  assert.deepEqual(stops.map(s => s.id), ["falafel", walk.id, "flat"]);
});

test("two runs a surviving stop separates stay two walks", async () => {
  const stops = [
    stop("a", "07:47", "08:47", { place: { name: "A", source: "user_confirmed" } }),
    stop("x", "08:47", "09:27", { user_non_stop: true }),
    stop("cafe", "09:37", "10:17", { place: { name: "Café", source: "user_confirmed" } }),
    stop("y", "10:17", "10:57", { user_non_stop: true }),
    stop("b", "10:57", "12:00", { place: { name: "B", source: "user_confirmed" } }),
  ];
  const { walks } = await dropUndescribedNonStops(stops, {
    userConfirmed: [{ place_type: "non-stop", place_name: null, arrived_at: iso("08:47"), departed_at: iso("10:57"), notes: "" }],
    dayPath: walkPath("08:47", "10:57"),
    resolvePoint: () => ({ neighborhood: "Old Town" }), features: async () => [], hm: (ms) => new Date(ms).toISOString().slice(11, 16),
  });
  assert.equal(walks.length, 2);
  assert.deepEqual(stops.map(s => s.id).filter(id => !id.endsWith("-walk")), ["a", "cafe", "b"]);
  const w = stops.filter(s => s.excursion);
  assert.ok(w[0].end_ts_ms <= T("09:37") && w[1].start_ts_ms >= T("10:17"), "each walk stops at the café");
});
