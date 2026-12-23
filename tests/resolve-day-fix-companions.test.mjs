// resolve-day-fix-companions.test.mjs — the people the user's words put on the fixes of
// a window reach the stop that holds those fixes, even with no visit row behind it.
//
// A day with a morning stretch at home. Asked whether a friend was with the user first
// thing, the user answered that they were together all the time the day before, and
// location-annotate tagged that friend on every location row of the day. The morning
// stretch at home rests on an overnight visit row that arrived the evening before,
// which the companion merge never reads (it takes rows that arrived inside the day),
// so the stop still read alone while every fix inside it carried the friend.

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
const { applyFixCompanions } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const FLAT = { ...LL(0.0, 0.0) };
const FAR = { ...LL(88.93, 418.79) };   // the walk's turnaround, ~430 m out
const at = (hms) => Date.parse(`2023-10-21T${hms}Z`);   // UTC; IDT is +3
const fix = (hms, companions, pos = FLAT) => ({
  arrived_at: new Date(at(hms)).toISOString(), latitude: pos.lat, longitude: pos.lon, companions,
});
const stop = (id, from, to, pos = FLAT, companions = []) => ({
  id, start_ts_ms: at(from), end_ts_ms: at(to), lat: pos.lat, lon: pos.lon,
  place: { name: "The Harbor Flat" }, companions: [...companions],
});

test("the morning stretch at the flat takes Paige from its own tagged fixes", () => {
  const s = stop("s-1", "03:41:00", "04:29:00");
  const fixes = ["03:42:10", "03:49:00", "03:57:30", "04:08:00", "04:20:00", "04:27:00"]
    .map(t => fix(t, ["Paige"]));
  const added = applyFixCompanions([s], fixes);
  assert.deepEqual(s.companions, ["Paige"]);
  assert.deepEqual(added, [{ id: "s-1", name: "The Harbor Flat", added: ["Paige"], fixes: 6 }]);
});

test("a name on only a few of a stop's fixes stays off (a walk that set out from it)", () => {
  const s = stop("s-5", "12:47:00", "16:43:00");
  const fixes = [
    fix("12:48:00", null), fix("13:57:00", null), fix("15:07:00", null), fix("16:17:00", null),
    fix("16:42:00", ["Otis", "Rover"]),
  ];
  assert.deepEqual(applyFixCompanions([s], fixes), []);
  assert.deepEqual(s.companions, []);
});

test("one tagged fix is not enough to name anyone", () => {
  const s = stop("s-p1", "17:22:00", "19:51:00");
  assert.deepEqual(applyFixCompanions([s], [fix("17:47:00", ["Paige"])]), []);
  assert.deepEqual(s.companions, []);
});

test("fixes outside the stop's window or far from it do not count", () => {
  const s = stop("s-1", "03:41:00", "04:29:00");
  const fixes = [
    fix("03:37:00", ["Paige"]), fix("04:29:00", ["Paige"]),            // before / at the end
    fix("03:47:00", ["Paige"], FAR), fix("04:07:00", ["Paige"], FAR),
    fix("03:52:00", null), fix("04:17:00", null),
  ];
  assert.deepEqual(applyFixCompanions([s], fixes), []);
});

test("a person already on the stop is not added twice, and twin fixes count once", () => {
  const s = stop("s-3", "05:59:00", "08:39:00", FLAT, ["Paige"]);
  const fixes = [fix("06:07:00", ["Paige"]), fix("06:07:00", ["Paige"]), fix("07:27:00", ["Paige"])];
  assert.deepEqual(applyFixCompanions([s], fixes), []);
  assert.deepEqual(s.companions, ["Paige"]);
});

test("no tagged fix on the day changes nothing", () => {
  const s = stop("s-1", "03:41:00", "04:29:00");
  assert.deepEqual(applyFixCompanions([s], [fix("03:47:00", null), fix("03:57:00", [])]), []);
  assert.deepEqual(applyFixCompanions([s], null), []);
  assert.deepEqual(s.companions, []);
});
