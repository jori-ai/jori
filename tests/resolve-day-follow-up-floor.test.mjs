// resolve-day-follow-up-floor.test.mjs — the follow-up list (unknown_stops[])
// obeys the under-10-minutes-isn't-a-stop rule even when a stop only fell
// under the floor AFTER dropShortStops ran (reconcileStopTimeline trims later).
//
// The case: a daily summary's only follow-up was a brief "stop" a few metres
// from the overnight place, trimmed from 12 minutes by reconcile to make
// room for a walk. Its pointer asked "was that just stepping out?".
//
// Run: node --test tests/resolve-day-follow-up-floor.test.mjs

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
const { askableStops, SHORT_STOP_MIN } = _internal;

const ms = (hhmm) => Date.parse(`2023-10-10T${hhmm}:00+03:00`);
const stop = (id, start, end, extra = {}) => ({
  id, start, end, start_ts_ms: ms(start), end_ts_ms: ms(end),
  duration_min: Math.round((ms(end) - ms(start)) / 60_000),
  place: { name: null, source: "unknown", confidence: 0 }, ...extra,
});
const ids = (list) => list.map(s => s.id);

test("the floor is the drop's own constant", () => {
  assert.equal(SHORT_STOP_MIN, 10);
});

test("2023-10-10: a 3-minute edge of the Airbnb stay is not a question", () => {
  const stops = [
    stop("s-1", "09:39", "13:30", { ...LL(0.0, 0.0) }),
    stop("s-2", "13:30", "13:33", { ...LL(3.38, 4.27), timeline_reconciled: true }),
    stop("s-3", "13:41", "14:53", { place: { name: "Al-Example", source: "user_confirmed", confidence: 1 } }),
  ];
  assert.deepEqual(ids(askableStops(stops)), ["s-1", "s-3"]);
});

test("touching short fragments are judged as the run they make", () => {
  // 2023-10-08: two 8-minute pieces a minute apart are one 17-minute pause.
  const stops = [stop("a", "18:28", "18:36"), stop("b", "18:37", "18:45")];
  assert.deepEqual(ids(askableStops(stops)), ["a", "b"]);
});

test("a run that is still under the floor goes", () => {
  const stops = [stop("a", "12:00", "12:05"), stop("b", "12:06", "12:09"), stop("c", "13:02", "13:47")];
  assert.deepEqual(ids(askableStops(stops)), ["c"]);
});

test("short fragments further apart than the touch window are judged alone", () => {
  const stops = [stop("a", "12:00", "12:09"), stop("b", "12:12", "12:19")];
  assert.deepEqual(ids(askableStops(stops)), []);
});

test("a known name or an iOS visit row keeps a short stop askable", () => {
  const stops = [
    stop("named", "10:02", "10:08", { place: { name: "Espresso bar", source: "user_confirmed", confidence: 1 } }),
    stop("visit", "11:02", "11:09", { backed_by_visit: true }),
    stop("bare", "12:00", "12:09"),
  ];
  assert.deepEqual(ids(askableStops(stops)), ["named", "visit"]);
});

test("ten minutes or more is untouched", () => {
  const stops = [stop("a", "12:00", "12:12"), stop("b", "15:02", "15:47")];
  assert.deepEqual(ids(askableStops(stops)), ["a", "b"]);
});

test("missing timestamps fail open, a recorded short duration still counts", () => {
  const noTs = { id: "x", start: "12:00", end: "12:32", place: { name: null, confidence: 0 } };
  const shortNoTs = { id: "y", start: "13:02", end: "13:05", duration_min: 3, place: { name: null, confidence: 0 } };
  assert.deepEqual(ids(askableStops([noTs, shortNoTs])), ["x"]);
});

test("input order is preserved", () => {
  const stops = [stop("late", "15:02", "15:47"), stop("early", "09:02", "09:42")];
  assert.deepEqual(ids(askableStops(stops)), ["late", "early"]);
});
