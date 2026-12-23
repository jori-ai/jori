// resolve-day-spine-companions.test.mjs — a stop built from the day-path spine
// carries the companions recorded on the visit row it sits on.
//
// A user replied to a daily summary that one companion came back with them to
// the home but not to lunch. The home hour after the café was a spine dwell
// (addSpineDwells, which runs after the companion merge), and its
// location_history row already listed another companion: the stop rendered
// with nobody. Spine stops carry bare lat/lon, no `centroid`, which the merge
// also read as (0, 0) and rejected as 300 m+ away from everything.
//
// Run: node --test tests/resolve-day-spine-companions.test.mjs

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
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { _internal } = require(path.join(ROOT, "lib/resolve-day.js"));
const { applyVisitCompanions } = _internal;

const AIRBNB = { ...LL(0.0, 0.0) };
const at = (hhmm) => Date.parse(`2023-10-12T${hhmm}:00Z`);

function spineStop(id, start, end, pos = AIRBNB) {
  return {
    id, start_ts_ms: at(start), end_ts_ms: at(end), lat: pos.lat, lon: pos.lon,
    companions: [], from_spine: true,
  };
}
const visit = (start, end, companions, pos = AIRBNB) => ({
  arrived_at: new Date(at(start)).toISOString(), departed_at: new Date(at(end)).toISOString(),
  latitude: pos.lat, longitude: pos.lon, companions,
});

test("a spine stop (lat/lon, no centroid) picks up the overlapping visit's companions", () => {
  const stop = spineStop("s-p2", "10:15", "11:02");
  applyVisitCompanions([stop], [visit("10:15", "10:46", ["Paige", "Penny"])]);
  assert.deepEqual(stop.companions, ["Paige", "Penny"]);
});

test("a segment stop (centroid) still merges, deduped by name", () => {
  const stop = { id: "s2", start_ts_ms: at("09:07"), end_ts_ms: at("09:57"),
    centroid: AIRBNB, companions: ["Paige"] };
  applyVisitCompanions([stop], [visit("09:07", "09:57", ["Penny", "Paige"])]);
  assert.deepEqual(stop.companions, ["Paige", "Penny"]);
});

test("a visit that doesn't overlap in time, or sits 300 m+ away, adds nobody", () => {
  const stop = spineStop("s-p1", "05:47", "09:07");
  applyVisitCompanions([stop], [
    visit("10:15", "10:46", ["Penny"]),
    visit("05:47", "09:07", ["Paige"], { lat: AIRBNB.lat + 0.01, lon: AIRBNB.lon }),
  ]);
  assert.deepEqual(stop.companions, []);
});

// A shop stop is built by overlayConfirmedVisits from the user's confirmed
// row, after the merge, so the companion on the row (the user's answer: the
// same companion was there too) never reached it.
const { overlayConfirmedVisits, stopsBuiltAfterCompanionMerge } = _internal;
const PET_SHOP = { ...LL(-33.23, -255.24) };

test("a stop built from a confirmed row no cluster matched is re-merged and takes that row's companions", () => {
  const cafeStop = { id: "s-5", start_ts_ms: at("09:56"), end_ts_ms: at("10:56"), ...LL(-166.98, -552.45),
    place: { name: "Example", source: "user_confirmed" }, companions: ["Paige"] };
  const flat = { id: "s-7", start_ts_ms: at("11:13"), end_ts_ms: at("16:26"), lat: AIRBNB.lat, lon: AIRBNB.lon,
    place: { name: "The Harbor Flat", source: "user_confirmed" }, companions: [] };
  const stops = [cafeStop, flat];
  const dayPath = { visits: [{ ptype: "user-confirmed", name: "Example pet shop",
    start_ms: at("10:59"), end_ms: at("11:11"), lat: PET_SHOP.lat, lon: PET_SHOP.lon }] };
  overlayConfirmedVisits(stops, dayPath);
  const pet = stops.find(s => s.place.name === "Example pet shop");
  assert.ok(pet && pet.from_confirmed_visit, "the overlay built the pet shop stop");
  assert.deepEqual(pet.companions, []);
  const again = stopsBuiltAfterCompanionMerge(stops);
  assert.deepEqual(again.map(s => s.id), [pet.id], "only the stop built after the merge is re-merged");
  applyVisitCompanions(again, [visit("10:59", "11:12", ["Paige"], PET_SHOP)]);
  assert.deepEqual(pet.companions, ["Paige"]);
  assert.deepEqual(flat.companions, [], "a stop the first merge already saw is left alone");
});

test("spine stops are still re-merged; a saved-at stop keeps only the people his words named", () => {
  const spine = spineStop("s-p1", "05:47", "06:47");
  const savedAt = { id: "s-a1", start_ts_ms: at("08:47"), end_ts_ms: at("09:43"), lat: AIRBNB.lat, lon: AIRBNB.lon,
    companions: ["Paige", "Rover"], from_confirmed_visit: true, from_saved_at: "lc-at-20231023-014742" };
  const cluster = { id: "s-2", start_ts_ms: at("09:47"), end_ts_ms: at("10:47"), centroid: AIRBNB, companions: [] };
  assert.deepEqual(stopsBuiltAfterCompanionMerge([spine, savedAt, cluster]).map(s => s.id), ["s-p1"]);
});

// A row still open when the day is resolved (no departed_at: the user had not
// left yet) is the instant it began. As a zero-length span it overlapped no stop
// that began at that instant, and the stop an open row confirms begins exactly
// there, so the stop read alone though a companion was on its row.
const { pieceCompanions } = _internal;
const openVisit = (start, companions, pos = AIRBNB) => ({
  arrived_at: new Date(at(start)).toISOString(), departed_at: null,
  latitude: pos.lat, longitude: pos.lon, companions,
});

test("an open row's companions reach the stop that begins at its arrival", () => {
  const stop = spineStop("s-7", "13:50", "23:59");
  applyVisitCompanions([stop], [openVisit("13:50", ["Paige"])]);
  assert.deepEqual(stop.companions, ["Paige"]);
});

test("an open row belongs to the one stop that holds its arrival, not the one ending there", () => {
  const before = spineStop("s-6", "12:17", "13:50");
  const after = spineStop("s-7", "13:50", "23:59");
  const later = spineStop("s-8", "14:47", "15:47");
  applyVisitCompanions([before, after, later], [openVisit("13:50", ["Paige"])]);
  assert.deepEqual(before.companions, [], "the stop that ended at the instant");
  assert.deepEqual(after.companions, ["Paige"]);
  assert.deepEqual(later.companions, [], "an open row does not spread past its own arrival");
});

test("a cut piece that begins at an open row's arrival keeps the row's people", () => {
  const blend = { start_ts_ms: at("12:17"), end_ts_ms: at("23:59"), lat: AIRBNB.lat, lon: AIRBNB.lon,
    companions: ["Paige"] };
  const rows = [openVisit("13:50", ["Paige"])];
  const first = { start_ts_ms: at("12:17"), end_ts_ms: at("13:50"), lat: AIRBNB.lat, lon: AIRBNB.lon };
  const second = { start_ts_ms: at("13:50"), end_ts_ms: at("23:59"), lat: AIRBNB.lat, lon: AIRBNB.lon };
  assert.deepEqual(pieceCompanions(blend, first, rows), []);
  assert.deepEqual(pieceCompanions(blend, second, rows), ["Paige"]);
});

// A stay that began the evening before is one visit row that arrived on the
// previous day. The merge asked for rows by arrival inside the day, so the first
// stop of the day, held up by that row, read without the people the row listed
// while every later stop of the day carried them.
const { visitCompanionRowsQuery } = _internal;

test("the visit-row query takes rows that arrived inside the day and closed rows that ran into it", () => {
  const start = "2023-01-19T05:00:00.000Z", end = "2023-01-20T05:00:00.000Z";
  const q = decodeURIComponent(visitCompanionRowsQuery(start, end));
  assert.ok(q.includes(`or=(arrived_at.gte.${start},departed_at.gte.${start})`), q);
  assert.ok(q.includes(`arrived_at=lt.${end}`), q);
  assert.ok(!/(^|&)arrived_at=gte\./.test(q), "arrival alone no longer bounds the day from below");
  assert.ok(q.includes("segment_type=eq.visit") && q.includes("companions=not.is.null"));
});

test("an overnight row that arrived the evening before gives its people to the day's first stop", () => {
  const night = spineStop("s-1", "00:00", "08:27");
  const row = {
    arrived_at: new Date(at("00:00") - 4 * 3600_000).toISOString(),
    departed_at: new Date(at("08:27")).toISOString(),
    latitude: AIRBNB.lat, longitude: AIRBNB.lon, companions: ["Paige"],
  };
  applyVisitCompanions([night], [row]);
  assert.deepEqual(night.companions, ["Paige"]);
});
