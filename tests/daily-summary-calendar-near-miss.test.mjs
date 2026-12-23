// daily-summary-calendar-near-miss.test.mjs — a place-less calendar event that
// missed every stop by minutes is the stop the person it names joined the user at.
//
// A "Pick up <name>" event was on the calendar for a short time; the pickup the user
// described came minutes after the event ended, and the summary listed the event as
// "not matched to a location" right beside that stop. The home stop ending just
// before the event is nearer in time and must not take it: that person was not there.
//
// Run: node --test tests/daily-summary-calendar-near-miss.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const render = require(path.join(ROOT, "lib/daily-summary-render.js"));
const { attachNearMissEvents } = render;
const { calendarCorroborated, eventsNotMatched } = render._internal;

const T = (hm) => Date.parse(`2023-10-26T${hm}:00+03:00`);
const stop = (id, from, to, companions) => ({ id, start_ts_ms: T(from), end_ts_ms: T(to), companions, calendar_event: null });
const ev = (summary, from, to, location = null) => ({ summary, location,
  start: `2023-10-26T${from}:00+03:00`, end: `2023-10-26T${to}:00+03:00`, duration_min: 30, physical: false });

const day = () => ({
  date: "2023-10-26",
  stops: [
    stop("s-flat", "14:29", "17:21", ["Sam"]),
    stop("s-airport", "17:59", "18:05", ["Sam", "Alex", "Rover"]),
    stop("s-mabel", "18:40", "21:38", ["Mabel", "Alex", "Sam", "Rover", "Noa"]),
  ],
  unmatched_calendar_events: [
    ev("Alex's flight XX123 AAA → AAB", "13:23", "17:18"),
    ev("Pick up Alex", "17:23", "17:53"),
  ],
});

test("Pick up Alex goes on the airport stop, where Alex joined, not the flat two minutes away", () => {
  const d = day();
  const out = attachNearMissEvents(d);
  assert.deepEqual(out, [{ stop_id: "s-airport", event: "Pick up Alex", near_miss_min: 6 }]);
  const airport = d.stops[1];
  assert.equal(airport.calendar_event.summary, "Pick up Alex");
  assert.equal(d.stops[0].calendar_event, null);
  assert.ok(calendarCorroborated(airport));
  assert.deepEqual(eventsNotMatched(d).map((e) => e.summary), ["Alex's flight XX123 AAA → AAB"]);
});

test("the flight stays not matched: a stop overlaps it, so it is left alone", () => {
  const d = day();
  d.unmatched_calendar_events = [ev("Alex's flight XX123 AAA → AAB", "13:23", "17:18")];
  assert.deepEqual(attachNearMissEvents(d), []);
  assert.equal(d.unmatched_calendar_events.length, 1);
});

test("an event naming someone already with him cannot land on the next stop", () => {
  const d = { date: "2023-10-26",
    stops: [stop("a", "16:53", "18:48", ["Sam"]), stop("b", "18:58", "19:53", ["Sam"])],
    unmatched_calendar_events: [ev("Dinner with Sam", "18:49", "18:57")] };
  // overlaps no stop, 1 minute from both, but Sam joined the user at neither
  assert.deepEqual(attachNearMissEvents(d), []);
  assert.deepEqual(eventsNotMatched(d).map((e) => e.summary), ["Dinner with Sam"]);
});

test("a placed event, or one further than 15 minutes off, is not attached", () => {
  const d = day();
  d.unmatched_calendar_events = [ev("Pick up Alex", "17:23", "17:53", "Example Airport"),
                                 ev("Meet Alex", "16:53", "17:13")];
  d.stops[0].end_ts_ms = T("16:23");
  assert.deepEqual(attachNearMissEvents(d), []);
});

test("JORI_CAL_NEAR_MISS=0 leaves the day as it was", () => {
  process.env.JORI_CAL_NEAR_MISS = "0";
  try {
    const d = day();
    assert.deepEqual(attachNearMissEvents(d), []);
    assert.equal(d.unmatched_calendar_events.length, 2);
  } finally { delete process.env.JORI_CAL_NEAR_MISS; }
});

test("the real shape: the event rode on the pieces of a cut stop, none of which overlap it", () => {
  const d = day();
  d.unmatched_calendar_events = [];
  const stale = { ...ev("Pick up Alex", "17:23", "17:53", ""), event_share: 0.199, duration_min: 30 };
  d.stops.unshift(stop("s-bar", "14:05", "14:29", ["Sam"]));
  d.stops[0].calendar_event = { ...stale };
  d.stops[1].calendar_event = { ...stale };       // the flat piece, 14:29-17:28
  const out = attachNearMissEvents(d);
  assert.deepEqual(out, [{ stop_id: "s-airport", event: "Pick up Alex", near_miss_min: 6 }]);
  assert.equal(d.stops[0].calendar_event, null);
  assert.equal(d.stops[1].calendar_event, null);
  assert.deepEqual(eventsNotMatched(d).map((e) => e.summary), []);
});

test("a stale event no stop can take is listed once as not matched", () => {
  const d = { date: "2023-10-26", stops: [stop("x", "09:53", "10:53", ["Sam"]), stop("y", "10:53", "12:00", ["Sam"])],
    unmatched_calendar_events: [] };
  const stale = { ...ev("Dentist", "14:53", "15:53"), event_share: 0.5, duration_min: 60 };
  d.stops[0].calendar_event = { ...stale };
  d.stops[1].calendar_event = { ...stale };
  assert.deepEqual(attachNearMissEvents(d), []);
  assert.deepEqual(eventsNotMatched(d).map((e) => e.summary), ["Dentist"]);
});
