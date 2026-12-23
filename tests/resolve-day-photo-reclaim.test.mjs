// resolve-day-photo-reclaim.test.mjs — a street photo that rendered under
// the following "Home" stop instead of its own stop (the user asked for an
// investigation and a fix after an earlier daily-summary fix).
//
// The photo's own segment_id pointed at the street's visit row
// the whole time, and its timestamp sat about a minute before that visit's
// departed_at. But dropShortStops runs long before the spine
// reconciliation adds the street stop back (it starts life as a short
// unconfirmed google_places guess, short enough to
// get dropped), so at drop-time the only candidates were a hospital
// (far in time) and "Home" (nearer in time) — nearest-in-time-only picked Home,
// kilometres from where the photo was actually taken. addSpineDwells later adds
// the street stop as its own stop from the day's spine, by which point the photo
// had already permanently moved.
//
// reclaimMisplacedPhotos runs once, right after addSpineDwells, and pulls a
// photo back from wherever it landed if a stop added (or widened) by that
// pass now fits it better — same two-gate test (time window ± 5min, distance
// ≤ CONFIRMED_MATCH_M) any photo has to pass to attach to a stop at all, so a
// correctly-placed photo essentially never qualifies for an unrelated dwell.
//
// Run: node --test tests/resolve-day-photo-reclaim.test.mjs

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
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { _internal } = require(path.join(HERE, "..", "lib", "resolve-day.js"));
const { reclaimMisplacedPhotos, RECLAIM_WINDOW_BUFFER_MS, RECLAIM_RADIUS_M, placeReceivedPhotos, RECEIVED_PHOTO_AT_STOP_M } = _internal;

const MIN = 60_000;

// Invented points: a street stop, a photo 222 m from it, and a home about 2.6 km away.
const STREET_START = Date.parse("2023-09-17T19:40:38Z");
const STREET_END = Date.parse("2023-09-17T20:20:45Z");
const HOME_START = Date.parse("2023-09-17T20:47:05Z");
const PHOTO_TS = "2023-09-17T20:19:38.758Z";
const { lat: PHOTO_LAT, lon: PHOTO_LON } = LL(2280, -830);
const { lat: STREET_LAT, lon: STREET_LON } = LL(2100, -700);
const { lat: HOME_LAT, lon: HOME_LON } = LL(-300, 400);

function baseStops() {
  return [
    {
      id: "s-20230917-4", start_ts_ms: STREET_START - 90 * MIN, end_ts_ms: STREET_START - 40 * MIN,
      ...LL(0.0, 0.0), place: { name: "Example Hospital" }, photos: [],
    },
    {
      id: "s-20230917-5", start_ts_ms: HOME_START, end_ts_ms: HOME_START + 125 * MIN,
      lat: HOME_LAT, lon: HOME_LON, place: { name: "Home (Example)" },
      photos: [{ uuid: "F5278DD1-C32B-4AEC-A629-9C584DB99475", ts: PHOTO_TS, filename: "IMG_0001.HEIC" }],
    },
  ];
}

function streetDwell() {
  return {
    id: "s-20230917-p3", start_ts_ms: STREET_START, end_ts_ms: STREET_END,
    lat: STREET_LAT, lon: STREET_LON, place: { name: "E Main St", source: "spine_dwell" }, photos: [],
  };
}

test("a photo dropShortStops sent to Home moves to the E Main St dwell added after it", () => {
  const stops = baseStops();
  const dwell = streetDwell();
  stops.push(dwell);
  const photoRows = [{ uuid: "F5278DD1-C32B-4AEC-A629-9C584DB99475", taken_at: PHOTO_TS,
                       latitude: PHOTO_LAT, longitude: PHOTO_LON }];

  const reclaimed = reclaimMisplacedPhotos(stops, new Set(["s-20230917-p3"]), photoRows);

  assert.equal(reclaimed.length, 1);
  assert.deepEqual(reclaimed[0], { uuid: "F5278DD1-C32B-4AEC-A629-9C584DB99475", from: "s-20230917-5", to: "s-20230917-p3" });
  const home = stops.find(s => s.id === "s-20230917-5");
  const street = stops.find(s => s.id === "s-20230917-p3");
  assert.equal(home.photos.length, 0);
  assert.equal(street.photos.length, 1);
  assert.equal(street.photos[0].uuid, "F5278DD1-C32B-4AEC-A629-9C584DB99475");
});

test("222m from a single-fix spine dwell still qualifies (CONFIRMED_MATCH_M, not the tighter 200m)", () => {
  // The measured distance between the photo and the street's centroid.
  const distM = haversine(PHOTO_LAT, PHOTO_LON, STREET_LAT, STREET_LON);
  assert.ok(distM > 200 && distM < RECLAIM_RADIUS_M, `expected 200 < ${distM} < ${RECLAIM_RADIUS_M}`);
});

test("a photo outside the dwell's time window (even by a hair beyond the buffer) stays put", () => {
  const stops = baseStops();
  const dwell = streetDwell();
  dwell.end_ts_ms = Date.parse(PHOTO_TS) - RECLAIM_WINDOW_BUFFER_MS - 60_000; // 1 min beyond the buffer
  stops.push(dwell);
  const photoRows = [{ uuid: "F5278DD1-C32B-4AEC-A629-9C584DB99475", taken_at: PHOTO_TS,
                       latitude: PHOTO_LAT, longitude: PHOTO_LON }];

  const reclaimed = reclaimMisplacedPhotos(stops, new Set(["s-20230917-p3"]), photoRows);

  assert.equal(reclaimed.length, 0);
  assert.equal(stops.find(s => s.id === "s-20230917-5").photos.length, 1);
});

test("a photo well outside CONFIRMED_MATCH_M stays put even inside the time window", () => {
  const stops = baseStops();
  const dwell = streetDwell();
  // Push the dwell 1km away — same window, way too far.
  ({ lat: dwell.lat, lon: dwell.lon } = LL(-789.26, -496.15));
  stops.push(dwell);
  const photoRows = [{ uuid: "F5278DD1-C32B-4AEC-A629-9C584DB99475", taken_at: PHOTO_TS,
                       latitude: PHOTO_LAT, longitude: PHOTO_LON }];

  const reclaimed = reclaimMisplacedPhotos(stops, new Set(["s-20230917-p3"]), photoRows);

  assert.equal(reclaimed.length, 0);
  assert.equal(stops.find(s => s.id === "s-20230917-5").photos.length, 1);
});

test("a correctly-placed photo on a normal day is never pulled into an unrelated new dwell", () => {
  const stops = baseStops();
  // the hospital's own photo, correctly attached, far from the E Main St dwell in time.
  stops[0].photos = [{ uuid: "A9719CD6-F36A-4A4A-8A6A-2D2FD8335CD8", ts: "2023-09-17T19:21:23.247Z" }];
  const dwell = streetDwell();
  stops.push(dwell);
  const photoRows = [
    { uuid: "A9719CD6-F36A-4A4A-8A6A-2D2FD8335CD8", taken_at: "2023-09-17T19:21:23.247Z",
      ...LLR(-71.26, 104.84) },
  ];

  const reclaimed = reclaimMisplacedPhotos(stops, new Set(["s-20230917-p3"]), photoRows);

  assert.equal(reclaimed.length, 0);
  assert.equal(stops[0].photos.length, 1);
});

test("no added stops (a normal day with no spine dwell) is a silent no-op", () => {
  const stops = baseStops();
  const reclaimed = reclaimMisplacedPhotos(stops, new Set(), []);
  assert.equal(reclaimed.length, 0);
  assert.equal(stops.find(s => s.id === "s-20230917-5").photos.length, 1);
});

test("falls back to the photo's own lat/ts when it isn't in photoRows (JS-shaped photo entries)", () => {
  const stops = baseStops();
  // Give the Home-held photo entry its own lat/lon/ts, as attachPhotosToStop (JS) would.
  stops[1].photos = [{ uuid: "F5278DD1-C32B-4AEC-A629-9C584DB99475", ts: PHOTO_TS, lat: PHOTO_LAT, lon: PHOTO_LON }];
  const dwell = streetDwell();
  stops.push(dwell);

  const reclaimed = reclaimMisplacedPhotos(stops, new Set(["s-20230917-p3"]), []);

  assert.equal(reclaimed.length, 1);
  assert.equal(stops.find(s => s.id === "s-20230917-p3").photos.length, 1);
});

// Local haversine, independent of the implementation under test.
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// A photo (IMG_0002, taken near a named place) sat on no stop at all: it
// fell in the travel around that place, which only existed once the user's answer
// built it, and the reclaim pass only moved photos already on some other stop.
test("a photo on no stop goes to the late stop it fits; a received one, or one outside it, does not", () => {
  const AUG = { ...LL(-1888562.02, -8294965.26) };
  const august = { id: "s-20231020-c4", start_ts_ms: Date.parse("2023-10-20T14:44:27Z"), end_ts_ms: Date.parse("2023-10-20T16:13:29Z"),
                   ...AUG, place: { name: "August", source: "user_confirmed" }, photos: [], from_confirmed_visit: true };
  const flat = { id: "s-20231020-12", start_ts_ms: Date.parse("2023-10-20T18:31:56Z"), end_ts_ms: Date.parse("2023-10-20T21:00:00Z"),
                 ...LL(-1895747.47, -8290099.50), place: { name: "The Harbor Flat" },
                 photos: [{ uuid: "ALREADY-ON-A-STOP", ts: "2023-10-20T19:00:00Z" }] };
  const rows = [
    { uuid: "778AC141", taken_at: "2023-10-20T14:51:37Z", ...LLR(-1888261.07, -8295007.06), self_captured: true, original_filename: "IMG_0002.HEIC" },
    { uuid: "RECEIVED", taken_at: "2023-10-20T14:57:00Z", ...LLR(-1888261.07, -8295007.06), self_captured: false },
    { uuid: "FAR-AWAY", taken_at: "2023-10-20T14:57:00Z", latitude: 32.05, longitude: 34.75, self_captured: true },
    { uuid: "ALREADY-ON-A-STOP", taken_at: "2023-10-20T19:00:00Z", ...LLR(-1895747.47, -8290099.50) },
  ];
  const reclaimed = reclaimMisplacedPhotos([august, flat], new Set([august.id]), rows);
  assert.deepEqual(reclaimed, [{ uuid: "778AC141", from: null, to: "s-20231020-c4" }]);
  assert.deepEqual(august.photos, [{ uuid: "778AC141", ts: "2023-10-20T14:51:37Z", filename: "IMG_0002.HEIC" }]);
  assert.equal(flat.photos.length, 1);
});

// A photo someone sent the user carries the sender's GPS, so no pass treats it as
// evidence of where the user was. It may still be SHOWN with a stop the day already
// has, when its time falls in the stop's window (the usual edge buffer) AND its own
// location is at that stop's place. It is stored with self_captured:false so naming
// and timing passes skip it, and it never creates, moves or resizes a stop.
test("a received photo is shown with the stop it fits in time and place; one far from it, outside its window, or already placed is not", () => {
  const stop = (id, from, to, e, n, name) => ({ id, start_ts_ms: Date.parse(from), end_ts_ms: Date.parse(to), ...LL(e, n),
                                              place: { name, source: "user_confirmed" }, photos: [] });
  const park = stop("s-park", "2023-12-13T00:26:00Z", "2023-12-13T00:37:00Z", 0, 0, "The Park");
  const pizza = stop("s-pizza", "2023-12-13T00:48:00Z", "2023-12-13T00:59:00Z", 900, 0, "The Pizzeria");
  const walk = { ...stop("s-walk", "2023-12-13T00:37:00Z", "2023-12-13T00:48:00Z", 0, 0, "A walk"), is_movement: true };
  const before = JSON.stringify([park, pizza].map(s => [s.start_ts_ms, s.end_ts_ms, s.lat, s.lon]));
  const R = (uuid, at, e, n, extra = {}) => ({ uuid, taken_at: at, ...LLR(e, n), self_captured: false, ...extra });
  const rows = [
    R("NEAR", "2023-12-13T00:31:00Z", 20, 20, { original_filename: "IMG_1.heic" }),   // 28 m from the park, mid-window
    R("EDGE", "2023-12-13T00:59:09Z", 905, 3),                                         // seconds past the pizzeria's end, at the place
    R("FAR", "2023-12-13T00:32:00Z", RECEIVED_PHOTO_AT_STOP_M * 2, 0),                // in the window, a street away: the sender's place
    R("LATE", "2023-12-13T05:00:00Z", 5, 5),                                           // at the place, hours after the window
    R("HELD", "2023-12-13T00:32:00Z", 5, 5),                                           // already on a stop
    { uuid: "OWN", taken_at: "2023-12-13T00:32:00Z", ...LLR(-2.46, -6.33), self_captured: true }, // his own photo: not this pass's
    { uuid: "NOGPS", taken_at: "2023-12-13T00:32:00Z", self_captured: false },
  ];
  const holder = { ...stop("s-other", "2023-12-13T09:00:00Z", "2023-12-13T10:00:00Z", 5000, 5000, "Elsewhere"), photos: [{ uuid: "HELD", ts: "2023-12-13T00:32:00Z" }] };
  const placed = placeReceivedPhotos([park, walk, pizza, holder], rows);
  assert.deepEqual(placed.map(p => [p.uuid, p.to]), [["NEAR", "s-park"], ["EDGE", "s-pizza"]]);
  assert.deepEqual(park.photos, [{ uuid: "NEAR", ts: "2023-12-13T00:31:00Z", filename: "IMG_1.heic", self_captured: false }]);
  assert.deepEqual(pizza.photos.map(p => [p.uuid, p.self_captured]), [["EDGE", false]]);
  assert.equal(walk.photos.length, 0, "a movement window takes no photo");
  assert.deepEqual(holder.photos.map(p => p.uuid), ["HELD"]);
  assert.equal(JSON.stringify([park, pizza].map(s => [s.start_ts_ms, s.end_ts_ms, s.lat, s.lon])), before, "no stop moves or resizes");
});

test("a received photo goes on one stop only: of two whose windows hold it, the one whose place is nearer; and the pass can be switched off", () => {
  const mk = (id, from, to, e) => ({ id, start_ts_ms: Date.parse(from), end_ts_ms: Date.parse(to), ...LL(e, 0), photos: [] });
  const a = mk("a", "2023-12-13T00:00:00Z", "2023-12-13T01:00:00Z", 0);
  const b = mk("b", "2023-12-13T00:17:00Z", "2023-12-13T02:00:00Z", 8);
  const row = { uuid: "X", taken_at: "2023-12-13T00:32:00Z", ...LLR(1.13, -2.49), self_captured: false };
  const placed = placeReceivedPhotos([a, b], [row]);
  assert.deepEqual(placed.map(p => [p.uuid, p.to]), [["X", "a"]]);
  assert.equal(a.photos.length, 1);
  assert.equal(b.photos.length, 0);

  const c = mk("c", "2023-12-13T00:00:00Z", "2023-12-13T01:00:00Z", 0);
  process.env.JORI_RECEIVED_PHOTO_RIDE = "0";
  try {
    assert.deepEqual(placeReceivedPhotos([c], [row]), []);
  } finally {
    delete process.env.JORI_RECEIVED_PHOTO_RIDE;
  }
  assert.equal(c.photos.length, 0);
});
