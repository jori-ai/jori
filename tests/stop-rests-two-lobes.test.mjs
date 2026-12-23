// stop-rests-two-lobes.test.mjs — a coffee stop near the door is a stop.
//
// The user, on a daily summary, asked why an early coffee stop and a bakery
// run were not captured. (Synthetic coordinates, real geometry.)
//
// The trace had captured it. From the overnight place the user walked a short
// way to a café: a CLVisit row, five stationary fixes, a storefront photo and
// two coffee-table photos later, all within a few metres of each other. Three things
// hid it, each sufficient on its own:
//
//   1. location-segment's 200 m anchor-walk fused café + door into ONE cluster,
//      and splitStopOnRests only looked inside clusters whose radius beat 100 m.
//      Two lobes a short way apart put the centroid between them, so the "radius" was
//      half the gap -- and the stop was never examined.
//   2. splitWideStopsOnRests skipped any stop named by `confirmed_stop`, which
//      is a proximity match to an earlier confirmation, not an answer about
//      this window.
//   3. That confirmation had itself been saved off a blend: the earlier
//      overnight-place anchor sits at similar distances from the door and
//      from the café, so the blended centroid matched it closely.
//
// Run: node --test tests/stop-rests-two-lobes.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// Synthetic coordinates: metres east/north of an obviously fake origin, so the
// fixtures keep the real traces' geometry without pinning a real place.
const ORIGIN = [12.3456, -65.4321];
const M_PER_DEG = 6371000 * Math.PI / 180;
const fakePt = (e, n) => { const lat = ORIGIN[0] + n / M_PER_DEG; return [lat, ORIGIN[1] + e / (M_PER_DEG * Math.cos(lat * Math.PI / 180))]; };
const fakeAt = (e, n) => { const [lat, lon] = fakePt(e, n); return { lat, lon }; };
const fakeRow = (e, n) => { const [latitude, longitude] = fakePt(e, n); return { latitude, longitude }; };
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { findRests, splitStopOnRests, haversineMeters, TWO_LOBE_RADIUS_M, SPLIT_RADIUS_M } =
  require(path.join(ROOT, "lib/stop-rests.js"));
const { splitWideStopsOnRests, nameRest, matchConfirmedRest, SPLIT_SEPARATION_M } =
  require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const U = (hms) => Date.parse(`2023-10-14T${hms}Z`);

// Every fix that morning, as the table stores them (+ the three photos).
const DOOR = fakePt(0.02, 0.31);
const CAFE = fakePt(-177.81, 15.02);
const PINGS = [
  { ts: U("03:56:07"), ...fakeAt(0, 0), acc: 17.6, kind: "transit", activity: "unknown" },
  { ts: U("03:56:48"), ...fakeAt(-0.00, 0.01), acc: 10.8, kind: "transit", activity: "unknown" },
  { ts: U("03:57:01"), ...fakeAt(-0.00, 0.01), acc: 9.5, kind: "transit", activity: "unknown" },
  { ts: U("03:57:23"), ...fakeAt(-0.00, 0.01), acc: 7.2, kind: "transit", activity: "unknown" },
  // 41 minutes of silence, then the phone's visit detector fires at the café.
  { ts: U("04:38:20"), ...fakeAt(-190.25, 21.01), acc: null, kind: "visit", activity: null },
  { ts: U("04:38:20"), ...fakeAt(-5.15, 5.06), acc: 4.4, kind: "transit", activity: "unknown" },
  { ts: U("04:44:47"), ...fakeAt(-182.06, 2.82), acc: 13.1, kind: "transit", activity: "stationary" },
  { ts: U("04:46:20"), ...fakeAt(-170.98, 30.55), acc: null, kind: "photo", activity: null },
  { ts: U("04:49:36"), ...fakeAt(-162.30, 27.01), acc: 14.5, kind: "transit", activity: "stationary" },
  { ts: U("04:51:22"), ...fakeAt(-195.72, 6.60), acc: 9.7, kind: "transit", activity: "unknown" },
  { ts: U("04:51:26"), ...fakeAt(-198.85, 14.06), acc: 8.7, kind: "transit", activity: "unknown" },
  { ts: U("04:53:36"), ...fakeAt(-195.95, 21.88), acc: 13.7, kind: "transit", activity: "unknown" },
  { ts: U("04:53:45"), ...fakeAt(-182.33, 8.73), acc: 11.3, kind: "transit", activity: "unknown" },
  { ts: U("04:58:11"), ...fakeAt(-181.58, 28.06), acc: null, kind: "photo", activity: null },
  { ts: U("04:58:12"), ...fakeAt(-193.51, 8.26), acc: null, kind: "photo", activity: null },
  // 46 minutes of silence, then back at the door.
  { ts: U("05:44:45"), ...fakeAt(-1.21, 2.08), acc: 10.3, kind: "transit", activity: "stationary" },
  { ts: U("05:44:45"), ...fakeAt(-1.21, 2.08), acc: 10.3, kind: "transit", activity: "stationary" },
  { ts: U("06:04:42"), ...fakeAt(-102.90, 19.64), acc: 12.2, kind: "transit", activity: "driving" },
  { ts: U("06:07:39"), ...fakeAt(-674.44, -589.45), acc: 5, kind: "transit", activity: "driving" },
];

// The stop as location-segment handed it over: one cluster, centroid between
// the lobes, named by an earlier anchor close to the centroid.
const BLEND = {
  id: "s-20231014-1", start: "03:49", end: "06:07",
  start_ts_ms: U("03:49:00"), end_ts_ms: U("06:07:39"),
  duration_min: 139, ...fakeAt(-93.62, 0.39), cluster_radius_km: 0.0918, sample_count: 20,
  place: { name: "The Rental Flat", source: "confirmed_stop", confidence: 0.95, distance_m: 16 },
  // The shape attachPhotosToStop gives a stop: `ts`, not `taken_at`. The split
  // once read only `taken_at` and handed every photo to the first piece.
  photos: [
    { uuid: "cafe-front", ts: "2023-10-14T04:46:20Z" },
    { uuid: "cafe-cup-1", ts: "2023-10-14T04:58:11Z" },
    { uuid: "cafe-cup-2", ts: "2023-10-14T04:58:12Z" },
  ],
};

const AIRBNB_ANCHOR = { name: "The Rental Flat", centroid: { ...fakeAt(-11.58, 13.11) } };
// What the 2023-10-13 confirmation saved: the midpoint of door and café.
const POLLUTED_ANCHOR = { name: "The Rental Flat", centroid: { ...fakeAt(-80.65, -11.86) } };

test("preconditions: the blend is under the old radius bar, over the two-lobe floor", () => {
  const r = BLEND.cluster_radius_km * 1000;
  assert.ok(r < SPLIT_RADIUS_M, `${r} m radius sits under the ${SPLIT_RADIUS_M} m wide-cluster bar`);
  assert.ok(r > TWO_LOBE_RADIUS_M);
  assert.ok(haversineMeters(...DOOR, ...CAFE) > SPLIT_SEPARATION_M, "the lobes are further apart than one building");
  assert.ok(haversineMeters(BLEND.lat, BLEND.lon, ...POLLUTED_ANCHOR_LATLON()) < 30,
    "and the blend's centroid is inside the polluted anchor's 30 m ring");
});
function POLLUTED_ANCHOR_LATLON() { return [POLLUTED_ANCHOR.centroid.lat, POLLUTED_ANCHOR.centroid.lon]; }

test("the trace holds three rests: door, café, door", () => {
  const rests = findRests(PINGS, BLEND.start_ts_ms, BLEND.end_ts_ms);
  assert.equal(rests.length, 3);
  assert.ok(haversineMeters(rests[0].lat, rests[0].lon, ...DOOR) < 25);
  assert.ok(haversineMeters(rests[1].lat, rests[1].lon, ...CAFE) < 25, "the middle rest is at the café");
  assert.ok(haversineMeters(rests[2].lat, rests[2].lon, ...DOOR) < 25);
  assert.ok(rests[1].corroborated_by.includes("photo"), "and its photos vouch for it");
});

test("a 92 m blend over two places is now examined, and cut", () => {
  const pieces = splitStopOnRests(BLEND, PINGS);
  assert.ok(pieces, "before the floor it returned null without ever reading the trace");
  assert.equal(pieces.length, 3);
});

test("a 65-100 m cluster is only cut on two rests, never tightened onto one", () => {
  const sitting = [
    { ts: U("03:49:00"), ...fakeAt(0.02, 0.31), acc: 10, kind: "visit" },
    { ts: U("04:09:00"), ...fakeAt(-1.14, 1.37), acc: 10 },
    { ts: U("04:29:00"), ...fakeAt(1.16, -0.55), acc: 10 },
    { ts: U("05:09:00"), ...fakeAt(-82.48, 55.23), acc: 40 },   // drift out, too loose to rest
  ];
  const blend = { ...BLEND, start_ts_ms: U("03:49:00"), end_ts_ms: U("05:19:00"), cluster_radius_km: 0.08 };
  assert.equal(splitStopOnRests(blend, sitting), null);
});

test("a cluster under the two-lobe floor is never re-cut", () => {
  const tight = { ...BLEND, cluster_radius_km: (TWO_LOBE_RADIUS_M - 5) / 1000 };
  assert.equal(splitStopOnRests(tight, PINGS), null);
});

// The pieces re-earn names from the rests' own centroids: the door keeps the
// Airbnb, the café keeps nothing it did not earn.
const nameFromAnchors = (anchors) => (piece) => {
  const m = matchConfirmedRest(anchors, piece.lat, piece.lon);
  piece.place = m
    ? { name: m.entry.name, address: null, source: "confirmed_stop", confidence: 0.95, distance_m: m.distance_m }
    : { name: null, address: null, source: "unknown", confidence: 0, distance_m: null };
};

test("the coffee stop comes out of a confirmed_stop blend, and the door keeps its name", () => {
  const ctx = { date: "2023-10-14", knownStopsEntries: [], nameRest: nameFromAnchors([AIRBNB_ANCHOR, POLLUTED_ANCHOR]) };
  const { stops, splits } = splitWideStopsOnRests([{ ...BLEND }], PINGS, ctx);
  assert.equal(stops.length, 3);
  assert.deepEqual(stops.map(s => s.place.name), ["The Rental Flat", null, "The Rental Flat"]);
  assert.equal(splits[0].dropped_name, "The Rental Flat");
  assert.ok(splits[0].apart_m >= SPLIT_SEPARATION_M);
  const cafe = stops[1];
  assert.ok(haversineMeters(cafe.lat, cafe.lon, ...CAFE) < 25);
  assert.deepEqual(cafe.photos.map(p => p.uuid).sort(), ["cafe-cup-1", "cafe-cup-2", "cafe-front"],
    "the café keeps the photos taken inside it");
  assert.equal(stops[0].photos.length + stops[2].photos.length, 0, "and the door either side of it keeps none");
  assert.ok(stops.map(s => s.id).every((id, i) => id.endsWith(`-${i + 1}`)), "ids renumbered in order");
});

test("an unnamed rest is its own place, not 'the same place' as another unnamed one", () => {
  const ctx = { date: "2023-10-14", knownStopsEntries: [], nameRest: nameFromAnchors([]) };
  const { stops, splits } = splitWideStopsOnRests([{ ...BLEND }], PINGS, ctx);
  assert.ok(stops.length >= 2, "two verified rests 170 m apart stay apart even when neither earns a label");
  assert.ok(!splits[0].kept_whole);
});

test("a stop the user answered for is still never re-cut", () => {
  const his = { ...BLEND, place: { name: "The Rental Flat", source: "user_confirmed", confidence: 1 } };
  const ctx = { date: "2023-10-14", knownStopsEntries: [], nameRest: nameFromAnchors([]) };
  const { stops, splits } = splitWideStopsOnRests([his], PINGS, ctx);
  assert.equal(stops.length, 1);
  assert.equal(splits.length, 0);
});

test("nameRest gives a rest the confirmation sitting on it, and not one 80 m away", () => {
  const atDoor = { lat: DOOR[0], lon: DOOR[1], start: "06:56", end: "07:38", start_ts_ms: 0, end_ts_ms: 1 };
  nameRest(atDoor, { date: "2023-10-14", knownStopsEntries: [], confirmedStopsEntries: [AIRBNB_ANCHOR, POLLUTED_ANCHOR] });
  assert.equal(atDoor.place.name, "The Rental Flat");
  assert.equal(atDoor.place.source, "confirmed_stop");
  assert.ok(atDoor.place.distance_m < 30);
  // The café is 86 m from the polluted anchor and 140 m from the true one: neither claims it.
  assert.equal(matchConfirmedRest([AIRBNB_ANCHOR, POLLUTED_ANCHOR], ...CAFE), null);
});
