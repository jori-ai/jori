// resolve-day-passage-window.test.mjs — a pipeline "not a stop" verdict speaks
// only for the window stop-passage judged, not for the row it was written on.
//
// The incident (2026-10-19, Jerusalem): stop-passage judged the Example Stadium
// visit row at 19:04-19:24 IDT, on two fixes, while the sweeper's early
// departure stood, and Jev called it a walk. iOS then delivered the real
// departure, 22:20, so the `non-stop` row covered a three-hour football game,
// classifyStops flagged the whole 19:04-22:16 stop as a non-stop, and the
// summary showed "Walk around Example Quarter · 2.1 mi" over the photos of the game.
//
// Run: node --test tests/resolve-day-passage-window.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { at as fakeAt } from "./fixtures/fake-geo.mjs";
// Synthetic places (tests/fixtures/fake-geo.mjs): `e` metres east and `n` north
// of an obviously fake origin, keeping the real day's geometry.
const LL = (e, n, suf = "") => { const p = fakeAt(e, n); return { [`lat${suf}`]: p.lat, [`lon${suf}`]: p.lon }; };
const LLR = (e, n) => { const p = fakeAt(e, n); return { latitude: p.lat, longitude: p.lon }; };
const LLG = (e, n) => { const p = fakeAt(e, n); return { lat: p.lat, lng: p.lon }; };

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const rd = require(path.join(ROOT, "lib/resolve-day.js"));
const { loadPassageWindows, nonStopSpan } = rd._internal;
const { classifyStops } = rd;

const iso = (s) => Date.parse(s);
const STADIUM = { ...LL(0.0, 0.0) };
const ROW_ID = "8014116e-d3c7-42d5-8891-a97aee8b28ab";

function logFile(rows) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "passage-")), "log.jsonl");
  fs.writeFileSync(f, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  return f;
}
const passage = (over = {}) => ({ ts: "2026-10-19T18:01:08.457Z", visit_id: ROW_ID, verdict: "passage", applied: true,
  window: { start: "2026-10-19T16:04:18.000Z", end: "2026-10-19T16:23:54.000Z" }, ...over });

function stadiumStop() {
  return { start_ts_ms: iso("2026-10-19T16:04:00Z"), end_ts_ms: iso("2026-10-19T19:16:00Z"), duration_minutes: 192,
    centroid: STADIUM, primary: { name: "אצטדיון טדי (מלחה)", source: "osm_overpass", confidence: 0.6 }, photos: [] };
}
function machineRow(judged) {
  return { id: ROW_ID, arrived_at: "2026-10-19T16:04:18+00:00", departed_at: "2026-10-19T19:20:00+00:00",
    latitude: STADIUM.lat, longitude: STADIUM.lon, place_name: null, place_type: "non-stop",
    notes: "[passage-auto jev] jev: walk (0.90)", judged_window: judged };
}
const ctx = (userConfirmed) => ({ date: "2026-10-19", knownStopsEntries: [], userConfirmed });

test("loadPassageWindows keeps the latest APPLIED passage window per row", () => {
  const f = logFile([
    passage({ verdict: "hold", applied: false, window: { start: "2026-10-19T16:04:18Z", end: "2026-10-19T16:23:57Z" } }),
    passage(),
    { visit_id: "other", verdict: "rest", applied: false, window: { start: "2026-10-19T10:00:00Z", end: "2026-10-19T11:00:00Z" } },
    "not json",
  ]);
  const m = loadPassageWindows(f);
  assert.equal(m.size, 1);
  assert.deepEqual(m.get(ROW_ID), { start_ms: iso("2026-10-19T16:04:18Z"), end_ms: iso("2026-10-19T16:23:54Z") });
  assert.equal(loadPassageWindows("/nonexistent/stop-passage-log.jsonl").size, 0, "no log: nothing known");
});

test("nonStopSpan is the judged part of the row, or the row itself", () => {
  const judged = { start_ms: iso("2026-10-19T16:04:18Z"), end_ms: iso("2026-10-19T16:23:54Z") };
  assert.deepEqual(nonStopSpan(machineRow(judged)), { a: judged.start_ms, d: judged.end_ms });
  const own = nonStopSpan(machineRow(null));
  assert.equal(own.d - own.a, iso("2026-10-19T19:20:00Z") - iso("2026-10-19T16:04:18Z"));
});

test("a 20-minute verdict does not make a three-hour stop a non-stop", () => {
  const judged = { start_ms: iso("2026-10-19T16:04:18Z"), end_ms: iso("2026-10-19T16:23:54Z") };
  const [s] = classifyStops([stadiumStop()], ctx([machineRow(judged)]));
  assert.equal(s.user_non_stop, false);
});

test("without a known judged window, or with his own non-stop, the row still covers the stop", () => {
  const [unknown] = classifyStops([stadiumStop()], ctx([machineRow(null)]));
  assert.equal(unknown.user_non_stop, true, "old behaviour when the log has nothing");
  const his = { ...machineRow(null), notes: null, judged_window: undefined };
  const [answered] = classifyStops([stadiumStop()], ctx([his]));
  assert.equal(answered.user_non_stop, true, "his answer is about the whole row");
});

test("a verdict that judged most of the stop still flags it", () => {
  const judged = { start_ms: iso("2026-10-19T16:04:18Z"), end_ms: iso("2026-10-19T18:30:00Z") };
  const [s] = classifyStops([stadiumStop()], ctx([machineRow(judged)]));
  assert.equal(s.user_non_stop, true);
});

// --- A place the user names for a window overrules the pipeline's own passage verdict ---
// A short errand stop: the phone's visit row carries a machine `non-stop` verdict
// (tag `[passage-auto`), then the user names the place for that window
// (`location-confirm save-at`, no visit row patched). The named stop must stay a stop.
const { addSavedAtStops } = rd._internal;
const SHOP = LL(2400, 900);

function errandStop() {
  return { start_ts_ms: iso("2026-11-27T13:50:21Z"), end_ts_ms: iso("2026-11-27T13:59:50Z"), duration_minutes: 9,
    centroid: { ...SHOP }, primary: { name: null, source: "unknown", confidence: 0 }, photos: [] };
}
function errandRow(notes, place_name = null) {
  return { id: "row-1", arrived_at: "2026-11-27T13:50:17+00:00", departed_at: "2026-11-27T14:00:12+00:00",
    latitude: SHOP.lat, longitude: SHOP.lon, place_name, place_type: "non-stop", notes };
}
const errandCtx = (userConfirmed) => ({ date: "2026-11-27", knownStopsEntries: [], userConfirmed });
const ERRAND_MACHINE_NOTES = "[sweeper] departed_at synthesized | [passage-auto geometry] no rest over 0 min, covered 174 m";
const ERRAND_DAY_FROM = Date.parse("2026-11-27T05:00:00Z"), ERRAND_DAY_TO = Date.parse("2026-11-28T05:00:00Z");
const errandEntry = (over = {}) => ({ ask_id: "lc-at-20261128-133844", name: "Example Bakery",
  centroid: { ...LL(2420, 930) }, source: "user_stated_at",
  stop_window: { start: "2026-11-27T13:50:17+00:00", end: "2026-11-27T14:00:12+00:00" }, ...over });

test("a stop only the pipeline's passage verdict called a non-stop is marked as such", () => {
  const [s] = classifyStops([errandStop()], errandCtx([errandRow(ERRAND_MACHINE_NOTES)]));
  assert.equal(s.user_non_stop, true);
  assert.equal(s.non_stop_machine, true);
});

test("the user's own 'not a stop' answer is never marked machine, even beside a machine row", () => {
  const [s] = classifyStops([errandStop()], errandCtx([
    errandRow(ERRAND_MACHINE_NOTES),
    { ...errandRow(null), id: "row-2", notes: "answered in chat" },
  ]));
  assert.equal(s.user_non_stop, true);
  assert.equal(s.non_stop_machine, undefined);
});

test("a place the user names for the window clears the passage verdict and names the stop", () => {
  const stops = classifyStops([errandStop()], errandCtx([errandRow(ERRAND_MACHINE_NOTES)]));
  const added = addSavedAtStops(stops, [errandEntry()], ERRAND_DAY_FROM, ERRAND_DAY_TO);
  assert.equal(added.length, 1);
  assert.equal(added[0].same_visit, true);
  assert.equal(added[0].passage_overruled, true);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].place.name, "Example Bakery");
  assert.equal(stops[0].place.source, "user_confirmed");
  assert.equal(stops[0].user_non_stop, false, "the user said the stop happened");
  assert.equal(stops[0].non_stop_machine, undefined);
});

test("the user's own 'not a stop' answer survives a later saved place for the same window", () => {
  const stops = classifyStops([errandStop()], errandCtx([{ ...errandRow(null), notes: "answered in chat" }]));
  const added = addSavedAtStops(stops, [errandEntry()], ERRAND_DAY_FROM, ERRAND_DAY_TO);
  assert.equal(added[0].passage_overruled, undefined);
  assert.equal(stops[0].user_non_stop, true);
});

test("a stop that was never a non-stop is untouched", () => {
  const stops = classifyStops([errandStop()], errandCtx([]));
  const added = addSavedAtStops(stops, [errandEntry()], ERRAND_DAY_FROM, ERRAND_DAY_TO);
  assert.equal(added[0].passage_overruled, undefined);
  assert.equal(stops[0].user_non_stop, false);
  assert.equal(stops[0].place.name, "Example Bakery");
});

test("a stretch merged into a walk keeps its non-stop flag", () => {
  const stops = classifyStops([errandStop()], errandCtx([errandRow(ERRAND_MACHINE_NOTES)]));
  stops[0].merged_walk = { members: 2 };
  const added = addSavedAtStops(stops, [errandEntry()], ERRAND_DAY_FROM, ERRAND_DAY_TO);
  assert.equal(added[0].passage_overruled, undefined);
  assert.equal(stops[0].user_non_stop, true);
});

// --- A place the user names inside a walk is a stop of its own; the walk is two walks around it ---
// The incident (2026-12-10): on the evening walk the user and the dog waited outside a pharmacy for 14
// minutes while the partner went in, and said so in chat (`location-confirm save-at`, no visit row).
// The phone's fixes were sparse, so the day dropped the dwell as passing through and the walk block
// claimed the whole stretch. `addSavedAtStops` then left the user's named window alone: it carved a stay
// around a named place, never a walk (`!t.excursion`), and the home stay the window overlapped by 37
// seconds counted as a second stop under it. The summary named the pharmacy only in the walk's prose.
const { hmFromMs } = rd._internal;
const wT = (s) => Date.parse(s);
const WALK_DAY_FROM = wT("2026-12-10T05:00:00Z"), WALK_DAY_TO = wT("2026-12-11T05:00:00Z");
const WALK_SHOP = fakeAt(0, 0);                 // the place the user names
const WALK_HOME = fakeAt(-380, 260);
const WALK_TURN = fakeAt(-520, -330);           // where the walk turned round

const wkStop = (id, a, b, over = {}) => ({
  id, start_ts_ms: wT(a), end_ts_ms: wT(b), start: hmFromMs(wT(a)), end: hmFromMs(wT(b)),
  duration_min: Math.round((wT(b) - wT(a)) / 60000), lat: WALK_HOME.lat, lon: WALK_HOME.lon,
  place: { name: "Home", source: "user_confirmed", confidence: 1 }, companions: [], photos: [], alternatives: [], ...over,
});
const wkWalk = (a, b, absorbed = []) => wkStop("s-walk", a, b, {
  lat: WALK_TURN.lat, lon: WALK_TURN.lon, pattern: "browse",
  place: { name: "Walk by the river", source: "excursion", confidence: 0.8 },
  excursion: { from_base: "Home", routed_m: 1640, geometry: "matched", away_m: 631, kmh: 2.49, mode: "walking", absorbed },
});
const wkFix = (iso, p, acc = 28) => ({ ts: wT(iso), lat: p.lat, lon: p.lon, acc, kind: "transit" });
const wkEntry = (over = {}) => ({ ask_id: "lc-at-20261211-091301", name: "Corner Pharmacy", centroid: { ...WALK_SHOP },
  source: "user_stated_at", companions: ["Sam"],
  stop_window: { start: "2026-12-10T23:13:00+00:00", end: "2026-12-10T23:27:00+00:00" }, ...over });
// The path the matcher drew: the walk covers ground only after the pause.
const wkPath = { segments: [{ legs: [{ t0: wT("2026-12-10T23:27:00Z"), t1: wT("2026-12-10T23:53:00Z"), m: 1500 }] }] };
const wkNear = [wkFix("2026-12-10T23:14:39Z", fakeAt(90, 60)), wkFix("2026-12-10T23:18:28Z", fakeAt(30, 25)), wkFix("2026-12-10T23:23:53Z", fakeAt(-120, 80))];
const wkScene = () => [
  wkStop("s-home", "2026-12-10T12:42:00Z", "2026-12-10T23:13:37Z"),
  wkWalk("2026-12-10T23:13:37Z", "2026-12-10T23:53:00Z", [{ id: "s-walk", start: hmFromMs(wT("2026-12-10T23:27:00Z")), end: hmFromMs(wT("2026-12-10T23:39:00Z")), was: "Cafe" }]),
  wkStop("s-home-2", "2026-12-10T23:53:00Z", "2026-12-11T05:00:00Z"),
];

test("a place named inside a walk becomes a stop and the walk is carved around it", () => {
  const stops = wkScene();
  const added = addSavedAtStops(stops, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, wkNear, wkPath);
  assert.equal(added.length, 1);
  assert.equal(added[0].name, "Corner Pharmacy");
  assert.equal(added[0].cut_from.id, "s-walk");
  assert.equal(stops.length, 4, "home, the named stop, the rest of the walk, home");
  const [home, named, walk, home2] = stops;
  assert.equal(home.id, "s-home");
  assert.equal(named.place.name, "Corner Pharmacy");
  assert.equal(named.place.source, "user_confirmed");
  assert.deepEqual(named.companions, ["Sam"]);
  assert.equal(named.start_ts_ms, wT("2026-12-10T23:13:37Z"), "the window gives way to the stay it overlapped by seconds");
  assert.equal(named.end_ts_ms, wT("2026-12-10T23:27:00Z"));
  assert.ok(home.end_ts_ms <= named.start_ts_ms, "no stop overlaps the named one");
  assert.equal(walk.start_ts_ms, wT("2026-12-10T23:27:00Z"));
  assert.equal(walk.end_ts_ms, wT("2026-12-10T23:53:00Z"));
  assert.equal(home2.id, "s-home-2");
});

test("the rest of the walk is measured over its own minutes, not the whole walk's", () => {
  const stops = wkScene();
  addSavedAtStops(stops, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, wkNear, wkPath);
  const walk = stops.find((s) => s.excursion);
  assert.equal(walk.excursion.cut_for_saved_at, true);
  assert.equal(walk.excursion.routed_m, 1500, "the matched path inside its window");
  assert.equal(walk.excursion.geometry, "matched");
  assert.equal(walk.excursion.kmh, Math.round(1.5 / (26 / 60) * 100) / 100);
  assert.equal(walk.excursion.absorbed.length, 1, "a sliver the walk swallowed inside this piece stays on it");
  assert.equal(walk.excursion.from_base, "Home");
});

test("a walk piece with no matched path is measured by the straight lines between its fixes, or not at all", () => {
  const walkFixes = [wkFix("2026-12-10T23:28:00Z", fakeAt(0, 0)), wkFix("2026-12-10T23:40:00Z", fakeAt(0, 300))];
  const stops = wkScene();
  addSavedAtStops(stops, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, [...wkNear, ...walkFixes], null);
  const walk = stops.find((s) => s.excursion);
  assert.equal(walk.excursion.geometry, "straight_line_fallback");
  assert.ok(walk.excursion.routed_m >= 290 && walk.excursion.routed_m <= 310);

  const bare = wkScene();
  addSavedAtStops(bare, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, wkNear, null);
  const w = bare.find((s) => s.excursion);
  assert.equal(w.excursion.routed_m, null, "never the whole walk's distance for a part of it");
  assert.equal(w.excursion.kmh, null);
});

test("a window mid-walk leaves a walk before it and a walk after it, each measured on its own", () => {
  const stops = [
    wkStop("s-home", "2026-12-10T12:42:00Z", "2026-12-10T22:40:00Z"),
    wkWalk("2026-12-10T22:40:00Z", "2026-12-10T23:53:00Z"),
    wkStop("s-home-2", "2026-12-10T23:53:00Z", "2026-12-11T05:00:00Z"),
  ];
  const path2 = { segments: [{ legs: [{ t0: wT("2026-12-10T22:40:00Z"), t1: wT("2026-12-10T23:13:00Z"), m: 900 },
                                       { t0: wT("2026-12-10T23:27:00Z"), t1: wT("2026-12-10T23:53:00Z"), m: 1100 }] }] };
  addSavedAtStops(stops, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, wkNear, path2);
  const walks = stops.filter((s) => s.excursion);
  assert.equal(walks.length, 2);
  assert.equal(walks[0].id, "s-walk");
  assert.equal(walks[0].excursion.routed_m, 900);
  assert.equal(walks[1].id, "s-walk-r1");
  assert.equal(walks[1].excursion.routed_m, 1100);
  assert.deepEqual(stops.map((s) => s.place.name).filter((n) => n === "Corner Pharmacy"), ["Corner Pharmacy"]);
});

test("a walk is left whole when the trace never came near the place the user named", () => {
  const far = [wkFix("2026-12-10T23:15:00Z", fakeAt(600, 500)), wkFix("2026-12-10T23:20:00Z", fakeAt(650, 520))];
  const stops = wkScene();
  const added = addSavedAtStops(stops, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, far, wkPath);
  assert.equal(added.length, 0);
  assert.equal(stops.length, 3);
  assert.equal(stops[1].excursion.cut_for_saved_at, undefined);
});

test("JORI_SAVED_AT_CARVE_WALK=0 keeps the walk whole, as before", () => {
  process.env.JORI_SAVED_AT_CARVE_WALK = "0";
  try {
    const stops = wkScene();
    assert.equal(addSavedAtStops(stops, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, wkNear, wkPath).length, 0);
    assert.equal(stops.length, 3);
  } finally { delete process.env.JORI_SAVED_AT_CARVE_WALK; }
});

test("a neighbour the window overlaps by minutes is still a second stop under it", () => {
  const stops = [
    wkStop("s-home", "2026-12-10T12:42:00Z", "2026-12-10T23:17:00Z"),   // 4 minutes into the window
    wkWalk("2026-12-10T23:17:00Z", "2026-12-10T23:53:00Z"),
    wkStop("s-home-2", "2026-12-10T23:53:00Z", "2026-12-11T05:00:00Z"),
  ];
  assert.equal(addSavedAtStops(stops, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, wkNear, wkPath).length, 0);
  assert.equal(stops.length, 3);
});

test("JORI_SAVED_AT_EDGE=0 counts the seconds of overlap as a second stop, as before", () => {
  process.env.JORI_SAVED_AT_EDGE = "0";
  try {
    const stops = wkScene();
    assert.equal(addSavedAtStops(stops, [wkEntry()], WALK_DAY_FROM, WALK_DAY_TO, wkNear, wkPath).length, 0);
    assert.equal(stops.length, 3);
  } finally { delete process.env.JORI_SAVED_AT_EDGE; }
});
