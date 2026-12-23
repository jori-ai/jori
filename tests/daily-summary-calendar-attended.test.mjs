// daily-summary-calendar-attended.test.mjs — a busy calendar event the user
// was at is its own line in the timeline, even at the same place.
//
// 2023-12-01: the user asked that busy events on the calendar that actually
// happened be on the day's timeline as separate events, even when they were
// not in a different location. A home stop carried one calendar event at most
// ("on your calendar"); a second and third meeting held at home were listed
// under "Events not matched to a location".
//
// Run: node --test tests/daily-summary-calendar-attended.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const render = require(path.join(ROOT, "lib/daily-summary-render.js"));
const resolve = require(path.join(ROOT, "lib/resolve-day.js"));
const { attendedEvents, eventsNotMatched, heldCalendarEvent, splitOnMeetings } = render._internal;
const { busyCalendarEvents } = resolve._internal;

const TZ = "America/New_York";
const iso = (hm) => `2023-11-29T${hm}:00-05:00`;
const ms = (hm) => Date.parse(iso(hm));
const ev = (summary, s, e, extra = {}) => ({ summary, start: iso(s), end: iso(e), location: null, ...extra });

function stop(id, s, e, title, extra = {}) {
  return { id, start: s, end: e, start_ts_ms: ms(s), end_ts_ms: ms(e), duration_min: Math.round((ms(e) - ms(s)) / 60000),
    place: { name: title, source: "confirmed_stop", address: extra.address || null }, companions: [],
    provenance: { title, certainty: "known", title_kind: "venue", tier: "CONFIRMED" }, ...extra };
}

const STANDUP = ev("Team standup", "09:30", "10:00", { location: "https://zoom.us/j/123" });
const CATCH_UP = ev("Kit / Sam catch-up", "11:00", "12:00");
const PLUMBER = ev("Plumber", "14:00", "15:00", { location: "12 Palm Way, Springfield" });
const DINNER = ev("Dinner at Bistro Example", "19:00", "21:00", { location: "Bistro Example, Midtown" });

function day(extra = {}) {
  const home = stop("s-1", "07:00", "18:30", "Home", { address: "12 Palm Way, Springfield",
    calendar_event: { ...CATCH_UP, location_match: false, duration_min: 60, event_share: 1 } });
  const bistro = stop("s-2", "19:05", "21:10", "Bistro Example", {
    calendar_event: { ...DINNER, location_match: true, physical: true, duration_min: 120, event_share: 1 } });
  return { date: "2023-11-29", tz: TZ, tzs: [TZ], stops: [home, bistro], travel_legs: [],
    unmatched_calendar_events: [{ ...STANDUP, physical: false }, { ...PLUMBER, physical: true }],
    calendar_busy: [STANDUP, CATCH_UP, PLUMBER, DINNER], ...extra };
}

test("a meeting at the home stop splits it into blocks: Home, Meeting, Home", () => {
  const d = day();
  const a = attendedEvents(d);
  assert.deepEqual((a.byStop["s-1"] || []).map(e => e.summary), ["Team standup", "Kit / Sam catch-up", "Plumber"]);
  // the dinner IS the bistro stop: its header, not a block of its own
  assert.equal(a.byStop["s-2"], undefined);
  const html = render.assemble(render.buildSkeleton(d, {}), { prose: { "s-1": "A day at home." } });
  const heads = [...html.matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)].map(m => m[1].replace(/<[^>]*>/g, "").trim());
  assert.deepEqual(heads, [
    "7:00am · Home",
    "9:30am · Team standup · 30 min · at Home",
    "10:00am · Home · continued",
    "11:00am · Kit / Sam catch-up · 1h · at Home",
    "12:00pm · Home · continued",
    "2:00pm · Plumber · 1h · at Home",
    "3:00pm · Home · continued",
    "7:05pm · Bistro Example",
  ]);
  // the stop's prose prints once, in its first block; no journey between blocks of one stop
  assert.equal(html.split("A day at home.").length - 1, 1);
  assert.ok(!html.includes("on your calendar"), "a busy event the user was at is not 'on your calendar'");
  assert.ok(!html.includes("Events not matched to a location"));
  assert.equal(heldCalendarEvent(d, d.stops[0]), null);
  assert.deepEqual(eventsNotMatched(d), []);
});

test("JORI_CAL_SPLIT=0 lists each one as a line under its stop instead", () => {
  process.env.JORI_CAL_SPLIT = "0";
  try {
    const html = render.assemble(render.buildSkeleton(day(), {}), {});
    for (const t of ["9:30am-10:00am</b> Team standup · 30 min", "11:00am-12:00pm</b> Kit / Sam catch-up · 1h", "2:00pm-3:00pm</b> Plumber · 1h"]) {
      assert.ok(html.includes(t), `${t}\n${html}`);
    }
    assert.ok(!html.includes('class="meeting"'));
  } finally { delete process.env.JORI_CAL_SPLIT; }
});

test("a meeting at the start of a stop opens it; the stop's prose goes to the next block", () => {
  const early = ev("Breakfast call", "07:00", "07:30");
  const d = day({ calendar_busy: [early] });
  const html = render.assemble(render.buildSkeleton(d, {}), { prose: { "s-1": "A day at home." } });
  const heads = [...html.matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)].map(m => m[1].replace(/<[^>]*>/g, "").trim());
  assert.deepEqual(heads.slice(0, 2), ["7:00am · Breakfast call · 30 min · at Home", "7:30am · Home"]);
  assert.ok(html.indexOf("A day at home.") > html.indexOf("7:30am · Home".slice(0, 6)));
  const { stops } = splitOnMeetings(d, d.stops);
  assert.equal(stops[1].id, "s-1");
  assert.equal(stops[0].id, "s-1~0");
});

test("a meeting that began before the user reached the stop is headed with the arrival and the time from then", () => {
  // the stop opens at 19:13, the event began at 19:00 and ends at 21:00 (an hour and 47 minutes of it was at the stop)
  const game = ev("Family game night", "19:00", "21:00");
  const home = stop("s-1", "19:13", "22:12", "Home", { address: "12 Example Street",
    calendar_event: { ...game, location_match: false, duration_min: 120, event_share: 0.89, attached_late: true } });
  const d = { date: "2023-11-29", tz: TZ, tzs: [TZ], stops: [home], travel_legs: [], unmatched_calendar_events: [], calendar_busy: [game] };
  const html = render.assemble(render.buildSkeleton(d, {}), { prose: { "s-1": "An evening in." } });
  const heads = [...html.matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)].map(m => m[1].replace(/<[^>]*>/g, "").trim());
  assert.deepEqual(heads, ["7:13pm · Family game night · 1h 47m · at Home", "9:00pm · Home"],
    "the event's own 7:00pm start and 2h length are not the part the user was at");
  const md = render.buildMarkdown(d, { prose: { "s-1": "An evening in." } });
  assert.ok(md.includes("### 19:13-21:00 · **Family game night** · 1h 47m"), md);
  // an event inside the stop keeps its own times
  const inside = ev("Family game night", "19:30", "20:30");
  const d2 = { ...d, calendar_busy: [inside] };
  const heads2 = [...render.assemble(render.buildSkeleton(d2, {}), {}).matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)].map(m => m[1].replace(/<[^>]*>/g, "").trim());
  assert.ok(heads2.includes("7:30pm · Family game night · 1h · at Home"), heads2.join(" | "));
});

test("a time the user stated for an event replaces the calendar's on every copy, and the block follows it", () => {
  const { applyCorrectionEventTimes } = require(path.join(ROOT, "lib/daily-summary-harvest.js"));
  const cook = ev("Cooking", "14:00", "16:30");
  const home = stop("s-1", "07:45", "18:54", "Home", { address: "12 Example Street", calendar_event: { ...cook, location_match: false, duration_min: 150, event_share: 1 } });
  const d = { date: "2023-11-29", tz: TZ, tzs: [TZ], stops: [home], travel_legs: [], unmatched_calendar_events: [], calendar_busy: [cook] };
  const heads = (x) => [...render.assemble(render.buildSkeleton(x, {}), {}).matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)].map(m => m[1].replace(/<[^>]*>/g, "").trim());
  assert.ok(heads(d).includes("2:00pm · Cooking · 2h 30m · at Home"), heads(d).join(" | "));
  const applied = applyCorrectionEventTimes(d, [{ said_at: iso("19:25"), text: "I was cooking from 1pm to 4:30pm", events: { Cooking: { from: iso("13:00"), to: iso("16:30") } } }]);
  assert.equal(applied.length, 2, "the busy list's copy and the stop's copy");
  assert.deepEqual(heads(d), ["7:45am · Home", "1:00pm · Cooking · 3h 30m · at Home", "4:30pm · Home · continued"]);
  assert.equal(home.calendar_event.duration_min, 210);
  assert.equal((attendedEvents(d).byStop["s-1"] || []).length, 1, "still one event, not the corrected one beside the original");
});

test("the wiki page splits the same way, and the manifest carries them on the stop", () => {
  const d = day();
  const md = render.buildMarkdown(d, {});
  assert.ok(md.includes("### 09:30-10:00 · **Team standup** · 30 min · at Home"), md);
  assert.ok(md.includes("### 14:00-15:00 · **Plumber** · 1h · at Home"), md);
  assert.ok(md.includes("### 15:00-18:30 · **Home**"), md);
  const m = render.buildManifest(d, {});
  assert.equal(m.stops.length, 2);
  assert.deepEqual(m.stops[0].calendar_attended.map(e => e.summary), ["Team standup", "Kit / Sam catch-up", "Plumber"]);
  assert.deepEqual(m.unmatched_calendar_events, []);
});

test("an event placed somewhere else while GPS has the user home did not happen there", () => {
  const away = ev("Dentist", "15:30", "16:30", { location: "Coral Dental, 400 Ocean Dr" });
  const d = day({ calendar_busy: [STANDUP, CATCH_UP, PLUMBER, DINNER, away],
    unmatched_calendar_events: [{ ...STANDUP, physical: false }, { ...PLUMBER, physical: true }, { ...away, physical: true }] });
  assert.ok(!(attendedEvents(d).byStop["s-1"] || []).some(e => e.summary === "Dentist"));
  assert.deepEqual(eventsNotMatched(d).map(e => e.summary), ["Dentist"]);
});

test("free events, and a day resolved before calendar_busy, list nothing new", () => {
  const d = day({ calendar_busy: undefined });
  assert.deepEqual(attendedEvents(d).byStop, {});
  // the old behaviour stands: the standup and plumber are unmatched, Dan is on your calendar
  assert.deepEqual(eventsNotMatched(d).map(e => e.summary), ["Team standup", "Plumber"]);
  assert.equal(heldCalendarEvent(d, d.stops[0]).summary, "Kit / Sam catch-up");
});

test("an event no stop holds half of is not listed as attended", () => {
  const late = ev("Late sync", "18:15", "19:15");
  const d = day({ calendar_busy: [late] });
  assert.deepEqual(attendedEvents(d).byStop, {});
});

test("a call the call reader left out is not listed as attended", () => {
  const d = day({ calls_left_out: [{ start: STANDUP.start, end: STANDUP.end, why: "Zoom has no record of the other side" }] });
  assert.ok(!(attendedEvents(d).byStop["s-1"] || []).some(e => e.summary === "Team standup"));
  assert.deepEqual(eventsNotMatched(d).map(e => e.summary), ["Team standup"]);
});

test("busyCalendarEvents keeps timed busy meetings only", () => {
  const g = (summary, extra = {}) => ({ summary, start: { dateTime: iso("10:00") }, end: { dateTime: iso("11:00") }, ...extra });
  const out = busyCalendarEvents([
    g("Busy meeting"),
    g("Free hold", { transparency: "transparent" }),
    g("Declined", { self_response: "declined" }),
    g("Cancelled", { status: "cancelled" }),
    g("Office", { event_type: "workingLocation" }),
    { summary: "All day", start: { date: "2023-11-29" }, end: { date: "2023-11-30" } },
    g("Tiny", { end: { dateTime: iso("09:56") } }),
  ]);
  assert.deepEqual(out.map(e => e.summary), ["Busy meeting"]);
});

test("a call falls into the block its time is in", () => {
  const d = day({ calls: [{ who: "Sam", source: "zoom", status: "held", minutes: 20, start: iso("16:00"), end: iso("16:20") }] });
  const html = render.assemble(render.buildSkeleton(d, {}), {});
  const after = html.slice(html.indexOf("3:00pm · <b>Home"));
  assert.ok(after.indexOf("Call with Sam") > 0 && after.indexOf("Call with Sam") < after.indexOf("Bistro Example"), html);
  assert.ok(html.indexOf("Call with Sam") > html.indexOf("Plumber"));
});

// A meeting whose record has no end of its own is laid out to the calendar's end time. That
// plan end is not a boundary the user crossed: a short stretch after it is the meeting running
// over, so it does not open a separate block at the planned end (a meeting planned to end on
// the hour, with the stay ending a few minutes later, drew a second block at the planned end).
test("a meeting record with no end of its own keeps a short stretch after the plan's end", () => {
  const record = (over = {}) => ({ summary: "Family game", calendar: { start: iso("19:30"), end: iso("22:00"), location: null },
    happened: { value: "yes" }, where: { mode: "in_person", place: "Home", stop_id: "s-1" }, start: null, end: null,
    participants: { names: ["Pat"] }, what: { text: "You played." }, ...over });
  const build = (until, rec) => {
    const home = stop("s-1", "19:13", until, "Home", { address: "12 Palm Way, Springfield" });
    return { date: "2023-11-29", tz: TZ, tzs: [TZ], stops: [home], travel_legs: [], unmatched_calendar_events: [],
      calendar_busy: [], meeting_records: { status: "ok", records: [rec] } };
  };
  const windows = (d) => splitOnMeetings(d, d.stops).stops.map(s => `${s.start}-${s.end}${s._meeting ? " meeting" : ""}`);
  // 12 minutes after the plan's end: the meeting holds them, no 22:00 block
  assert.deepEqual(windows(build("22:12", record())), ["19:13-19:30", "19:30-22:12 meeting"]);
  // an hour after it: the user was plainly somewhere else in the stop, so it is its own block
  assert.deepEqual(windows(build("23:00", record())), ["19:13-19:30", "19:30-22:00 meeting", "22:00-23:00"]);
  // a record that has an end of its own keeps the plain rule: 12 minutes is a block
  assert.deepEqual(windows(build("22:12", record({ start: iso("19:30"), end: iso("22:00") }))), ["19:13-19:30", "19:30-22:00 meeting", "22:00-22:12"]);
  // JORI_CAL_OPEN_END_TAIL_MIN=0 restores the plain rule for a plan-only end
  process.env.JORI_CAL_OPEN_END_TAIL_MIN = "0";
  try {
    // module constant is read at load: the flag is checked with a fresh load
    const fresh = (() => { const p = require.resolve(path.join(ROOT, "lib/daily-summary-render.js")); delete require.cache[p]; return require(p); })();
    const d = build("22:12", record());
    assert.deepEqual(fresh._internal.splitOnMeetings(d, d.stops).stops.map(s => `${s.start}-${s.end}${s._meeting ? " meeting" : ""}`), ["19:13-19:30", "19:30-22:00 meeting", "22:00-22:12"]);
  } finally { delete process.env.JORI_CAL_OPEN_END_TAIL_MIN; delete require.cache[require.resolve(path.join(ROOT, "lib/daily-summary-render.js"))]; }
});

// A block that opens at a plan-only meeting end starts when the calendar said the meeting would
// end, which is not a moment the user crossed anything. Its header says "about"; a record with an
// end of its own is a real boundary and keeps the plain time (a meeting planned for a fixed span,
// with the stay running much later, drew a home block as if the meeting ended on the dot).
test("a block that opens at a plan-only meeting end says about; one after a recorded end does not", () => {
  const record = (over = {}) => ({ summary: "Family game", calendar: { start: iso("19:30"), end: iso("22:00"), location: null },
    happened: { value: "yes" }, where: { mode: "in_person", place: "Home", stop_id: "s-1" }, start: null, end: null,
    participants: { names: ["Pat"] }, what: { text: "You played." }, ...over });
  const build = (rec) => {
    const home = stop("s-1", "19:06", "23:50", "Home", { address: "12 Palm Way, Springfield" });
    return { date: "2023-11-29", tz: TZ, tzs: [TZ], stops: [home], travel_legs: [], unmatched_calendar_events: [],
      calendar_busy: [], meeting_records: { status: "ok", records: [rec] } };
  };
  const heads = (d) => [...render.assemble(render.buildSkeleton(d, {}), { prose: {} }).matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)]
    .map(m => m[1].replace(/<[^>]*>/g, "").trim());
  const plan = heads(build(record()));
  assert.equal(plan.length, 3, plan.join(" | "));
  assert.ok(plan[2].startsWith("about 10:00pm · Home"), plan.join(" | "));
  assert.ok(!plan[0].startsWith("about"), plan.join(" | "));
  const real = heads(build(record({ start: iso("19:30"), end: iso("22:00") })));
  assert.ok(real[real.length - 1].startsWith("10:00pm · Home"), real.join(" | "));
  // the markdown the wiki reads says it too
  const md = render.buildMarkdown(build(record()), { prose: {} });
  assert.match(md, /### about 22:00-23:50/);
});

// "3 stops" over six headers read as a miscount: the timeline draws each meeting the user was at
// as its own block inside a stop, so the count names them.
test("the header count names the meetings drawn as blocks of their own", () => {
  const caption = (d) => (render.buildSkeleton({ ...d, map_url: "https://example.test/map.png" }, {})
    .match(/<p style="color:#999;font-size:12px;margin:0 0 16px;">([^<]*)<\/p>/) || [])[1] || "";
  assert.match(caption(day()), /2 stops · 3 meetings/);
  // a day with no meeting to draw says nothing about meetings
  const quiet = caption(day({ calendar_busy: [], unmatched_calendar_events: [] }));
  assert.match(quiet, /2 stops/);
  assert.ok(!/meeting/.test(quiet), quiet);
});

// A record with no start of its own is laid out at the calendar's hour, and that hour used to pick
// the stop that held it. An in-person errand planned for midday at a shop was drawn at the shop
// while the phone had the user at home through that hour; the record itself said the stop was not
// at the planned time. A place that is not the stop's, with no start and no stop of its own, is
// listed with the plan's time called the plan's, not drawn.
test("an in-person record with no start, at a place the stop is not, is listed and not drawn at the plan's hour", () => {
  const record = (over = {}) => ({ summary: "Pick up the parcel", calendar: { start: iso("12:15"), end: iso("12:30"), location: "Corner Pharmacy, 5 Main St, Springfield" },
    happened: { value: "yes" }, where: { mode: "in_person", place: "Corner Pharmacy", stop_id: null, elsewhere: false }, start: null, end: null,
    participants: { names: [] }, what: { text: "You picked up the parcel." }, reason: "GPS has you at home then.", ...over });
  const build = (rec) => {
    const home = stop("s-1", "09:00", "15:00", "Home", { address: "12 Palm Way, Springfield" });
    return { date: "2023-11-29", tz: TZ, tzs: [TZ], stops: [home], travel_legs: [], unmatched_calendar_events: [],
      calendar_busy: [], meeting_records: { status: "ok", records: [rec] } };
  };
  const heads = (d) => [...render.assemble(render.buildSkeleton(d, {}), { prose: {} }).matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)]
    .map(m => m[1].replace(/<[^>]*>/g, "").trim());
  const d = build(record());
  assert.equal(attendedEvents(d).byStop["s-1"], undefined);
  assert.deepEqual(heads(d), ["9:00am · Home"]);
  const listed = eventsNotMatched(d);
  assert.equal(listed.length, 1);
  assert.match(listed[0]._note, /took place at Corner Pharmacy; the day does not show when/);
  // no clock beside it: the calendar's hour is the plan's, not a moment it happened (HTML and the wiki markdown)
  assert.equal(listed[0]._untimed, true);
  const page = render.assemble(render.buildSkeleton(d, {}), { prose: {} });
  assert.match(page, /<li>Pick up the parcel · /);
  assert.ok(!/12:15pm/.test(page), "the plan's hour is not printed for a visit the day cannot time");
  const wiki = render.buildMarkdown(d, { prose: {} });
  assert.match(wiki, /- Pick up the parcel · /);
  assert.ok(!/12:15/.test(wiki));
  // a stop the record names is where it was held, whatever the plan's place says
  assert.equal(attendedEvents(build(record({ where: { mode: "in_person", place: "Corner Pharmacy", stop_id: "s-1", elsewhere: false } }))).byStop["s-1"].length, 1);
  // a start of its own is the evidence the plan's hour lacks: drawn, as before
  const timed = build(record({ start: iso("12:20"), end: iso("12:25") }));
  assert.equal(attendedEvents(timed).byStop["s-1"].length, 1);
  assert.deepEqual(eventsNotMatched(timed), []);
  // a place that is the stop's own keeps its block
  const here = build(record({ calendar: { start: iso("12:15"), end: iso("12:30"), location: "12 Palm Way, Springfield" }, where: { mode: "in_person", place: "Home", stop_id: null, elsewhere: false } }));
  assert.equal(attendedEvents(here).byStop["s-1"].length, 1);
  // JORI_RECORD_PLAN_CLOCK_PLACE=0 places it by the plan's clock again
  process.env.JORI_RECORD_PLAN_CLOCK_PLACE = "0";
  try { assert.equal(attendedEvents(d).byStop["s-1"].length, 1); } finally { delete process.env.JORI_RECORD_PLAN_CLOCK_PLACE; }
});

// A meeting its record (the user's own correction) puts at another door of the stop's own address, with
// times of its own, is drawn in the stop under that place: the phone cannot tell the doors apart, so it
// cannot contradict the user. The stop carried the plan's copy of the event as its own calendar event,
// and that copy used to keep the unplaced record out of the listing as well: drawn nowhere, listed nowhere.
test("a record held at another door of the stop's address is drawn there under its own place; one at another address is listed, not lost", () => {
  const nextDoor = (over = {}) => ({ summary: "Probe visit", calendar: { start: iso("09:30"), end: iso("10:30"), location: "12 Palm Way, Apt 1D, Springfield" },
    happened: { value: "yes" }, where: { mode: "in_person", place: "Unit 1C, 12 Palm Way (next door to home)", stop_id: null, elsewhere: true },
    start: iso("10:30"), end: iso("12:00"), participants: { names: ["the technician"] }, what: { text: "The technician cut the probes open." }, ...over });
  const build = (rec) => {
    const home = stop("s-1", "00:00", "17:00", "Home", { address: "12 Palm Way, Springfield",
      calendar_event: { summary: "Probe visit", start: iso("10:30"), end: iso("12:00"), location: "12 Palm Way, Apt 1D, Springfield", location_match: true, physical: true, duration_min: 90, event_share: 1 } });
    return { date: "2023-11-29", tz: TZ, tzs: [TZ], stops: [home], travel_legs: [], unmatched_calendar_events: [],
      calendar_busy: [], meeting_records: { status: "ok", records: [rec] } };
  };
  const heads = (d) => [...render.assemble(render.buildSkeleton(d, {}), { prose: {} }).matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)]
    .map(m => m[1].replace(/<[^>]*>/g, "").trim());
  // the same address: a block of its own, at the place the user named, and nothing listed twice
  const d = build(nextDoor());
  assert.equal(attendedEvents(d).byStop["s-1"].length, 1);
  assert.deepEqual(eventsNotMatched(d), []);
  const h = heads(d);
  assert.equal(h.length, 3, h.join(" | "));
  assert.match(h[1], /^10:30am · Probe visit · 1h 30m · at Unit 1C, 12 Palm Way \(next door to home\) · with the technician/);
  // another address: not drawn, and listed even though the stop carries the event's plan copy
  const far = build(nextDoor({ where: { mode: "in_person", place: "Corner Pharmacy, 5 Main St", stop_id: null, elsewhere: true } }));
  assert.equal(attendedEvents(far).byStop["s-1"], undefined);
  const listed = eventsNotMatched(far);
  assert.equal(listed.length, 1);
  assert.match(listed[0]._note, /took place at Corner Pharmacy, 5 Main St/);
  // no times of its own: the plan's hour is not a moment the user crossed, so it is listed, not drawn
  const untimed = build(nextDoor({ start: null, end: null }));
  assert.equal(attendedEvents(untimed).byStop["s-1"], undefined);
  assert.equal(eventsNotMatched(untimed).length, 1);
  // a house number alone is not an address: "12 Elm St" shares only "12" with "12 Palm Way"; a street alone
  // is not one either (another house number); and a street type, a city or a zip another building shares is not a street word
  for (const place of ["12 Elm St", "400 Palm Way", "12 Oak Way, Springfield", "99 Palm Way (next door to home)"]) {
    const other = build(nextDoor({ where: { mode: "in_person", place, stop_id: null, elsewhere: true } }));
    assert.equal(attendedEvents(other).byStop["s-1"], undefined, place);
  }
  const avenue = (home, there) => {
    const h = stop("s-1", "00:00", "17:00", "Home", { address: home });
    return { date: "2023-11-29", tz: TZ, tzs: [TZ], stops: [h], travel_legs: [], unmatched_calendar_events: [], calendar_busy: [],
      meeting_records: { status: "ok", records: [nextDoor({ where: { mode: "in_person", place: there, stop_id: null, elsewhere: true } })] } };
  };
  // invented fixture addresses
  const NEAR = "17 Oak Court, Springfield, ST 00000", FAR = "17 Elm Court, Springfield 00000"; // kernel-guard-ok: invented fixture address
  assert.equal(attendedEvents(avenue(NEAR, FAR)).byStop["s-1"], undefined, "same house number, street type, city and zip; another street");
  assert.equal(attendedEvents(avenue(NEAR, "Apt 2B, 17 Oak Court")).byStop["s-1"].length, 1);  // kernel-guard-ok: invented fixture address
  // the stop must hold at least half of the visit: a window mostly outside it is another place's
  const mostlyAway = build(nextDoor({ start: iso("16:30"), end: iso("19:30") }));
  assert.equal(attendedEvents(mostlyAway).byStop["s-1"], undefined);
  // the switches restore the old behaviour
  process.env.JORI_RECORD_SAME_ADDRESS = "0";
  try { assert.equal(attendedEvents(d).byStop["s-1"], undefined); } finally { delete process.env.JORI_RECORD_SAME_ADDRESS; }
  process.env.JORI_RECORD_UNPLACED_LISTED = "0";
  try { assert.deepEqual(eventsNotMatched(far), []); } finally { delete process.env.JORI_RECORD_UNPLACED_LISTED; }
});

// 2023-12-02: the stay after a meeting has a prose slot of its own. A stop a meeting
// split into blocks (Home, Meeting, Home) kept its prose on the first block only, so the
// stay after the meeting printed as a bare header (the reviewer read it as the same stay
// twice) and what happened after the meeting had no block to be written under.
const { continuationBlocks } = render._internal;
const PLANNING = ev("Planning call", "10:00", "11:00");
const VENDOR = ev("Vendor visit", "14:00", "15:00");
const contDay = (busy) => ({ date: "2023-11-29", tz: TZ, tzs: [TZ], travel_legs: [], unmatched_calendar_events: [],
  stops: [stop("s-1", "07:45", "18:54", "Home", { address: "12 Palm Way, Springfield" })], calendar_busy: busy });

test("the stay after a meeting is a continuation block with its own id; the first block keeps the stop's id", () => {
  const d = contDay([PLANNING]);
  assert.deepEqual(continuationBlocks(d).map(b => [b.id, b._piece_of, b.start, b.end]), [["s-1~2", "s-1", "11:00", "18:54"]]);
  assert.equal(render.skeletonBlocks(d)[0].id, "s-1");
  assert.deepEqual(continuationBlocks(contDay([PLANNING, VENDOR])).map(b => [b.id, b.start]), [["s-1~2", "11:00"], ["s-1~4", "15:00"]]);
  assert.deepEqual(continuationBlocks(contDay([])), [], "a stop no meeting splits has none");
});

test("the manifest lists each continuation as a prose slot with the window it covers", () => {
  const m = render.buildManifest(contDay([PLANNING]), {});
  assert.deepEqual(m.prose_slots, ["s-1", "s-1~2"]);
  assert.deepEqual(m.prose_blocks, [{ id: "s-1~2", continues: "s-1", start: "11:00", end: "18:54" }]);
  assert.deepEqual(render.buildManifest(contDay([]), {}).prose_blocks, []);
});

test("the email and the wiki page print a continuation's prose under its own header, and no aside slot for it", () => {
  const d = contDay([PLANNING]);
  const skeleton = render.buildSkeleton(d, {});
  assert.ok(skeleton.includes("{{PROSE:s-1}}") && skeleton.includes("{{PROSE:s-1~2}}"), skeleton);
  assert.ok(skeleton.includes("{{ASIDE:s-1}}") && !skeleton.includes("{{ASIDE:s-1~2}}"), "only the stop's own block has an aside");
  const prose = { prose: { "s-1": "MORNING", "s-1~2": "AFTERNOON" } };
  for (const out of [render.assemble(skeleton, prose), render.buildMarkdown(d, prose)]) {
    const at = (m) => out.indexOf(m);
    assert.ok(at("MORNING") > 0 && at("MORNING") < at("Planning call") && at("Planning call") < at("AFTERNOON"), out);
  }
  // a continuation with no prose is an empty paragraph, as the first block is; a meeting block never takes prose
  assert.ok(!render.assemble(skeleton, { prose: { "s-1": "MORNING" } }).includes("{{PROSE"));
  assert.ok(!render.assemble(skeleton, { prose: { "s-1~1": "NOT PRINTED" } }).includes("NOT PRINTED"));
});

// A meeting its record says only PARTLY happened is not worded as one that took place. A recurring
// video call whose room was open a short time with only the user in it (the invitee had declined) read
// "took place on Zoom" under "Events not matched", and as a plain block with no word of it inside a
// stop, so the review rejected the day. The block's line and the unmatched list now say it only
// partly took place; the record's own reason is not printed (the review's fact sheet does not carry
// it for a meeting that happened, so a printed reason reads as invented) and is the narrator's to use.
// JORI_RECORD_PARTLY_NOTE=0 restores the plain wording.
const PARTLY_REASON = "The room was open 10:00-10:21am with only you in it; Pat declined the invite and no one else joined.";
const partlyRecord = (over = {}) => ({ summary: "Sync with Pat", calendar: { start: iso("10:00"), end: iso("10:30"), location: "https://zoom.example/j/1" },
  happened: { value: "partly" }, where: { mode: "virtual", platform: "zoom", stop_id: "s-1" },
  start: iso("10:00"), end: iso("10:14"), participants: { names: [] }, what: null, reason: PARTLY_REASON, ...over });
const partlyDay = (rec, withStop = true) => ({ date: "2023-11-29", tz: TZ, tzs: [TZ],
  stops: withStop ? [stop("s-1", "08:00", "18:00", "Home", { address: "12 Palm Way, Springfield" })] : [],
  travel_legs: [], unmatched_calendar_events: [], calendar_busy: [], meeting_records: { status: "ok", records: [rec] } });
const flatText = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

test("a partly-held meeting block says it only partly took place, and does not print the record's reason", () => {
  const d = partlyDay(partlyRecord());
  const page = flatText(render.assemble(render.buildSkeleton(d, {}), { prose: {} }));
  assert.match(page, /Sync with Pat · 14 min · on Zoom, while at Home Only partly took place\./);
  assert.ok(!/declined|no one else joined/.test(page), page);
  const md = render.buildMarkdown(d, { prose: {} });
  assert.match(md, /Only partly took place\./);
  assert.ok(!/declined/.test(md), md);
});

test("a meeting that fully happened keeps its own line and gains no partly note", () => {
  const d = partlyDay(partlyRecord({ happened: { value: "yes" }, what: { text: "You went over the plan." }, participants: { names: ["Pat"] } }));
  const page = flatText(render.assemble(render.buildSkeleton(d, {}), { prose: {} }));
  assert.match(page, /You went over the plan\./);
  assert.ok(!/partly/i.test(page), page);
});

test("a partly-held meeting with its own line keeps it and adds that it only partly took place", () => {
  const page = flatText(render.assemble(render.buildSkeleton(partlyDay(partlyRecord({ what: { text: "You looked at the roadmap alone." } })), {}), { prose: {} }));
  assert.match(page, /You looked at the roadmap alone\. Only partly took place\./);
});

test("a partly-held meeting no stop holds is listed as only partly taking place, never as taking place", () => {
  const d = partlyDay(partlyRecord({ where: { mode: "virtual", platform: "zoom", stop_id: null } }), false);
  const listed = eventsNotMatched(d);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]._note, "only partly took place on Zoom");
});

test("JORI_RECORD_PARTLY_NOTE=0 restores the plain wording", () => {
  process.env.JORI_RECORD_PARTLY_NOTE = "0";
  try {
    assert.equal(eventsNotMatched(partlyDay(partlyRecord({ where: { mode: "virtual", platform: "zoom", stop_id: null } }), false))[0]._note, "took place on Zoom");
    assert.ok(!/partly/i.test(flatText(render.assemble(render.buildSkeleton(partlyDay(partlyRecord()), {}), { prose: {} }))));
  } finally { delete process.env.JORI_RECORD_PARTLY_NOTE; }
});

// A call moved from its planned morning slot to the afternoon has a record with its own start and no end.
// "Events not matched" paired the record's start with the calendar's end ("3:25pm to 10:30am", an end
// before the start). The record's start now stands alone; the plan's end belongs to the plan's start.
// JORI_RECORD_END_PLAN=0 restores the pairing.
const movedCall = (over = {}) => partlyRecord({ summary: "Weekly call", happened: { value: "yes" }, where: { mode: "virtual", platform: "zoom", stop_id: null },
  start: iso("15:25"), end: null, ...over });

test("a record with a start and no end is listed from its start, never to the plan's earlier end", () => {
  const d = partlyDay(movedCall(), false);
  const [ev] = eventsNotMatched(d);
  assert.equal(ev.start, iso("15:25"));
  assert.ok(!ev.end, `end ${ev.end}`);
  const page = flatText(render.assemble(render.buildSkeleton(d, {}), { prose: {} }));
  assert.match(page, /3:25pm Weekly call/);
  assert.ok(!/3:25pm\s*[–-]\s*10:30am/.test(page), page);
  assert.ok(!/3:25pm-10:30am/.test(render.buildMarkdown(d, { prose: {} })));
});

test("a record with its own start and end keeps both, and a plan end after the start is not lost", () => {
  const [both] = eventsNotMatched(partlyDay(movedCall({ end: iso("16:05") }), false));
  assert.equal(both.end, iso("16:05"));
});

test("JORI_RECORD_END_PLAN=0 restores the calendar's end beside the record's start", () => {
  process.env.JORI_RECORD_END_PLAN = "0";
  try { assert.equal(eventsNotMatched(partlyDay(movedCall(), false))[0].end, iso("10:30")); }
  finally { delete process.env.JORI_RECORD_END_PLAN; }
});

// An outing the record spreads over several stops (a mall, a lunch, the mall again) with no stop of its
// own is held by none of them. It was drawn in the stop with the biggest slice, covered that stop whole
// and replaced its header, at that stop's hour. It is now listed under "Events not matched" at its own
// window and every stop keeps its header. JORI_RECORD_SPREAD=0 restores the placement.
const outingRecord = (over = {}) => ({ summary: "Day out", calendar: { start: iso("11:00"), end: iso("15:00"), location: null },
  happened: { value: "yes" }, where: { mode: "in_person", place: "Old Town", stop_id: null, platform: null, elsewhere: false },
  start: iso("12:30"), end: iso("15:00"), participants: { names: ["Pat"] }, what: { text: "You and Pat spent the afternoon out." }, reason: null, ...over });
const outingDay = (rec) => ({ date: "2023-11-29", tz: TZ, tzs: [TZ],
  stops: [stop("s-1", "12:30", "13:20", "Hall One"), stop("s-2", "13:21", "14:15", "Lunch Place"), stop("s-3", "14:25", "14:29", "Hall One"),
    stop("s-4", "14:50", "15:00", "Station")],
  travel_legs: [], unmatched_calendar_events: [], calendar_busy: [], meeting_records: { status: "ok", records: [rec] } });
const headsOf = (html) => [...html.matchAll(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/g)].map(m => m[1].replace(/<[^>]*>/g, "").trim());

test("a record spread over several stops with no stop of its own is listed at its window, not drawn in the biggest stop", () => {
  const d = outingDay(outingRecord());
  assert.deepEqual(attendedEvents(d).byStop, {});
  const [listed] = eventsNotMatched(d);
  assert.equal(listed.summary, "Day out");
  assert.equal(listed.start, iso("12:30"));
  assert.equal(listed.end, iso("15:00"));
  assert.equal(listed._note, "took place at Old Town");
  const html = render.assemble(render.buildSkeleton(d, {}), { prose: {} });
  const heads = headsOf(html);
  assert.ok(heads.some(h => /Lunch Place/.test(h)), heads.join(" | "));
  assert.ok(!heads.some(h => /Day out/.test(h)), heads.join(" | "));
  assert.match(flatText(html), /12:30pm\s*[–-]\s*3:00pm\s+Day out/);
});

test("a record whose window sits in one stop but whose reading cites the GPS of two stops is listed, not drawn over that stop", () => {
  // the reading pinned the first stop (stop_id) and cited the second one's GPS as well: the outing is both
  const rec = outingRecord({ start: iso("12:30"), end: iso("13:20"),
    where: { mode: "in_person", place: "Old Town", stop_id: "s-1", platform: null, elsewhere: false, by: ["gps:s-1", "gps:s-2", "stmt:1"] } });
  const d = outingDay(rec);
  assert.deepEqual(attendedEvents(d).byStop, {});
  assert.equal(eventsNotMatched(d).length, 1);
  assert.ok(headsOf(render.assemble(render.buildSkeleton(d, {}), { prose: {} })).some(h => /Hall One/.test(h)));
  const one = outingDay({ ...rec, where: { ...rec.where, by: ["gps:s-1", "stmt:1"] } });
  assert.deepEqual(Object.keys(attendedEvents(one).byStop), ["s-1"]);
});

test("a record that names a stop and keeps to it, or has most of its window in one stop, is still drawn in that stop", () => {
  const own = outingDay(outingRecord({ start: iso("13:30"), end: iso("14:20"),
    where: { mode: "in_person", place: "Lunch Place", stop_id: "s-2", platform: null, elsewhere: false, by: ["gps:s-2"] } }));
  assert.deepEqual(Object.keys(attendedEvents(own).byStop), ["s-2"]);
  const mostly = outingDay(outingRecord({ start: iso("13:30"), end: iso("14:20") }));
  assert.deepEqual(Object.keys(attendedEvents(mostly).byStop), ["s-2"]);
});

test("JORI_RECORD_SPREAD=0 draws the spread record in the stop with the biggest slice", () => {
  process.env.JORI_RECORD_SPREAD = "0";
  try { assert.deepEqual(Object.keys(attendedEvents(outingDay(outingRecord())).byStop), ["s-2"]); }
  finally { delete process.env.JORI_RECORD_SPREAD; }
});

// A call the call reader left out because the other side never joined is measured evidence: a
// meeting record that reads the same slot as "partly" (the room open with only the user in it) is not
// drawn as a meeting block. The day printed the block, "1 meeting" in its caption and the call
// reader's own note that nobody joined, and the review rejected it as a contradiction.
// JORI_RECORD_LEFT_OUT=0 restores drawing it.
const LEFT_OUT = { start: new Date(iso("10:00")).toISOString(), end: new Date(iso("10:30")).toISOString(), why: "Zoom shows Pat never joined your room then" };
const leftOutDay = (rec, left = [LEFT_OUT]) => ({ ...partlyDay(rec), calls_left_out: left });

test("a partly record for a call the call reader left out is listed with its note, not drawn as a meeting", () => {
  const d = leftOutDay(partlyRecord());
  assert.equal(attendedEvents(d).byStop["s-1"], undefined);
  const page = flatText(render.assemble(render.buildSkeleton({ ...d, map_url: "https://example.test/map.png" }, {}), { prose: {} }));
  assert.ok(!/Sync with Pat · 21 min/.test(page), page);
  assert.ok(!/meeting/.test(page.match(/\d+ stops?[^<]{0,40}/)?.[0] || ""), page);
  const listed = eventsNotMatched(d);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]._note, "did not take place as a call (Zoom shows Pat never joined your room then)");
  assert.ok(!listed[0]._untimed);
  // the plan's own hour, not the room's measured one
  assert.equal(listed[0].start, iso("10:00"));
  assert.equal(listed[0].end, iso("10:30"));
});

test("the user's own word on the record outranks the call reader's left-out note, and a yes record is untouched", () => {
  const said = leftOutDay(partlyRecord({ corrected_by: [{ text: "we talked in the room anyway" }] }));
  assert.equal(attendedEvents(said).byStop["s-1"].length, 1);
  const yes = leftOutDay(partlyRecord({ happened: { value: "yes" }, what: { text: "You talked." }, participants: { names: ["Pat"] } }));
  assert.equal(attendedEvents(yes).byStop["s-1"].length, 1);
});

test("a left-out call for another hour does not hide a partly record, and the switch restores drawing it", () => {
  const other = leftOutDay(partlyRecord(), [{ start: new Date(iso("15:00")).toISOString(), end: new Date(iso("15:30")).toISOString(), why: "x" }]);
  assert.equal(attendedEvents(other).byStop["s-1"].length, 1);
  process.env.JORI_RECORD_LEFT_OUT = "0";
  try { assert.equal(attendedEvents(leftOutDay(partlyRecord())).byStop["s-1"].length, 1); }
  finally { delete process.env.JORI_RECORD_LEFT_OUT; }
});
