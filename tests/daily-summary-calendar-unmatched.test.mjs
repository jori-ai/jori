// daily-summary-calendar-unmatched.test.mjs — every calendar event appears.
//
// 2026-10-20: "Pool guys in Villa Example", 5-8pm, overlapped three stops in
// Old Port. It attached to one by time, its place matched nothing (so the stop never
// prints it, by design), and it was not in unmatched_calendar_events either, so
// it was in no part of the summary. An event with no location was also labelled
// "(virtual)", which nothing said.
//
// Run: node --test tests/daily-summary-calendar-unmatched.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const render = require(path.join(ROOT, "lib/daily-summary-render.js"));
const { eventsNotMatched, eventWhere } = render._internal;

const POOL = { summary: "Pool guys in Villa Example", location: "", physical: "", location_match: false,
  start: "2026-10-20T17:00:00+03:00", end: "2026-10-20T20:00:00+03:00", duration_min: 180, event_share: 0.27 };
const DINNER = { summary: "Dinner at Bistro Example", location: "Bistro Example, Old Port", physical: true, location_match: true,
  start: "2026-10-20T20:00:00+03:00", end: "2026-10-20T21:00:00+03:00", duration_min: 60, event_share: 1 };
const QUINN = { summary: "Quinn <> User", location: "https://zoom.us/j/1", physical: false,
  start: "2026-10-20T23:00:00+03:00", end: "2026-10-20T23:30:00+03:00", duration_min: 30 };
const TOMORROW = { summary: "Future of AI 2026 conference", location: null, physical: null,
  start: "2026-10-21T08:00:00+03:00", end: "2026-10-21T16:00:00+03:00", duration_min: 480 };
const stop = (id, title, cal) => ({ id, calendar_event: cal,
  provenance: { tier: "CONFIRMED", confirmed_name: title, display_name: title } });

test("an event a stop overlapped but did not match is listed, once, in time order", () => {
  const day = { date: "2026-10-20",
    stops: [stop("a", "Visiting Nana", POOL), stop("b", "The Old Port Airbnb", POOL), stop("c", "Bistro Example", DINNER)],
    unmatched_calendar_events: [QUINN, TOMORROW] };
  assert.deepEqual(eventsNotMatched(day).map(e => e.summary), ["Pool guys in Villa Example", "Quinn <> User"]);
});

test("an event that corroborates a stop is that stop, not an unmatched event", () => {
  const day = { date: "2026-10-20", stops: [stop("c", "Bistro Example", DINNER), stop("d", "The Old Port Airbnb", DINNER)],
    unmatched_calendar_events: [] };
  assert.deepEqual(eventsNotMatched(day), []);
});

test("an all-day event is not listed with clock times", () => {
  const day = { date: "2026-10-20", unmatched_calendar_events: [],
    stops: [stop("a", "The Old Port Airbnb", { ...POOL, summary: "Stay at the Old Port flat", start: "2026-10-20", end: "2026-10-21" })] };
  assert.deepEqual(eventsNotMatched(day), []);
});

test("where: a place, a link is virtual, no location says nothing", () => {
  assert.equal(eventWhere(DINNER), "Bistro Example, Old Port");
  assert.equal(eventWhere(QUINN), "(virtual)");
  assert.equal(eventWhere(POOL), "");
  assert.equal(eventWhere(TOMORROW), "");
});

// 2026-10-21: the user confirmed Dana and Lior were at the Bistro Example dinner, the stop
// carried them, and "Dana and Lior" 8-9pm was still listed as not matched.
const RANI = { summary: "Dana and Lior", location: "", physical: "", location_match: false,
  start: "2026-10-20T20:00:00+03:00", end: "2026-10-20T21:00:00+03:00", duration_min: 60, event_share: 1 };
const withPeople = (s, companions) => ({ ...s, companions });

test("an event with no location that names people on the stop is that stop", () => {
  const day = { date: "2026-10-20", unmatched_calendar_events: [QUINN],
    stops: [withPeople(stop("c", "Bistro Example", RANI), ["Sam", "Dana", "Lior"])] };
  assert.deepEqual(eventsNotMatched(day).map(e => e.summary), ["Quinn <> User"]);
});

test("the same event stays unmatched when the stop does not carry those people", () => {
  const day = { date: "2026-10-20", unmatched_calendar_events: [],
    stops: [withPeople(stop("c", "Bistro Example", RANI), ["Sam"])] };
  assert.deepEqual(eventsNotMatched(day).map(e => e.summary), ["Dana and Lior"]);
});

test("people never match an event placed somewhere else, or one the stop barely touched", () => {
  const elsewhere = { ...RANI, location: "Seaside City Port" };
  const sliver = { ...RANI, event_share: 0.1 };
  const day = { date: "2026-10-20", unmatched_calendar_events: [],
    stops: [withPeople(stop("c", "Bistro Example", elsewhere), ["Dana", "Lior"]),
      withPeople(stop("d", "The Old Port Airbnb", { ...sliver, summary: "Dana and Lior again" }), ["Dana", "Lior"])] };
  assert.deepEqual(eventsNotMatched(day).map(e => e.summary), ["Dana and Lior", "Dana and Lior again"]);
});

test("an event titled with a three-letter name on the stop is that stop", () => {
  const ARI = { ...RANI, summary: "Ari" };
  const day = { date: "2026-10-20", unmatched_calendar_events: [],
    stops: [withPeople(stop("c", "Ari's place", ARI), ["Ari", "Dana"])] };
  assert.deepEqual(eventsNotMatched(day), []);
  const other = { date: "2026-10-20", unmatched_calendar_events: [],
    stops: [withPeople(stop("c", "Bistro Example", ARI), ["Dana"])] };
  assert.deepEqual(eventsNotMatched(other).map(e => e.summary), ["Ari"], "not when Ari is not on the stop");
});

// A place-less block the stop holds from start to end was listed as not matched
// to a location right below the evening at home that held it.
const PACK = { summary: "Pack", location: "", physical: "", location_match: false,
  start: "2026-10-20T19:30:00+03:00", end: "2026-10-20T20:30:00+03:00", duration_min: 60, event_share: 1 };
const home = (cal, from = "19:07", to = "20:57") => ({ id: "h", calendar_event: cal,
  start_ts_ms: Date.parse(`2026-10-20T${from}:00+03:00`), end_ts_ms: Date.parse(`2026-10-20T${to}:00+03:00`),
  place: { name: "The Example Flat", source: "confirmed_stop" },
  provenance: { tier: "CONFIRMED", confirmed_name: "The Example Flat", display_name: "The Example Flat" } });

test("a place-less event a drawn stop holds from start to end goes under that stop, not in the unmatched list", () => {
  const day = { date: "2026-10-20", unmatched_calendar_events: [], stops: [home(PACK)] };
  assert.deepEqual(eventsNotMatched(day), []);
  assert.equal(render._internal.heldCalendarEvent(day, day.stops[0]).summary, "Pack");
  assert.equal(render._internal.calendarCorroborated(day.stops[0]), false, "held is not corroboration");
});

test("an event with a place, or one the stop only partly covers, stays in the unmatched list", () => {
  const placed = { date: "2026-10-20", unmatched_calendar_events: [], stops: [home({ ...PACK, location: "Seaside City Port" })] };
  assert.deepEqual(eventsNotMatched(placed).map(e => e.summary), ["Pack"]);
  const partly = { date: "2026-10-20", unmatched_calendar_events: [], stops: [home(PACK, "19:45", "20:57")] };
  assert.deepEqual(eventsNotMatched(partly).map(e => e.summary), ["Pack"]);
  assert.equal(render._internal.heldCalendarEvent(partly, partly.stops[0]), null);
});

test("JORI_CAL_HELD=0 keeps a held event in the unmatched list", () => {
  process.env.JORI_CAL_HELD = "0";
  try {
    const day = { date: "2026-10-20", unmatched_calendar_events: [], stops: [home(PACK)] };
    assert.deepEqual(eventsNotMatched(day).map(e => e.summary), ["Pack"]);
  } finally { delete process.env.JORI_CAL_HELD; }
});

// The calendar spells times in the home offset. A day cut in another zone owns
// the events that start inside its own midnight-to-midnight, whatever date
// those digits spell: a flight leaving 00:05 local the next morning is not this
// day's, and one that left at 02:00 local is.
test("a day cut abroad lists the events that start inside its own window", () => {
  const ev = (summary, start, end) => ({ summary, location: "", physical: true, start, end, duration_min: 60 });
  const NEXT_MORNING = ev("Flight EX1, AAA → BBB", "2026-10-20T18:05:00-04:00", "2026-10-21T04:55:00-04:00");
  const EARLY = ev("Early ferry", "2026-10-19T19:00:00-04:00", "2026-10-19T20:00:00-04:00");
  const NOON = ev("Meeting with Example", "2026-10-20T06:00:00-04:00", "2026-10-20T07:00:00-04:00");
  const day = { date: "2026-10-20", tz: "Asia/Tokyo", stops: [],
    unmatched_calendar_events: [NEXT_MORNING, EARLY, NOON] };
  assert.deepEqual(eventsNotMatched(day).map(e => e.summary), ["Early ferry", "Meeting with Example"]);
  const viaPath = { ...day, tz: undefined, path: { tz: "Asia/Tokyo" } };
  assert.deepEqual(eventsNotMatched(viaPath).map(e => e.summary), ["Early ferry", "Meeting with Example"]);
  const noZone = { ...day, tz: undefined };
  assert.deepEqual(eventsNotMatched(noZone).map(e => e.summary), ["Meeting with Example", "Flight EX1, AAA → BBB"],
    "a day with no zone keeps the date the event's string spells");
});

test("the manifest splits events the same way the email does", () => {
  const day = { date: "2026-10-20", stops: [
      { id: "s-3", start: "16:19", end: "18:02", place: { name: "Visiting Nana", source: "user_confirmed" },
        provenance: { tier: "CONFIRMED", confirmed_name: "Visiting Nana" }, calendar_event: POOL, photos: [] },
      { id: "s-6", start: "20:06", end: "22:09", place: { name: "Bistro Example", source: "user_confirmed" },
        provenance: { tier: "CONFIRMED", confirmed_name: "Bistro Example" }, calendar_event: DINNER, photos: [] }],
    unmatched_calendar_events: [QUINN, TOMORROW] };
  const m = render.buildManifest(day, {});
  assert.equal(m.stops.find(s => s.id === "s-3").calendar_event, null, "an overlap is not this stop's event");
  assert.equal(m.stops.find(s => s.id === "s-6").calendar_event.corroborated, true);
  assert.deepEqual(m.unmatched_calendar_events.map(e => e.summary), ["Pool guys in Villa Example", "Quinn <> User"]);
});

// 2026-10-28: an hour-long block at a polling place, a 24-minute stop at that place
// inside it (36% of the event). The share test is for a stop elsewhere that only
// overlaps the hours, so at the event's own place a quarter of it is enough; a
// sliver at the place, or the same share somewhere else, still is not.
test("a shorter stop at the event's own place is that event; a sliver there, or elsewhere, is not", () => {
  const VOTE = { summary: "Vote", location: "The school, 9 Main St", physical: true, location_match: true,
    start: "2026-10-27T15:00:00+02:00", end: "2026-10-27T16:00:00+02:00", duration_min: 60, event_share: 0.36 };
  const at = (cal) => ({ date: "2026-10-27", unmatched_calendar_events: [], stops: [stop("s5", "The school", cal)] });
  assert.deepEqual(eventsNotMatched(at(VOTE)), []);
  assert.equal(render._internal.calendarCorroborated(at(VOTE).stops[0]), true);
  assert.deepEqual(eventsNotMatched(at({ ...VOTE, event_share: 0.1 })).map(e => e.summary), ["Vote"]);
  assert.deepEqual(eventsNotMatched(at({ ...VOTE, location_match: false })).map(e => e.summary), ["Vote"]);
});

// One summary printed one Zoom meeting twice (the call
// line, and its invite under "Events not matched"), listed one guest twice
// ("Lena Example and Lena", one person who rejoined under a second name),
// showed a flight as "9:05am-3:42am" (its end is the next day), and timed a
// 0.3-mile walk at 4 min (the gap between two stop edges, not the walk).
const { callCoversEvent, eventClock, movementHtml } = render._internal;

const INVITE = { summary: "AI meeting: Dan + Lena + User", location: null, physical: "",
  start: "2026-10-28T09:30:00+02:00", end: "2026-10-28T10:30:00+02:00", duration_min: 60 };
const ZOOM = { who: "Dan Example and Lena Example", source: "zoom", status: "held",
  start: "2026-10-28T07:32:54Z", end: "2026-10-28T08:34:05Z", evidence: { call_log: true } };
const FLIGHT = { summary: "Noa & Alex depart Seaside City (EL AL)", location: null, physical: "",
  start: "2026-10-28T09:05:00+02:00", end: "2026-10-29T03:42:00+02:00", duration_min: 1117 };

test("a Zoom call from the call log takes its own invite out of the unmatched list", () => {
  const day = { date: "2026-10-28", stops: [], calls: [ZOOM], unmatched_calendar_events: [INVITE, FLIGHT] };
  assert.deepEqual(eventsNotMatched(day).map((e) => e.summary), [FLIGHT.summary]);
});

test("a call does not claim a physical event, one starting far off, or one it barely covers", () => {
  assert.equal(callCoversEvent(ZOOM, { ...INVITE, physical: true }), false);
  assert.equal(callCoversEvent(ZOOM, { ...INVITE, start: "2026-10-28T08:40:00+02:00", end: "2026-10-28T10:40:00+02:00" }), false);
  assert.equal(callCoversEvent(ZOOM, { ...INVITE, start: "2026-10-28T09:30:00+02:00", end: "2026-10-28T13:30:00+02:00" }), false);
  assert.equal(callCoversEvent({ ...ZOOM, calendar: { summary: "x", start: INVITE.start } }, INVITE), false);
  assert.equal(callCoversEvent(ZOOM, INVITE), true);
});

test("an event that ends on a later date shows its start only", () => {
  assert.deepEqual(eventClock(FLIGHT, "Asia/Jerusalem"), { t0: "09:05", t1: "" });
  assert.deepEqual(eventClock(FLIGHT, null), { t0: "09:05", t1: "" });
  assert.deepEqual(eventClock(INVITE, "Asia/Jerusalem"), { t0: "09:30", t1: "10:30" });
});

const U = (hms) => Date.parse(`2026-10-28T${hms}Z`);
const text = (html) => html.replace(/<[^>]+>/g, "");
const flat = { id: "s-a", end: "19:40", end_ts_ms: U("17:40:00"), tz: "Asia/Jerusalem" };
const cafe = { id: "s-b", start: "19:44", start_ts_ms: U("17:44:00"), tz: "Asia/Jerusalem" };
const day = (m) => ({ date: "2026-10-28", tz: "Asia/Jerusalem", path: { spine: [], segments: [
  { start_ms: U("17:40:30"), end_ms: U("17:43:30"), streets: ["Rabbi Tanhum", "Amiad"], legs: [{ t0: U("17:40:30"), t1: U("17:43:30"), m }] }] } });

test("a walk too fast for its minutes keeps its distance and drops the duration", () => {
  const line = text(movementHtml(day(480), flat, cafe));
  assert.match(line, /Walked (at least )?0\.3 miles around Rabbi Tanhum and Amiad\./);
  assert.doesNotMatch(line, /about/);
});

test("a walk at a walking pace keeps its duration", () => {
  const line = text(movementHtml(day(300), flat, cafe));
  assert.match(line, /Walked (at least )?0\.2 miles around Rabbi Tanhum and Amiad, about 4 min\./);
});

// A stop the event itself named is that event, however little of the event's hours the day left it. A late block
// (23:45 to 00:30) named the last stop of the day; the day ends at midnight, so the stop held a third of the
// event, fell under the 40% bar and the event printed a second time under "Events not matched".
const LATE_PICKUP = { summary: "Car pickup Example Airport", location: "Example Airport Rental Center, Example City", physical: true,
  location_match: false, start: "2026-10-20T23:45:00+03:00", end: "2026-10-21T00:30:00+03:00", duration_min: 45, event_share: 0.33 };
const namedBy = (cal, place) => ({ id: "z", calendar_event: cal, place,
  provenance: { tier: "CONFIRMED", confirmed_name: place.name, display_name: place.name } });

test("a stop named from the event is that event, even when the day's end cut it under the share bar", () => {
  const day = { date: "2026-10-20", unmatched_calendar_events: [],
    stops: [namedBy(LATE_PICKUP, { name: LATE_PICKUP.summary, address: LATE_PICKUP.location, source: "calendar_corroborated" })] };
  assert.deepEqual(eventsNotMatched(day), []);
});

test("a stop named from the event's address and venue is that event too", () => {
  const day = { date: "2026-10-20", unmatched_calendar_events: [],
    stops: [namedBy(LATE_PICKUP, { name: "Some Other Name", address: LATE_PICKUP.location, source: "calendar_corroborated" })] };
  assert.deepEqual(eventsNotMatched(day), []);
});

test("a stop the event did not name, or one named by another source, still needs the share", () => {
  const other = { ...LATE_PICKUP, summary: "Car pickup Example Airport", location: "Elsewhere Plaza" };
  const notNamed = { name: "Example Airport Rental Center", address: "Another Address", source: "calendar_corroborated" };
  assert.deepEqual(eventsNotMatched({ date: "2026-10-20", unmatched_calendar_events: [], stops: [namedBy(other, notNamed)] }).map(e => e.summary),
    ["Car pickup Example Airport"]);
  const bySource = { name: LATE_PICKUP.summary, address: LATE_PICKUP.location, source: "google_places" };
  assert.deepEqual(eventsNotMatched({ date: "2026-10-20", unmatched_calendar_events: [], stops: [namedBy(LATE_PICKUP, bySource)] }).map(e => e.summary),
    ["Car pickup Example Airport"]);
});

test("JORI_CAL_NAMED_STOP=0 restores the share test", () => {
  const day = { date: "2026-10-20", unmatched_calendar_events: [],
    stops: [namedBy(LATE_PICKUP, { name: LATE_PICKUP.summary, address: LATE_PICKUP.location, source: "calendar_corroborated" })] };
  process.env.JORI_CAL_NAMED_STOP = "0";
  try { assert.equal(eventsNotMatched(day).length, 1); } finally { delete process.env.JORI_CAL_NAMED_STOP; }
});

// A booked journey's arrival is the booking's clock. A flight in early left the user at the next stop before
// the booked arrival while the block said "Arrives <the booked time>"; with the trace placing the user at the
// stop the journey ends at before that clock, the line says "Scheduled to arrive".
{
const { buildJourneys } = require(path.join(ROOT, "lib/journeys.js"));
const TZ = "Etc/GMT+5";   // UTC-05:00 all year
const iso = (hm) => `2026-12-05T${hm}:00-05:00`;
const ms = (hm) => Date.parse(iso(hm));
const flat1 = (html) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ");

function stop(id, s, e, name, lat, lon) {
  return { id, start: s, end: e, start_ts_ms: ms(s), end_ts_ms: ms(e), duration_min: Math.round((ms(e) - ms(s)) / 60000), lat, lon, tz: TZ,
    place: { name, source: "user_confirmed" }, companions: [],
    provenance: { title: name, certainty: "known", title_kind: "venue", tier: "CONFIRMED" } };
}
const CAL = [{ summary: "Flight 72 - AAA to BBB", start: iso("09:43"), end: iso("12:34"), location: "AAA", id: "evt-flight" }];
const BOOKING = { type: "flight", status: "confirmed", airline: "Skyline Air", number: "72", from: "AAA", to: "BBB",
  depart: iso("09:43"), arrive: iso("12:34"), calendar_event_id: "evt-flight" };

// the next stop begins at `landedHm`: before the booked 12:34, or after it
function day(landedHm) {
  const stops = [stop("s1", "00:05", "09:20", "Home", 10.0, 20.0), stop("s2", "09:25", "09:48", "Airport", 10.2, 20.1),
    stop("s3", landedHm, "13:19", "Far Airport", 24.0, 30.0), stop("s4", "13:25", "23:59", "Flat", 24.05, 30.05)];
  const legs = stops.slice(0, -1).map((a, i) => ({ from: a.id, to: stops[i + 1].id,
    duration_min: Math.round((stops[i + 1].start_ts_ms - a.end_ts_ms) / 60000), distance_km: 10, mode: null }));
  const j = buildJourneys({ date: "2026-12-05", dayStartMs: ms("00:00"), dayEndMs: ms("00:00") + 86400000, tz: TZ, stops, legs, spine: [],
    bookings: [BOOKING], segments: [], calendar: CAL });
  return { date: "2026-12-05", tz: TZ, tzs: [TZ], stops, travel_legs: legs, calendar_busy: CAL, unmatched_calendar_events: [],
    map_url: "https://example.test/map.png", path: { spine: [], stats: {} }, journeys: j.journeys };
}

test("a flight whose next stop began before the booked arrival says scheduled, not arrives", () => {
  const d = day("12:20");
  const flight = d.journeys.find(j => j.kind === "flight");
  assert.ok(flight.actual && flight.actual.arrived_ms === ms("12:20"), "the trace saw the user at the next stop at 12:20");
  const t = flat1(render.buildSkeleton(d, {}));
  assert.match(t, /9:43am · Skyline Air 72 · AAA to BBB Scheduled to arrive 12:34pm · 2h 51m/);
  assert.doesNotMatch(t, /Skyline Air 72 · AAA to BBB Arrives/);
});

test("a flight whose next stop began after the booked arrival still says arrives", () => {
  const t = flat1(render.buildSkeleton(day("12:43"), {}));
  assert.match(t, /Skyline Air 72 · AAA to BBB Arrives 12:34pm · 2h 51m/);
});

test("a flight the trace did not see arrive still says arrives", () => {
  const d = day("12:43");
  d.journeys = d.journeys.map(j => j.kind === "flight" ? { ...j, actual: null } : j);
  assert.match(flat1(render.buildSkeleton(d, {})), /Skyline Air 72 · AAA to BBB Arrives 12:34pm/);
});

test("a journey built from the trace alone is never scheduled", () => {
  const d = day("12:20");
  d.journeys = d.journeys.map(j => j.kind === "flight" ? { ...j, source: "trace" } : j);
  assert.match(flat1(render.buildSkeleton(d, {})), /Skyline Air 72 · AAA to BBB Arrives 12:34pm/);
});

test("JORI_JOURNEY_SCHEDULED=0 restores arrives", () => {
  process.env.JORI_JOURNEY_SCHEDULED = "0";
  try { assert.match(flat1(render.buildSkeleton(day("12:20"), {})), /Skyline Air 72 · AAA to BBB Arrives 12:34pm/); }
  finally { delete process.env.JORI_JOURNEY_SCHEDULED; }
});
}
