// resolve-day-evening-split.test.mjs — an evening at home is not one block
// when the trace shows a café a short walk away in the middle of it.
//
// The incident: the phone's "Home Base" geofence row (place_type `named`) covered
// a short evening window, widenToBackingVisits stretched it to midnight, and the
// daily summary folded the long café sit into one long rental block. Three things
// were wrong and each is pinned here:
//   1. splitWideStopsOnRests treated a geofence-`named` row as the user's answer and
//      never re-cut it. Only an answer (`user-confirmed`) is final.
//   2. extendThroughSilence counted the walk home (closer to home than to the café)
//      as "still at the café" and stretched the café through the home hour.
//   3. A rest cut out of the home stop took the name of a café under the home,
//      because that anchor sat a few metres nearer the centroid than the home's own.
// The day-path half (the spine splitting the visit row) is day-path-stay-split.test.py.
//
// Run: node --test tests/resolve-day-evening-split.test.mjs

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
const { findRests, haversineMeters } = require(path.join(ROOT, "lib/stop-rests.js"));
const { splitWideStopsOnRests, matchConfirmedRest, extendThroughSilence } =
  require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const U = (hms) => Date.parse(`2023-10-18T${hms}Z`);
const FLAT = [...PT(93.45, 39.27)];
const CAFE = [...PT(-64.92, -60.94)];

// The evening's fixes, as the table stores them (UTC; the zone is UTC+3).
const p = (hms, lat, lon, acc, activity = "unknown") => ({ ts: U(hms), lat, lon, acc, kind: "transit", activity });
// (location_history holds several of these twice or three times: two producers write each fix.)
const PINGS = [
  ...Array(3).fill(p("16:42:33", ...PT(84.58, 42.98), 23.9, "stationary")),
  p("16:43:00", ...PT(-13.87, 86.11), 5, "driving"),
  ...Array(3).fill(p("16:47:17", ...PT(102.67, 46.91), 17.5)),
  p("16:59:52", ...PT(-49.14, 32.45), 2.6),
  p("16:59:54", ...PT(-45.35, 34.22), 5.5),
  p("16:59:57", ...PT(-48.28, 32.57), 15.8),
  p("17:00:10", ...PT(-69.95, 20.24), 24.3),
  p("17:07:28", ...PT(-22.15, -97.59), 35.2),
  p("17:11:37", ...PT(-47.12, -33.10), 18.4),
  p("17:18:03", ...PT(-86.49, -48.08), 33.1),
  p("17:18:22", ...PT(-69.69, -41.66), 13.9),
  p("17:59:57", ...PT(-70.78, -40.77), 31.2),
  p("18:01:46", ...PT(-71.08, -41.84), 6.5),
  p("18:01:49", ...PT(-71.08, -41.84), 6.5, "stationary"),
  p("18:06:08", ...PT(-84.21, -45.86), 7.5),
  p("18:14:41", ...PT(17.63, 11.43), 20, "walking"),     // the walk home
  p("19:04:23", ...PT(102.26, 35.61), 5.2, "stationary"),
  p("20:06:13", ...PT(105.30, 30.99), 2.0),
  p("20:08:53", ...PT(92.97, 35.69), 9.4),
  p("20:09:35", ...PT(92.97, 35.69), 7.2),
];

// The stop as it reached splitWideStopsOnRests: the geofence row's name, widened to midnight.
const blend = (rowType) => ({
  id: "s-20231018-6", start: "19:42", end: "00:00",
  start_ts_ms: U("16:42:33"), end_ts_ms: U("20:54:00"),
  duration_min: 251, ...LL(0.0, 0.0), cluster_radius_km: 0.105, sample_count: 39,
  place: { name: "The Harbor Flat", source: "user_confirmed", confidence: 1 },
  confirmed_row: { id: "d4eedfcf", name: "The Harbor Flat", start_ms: U("16:42:33"), end_ms: U("17:07:28"), place_type: rowType },
  photos: [],
});

const AIRBNB = { name: "The Harbor Flat", centroid: { ...LL(90.14, 31.28) } };
const CORNER = { name: "Café Corvina", centroid: { ...LL(93.45, 39.27) } };
const GARDEN = { name: "קפה לדוגמה", centroid: { ...LL(-66.93, -69.32) } };
const ANCHORS = [AIRBNB, CORNER, GARDEN];
const nameRest = (piece, ctx) => {
  const m = matchConfirmedRest(ANCHORS, piece.lat, piece.lon, piece.split_from && piece.split_from.dropped_name);
  piece.place = m
    ? { name: m.entry.name, address: null, source: "confirmed_stop", confidence: 0.95, distance_m: m.distance_m }
    : { name: null, address: null, source: "unknown", confidence: 0, distance_m: null };
};
const ctx = { date: "2023-10-18", knownStopsEntries: [], nameRest };

test("the trace holds the café as its own 60+ minute rest, 190 m from the flat", () => {
  const rests = findRests(PINGS, U("16:42:33"), U("20:54:00"));
  const cafe = rests.find(r => haversineMeters(r.lat, r.lon, ...CAFE) < 40);
  assert.ok(cafe, "a rest at the café");
  assert.ok(cafe.minutes >= 60, `${cafe.minutes} min`);
  assert.ok(haversineMeters(cafe.lat, cafe.lon, ...FLAT) > 130, "further from the flat than one building");
});

test("a geofence-named row is re-cut: flat, café, flat", () => {
  const { stops, splits } = splitWideStopsOnRests([blend("named")], PINGS, ctx);
  assert.equal(splits.length, 1);
  assert.ok(!splits[0].kept_whole);
  const names = stops.map(s => s.place.name);
  assert.ok(names.includes("קפה לדוגמה"), `the café is back: ${names}`);
  assert.equal(names[0], "The Harbor Flat");
  assert.equal(names[names.length - 1], "The Harbor Flat", "the late rest at the flat keeps the flat's name, not the café-under-it's");
});

test("a row he ANSWERED (user-confirmed) is still final", () => {
  const { stops, splits } = splitWideStopsOnRests([blend("user-confirmed")], PINGS, ctx);
  assert.equal(stops.length, 1);
  assert.equal(splits.length, 0);
});

test("kill switch JORI_GEOFENCE_RESPLIT=0 restores the old exemption", () => {
  process.env.JORI_GEOFENCE_RESPLIT = "0";
  try {
    const { stops } = splitWideStopsOnRests([blend("named")], PINGS, ctx);
    assert.equal(stops.length, 1);
  } finally { delete process.env.JORI_GEOFENCE_RESPLIT; }
});

test("matchConfirmedRest: two anchors 8 m apart, the parent's name wins the tie", () => {
  const [lat, lon] = [...PT(102.26, 35.61)];
  assert.equal(matchConfirmedRest(ANCHORS, lat, lon).entry.name, "Café Corvina", "no preference: nearest");
  assert.equal(matchConfirmedRest(ANCHORS, lat, lon, "The Harbor Flat").entry.name, "The Harbor Flat");
  assert.equal(matchConfirmedRest(ANCHORS, lat, lon, "Somewhere else").entry.name, "Café Corvina", "an absent preference changes nothing");
});

// The two pieces as they stand after the split and the spine clip.
const cafeStop = () => ({
  id: "s-7", start: "20:11", end: "21:06", start_ts_ms: U("17:11:00"), end_ts_ms: U("18:06:11"),
  duration_min: 55, ...LL(-64.92, -60.94), place: { name: "קפה לדוגמה", source: "confirmed_stop" },
});
const flatStop = () => ({
  id: "s-8", start: "22:04", end: "00:00", start_ts_ms: U("19:04:23"), end_ts_ms: U("20:54:00"),
  duration_min: 110, ...LL(102.26, 35.61), place: { name: "The Harbor Flat", source: "confirmed_stop" },
});

test("extendThroughSilence: the walk home is not 'still at the café'", () => {
  const [cafe, flat] = [cafeStop(), flatStop()];
  extendThroughSilence([cafe, flat], PINGS);
  assert.equal(cafe.end_ts_ms, U("18:06:11"), "the café ends at his last fix there (21:06 local)");
  assert.equal(flat.start_ts_ms, U("18:14:41"), "and the flat starts at the walk home (21:14), not at the 22:04 fix");
});

test("extendThroughSilence: JORI_SILENCE_NEIGHBOUR=0 is the old behaviour (café through the flat's hour)", () => {
  process.env.JORI_SILENCE_NEIGHBOUR = "0";
  try {
    const [cafe, flat] = [cafeStop(), flatStop()];
    extendThroughSilence([cafe, flat], PINGS);
    assert.ok(cafe.end_ts_ms > U("18:54:00") && cafe.end_ts_ms < U("19:04:23"), "old: the café ran to ~22:03 local");
  } finally { delete process.env.JORI_SILENCE_NEIGHBOUR; }
});

// An evening at a bar was cut out of the home stop's long blend, and every piece
// kept the blend's companions. A photo row at the bar (two people) put the first
// person on the home stop at the start and again at the end. A piece keeps the
// people whose own visit row it overlaps; a name no row gave the blend (here a
// third person, from the user's words) stays on every piece.
test("a piece keeps only the companions of the rows it overlaps (2023-10-25)", () => {
  const rows = [
    { arrived_at: "2023-10-18T16:42:33Z", departed_at: "2023-10-18T17:04:00Z", latitude: FLAT[0], longitude: FLAT[1], companions: ["Paige"] },
    { arrived_at: "2023-10-18T17:24:00Z", departed_at: "2023-10-18T17:34:00Z", latitude: CAFE[0], longitude: CAFE[1], companions: ["Ivy wells", "Otis"] },
  ];
  const b = { ...blend("named"), companions: ["Paige", "Ivy wells", "Otis", "Rover"] };
  const { stops } = splitWideStopsOnRests([b], PINGS, { ...ctx, companionRows: rows });
  const cafe = stops.find(s => s.place.name === "קפה לדוגמה");
  const first = stops[0], last = stops[stops.length - 1];
  assert.deepEqual([...cafe.companions].sort(), ["Ivy wells", "Otis", "Rover"]);
  assert.deepEqual([...first.companions].sort(), ["Paige", "Rover"]);
  assert.deepEqual(last.companions, ["Rover"], "nobody's row puts anyone at the flat late; only the row-less name stays");
  assert.deepEqual(b.companions, ["Paige", "Ivy wells", "Otis", "Rover"], "the blend itself is untouched");
});

test("without rows (or JORI_PIECE_COMPANIONS=0) every piece keeps the blend's companions", () => {
  const b = { ...blend("named"), companions: ["Paige", "Ivy wells"] };
  for (const s of splitWideStopsOnRests([b], PINGS, ctx).stops) assert.deepEqual(s.companions, ["Paige", "Ivy wells"]);
  process.env.JORI_PIECE_COMPANIONS = "0";
  try {
    const rows = [{ arrived_at: "2023-10-18T17:24:00Z", departed_at: "2023-10-18T17:34:00Z", latitude: CAFE[0], longitude: CAFE[1], companions: ["Ivy wells"] }];
    for (const s of splitWideStopsOnRests([b], PINGS, { ...ctx, companionRows: rows }).stops) assert.deepEqual(s.companions, ["Paige", "Ivy wells"]);
  } finally { delete process.env.JORI_PIECE_COMPANIONS; }
});
