// resolve-day-photo-placement.test.mjs — a photo is shown under the place it was
// taken at, once, and that place's time covers it.
//
// The incident: the user wants a photo taken at a bar to belong with the section
// below it and to set the time of arrival there, not to show with the previous
// section. He photographed a table at the bar, a few metres from the bar and a short
// walk from home. The evening at home was one wide stop that splitWideStopsOnRests
// re-cut into rests, and a rest ends on the first fix ELSEWHERE, which here was that
// photo: the home rest ran to the photo's instant and the bar's began at the same
// instant. Both pieces kept the photo (the filter was inclusive at both ends), later
// passes trimmed the home stop, and the email showed the photo at the bottom of the
// home section as well as under the bar.
//
// Pinned here:
//   1. the split hands a photo at the boundary instant to the piece it begins;
//   2. pinStopsToPhotos: a photo whose GPS puts it at a stop, just outside that
//      stop's window, moves the arrival back (or the departure on) to it, and
//      the neighbour gives way, with its guards;
//   3. settleStopPhotos: each photo ends on exactly one stop, the one whose
//      window holds the moment it was taken.
//
// Run: node --test tests/resolve-day-photo-placement.test.mjs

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
const { haversineMeters } = require(path.join(ROOT, "lib/stop-rests.js"));
const { splitWideStopsOnRests, pinStopsToPhotos, settleStopPhotos, PHOTO_PIN_MAX_MS } =
  require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const MIN = 60_000;
const U = (hms) => Date.parse(`2023-10-25T${hms}Z`);
const FLAT = { ...LL(0.0, 0.0) };
const BAR = { ...LL(-22.25, 184.01) };

// The evening's fixes, from location_history (UTC; the zone is UTC+3), with the
// three photos folded in as fixes the way resolve-day's photoPings does.
const p = (hms, lat, lon, acc, kind, activity = null) => ({ ts: U(hms), lat, lon, acc, kind, activity });
const cam = (hms, lat, lon, uuid) => ({ ts: U(hms), lat, lon, acc: null, kind: "photo", activity: null, uuid });
const PINGS = [
  p("12:49:56", ...PT(-18.37, 96.87), 3.9, "transit", "walking"),
  p("14:05:16", ...PT(0.01, 0.05), 23.5, "transit", "stationary"),
  p("14:08:33", ...PT(-0.01, -0.01), 11.5, "transit", "stationary"),
  p("14:08:44", ...PT(0.0, 0.0), 10.5, "transit", "stationary"),
  p("17:04:37", ...PT(-27.25, 180.37), null, "visit"),
  p("17:04:37", ...PT(0.16, 0.14), 5.5, "transit", "unknown"),
  p("17:04:44", ...PT(0.16, 0.14), 7.4, "transit", "unknown"),
  p("17:09:28", ...PT(0.19, 0.13), 10.3, "transit", "unknown"),
  cam("17:27:09.481", ...PT(-27.25, 180.37), "D88BCDE6"),
  p("18:36:34.034", ...PT(-40.73, 164.57), null, "visit"),
  cam("18:39:02.817", ...PT(-17.41, 161.79), "A9333CC5"),
  cam("18:39:05.251", ...PT(-21.58, 174.26), "93D7D7BE"),
  p("19:27:47", ...PT(0.41, 0.53), 15.3, "transit", "unknown"),
  p("19:29:12", ...PT(1.66, 0.24), 13.9, "transit", "unknown"),
  p("19:37:03", ...PT(0.17, 0.10), 6.9, "transit", "unknown"),
  p("19:40:32", ...PT(0.17, 0.11), 6.8, "transit", "stationary"),
  p("20:03:08", ...PT(0.18, 0.14), 18.3, "transit", "stationary"),
].sort((a, b) => a.ts - b.ts);

const PHOTO_ROWS = [
  { uuid: "D88BCDE6", taken_at: "2023-10-25T17:27:09.481+00:00", ...LLR(-27.25, 180.37), self_captured: true },
  { uuid: "A9333CC5", taken_at: "2023-10-25T18:39:02.817+00:00", ...LLR(-17.41, 161.79), self_captured: true },
  { uuid: "93D7D7BE", taken_at: "2023-10-25T18:39:05.251+00:00", ...LLR(-21.58, 174.26), self_captured: true },
];
const photo = (uuid) => ({ uuid, ts: PHOTO_ROWS.find(r => r.uuid === uuid).taken_at });
const uuidsOn = (s) => (s.photos || []).map(x => x.uuid);

// The evening as it reached splitWideStopsOnRests: the phone's "Birch" geofence
// row (place_type `named`, so re-cut), widened over the whole evening.
const evening = () => ({
  id: "s-20231025-8", start: "15:51", end: "23:03", start_ts_ms: U("12:51:00"), end_ts_ms: U("20:03:08"),
  duration_min: 432, ...LL(-17.03, 75.19), cluster_radius_km: 0.189, sample_count: 30,
  place: { name: "Birch", source: "user_confirmed", confidence: 1 },
  confirmed_row: { id: "b792492d", name: "Birch", start_ms: U("17:04:37"), end_ms: U("17:27:09.481"), place_type: "named" },
  photos: ["D88BCDE6", "A9333CC5", "93D7D7BE"].map(photo),
});
const nameRest = (piece) => {
  const f = haversineMeters(piece.lat, piece.lon, FLAT.lat, FLAT.lon);
  const s = haversineMeters(piece.lat, piece.lon, BAR.lat, BAR.lon);
  piece.place = { name: f < s ? "The Harbor Flat" : "Rowan", source: "confirmed_stop", confidence: 0.95, distance_m: Math.round(Math.min(f, s)) };
};

test("the split gives the photo that ended the flat's rest to Rowan only", () => {
  const { stops } = splitWideStopsOnRests([evening()], PINGS, { date: "2023-10-25", knownStopsEntries: [], nameRest });
  const flatBefore = stops.find(s => s.place.name === "The Harbor Flat" && s.end_ts_ms === U("17:27:09.481"));
  const bar = stops.find(s => s.place.name === "Rowan");
  assert.ok(flatBefore, "the flat's rest ends on the photo, the first fix elsewhere");
  assert.equal(bar.start_ts_ms, U("17:27:09.481"), "and Rowan's rest begins on it");
  assert.deepEqual(uuidsOn(flatBefore), [], "not on the flat");
  assert.deepEqual(uuidsOn(bar).sort(), ["93D7D7BE", "A9333CC5", "D88BCDE6"]);
  const all = stops.flatMap(uuidsOn);
  assert.equal(all.length, new Set(all).size, "no photo on two pieces");
});

test("the last piece still keeps a photo taken at the window's very end", () => {
  const s = evening();
  s.photos = [{ uuid: "END", ts: new Date(U("20:03:08")).toISOString() }];
  const { stops } = splitWideStopsOnRests([s], PINGS, { date: "2023-10-25", knownStopsEntries: [], nameRest });
  assert.deepEqual(uuidsOn(stops[stops.length - 1]), ["END"]);
});

// The two stops as they stood before the silence pass, with the flat still
// holding the photo the old split gave it.
const flatStop = (endHms = "17:25:00") => ({
  id: "s-7", start: "17:05", end: "20:25", start_ts_ms: U("14:05:16"), end_ts_ms: U(endHms),
  duration_min: 0, lat: FLAT.lat, lon: FLAT.lon, place: { name: "The Harbor Flat", source: "confirmed_stop" },
  photos: [photo("D88BCDE6")],
});
const barStop = (startHms = "17:28:00") => ({
  id: "s-8", start: "20:28", end: "22:26", start_ts_ms: U(startHms), end_ts_ms: U("19:26:00"),
  duration_min: 0, lat: BAR.lat, lon: BAR.lon, place: { name: "Rowan", source: "user_confirmed" },
  photos: ["D88BCDE6", "A9333CC5", "93D7D7BE"].map(photo),
});

test("pin: Rowan is reached no later than its first photo, and the photo leaves the flat", () => {
  const [flat, bar] = [flatStop(), barStop()];
  const out = pinStopsToPhotos([flat, bar], PHOTO_ROWS, PINGS);
  assert.equal(bar.start_ts_ms, U("17:27:09.481"));
  assert.equal(flat.end_ts_ms, U("17:25:00"), "the flat already ended before the photo");
  assert.deepEqual(uuidsOn(flat), []);
  assert.ok(uuidsOn(bar).includes("D88BCDE6"));
  assert.equal(out.length, 1);
  assert.equal(out[0].edge, "arrival");
  assert.equal(out[0].neighbour, null);
});

test("pin: a flat that runs past the photo gives way to it", () => {
  const [flat, bar] = [flatStop("17:32:00"), barStop("17:33:00")];
  pinStopsToPhotos([flat, bar], PHOTO_ROWS, PINGS);
  assert.equal(bar.start_ts_ms, U("17:27:09.481"));
  assert.equal(flat.end_ts_ms, U("17:27:09.481"), "the flat ends where the photo puts him at Rowan");
  assert.deepEqual(uuidsOn(flat), []);
});

test("pin: a fix back at the flat between the photo and the stop leaves it alone", () => {
  const [flat, bar] = [flatStop("17:32:00"), barStop("17:33:00")];
  const pings = [...PINGS, p("17:30:00", FLAT.lat, FLAT.lon, 8, "transit", "stationary")].sort((a, b) => a.ts - b.ts);
  const out = pinStopsToPhotos([flat, bar], PHOTO_ROWS, pings);
  assert.equal(out.length, 0);
  assert.equal(bar.start_ts_ms, U("17:33:00"));
});

test("pin: no further than PHOTO_PIN_MAX_MS", () => {
  const late = new Date(U("17:27:09.481") + PHOTO_PIN_MAX_MS + MIN).toISOString().slice(11, 23);
  const [flat, bar] = [flatStop(), barStop(late)];
  assert.equal(pinStopsToPhotos([flat, bar], PHOTO_ROWS, PINGS).length, 0);
});

test("pin: the neighbour keeps a stop's worth of time, or nothing moves", () => {
  const flat = { ...flatStop("17:32:00"), start_ts_ms: U("17:22:00") };
  const bar = barStop("17:33:00");
  assert.equal(pinStopsToPhotos([flat, bar], PHOTO_ROWS, PINGS).length, 0, "the flat would keep 5 minutes");
  assert.equal(flat.end_ts_ms, U("17:32:00"));
});

test("pin: GPS that cannot tell the two places apart moves nothing", () => {
  const near = { ...flatStop("17:32:00"), ...LL(-35.92, 134.41) };   // ~30 m from the photo
  const bar = barStop("17:33:00");
  assert.equal(pinStopsToPhotos([near, bar], PHOTO_ROWS, PINGS).length, 0);
});

test("pin: a departure runs on to a photo taken there, and the next place starts after the walk", () => {
  const bar = { ...barStop("17:27:09.481"), end_ts_ms: U("18:37:00") };
  const flat = { ...flatStop(), id: "s-9", start_ts_ms: U("18:38:00"), end_ts_ms: U("20:03:08"), photos: [] };
  const out = pinStopsToPhotos([bar, flat], PHOTO_ROWS, PINGS);
  assert.deepEqual(out.map(x => x.edge), ["departure", "departure"], "one step per photo, in time order");
  assert.equal(bar.end_ts_ms, U("18:39:05.251"), "to the last photo taken there");
  assert.ok(flat.start_ts_ms > U("18:39:05.251"), "the flat starts after both photos and the walk");
  assert.ok(flat.start_ts_ms < U("18:43:00"), "about two minutes on foot for 155 m");
});

test("pin: JORI_PHOTO_PIN=0 turns it off", () => {
  process.env.JORI_PHOTO_PIN = "0";
  try {
    const [flat, bar] = [flatStop(), barStop()];
    assert.equal(pinStopsToPhotos([flat, bar], PHOTO_ROWS, PINGS).length, 0);
    assert.equal(bar.start_ts_ms, U("17:28:00"));
  } finally { delete process.env.JORI_PHOTO_PIN; }
});

// The two stops as they shipped: the home stop through the afternoon, the bar stop after it.
const shipped = () => [
  { ...flatStop("17:23:58"), start_ts_ms: U("12:49:56"), photos: [photo("D88BCDE6")] },
  { ...barStop("17:25:52"), end_ts_ms: U("19:24:36") },
];

test("settle: the photo on both stops stays only under Rowan, whose time holds it", () => {
  const [flat, bar] = shipped();
  const out = settleStopPhotos([flat, bar], PHOTO_ROWS);
  assert.deepEqual(uuidsOn(flat), []);
  assert.deepEqual(uuidsOn(bar).sort(), ["93D7D7BE", "A9333CC5", "D88BCDE6"]);
  assert.deepEqual(out, [{ uuid: "D88BCDE6", to: "s-8", name: "Rowan", from: ["s-7"], moved: false }]);
});

test("settle: a photo only the flat holds moves to the stop whose window holds it", () => {
  const [flat, bar] = shipped();
  bar.photos = bar.photos.filter(x => x.uuid !== "D88BCDE6");
  settleStopPhotos([flat, bar], PHOTO_ROWS);
  assert.deepEqual(uuidsOn(flat), []);
  assert.ok(uuidsOn(bar).includes("D88BCDE6"));
});

test("settle: its own GPS keeps it where it is when that is nearer than the stop the clock picks", () => {
  const [flat, bar] = shipped();
  const rows = [{ ...PHOTO_ROWS[0], latitude: FLAT.lat, longitude: FLAT.lon }];   // taken at the flat
  bar.photos = [];
  settleStopPhotos([flat, bar], rows);
  assert.deepEqual(uuidsOn(flat), ["D88BCDE6"]);
  assert.deepEqual(uuidsOn(bar), []);
});

// A stop the email shows: a name he confirmed, an hour long.
const place = (id, from, to, lat, lon, photos = []) => ({ id, start_ts_ms: U(from), end_ts_ms: U(to),
  duration_min: Math.round((U(to) - U(from)) / MIN), lat, lon, place: { name: id, source: "confirmed_stop" }, photos });

test("settle: without GPS, the boundary instant belongs to the place that begins there", () => {
  const a = place("a", "09:47:00", "10:47:00", 1, 1, [{ uuid: "X", ts: "2023-10-25T11:00:00Z" }]);
  const b = place("b", "10:47:00", "12:00:00", 2, 2, [{ uuid: "X", ts: "2023-10-25T11:00:00Z" }]);
  settleStopPhotos([a, b], []);
  assert.deepEqual(uuidsOn(a), []);
  assert.deepEqual(uuidsOn(b), ["X"]);
});

test("settle: a photo taken between places stays on one stop, the nearest in time", () => {
  const a = place("a", "09:47:00", "10:47:00", 1, 1, [{ uuid: "W", ts: "2023-10-25T10:52:00Z" }]);
  const b = place("b", "11:17:00", "12:00:00", 2, 2, [{ uuid: "W", ts: "2023-10-25T10:52:00Z" }]);
  settleStopPhotos([a, b], []);
  assert.deepEqual(uuidsOn(a), ["W"]);
  assert.deepEqual(uuidsOn(b), []);
});

test("settle: a stretch the email does not show as a place never takes a photo", () => {
  const home = place("h", "09:47:00", "10:47:00", 1, 1, [{ uuid: "M", ts: "2023-10-25T10:57:00Z" }]);
  const moving = { id: "m", start_ts_ms: U("10:52:00"), end_ts_ms: U("11:07:00"), lat: 2, lon: 2, is_movement: true, photos: [] };
  assert.equal(settleStopPhotos([home, moving], []).length, 0);
  assert.deepEqual(uuidsOn(home), ["M"]);
});

// The critic's case: a 15-minute café the resolver only guessed is not drawn in
// the email (isMainStop), so a photo moved onto it would vanish.
const guessedCafe = () => ({ id: "cafe", start_ts_ms: U("17:26:00"), end_ts_ms: U("17:41:00"), duration_min: 15,
  lat: BAR.lat, lon: BAR.lon, place: { name: "Some café", source: "google_places" }, photos: [] });

test("settle: a photo is never moved onto a stop the email does not show", () => {
  const flat = { ...flatStop("17:25:00"), photos: [photo("D88BCDE6")] };
  const cafe = guessedCafe();
  assert.equal(settleStopPhotos([flat, cafe], PHOTO_ROWS).length, 0);
  assert.deepEqual(uuidsOn(flat), ["D88BCDE6"]);
});

test("settle: of two holders, the one the email shows keeps it", () => {
  const flat = { ...flatStop("17:25:00"), photos: [photo("D88BCDE6")] };
  const cafe = { ...guessedCafe(), photos: [photo("D88BCDE6")] };
  settleStopPhotos([flat, cafe], PHOTO_ROWS);
  assert.deepEqual(uuidsOn(flat), ["D88BCDE6"]);
  assert.deepEqual(uuidsOn(cafe), []);
});

test("pin: a stop the email does not show is not pinned and does not take the photo", () => {
  const flat = flatStop("17:25:00");
  const cafe = { ...guessedCafe(), start_ts_ms: U("17:28:00") };
  assert.equal(pinStopsToPhotos([flat, cafe], PHOTO_ROWS, PINGS).length, 0);
  assert.deepEqual(uuidsOn(flat), ["D88BCDE6"]);
});

test("pin: a neighbour the email shows is not trimmed out of it", () => {
  const before = { id: "n", start_ts_ms: U("16:59:00"), end_ts_ms: U("17:34:00"), duration_min: 35,
    lat: FLAT.lat, lon: FLAT.lon, place: { name: "A guess", source: "osm_overpass" }, photos: [] };
  const bar = barStop("17:35:00");
  const pings = PINGS.filter(q => q.ts < U("16:59:00") || q.ts > U("17:34:00") || q.kind === "photo");
  assert.equal(pinStopsToPhotos([before, bar], PHOTO_ROWS, pings).length, 0, "35 min would become 28, under the email's 30");
  assert.equal(before.end_ts_ms, U("17:34:00"));
});

test("pin: a walk between the photo and the stop leaves both alone", () => {
  const [flat, bar] = [flatStop("17:17:00"), barStop("17:33:00")];
  const walk = { id: "w", start_ts_ms: U("17:17:00"), end_ts_ms: U("17:32:00"), duration_min: 15,
    ...LL(-55.33, 52.29), excursion: true, place: { name: "Walk", source: "excursion" }, photos: [] };
  assert.equal(pinStopsToPhotos([flat, walk, bar], PHOTO_ROWS, PINGS).length, 0);
  assert.equal(bar.start_ts_ms, U("17:33:00"));
});

test("settle: JORI_PHOTO_SETTLE=0 turns it off", () => {
  process.env.JORI_PHOTO_SETTLE = "0";
  try {
    const [flat, bar] = shipped();
    assert.equal(settleStopPhotos([flat, bar], PHOTO_ROWS).length, 0);
    assert.deepEqual(uuidsOn(flat), ["D88BCDE6"]);
  } finally { delete process.env.JORI_PHOTO_SETTLE; }
});
