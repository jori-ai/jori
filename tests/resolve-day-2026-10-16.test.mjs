// resolve-day-2026-10-16.test.mjs — Friday in Portside, the day Mason said "is off".
//
// Three resolver defects, each pinned here on the day's own shapes (Israel is UTC+3):
//   1. applySpineVerdicts only clipped a stop's OUTER edges to its place's dwells,
//      so the flat's evening (20:13 to midnight) kept the dinner at Shawarma
//      the restaurant (20:38-21:42, 250 m away) inside it. The spine had already said
//      he was elsewhere. A stop is now cut around a major dwell at another place
//      (day-path's place_id, not distance from the stop's smeared centroid).
//   2. Nothing merged what the late passes left, so the flat shipped as three
//      back-to-back headers 05:39-05:49, 05:49-14:17, 14:17-15:38; and once the
//      night and the morning carried one name, mergeSplitVisits joined them over
//      the 34 km drive to the airport between them.
// The spine half (the dinner as a silence stay) is day-path-silence-stay.test.py.
//
// Run: node --test tests/resolve-day-2026-10-16.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { at as fakeAt } from "./fixtures/fake-geo.mjs";
// Synthetic places (tests/fixtures/fake-geo.mjs): `e` metres east and `n` north
// of an obviously fake origin, keeping the real day's geometry.
const LL = (e, n, suf = "") => { const p = fakeAt(e, n); return { [`lat${suf}`]: p.lat, [`lon${suf}`]: p.lon }; };
const LLR = (e, n) => { const p = fakeAt(e, n); return { latitude: p.lat, longitude: p.lon }; };
const PT = (e, n) => { const p = fakeAt(e, n); return [p.lat, p.lon]; };
const LLG = (e, n) => { const p = fakeAt(e, n); return { lat: p.lat, lng: p.lon }; };

const require = createRequire(import.meta.url);
// The fixtures are a home-zone (US Eastern) day; pin the home zone so a host in
// another zone, or a fresh install, reads them the same.
process.env.JORI_TZ = "America/New_York";
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { applySpineVerdicts, mergeTouchingSameName, mergeSplitVisits, reclaimMisplacedPhotos, applyVisitCompanions, pruneShrunkCompanions,
        overlayConfirmedVisits, reclaimTargetIds, extendThroughSilence, mergeDuplicateStops, reconcileStopTimeline } =
  require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const U = (hms) => Date.parse(`2026-10-16T${hms}Z`);
const FLAT = { ...LL(0.0, 0.0) };
const DINNER = { ...LL(156.51, 188.38) };
// resolve-day formats in its module display zone, the home zone unless a run sets it
// (UTC-4 in October); the times below are written as that clock reads them.
const hm = (ms) => new Date(ms - 4 * 3600_000).toISOString().slice(11, 16);

const dwell = (id, name, from, to, at, placeId, extra = {}) => ({
  type: "dwell", id, start_ms: U(from), end_ms: U(to), start: hm(U(from)), end: hm(U(to)),
  major: true, place: { name, tier: name ? "corroborated" : "stay-point", lat: at.lat, lon: at.lon, place_id: placeId },
  ...extra,
});

const stop = (id, name, from, to, extra = {}) => ({
  id, start_ts_ms: U(from), end_ts_ms: U(to), start: hm(U(from)), end: hm(U(to)),
  duration_min: Math.round((U(to) - U(from)) / 60000),
  // the evening cluster's centroid, halfway to the restaurant (as on the day)
  ...LL(102.07, 68.1),
  place: { name, source: "user_confirmed", confidence: 1 },
  confirmed_row: { id: "7b50c688", name, place_type: "named" },
  companions: [], photos: [], ...extra,
});

const SPINE = { spine: [
  dwell("d7", "The Harbor Flat", "17:13:41", "17:18:21", FLAT, 0),
  { type: "leg", id: "l6" },
  dwell("d8", null, "17:38:25", "18:42:40", DINNER, 7, { corroborated_by: "silence", witnessed_min: 0 }),
  { type: "leg", id: "l7" },
  dwell("d9", "The Harbor Flat", "18:44:56", "21:00:00", FLAT, 0),
] };

test("the flat's evening is cut around the dinner the spine placed elsewhere", () => {
  const evening = stop("s-20261016-7", "The Harbor Flat", "17:12:08", "21:00:00", {
    photos: [{ uuid: "at-dinner", ts: "2026-10-16T18:05:00Z" }, { uuid: "at-home", ts: "2026-10-16T19:30:00Z" }],
  });
  const { stops, clipped } = applySpineVerdicts([evening], SPINE);
  // 20:12-20:18 at the door is under ten minutes: not a stop of its own
  assert.equal(stops.length, 1, JSON.stringify(stops.map(s => [s.id, s.start, s.end])));
  assert.equal(stops[0].start, hm(U("18:44:56")));
  assert.equal(stops[0].end, hm(U("21:00:00")));
  assert.equal(stops[0].id, "s-20261016-7");
  assert.deepEqual(stops[0].photos.map(p => p.uuid), ["at-dinner", "at-home"], "no photo is lost in the cut");
  // ...and once the dinner stop exists, the photo taken there moves to it
  const dinner = { id: "s-20261016-p2", start_ts_ms: U("17:38:25"), end_ts_ms: U("18:42:40"), ...DINNER, photos: [] };
  const rows = [{ uuid: "at-dinner", taken_at: "2026-10-16T18:05:00Z", ...{ latitude: DINNER.lat, longitude: DINNER.lon } },
                { uuid: "at-home", taken_at: "2026-10-16T19:30:00Z", latitude: FLAT.lat, longitude: FLAT.lon }];
  reclaimMisplacedPhotos([stops[0], dinner], new Set([dinner.id]), rows);
  assert.deepEqual(dinner.photos.map(p => p.uuid), ["at-dinner"]);
  assert.deepEqual(stops[0].photos.map(p => p.uuid), ["at-home"]);
  assert.deepEqual(clipped[0].carved_around, [{ dwell: "d8", start: hm(U("17:38:25")), end: hm(U("18:42:40")) }]);
});

test("both sides survive when each is long enough", () => {
  const spine = { spine: [dwell("d7", "The Harbor Flat", "16:50:00", "17:18:21", FLAT, 0), ...SPINE.spine.slice(1)] };
  const evening = stop("s-20261016-7", "The Harbor Flat", "16:50:00", "21:00:00");
  const { stops } = applySpineVerdicts([evening], spine);
  assert.deepEqual(stops.map(s => [s.id, s.start, s.end]),
    [["s-20261016-7", hm(U("16:50:00")), hm(U("17:18:21"))], ["s-20261016-7-r1", hm(U("18:44:56")), hm(U("21:00:00"))]]);
});

test("a window he answered for is never cut", () => {
  const evening = stop("s-20261016-7", "The Harbor Flat", "17:12:08", "21:00:00",
    { confirmed_row: { id: "x", name: "The Harbor Flat", place_type: "user-confirmed" } });
  const { stops } = applySpineVerdicts([evening], SPINE);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].start, hm(U("17:12:08")));
});

test("a dwell at the same place (same place_id) is not a departure", () => {
  const spine = { spine: SPINE.spine.map(n => n.id === "d8" ? { ...n, place: { ...n.place, place_id: 0 } } : n) };
  const { stops } = applySpineVerdicts([stop("s-20261016-7", "The Harbor Flat", "17:12:08", "21:00:00")], spine);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].start, hm(U("17:12:08")));
});

test("kill switch", () => {
  process.env.JORI_SPINE_CARVE = "0";
  try {
    const { stops } = applySpineVerdicts([stop("s-20261016-7", "The Harbor Flat", "17:12:08", "21:00:00")], SPINE);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].start, hm(U("17:12:08")));
  } finally { delete process.env.JORI_SPINE_CARVE; }
});

test("one stay at the flat in three touching pieces is one stop", () => {
  const a = stop("s-20261016-1", "The Harbor Flat", "02:39:30", "02:49:44",
    { place: { name: "The Harbor Flat", source: "confirmed_stop" }, photos: [{ uuid: "p1" }] });
  const b = stop("s-20261016-p2", "The Harbor Flat", "02:49:44", "11:17:05",
    { place: { name: "The Harbor Flat", source: "confirmed_stop" }, photos: [{ uuid: "p1" }, { uuid: "p2" }], from_spine: true });
  const c = stop("s-20261016-2", "The Harbor Flat", "11:17:05", "12:38:56",
    { place: { name: "The Harbor Flat", source: "user_confirmed" }, companions: ["Paige"] });
  const later = stop("s-20261016-3", "Abby's apartment", "13:00:57", "14:48:36");
  const { stops, merged } = mergeTouchingSameName([c, later, a, b]);
  assert.deepEqual(stops.map(s => [s.id, s.start, s.end]),
    [["s-20261016-1", hm(U("02:39:30")), hm(U("12:38:56"))], ["s-20261016-3", hm(U("13:00:57")), hm(U("14:48:36"))]]);
  assert.equal(stops[0].place.source, "user_confirmed", "the more authoritative name wins");
  assert.deepEqual(stops[0].photos.map(p => p.uuid), ["p1", "p2"]);
  assert.deepEqual(stops[0].companions, ["Paige"]);
  assert.deepEqual(merged[0].absorbed, ["s-20261016-p2", "s-20261016-2"]);
});

test("a real return is not merged: the drive to the airport sits between", () => {
  const night = stop("s-20261015-p1", "The Harbor Flat", "01:28:00", "01:43:00");
  const back = stop("s-20261016-1", "The Harbor Flat", "02:39:30", "12:38:56");
  const { stops } = mergeTouchingSameName([night, back]);
  assert.equal(stops.length, 2);
});

test("a walk block is never merged into the stop beside it", () => {
  const a = stop("s-1", "The Harbor Flat", "08:00:00", "09:00:00");
  const walk = stop("s-1-loop", "The Harbor Flat", "09:00:00", "09:40:00", { excursion: { from_base: "x" } });
  assert.equal(mergeTouchingSameName([a, walk]).stops.length, 2);
});

test("the night and the morning at the flat stay two visits across the airport drive", () => {
  const night = stop("s-1", "The Harbor Flat", "21:00:00", "01:43:10", { place: { name: "The Harbor Flat", source: "confirmed_stop" }, ...LL(38.92, -5.52) });
  const morning = stop("s-2", "The Harbor Flat", "02:39:30", "02:49:44", { place: { name: "The Harbor Flat", source: "confirmed_stop" }, ...LL(26.67, 16.72) });
  const drive = [["01:44:38", ...PT(705.26, -370.21)], ["01:57:16", ...PT(9566.66, -6638.25)], ["02:28:49", ...PT(3656.57, -1541.57)]]
    .map(([hms, lat, lon]) => ({ ts: U(hms), lat, lon, acc: 5 }));
  assert.equal(mergeSplitVisits([night, morning], drive).length, 2, "34 km away in between: he left");
  assert.equal(mergeSplitVisits([stop("s-1", "The Harbor Flat", "21:00:00", "01:43:10", { place: { name: "The Harbor Flat", source: "confirmed_stop" } }),
    stop("s-2", "The Harbor Flat", "02:39:30", "02:49:44", { place: { name: "The Harbor Flat", source: "confirmed_stop" } })], []).length, 1,
    "with no trace between them they are still one visit recorded twice");
});

test("a stay split around the café keeps each piece to its own part of his window", () => {
  // day-path splits the flat's 05:39-14:20 answer around Café Corvina; both flat
  // pieces carry the row's whole confirmed span, which crushed the café to 1 minute
  const span = { confirmed_start_ms: U("02:39:30"), confirmed_end_ms: U("11:20:09") };
  const visit = (name, from, to, at, extra = {}) => ({ name, ptype: "user-confirmed", start_ms: U(from), end_ms: U(to), ...at, ...extra });
  const cafe = { ...LL(78.51, -17.75) };
  const dayPath = { visits: [
    visit("The Harbor Flat", "02:39:30", "07:18:57", FLAT, span),
    visit("Café Corvina", "07:18:57", "07:57:21", cafe, { confirmed_start_ms: U("07:18:57"), confirmed_end_ms: U("07:57:21") }),
    visit("The Harbor Flat", "07:57:21", "11:20:09", FLAT, span),
  ] };
  const flatStop = stop("s-2", "The Harbor Flat", "02:39:30", "11:20:09", { place: { name: "The Harbor Flat", source: "confirmed_stop" }, ...FLAT });
  const stops = [flatStop];
  overlayConfirmedVisits(stops, dayPath);
  const byName = stops.map(s => [s.place.name, s.start, s.end]);
  assert.deepEqual(byName, [
    ["The Harbor Flat", hm(U("02:39:30")), hm(U("07:18:57"))],
    ["Café Corvina", hm(U("07:18:57")), hm(U("07:57:21"))],
    ["The Harbor Flat", hm(U("07:57:21")), hm(U("11:20:09"))],
  ]);
});

test("photos are handed to stops built from his answers as well as to spine-built ones", () => {
  const ids = reclaimTargetIds([{ id: "a" }, { id: "c2", from_confirmed_visit: true }], [{ id: "p1" }]);
  assert.deepEqual([...ids].sort(), ["c2", "p1"]);
});

test("JORI_CONFIRMED_SPAN_CLIP=0 gives each piece the row's whole span again", () => {
  const span = { confirmed_start_ms: U("02:39:30"), confirmed_end_ms: U("11:20:09") };
  const dayPath = { visits: [{ name: "The Harbor Flat", ptype: "user-confirmed", start_ms: U("02:39:30"), end_ms: U("07:18:57"), ...FLAT, ...span }] };
  const stops = [stop("s-2", "The Harbor Flat", "02:39:30", "07:18:57", { place: { name: "The Harbor Flat", source: "confirmed_stop" }, ...FLAT })];
  process.env.JORI_CONFIRMED_SPAN_CLIP = "0";
  try { overlayConfirmedVisits(stops, dayPath); } finally { delete process.env.JORI_CONFIRMED_SPAN_CLIP; }
  assert.equal(stops[0].end, hm(U("11:20:09")));
});

// 2026-10-17, re-resolving with the day's full camera roll: the photos at the
// table (20:48-20:57) made a rest of the dinner, which ends on the timestamp of
// the first fix elsewhere (21:44:56, walking, 169 m out). extendThroughSilence
// looked only after the end, skipped that fix, and stretched dinner to 22:15.
test("the fix a rest ends on stops the silence stretch: dinner ends 21:44, not at the flat's next fix", () => {
  const LEFT = { ...LL(107.72, 33.4) };   // walking home, 169 m from dinner, 112 m from the flat
  const pings = [
    { ts: U("17:38:25"), ...DINNER }, { ts: U("17:57:24"), ...DINNER },
    { ts: U("18:44:56"), ...LEFT, acc: 14 },
    { ts: U("19:16:42"), ...FLAT, acc: 20 },
  ];
  const stops = [
    stop("s-11", "Shawarma Example", "17:38:25", "18:44:56", { place: { name: "Shawarma Example", source: "user_confirmed" }, ...DINNER }),
    stop("s-12", "The Harbor Flat", "19:16:42", "21:00:00", { place: { name: "The Harbor Flat", source: "confirmed_stop" }, ...FLAT }),
  ];
  extendThroughSilence(stops, pings, null);
  assert.equal(stops[0].end_ts_ms, U("18:44:56"));
});

test("silence after the last fix AT the place is still read as him sitting there", () => {
  const pings = [{ ts: U("17:57:24"), ...DINNER }, { ts: U("18:44:56"), ...FLAT, acc: 14 }];
  const stops = [
    stop("s-11", "Shawarma Example", "17:38:25", "17:57:24", { place: { name: "Shawarma Example", source: "user_confirmed" }, ...DINNER }),
    stop("s-12", "The Harbor Flat", "18:44:56", "21:00:00", { place: { name: "The Harbor Flat", source: "confirmed_stop" }, ...FLAT }),
  ];
  extendThroughSilence(stops, pings, null);
  assert.ok(stops[0].end_ts_ms > U("18:40:00") && stops[0].end_ts_ms <= U("18:44:56"), hm(stops[0].end_ts_ms));
});

// August: 13 minutes where he parked (291 m from the bar, no fix there but the
// row's own), then the hour at the bar where he photographed its sign.
const PARKED = { ...LL(-2034.57, -6171.63) };
const BAR = { ...LL(-2039.24, -5880.23) };
const august = () => [
  stop("s-20261016-c4", "August", "14:57:27", "15:10:16", { ...PARKED }),
  stop("s-20261016-c5", "August", "15:15:42", "16:16:07", { ...BAR }),
];

test("two pieces of one visit joined: the pin goes where he spent longest", () => {
  const out = mergeDuplicateStops(august(), null);
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].lat, out[0].lon], [BAR.lat, BAR.lon]);
  assert.deepEqual([out[0].start, out[0].end], [hm(U("14:57:27")), hm(U("16:16:07"))]);
});

test("a short piece after the long one does not move the pin", () => {
  const [, bar] = august();
  const back = stop("s-20261016-c6", "August", "16:18:00", "16:28:00", { ...PARKED });
  const out = mergeDuplicateStops([bar, back], null);
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].lat, out[0].lon], [BAR.lat, BAR.lon]);
});

test("JORI_MERGE_PIN_LONGEST=0 keeps the first piece's pin", () => {
  process.env.JORI_MERGE_PIN_LONGEST = "0";
  try {
    const out = mergeDuplicateStops(august(), null);
    assert.deepEqual([out[0].lat, out[0].lon], [PARKED.lat, PARKED.lon]);
  } finally { delete process.env.JORI_MERGE_PIN_LONGEST; }
});

test("a photo taken at the other piece (by the car, 18:04) still lands on the joined stop", () => {
  const [joined] = mergeDuplicateStops(august(), null);
  const rows = [{ uuid: "IMG_7728", taken_at: "2026-10-16T15:04:37Z", ...LLR(-2032.86, -6168.85), self_captured: true }];
  const moved = reclaimMisplacedPhotos([joined], new Set([joined.id]), rows);
  assert.deepEqual(moved.map(m => [m.uuid, m.to]), [["IMG_7728", joined.id]]);
});

// One stay cut in two by a short gap (a venue's arrival outside, its seats inside): the
// touch merge joined only stops within 2 minutes, while the review calls any same-title
// pair within 15 minutes one stay. It now takes 15 minutes when the two stops are close
// (250 m; touching ones keep the 700 m fuzz), and a calendar-named place outranks a
// spine dwell's when they merge.
test("a stay cut in two by a gap just over two minutes, 130 m apart, is one stop", () => {
  const arrival = stop("s-4", "The Hall Theatre", "00:27:08", "00:33:12",
    { ...LL(60, 115), place: { name: "The Hall Theatre", source: "spine_dwell", confidence: 0.85 }, confirmed_row: null });
  const seats = stop("s-5", "The Hall Theatre", "00:35:22", "02:18:10", {
    ...LL(0, 0), place: { name: "The Hall Theatre", source: "calendar_corroborated", confidence: 0.9 }, confirmed_row: null,
    calendar_event: { summary: "A show" }, photos: [{ uuid: "p1" }, { uuid: "p2" }], companions: ["Pat"],
  });
  const { stops, merged } = mergeTouchingSameName([seats, arrival]);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].id, "s-4", "the earlier keeps its id");
  assert.equal(stops[0].start_ts_ms, U("00:27:08"));
  assert.equal(stops[0].end_ts_ms, U("02:18:10"));
  assert.equal(stops[0].place.source, "calendar_corroborated", "the calendar's place outranks the spine's dwell");
  assert.equal(stops[0].lat, seats.lat, "and its pin comes with it");
  assert.equal(stops[0].calendar_event.summary, "A show");
  assert.deepEqual(stops[0].photos.map(p => p.uuid), ["p1", "p2"]);
  assert.deepEqual(stops[0].companions, ["Pat"]);
  assert.deepEqual(merged[0].absorbed, ["s-5"]);
});

test("ten minutes apart on the same spot is still one stay", () => {
  const mk = (id, from, to, e) => stop(id, "Corner Cafe", from, to, { ...LL(e, 0), place: { name: "Corner Cafe", source: "confirmed_stop" } });
  assert.equal(mergeTouchingSameName([mk("s-1", "13:00:00", "13:40:00", 0), mk("s-2", "13:50:00", "14:20:00", 80)]).stops.length, 1);
});

test("a gap past 15 minutes, or two spots far apart after a gap, is a return", () => {
  const mk = (id, from, to, e) => stop(id, "Corner Cafe", from, to, { ...LL(e, 0), place: { name: "Corner Cafe", source: "confirmed_stop" } });
  assert.equal(mergeTouchingSameName([mk("s-1", "13:00:00", "13:40:00", 0), mk("s-2", "14:00:00", "14:20:00", 80)]).stops.length, 2,
    "20 minutes apart: he left and came back");
  assert.equal(mergeTouchingSameName([mk("s-1", "13:00:00", "13:40:00", 0), mk("s-2", "13:50:00", "14:20:00", 400)]).stops.length, 2,
    "400 m apart after a gap: two places with one name");
});

test("a stop with no coordinates is only merged when it touches, and a different venue between keeps both apart", () => {
  const none = { lat: null, lon: null, place: { name: "Corner Cafe", source: "confirmed_stop" } };
  const mk = (id, from, to) => stop(id, "Corner Cafe", from, to, none);
  assert.equal(mergeTouchingSameName([mk("s-1", "13:00:00", "13:40:00"), mk("s-2", "13:41:00", "14:20:00")]).stops.length, 1);
  assert.equal(mergeTouchingSameName([mk("s-1", "13:00:00", "13:40:00"), mk("s-3", "13:50:00", "14:20:00")]).stops.length, 2,
    "a ten-minute gap with nothing to place it by is not joined");
  const cafe = (id, from, to) => stop(id, "Corner Cafe", from, to, { ...LL(0, 0), place: { name: "Corner Cafe", source: "confirmed_stop" } });
  const shop = stop("s-2", "Book Shop", "13:42:00", "13:50:00", { ...LL(30, 0), place: { name: "Book Shop", source: "confirmed_stop" } });
  assert.equal(mergeTouchingSameName([cafe("s-1", "13:00:00", "13:40:00"), shop, cafe("s-3", "13:52:00", "14:30:00")]).stops.length, 3);
});

// A long visit row that touches a stop for seconds is the neighbour's: the flat's row
// (a visitor staying there), arrived at as the walk home from the cafe ended 260 m away,
// gave the cafe the visitor.
test("a visit row that grazes a stop for seconds gives it no people; one that holds it does", () => {
  const row = (from, to, who, e = 0) => ({ arrived_at: new Date(U(from)).toISOString(), departed_at: new Date(U(to)).toISOString(),
    ...(() => { const p = LLR(e, 0); return p; })(), companions: who });
  const cafe = () => ({ ...stop("cafe", "Corner Cafe", "13:15:00", "14:00:30"), ...LL(260, 0), companions: [] });
  const flat = row("14:00:15", "23:00:00", ["Visitor"], 0);
  const stays = [cafe()];
  applyVisitCompanions(stays, [flat]);
  assert.deepEqual(stays[0].companions, [], "15 seconds of a nine-hour row");
  const held = [cafe()];
  applyVisitCompanions(held, [row("13:10:00", "13:50:00", ["Friend"], 260)]);
  assert.deepEqual(held[0].companions, ["Friend"], "the row holds most of the stop");
  const inside = [{ ...stop("quick", "Corner Cafe", "15:00:00", "15:01:30"), ...LL(0, 0), companions: [] }];
  applyVisitCompanions(inside, [row("12:00:00", "23:00:00", ["Friend"], 0)]);
  assert.deepEqual(inside[0].companions, ["Friend"], "a short stop wholly inside a long row keeps its people");
  const off = [cafe()];
  process.env.JORI_ROW_GRAZE = "0";
  try { applyVisitCompanions(off, [flat]); } finally { delete process.env.JORI_ROW_GRAZE; }
  assert.deepEqual(off[0].companions, ["Visitor"]);
});

// A visitor staying at the flat is on the stops either side of the morning coffee, and the
// coffee stop shrank after it took the flat's row. The bracket kept him there; the coffee's
// own visit row, which names who went, says he did not.
test("the bracket does not put a name on a stop whose own visit row lists others without it", () => {
  const iso = (hms) => new Date(U(hms)).toISOString();
  const row = (from, to, who, e) => ({ arrived_at: iso(from), departed_at: iso(to), ...LLR(e, 0), companions: who });
  const build = () => {
    const prev = stop("night", "The Flat", "00:00:00", "13:12:00", { ...LL(0, 0), companions: ["Visitor"] });
    const cafe = stop("cafe", "Corner Cafe", "13:15:25", "14:00:30", { ...LL(260, 0), companions: ["Visitor", "Pat"],
      companion_merge_window: { start_ts_ms: U("13:15:25"), end_ts_ms: U("14:12:00"), lat: LL(260, 0).lat, lon: LL(260, 0).lon } });
    const next = stop("day", "The Flat", "14:03:00", "23:00:00", { ...LL(0, 0), companions: ["Visitor"] });
    return [prev, cafe, next];
  };
  const flatRow = row("14:05:15", "23:00:00", ["Visitor"], 0);
  const withOwn = build();
  pruneShrunkCompanions(withOwn, [row("13:15:25", "14:00:30", ["Pat"], 260), flatRow]);
  assert.deepEqual(withOwn[1].companions, ["Pat"], "the cafe's own row lists Pat alone");
  const noOwn = build();
  pruneShrunkCompanions(noOwn, [row("13:15:25", "14:00:30", [], 260), flatRow]);
  assert.deepEqual(noOwn[1].companions, ["Visitor", "Pat"], "a row with no people says nothing: the bracket stands");
  const off = build();
  process.env.JORI_BRACKET_OWN_ROW = "0";
  try { pruneShrunkCompanions(off, [row("13:15:25", "14:00:30", ["Pat"], 260), flatRow]); } finally { delete process.env.JORI_BRACKET_OWN_ROW; }
  assert.deepEqual(off[1].companions, ["Visitor", "Pat"]);
});

// A short unnamed step out between two stays at one place does not keep them apart.
// The rests cut one stay on a stretch the phone stood a block away for a few minutes;
// the middle piece has no name and is under the report's 10-minute bar, so the stay
// either side of it was drawn twice with a "10 min between stops" line between them.
const STAY = { place: { name: "Corner House", source: "named_location", confidence: 0.95 }, confirmed_row: { id: "r1", name: "Corner House", place_type: "named" } };
const stay = (id, from, to, extra = {}) => stop(id, "Corner House", from, to, { ...LL(0, 0), ...STAY, ...extra });
const stepOut = (id, from, to, e = 180, extra = {}) => stop(id, null, from, to, {
  ...LL(e, 0), place: { name: null, source: "unknown", confidence: 0 }, confirmed_row: { id: "r2", name: "Corner House", place_type: "named" }, ...extra });

test("a short unnamed step out between two stays at one place is one stay", () => {
  const before = stay("s-1", "17:39:00", "17:54:00", { companions: ["Pat"] });
  const away = stepOut("s-2", "17:57:00", "18:03:00");
  const after = stay("s-3", "18:04:00", "18:17:00");
  const { stops, merged } = mergeTouchingSameName([before, away, after]);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].id, "s-1");
  assert.equal(stops[0].start_ts_ms, U("17:39:00"));
  assert.equal(stops[0].end_ts_ms, U("18:17:00"));
  assert.deepEqual(stops[0].companions, ["Pat"]);
  assert.deepEqual(merged[0].absorbed, ["s-2", "s-3"]);
  assert.deepEqual(stops[0].absorbed_step_outs.map(x => [x.id, x.minutes]), [["s-2", 6]]);
});

test("the step out stays a stop when it is long, named, shot, far, or the user's own word", () => {
  const before = stay("s-1", "17:39:00", "17:54:00");
  const after = (from = "18:04:00") => stay("s-3", from, "18:17:00");
  const kept = (away, last) => mergeTouchingSameName([before, away, last || after()]).stops.length;
  assert.equal(kept(stepOut("s-2", "17:55:00", "18:03:00", 180, { duration_min: 10 })), 3, "ten minutes is a stop");
  assert.equal(kept(stepOut("s-2", "17:57:00", "18:03:00", 180, { place: { name: "Book Shop", source: "confirmed_stop" } })), 3, "a named place");
  assert.equal(kept(stepOut("s-2", "17:57:00", "18:03:00", 180, { photos: [{ uuid: "p" }] })), 3, "a photo taken there");
  assert.equal(kept(stepOut("s-2", "17:57:00", "18:03:00", 400)), 3, "400 m away is a trip out");
  assert.equal(kept(stepOut("s-2", "17:57:00", "18:03:00", 180, { confirmed_row: { id: "r3", place_type: "user-confirmed", name: "x" } })), 3, "the user answered for it");
  assert.equal(kept(stepOut("s-2", "17:57:00", "18:03:00", 180, { companions: ["Sam"] })), 3, "someone was with the user");
  assert.equal(kept(stepOut("s-2", "17:57:00", "18:03:00", 180, { his_words: [{ text: "stopped to chat" }] })), 3, "the user described it");
  assert.equal(kept(stepOut("s-2", "17:57:00", "18:03:00"), after("18:20:00")), 3, "a gap past 15 minutes is a return");
});

test("two step outs in one gap, and the kill switch", () => {
  const before = stay("s-1", "17:39:00", "17:50:00");
  const a = stepOut("s-2", "17:52:00", "17:56:00");
  const b = stepOut("s-3", "17:57:00", "18:01:00", 90);
  const after = stay("s-4", "18:03:00", "18:20:00");
  const { stops, merged } = mergeTouchingSameName([before, a, b, after]);
  assert.equal(stops.length, 1);
  assert.deepEqual(merged[0].absorbed, ["s-2", "s-3", "s-4"]);
  process.env.JORI_TOUCH_MERGE_STEP_OUT = "0";
  try { assert.equal(mergeTouchingSameName([before, a, b, after]).stops.length, 4); }
  finally { delete process.env.JORI_TOUCH_MERGE_STEP_OUT; }
});

// One stay aboard a moving vessel is one stop (2026-12-01). A ship at sea logs a fresh "place"
// whenever the phone's reading moves, so a night aboard came out as two same-named stops 8 minutes
// and 23 km apart with a false "Drove 8 min" line between them. Two stops carrying a name the user
// gave are one stay when the gap is under the near-gap bar and their positions imply a speed no
// ground trip makes (impossibleHop). A real drive, a long gap or a geocoder name stays two stops.
test("two stops with one user-given name 23 km and 8 minutes apart are one stay", () => {
  const first = stop("s-1", "The Ferry, at sea", "10:47:00", "17:13:00", { ...LL(0, 0), companions: ["Paige"] });
  const second = stop("s-2", "The Ferry, at sea", "17:21:00", "18:00:00",
    { ...LL(2000, 22800), place: { name: "The Ferry, at sea", source: "confirmed_stop", confidence: 1 } });
  const { stops, merged } = mergeTouchingSameName([first, second]);
  assert.equal(stops.length, 1, "one stay");
  assert.equal(stops[0].id, "s-1");
  assert.equal(stops[0].end, hm(U("18:00:00")));
  assert.equal(stops[0].place.source, "user_confirmed", "the stronger name stays");
  assert.deepEqual(stops[0].companions, ["Paige"]);
  assert.deepEqual(merged[0].absorbed, ["s-2"]);
});

test("a drive between two same-named places is not merged: the pace is a car's", () => {
  // 8 km in 10 minutes is 48 km/h, a real trip.
  const a = stop("s-1", "The Corner Shop", "14:00:00", "15:00:00", { ...LL(0, 0) });
  const b = stop("s-2", "The Corner Shop", "15:10:00", "16:00:00", { ...LL(0, 8000) });
  assert.equal(mergeTouchingSameName([a, b]).stops.length, 2);
});

test("the same distance with a long gap is a return, not an impossible hop", () => {
  const a = stop("s-1", "The Corner Shop", "14:00:00", "15:00:00", { ...LL(0, 0) });
  const b = stop("s-2", "The Corner Shop", "15:40:00", "16:00:00", { ...LL(0, 23000) });
  assert.equal(mergeTouchingSameName([a, b]).stops.length, 2);
});

test("a name the user did not give, or two different names, are never merged on an impossible hop", () => {
  const guess = (id, from, to, n) => stop(id, "A Cafe", from, to, { ...LL(0, n), place: { name: "A Cafe", source: "google_places", confidence: 0.8 } });
  assert.equal(mergeTouchingSameName([guess("s-1", "14:00:00", "15:00:00", 0), guess("s-2", "15:08:00", "16:00:00", 23000)]).stops.length, 2);
  const a = stop("s-1", "The Ferry, at sea", "14:00:00", "15:00:00", { ...LL(0, 0) });
  const b = stop("s-2", "The Harbor Flat", "15:08:00", "16:00:00", { ...LL(0, 23000) });
  assert.equal(mergeTouchingSameName([a, b]).stops.length, 2);
});

test("JORI_TOUCH_MERGE_IMPOSSIBLE_KMH=0 turns the impossible-hop merge off", () => {
  const modPath = path.join(ROOT, "lib/resolve-day.js");
  const prior = process.env.JORI_TOUCH_MERGE_IMPOSSIBLE_KMH;
  process.env.JORI_TOUCH_MERGE_IMPOSSIBLE_KMH = "0";
  try {
    // The constant is read when the module loads; a fresh load sees the switch.
    delete require.cache[require.resolve(modPath)];
    const off = require(modPath)._internal.mergeTouchingSameName;
    const a = stop("s-1", "The Ferry, at sea", "10:47:00", "17:13:00", { ...LL(0, 0) });
    const b = stop("s-2", "The Ferry, at sea", "17:21:00", "18:00:00",
      { ...LL(2000, 22800), place: { name: "The Ferry, at sea", source: "confirmed_stop", confidence: 1 } });
    assert.equal(off([a, b]).stops.length, 2);
  } finally {
    if (prior === undefined) delete process.env.JORI_TOUCH_MERGE_IMPOSSIBLE_KMH;
    else process.env.JORI_TOUCH_MERGE_IMPOSSIBLE_KMH = prior;
    delete require.cache[require.resolve(modPath)];
  }
});

// The timeline reconciler paid for a trip the stay never made (2026-12-01). With the map-matcher down
// the path is straight lines between fixes, so the trace gave a crossing pace for the 23 km hop
// between the two same-named halves of a night aboard; the reconciler then trimmed both to make
// room for it, the 8-minute gap became 41 minutes, past the merge's near-gap bar, and the night
// stayed two stops. With the matched path it priced the hop at walking pace, called it an
// impossible demand and left both alone, so the same day built two ways.
const ferryHalves = () => [
  stop("s-1", "The Ferry, at sea", "17:00:00", "17:13:00", { ...LL(0, 0) }),
  stop("s-2", "The Ferry, at sea", "17:21:00", "18:00:00",
    { ...LL(2000, 22800), place: { name: "The Ferry, at sea", source: "confirmed_stop", confidence: 1 } }),
];
// A routed leg across the gap at 24 km/h: the pace a straight-line trace of a ship gives.
const crossingTrace = () => ({ segments: [{ legs: [
  { t0: U("17:00:00"), t1: U("17:30:00"), lat0: LL(0, 0).lat, lon0: LL(0, 0).lon, lat1: LL(2000, 22800).lat, lon1: LL(2000, 22800).lon, m: 12000 },
] }] });

test("the reconciler leaves two same-named stops on an impossible hop alone, so they merge as one stay", () => {
  const stops = ferryHalves();
  const { adjustments } = reconcileStopTimeline(stops, crossingTrace());
  assert.deepEqual(adjustments, [], "no travel is owed between the two halves of one stay");
  assert.equal(stops[0].end_ts_ms, U("17:13:00"));
  assert.equal(stops[1].start_ts_ms, U("17:21:00"));
  assert.equal(mergeTouchingSameName(stops).stops.length, 1, "and the merge then joins them");
});

test("the reconciler still pays for a real trip between two same-named places", () => {
  // 8 km in a 10-minute gap is a car's pace: a drive, so room is made for it as before.
  const a = stop("s-1", "The Corner Shop", "14:00:00", "15:00:00", { ...LL(0, 0) });
  const b = stop("s-2", "The Corner Shop", "15:05:00", "16:00:00", { ...LL(0, 8000) });
  const { adjustments } = reconcileStopTimeline([a, b], { segments: [{ legs: [
    { t0: U("14:50:00"), t1: U("15:10:00"), lat0: LL(0, 0).lat, lon0: LL(0, 0).lon, lat1: LL(0, 8000).lat, lon1: LL(0, 8000).lon, m: 8000 },
  ] }] });
  assert.equal(adjustments.length, 1);
});

test("a name the user did not give is still reconciled on an impossible hop", () => {
  const stops = ferryHalves();
  for (const s of stops) s.place = { name: "A Cafe", source: "google_places", confidence: 0.8 };
  assert.equal(reconcileStopTimeline(stops, crossingTrace()).adjustments.length, 1);
});

test("JORI_TOUCH_MERGE_IMPOSSIBLE_KMH=0 reconciles the same-stay hop again", () => {
  const modPath = path.join(ROOT, "lib/resolve-day.js");
  const prior = process.env.JORI_TOUCH_MERGE_IMPOSSIBLE_KMH;
  process.env.JORI_TOUCH_MERGE_IMPOSSIBLE_KMH = "0";
  try {
    delete require.cache[require.resolve(modPath)];
    const off = require(modPath)._internal.reconcileStopTimeline;
    assert.equal(off(ferryHalves(), crossingTrace()).adjustments.length, 1);
  } finally {
    if (prior === undefined) delete process.env.JORI_TOUCH_MERGE_IMPOSSIBLE_KMH;
    else process.env.JORI_TOUCH_MERGE_IMPOSSIBLE_KMH = prior;
    delete require.cache[require.resolve(modPath)];
  }
});

// ── A whole day of sailing is one stay aboard, not two stops and a voyage (2026-12-03) ──
// The shape is a whole day at sea (UTC-5): the phone logged the ship's position as it sailed, about
// 15 km/h, so the day came out as a stop at sea at 09:32 (named only by its area) and a stop at
// 21:07 the user had named as the ship, with an 11-hour, 150 km "travel" line between them.
// mergeSailingStays joins two stops when the travel timeline puts the user at sea across the whole
// gap, the gap is an hour or more at a ship's pace, and the phone logged fixes there that the street
// matcher found no ground under. The rest pins what it must leave alone.
{


  const rd = require(path.join(ROOT, "lib/resolve-day.js"));
  const { mergeSailingStays, sailingAcross, SEA_METRO, GEOMETRY_MATCHED, GEOMETRY_STRAIGHT } = rd._internal;

  const LL = (e, n) => { const p = fakeAt(e, n); return { lat: p.lat, lon: p.lon }; };
  const U = (iso) => Date.parse(iso);
  const hm = (ms) => new Date(ms - 5 * 3600_000).toISOString().slice(11, 16);
  const stop = (id, from, to, place, extra = {}) => ({
    id, start_ts_ms: U(from), end_ts_ms: U(to), start: hm(U(from)), end: hm(U(to)),
    duration_min: Math.round((U(to) - U(from)) / 60000),
    ...LL(0, 0), place, companions: [], photos: [], ...extra,
  });
  const leg = (from, to, fixes, routed_m, hole_m) => ({ type: "leg", start_ms: U(from), end_ms: U(to), fixes, routed_m, hole_m });
  const dwell = (from, to) => ({ type: "dwell", start_ms: U(from), end_ms: U(to) });

  // The voyage on the travel timeline (a stay whose place is SEA_METRO), several days long.
  const SEA = [{ from_ms: U("2026-03-01T17:00:00Z"), to_ms: U("2026-03-05T23:00:00Z") }];
  const seaDayPath = (gapLeg = leg("2026-03-03T14:47:00Z", "2026-03-04T02:07:00Z", 81, 0, 86641), source = GEOMETRY_MATCHED) => ({
    stats: { geometry_source: source },
    spine: [
      leg("2026-03-03T05:11:00Z", "2026-03-03T14:32:00Z", 28, 0, 209377),
      dwell("2026-03-03T14:32:00Z", "2026-03-03T14:47:00Z"),
      gapLeg,
      dwell("2026-03-04T02:07:00Z", "2026-03-04T02:25:00Z"),
    ],
  });
  const AREA = { name: "Open water north of the islands", source: "neighborhood", confidence: 0.6 };
  const SHIP = { name: "The Ship, at sea", source: "user_confirmed", confidence: 1 };
  const morningAtSea = (extra = {}) => stop("s-1", "2026-03-03T14:32:00Z", "2026-03-03T14:47:00Z", AREA, { ...LL(0, 0), ...extra });
  const eveningAboard = (extra = {}) => stop("s-2", "2026-03-04T02:07:00Z", "2026-03-04T02:25:00Z", SHIP,
    { ...LL(0, 150000), companions: ["Paige"], ...extra });

  test("SEA_METRO is the travel timeline's place for a stay at sea", () => {
    assert.equal(SEA_METRO, "at_sea");
  });

  test("a whole day at sea is one stay aboard, under the name the user gave it, with no travel line", () => {
    const { stops, merged } = mergeSailingStays([morningAtSea(), eveningAboard()], seaDayPath(), SEA);
    assert.equal(stops.length, 1, "one stay");
    const s = stops[0];
    assert.equal(s.id, "s-1", "the earlier keeps its id");
    assert.deepEqual(s.place, SHIP, "the name the user gave wins over the area guess");
    assert.equal(s.start, "09:32");
    assert.equal(s.end, "21:25");
    assert.equal(s.aboard, true);
    assert.deepEqual(s.companions, ["Paige"]);
    assert.deepEqual(merged, [{ id: "s-1", name: "The Ship, at sea", was: ["09:32–09:47", "21:07–21:25"], absorbed: ["s-2"], now: "09:32–21:25" }]);
    assert.deepEqual(rd.buildTravelLegs(stops, seaDayPath()), [], "a single stay has no travel line");
  });

  test("before the fix the same day had a long travel line between its two stops", () => {
    const legs = rd.buildTravelLegs([morningAtSea(), eveningAboard()], seaDayPath());
    assert.equal(legs.length, 1);
    assert.ok(legs[0].duration_min > 600 && legs[0].distance_km > 140, "the 11-hour, 150 km line");
  });

  test("off the voyage (no stay at sea on the timeline), nothing is joined", () => {
    assert.equal(mergeSailingStays([morningAtSea(), eveningAboard()], seaDayPath(), []).stops.length, 2);
    const before = [{ from_ms: U("2026-03-01T17:00:00Z"), to_ms: U("2026-03-03T20:00:00Z") }];
    assert.equal(mergeSailingStays([morningAtSea(), eveningAboard()], seaDayPath(), before).stops.length, 2,
      "the timeline must cover the whole gap");
  });

  test("street ground under the gap is a ride ashore (a coach tour), not a sail", () => {
    const coach = leg("2026-03-03T14:47:00Z", "2026-03-04T02:07:00Z", 81, 20000, 0);
    assert.equal(mergeSailingStays([morningAtSea(), eveningAboard()], seaDayPath(coach), SEA).stops.length, 2);
  });

  test("with the street matcher down every leg lacks ground, so nothing is judged a sail", () => {
    assert.equal(mergeSailingStays([morningAtSea(), eveningAboard()], seaDayPath(undefined, GEOMETRY_STRAIGHT), SEA).stops.length, 2);
  });

  test("a gap the phone logged nothing in is a position jump, handled elsewhere, not a sail", () => {
    const silent = leg("2026-03-03T14:47:00Z", "2026-03-04T02:07:00Z", 0, 0, 86641);
    assert.equal(mergeSailingStays([morningAtSea(), eveningAboard()], seaDayPath(silent), SEA).stops.length, 2);
  });

  test("under an hour between the stops is not a sail", () => {
    const a = morningAtSea();
    const b = stop("s-2", "2026-03-03T15:30:00Z", "2026-03-03T16:00:00Z", SHIP, { ...LL(0, 8000) });
    const dp = { stats: { geometry_source: GEOMETRY_MATCHED }, spine: [leg("2026-03-03T14:47:00Z", "2026-03-03T15:30:00Z", 9, 0, 8000)] };
    assert.equal(mergeSailingStays([a, b], dp, SEA).stops.length, 2);
  });

  test("faster than a ship (a flight) is not a sail", () => {
    const far = eveningAboard({ ...LL(0, 900000) });   // 900 km in 11 h 20 min is about 79 km/h
    assert.equal(mergeSailingStays([morningAtSea(), far], seaDayPath(), SEA).stops.length, 2);
  });

  test("two venues ashore with a boat trip between them stay apart", () => {
    const beach = stop("s-1", "2026-03-03T14:32:00Z", "2026-03-03T14:47:00Z",
      { name: "Harbor Beach", source: "user_confirmed", confidence: 1 }, { ...LL(0, 0) });
    const grill = stop("s-2", "2026-03-04T02:07:00Z", "2026-03-04T02:25:00Z",
      { name: "Reef Grill", source: "google_places", confidence: 0.8 }, { ...LL(0, 30000) });
    assert.equal(mergeSailingStays([beach, grill], seaDayPath(), SEA).stops.length, 2, "a venue the geocoder found is not bare");
    const both = stop("s-2", "2026-03-04T02:07:00Z", "2026-03-04T02:25:00Z",
      { name: "Old Fort", source: "user_confirmed", confidence: 1 }, { ...LL(0, 30000) });
    assert.equal(mergeSailingStays([beach, both], seaDayPath(), SEA).stops.length, 2, "two places the user named");
  });

  test("a stop with a calendar event or the user's own words is never absorbed", () => {
    const withEvent = morningAtSea({ calendar_event: { summary: "Show", start: "2026-03-03T14:30:00Z", end: "2026-03-03T15:00:00Z" } });
    assert.equal(mergeSailingStays([withEvent, eveningAboard()], seaDayPath(), SEA).stops.length, 2);
    const withWords = morningAtSea({ his_words: ["we watched the dolphins"] });
    assert.equal(mergeSailingStays([withWords, eveningAboard()], seaDayPath(), SEA).stops.length, 2);
  });

  test("two unnamed stops are not joined unless one carries a name the user gave", () => {
    const bare = (id, from, to, n) => stop(id, from, to, null, { ...LL(0, n) });
    assert.equal(mergeSailingStays([bare("s-1", "2026-03-03T14:32:00Z", "2026-03-03T14:47:00Z", 0),
      bare("s-2", "2026-03-04T02:07:00Z", "2026-03-04T02:25:00Z", 150000)], seaDayPath(), SEA).stops.length, 2);
  });

  test("two stops of one name across a sail are one stay", () => {
    const a = stop("s-1", "2026-03-03T14:32:00Z", "2026-03-03T14:47:00Z",
      { name: "The Ship, at sea", source: "confirmed_stop", confidence: 1 }, { ...LL(0, 0) });
    const { stops } = mergeSailingStays([a, eveningAboard()], seaDayPath(), SEA);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].place.source, "user_confirmed", "the stronger source keeps the name");
  });

  test("JORI_SAILING_MERGE=0 turns it off", () => {
    const prior = process.env.JORI_SAILING_MERGE;
    process.env.JORI_SAILING_MERGE = "0";
    try {
      assert.equal(mergeSailingStays([morningAtSea(), eveningAboard()], seaDayPath(), SEA).stops.length, 2);
    } finally {
      if (prior == null) delete process.env.JORI_SAILING_MERGE; else process.env.JORI_SAILING_MERGE = prior;
    }
  });

  test("sailingAcross reads the gap, not the legs outside it", () => {
    // The night leg before the first stop has no street ground either; only the gap's own legs count.
    const dp = seaDayPath(leg("2026-03-03T14:47:00Z", "2026-03-04T02:07:00Z", 81, 20000, 0));
    assert.equal(sailingAcross(morningAtSea(), eveningAboard(), dp, SEA), false);
    assert.equal(sailingAcross(morningAtSea(), eveningAboard(), seaDayPath(), SEA), true);
  });
}
