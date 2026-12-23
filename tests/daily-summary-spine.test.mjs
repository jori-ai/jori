// daily-summary-spine.test.mjs — the travel line between two stops reads the
// day spine, not a time-window intersection over segments (2026-09-07).
//
// Run: node --test tests/daily-summary-spine.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
process.env.JORI_TZ = process.env.JORI_TZ || "America/Toronto"; // the fixtures are US-Eastern days; set before the libs load
const { buildManifest, buildSkeleton, _internal } = require("../lib/daily-summary-render.js");
const { movementHtml } = _internal;

const T = (h, m) => Date.UTC(2026, 8, 6, h + 4, m);   // home time (UTC-4 in September) -> UTC

function stop(id, name, s, e) {
  return { id, place_name: name, start: s, end: e, start_ts_ms: T(...s.split(":").map(Number)),
           end_ts_ms: T(...e.split(":").map(Number)), place: { name, source: "user_confirmed" } };
}

const home = stop("home", "Home (Eastside)", "10:00", "13:11");
const theatre = stop("th", "Example Theatre", "13:40", "16:35");
const home2 = stop("home2", "Home (Eastside)", "16:45", "23:59");

const spine = [
  { type: "dwell", id: "d0", place: { name: "Home (Eastside)", tier: "corroborated" }, start: "10:00", end: "13:11", mins: 191, major: true },
  { type: "leg", id: "l0", from: "d0", to: "d1", from_name: "Home (Eastside)", to_name: "Example Theatre",
    start: "13:11", end: "13:40", start_ms: T(13, 11), end_ms: T(13, 40), mins: 29, mode: "walking",
    routed_m: 2317, straight_m: 2200, geometry: "map_matched", streets: ["Main Street", "Oak Avenue"],
    holes: [], confidence: "observed", first_fix: "13:12", last_fix: "13:39" },
  { type: "dwell", id: "d1", place: { name: "Example Theatre", tier: "user-confirmed" }, start: "13:40", end: "16:35", mins: 175, major: true },
  { type: "leg", id: "l1", from: "d1", to: "d2", from_name: "Example Theatre", to_name: "Home (Eastside)",
    start: "16:35", end: "16:45", start_ms: T(16, 35), end_ms: T(16, 45), mins: 10, mode: "riding", mode_uncertain: true,
    routed_m: 2630, straight_m: 2472, geometry: "map_matched", streets: ["Oak Avenue"],
    holes: [{ t0: "16:38", t1: "16:43", m: 1514, min: 5 }], confidence: "partly inferred" },
  { type: "dwell", id: "d2", place: { name: "Home (Eastside)", tier: "stay-point" }, start: "16:45", end: "23:59", mins: 427, major: true },
];

const resolved = {
  date: "2026-09-06", stops: [home, theatre, home2], routes: [],
  // an old-style whole-day segment that the time-window path would have
  // apportioned -- it must be ignored when a spine is present
  path: { stats: { walked_km: 1.9 }, segments: [{ start_ms: T(0, 0), end_ms: T(23, 52), matched_m: 9000,
          streets: ["Maple Street", "Cedar Street"], legs: [] }], spine,
          unsupported_records: [{ name: "10 Example St", claimed: "12:03–23:31", reason: "every fix during it is elsewhere" }] },
  map_url: "https://example.test/map.png",
};

test("the walk up reads the spine leg: its metres, its streets, no whole-day blob", () => {
  const html = movementHtml(resolved, home, theatre);
  assert.match(html, /Walked 1\.4 miles along Main Street and Oak Avenue, about 29 min\./);
  assert.doesNotMatch(html, /Maple Street/);
});

test("routes[] calling the window 'drove' does not silence a walking spine leg", () => {
  const r = JSON.parse(JSON.stringify(resolved));
  // location-segment's coarse leg: one 'drove' from a morning fix at home to an
  // afternoon fix near a venue, across the stint at home
  r.routes = [{ legs: [{ start: new Date(T(10, 4)).toISOString(), end: new Date(T(13, 31)).toISOString(), mode: "drove", distance_km: 2.9 }] }];
  const html = movementHtml(r, home, theatre);
  assert.match(html, /Walked 1\.4 miles along Main Street and Oak Avenue/);
});

test("a riding leg is not narrated as a walk", () => {
  assert.equal(movementHtml(resolved, theatre, home2), "");
});

test("a hole in a walking leg is never narrated (GPS silence is not prose, 2026-10-11)", () => {
  const r = JSON.parse(JSON.stringify(resolved));
  r.path.spine[3].mode = "walking";
  const html = movementHtml(r, theatre, home2);
  assert.match(html, /Walked /);
  assert.doesNotMatch(html, /phone lost you|lost you for/);
});

test("the caption's miles are the spine's walking legs, not path.stats", () => {
  const html = buildSkeleton(resolved);
  assert.match(html, /1\.4 miles walked/);
  assert.doesNotMatch(html, /1\.2 miles walked/);
});

test("a caption that would read 0.0 miles walked says nothing about walking (2026-10-24)", () => {
  const r = JSON.parse(JSON.stringify(resolved));
  for (const n of r.path.spine) if (n.type === "leg") n.mode = "riding";
  const html = buildSkeleton(r);
  assert.doesNotMatch(html, /miles walked/);
  assert.match(html, /\d+ stops/);
});

test("a one-stop day's caption says 1 stop, not 1 stops", () => {
  const r = JSON.parse(JSON.stringify(resolved));
  r.stops = [r.stops[0]];
  const html = buildSkeleton(r);
  assert.match(html, /1 stop(?!s)/);
  assert.doesNotMatch(html, /1 stops/);
});

test("a walking leg just inside the next stop's window is still that gap's walk (2026-10-24)", () => {
  // A stop at home began 5 s before the last leg of a walk back from a café,
  // and the walk home from lunch began as that stop did. The lines said
  // "Walked 0.4 miles" and "3 min between stops" under "2.2 miles walked";
  // the second also because a router detour made the walk look mostly ridden.
  const S = (h, m, s = 0) => T(h, m) + s * 1000;
  const at = (id, name, a, b) => ({ id, place_name: name, start_ts_ms: a, end_ts_ms: b, place: { name, source: "user_confirmed" } });
  const cafe = at("c", "Café", S(8, 41), S(9, 35)), flat = at("f", "The North Harbor Airbnb", S(10, 0, 5), S(13, 15));
  const lunch = at("l", "Example Grill", S(13, 19), S(15, 57)), flat2 = at("f2", "The North Harbor Airbnb", S(16, 0), S(16, 34));
  const dwell = (id, a, b) => ({ type: "dwell", id, place: { name: id }, start_ms: a, end_ms: b });
  const walk = (id, a, b, m, street) => ({ type: "leg", id, mode: "walking", start_ms: a, end_ms: b, routed_m: m, walked_m: m,
    straight_m: m, geometry: "map_matched", streets: [street], holes: [], confidence: "observed" });
  const r = { date: "2026-10-24", stops: [cafe, flat, lunch, flat2], routes: [], map_url: "https://x/map.png", path: { stats: {}, spine: [
    dwell("d3", S(8, 51), S(9, 35)), walk("l3", S(9, 35), S(9, 43), 616, "Oak Street"),
    dwell("d4", S(9, 43), S(9, 49)), dwell("d5", S(9, 50), S(10, 0, 5)), walk("l5", S(10, 0, 5), S(10, 1, 13), 509, "Elm Street"),
    dwell("d6", S(10, 1, 13), S(13, 15)), walk("l6", S(13, 15), S(13, 19), 507, "Pine Street"),
    // the router went round for 502 m, faster than a walk in 4 min; day-path counted the 247 m straight line
    dwell("d7", S(13, 19), S(16, 0, 14)), { ...walk("l7", S(16, 0, 14), S(16, 4, 22), 247, "Example Lane"), routed_m: 502 },
    dwell("d8", S(16, 4, 22), S(16, 34)),
  ] } };
  assert.match(movementHtml(r, cafe, flat), /Walked 0\.7 miles along Oak Street and Elm Street/);
  assert.match(movementHtml(r, lunch, flat2), /Walked 0\.2 miles along Example Lane/);
  // the caption and the lines are one sum: 0.7 + 0.3 + 0.2
  assert.match(buildSkeleton(r), /1\.2 miles walked/);
  // a stop the spine has no dwell for (inside a leg) keeps the time test, and claims no later leg
  const unseen = at("u", "Drop-off", S(9, 37), S(9, 41));
  const html = movementHtml(r, cafe, unseen);
  assert.match(html, /2 min between stops/);
  assert.doesNotMatch(html, /Elm Street/);
});

test("the manifest hands the narrator the spine and the records set aside", () => {
  const m = buildManifest(resolved);
  assert.equal(m.spine.length, 5);
  assert.equal(m.spine[0].type, "dwell");
  assert.equal(m.spine[1].to, "Example Theatre");
  assert.equal(m.spine[1].miles, 1.4);
  assert.equal(m.spine[3].mode, "riding");
  assert.equal(m.spine[3].mode_uncertain, true);
  assert.deepEqual(m.spine[3].holes, [{ from: "16:38", to: "16:43", min: 5 }]);
  assert.equal(m.spine[2].tier, "user-confirmed");
  assert.equal(m.records_set_aside[0].name, "10 Example St");
});

test("without a spine the old path still renders", () => {
  const r = JSON.parse(JSON.stringify(resolved));
  delete r.path.spine;
  const html = movementHtml(r, home, theatre);
  assert.match(html, /Walked/);
  assert.equal(buildManifest(r).spine.length, 0);
});

// ---- resolve-day: a major spine dwell no stop covers becomes a stop ---------
const { _internal: rd } = require("../lib/resolve-day.js");

function rdStop(id, name, s, e, source = "known_recurring") {
  return { id, start: s, end: e, start_ts_ms: T(...s.split(":").map(Number)), end_ts_ms: T(...e.split(":").map(Number)),
           duration_min: 0, lat: 12.3456, lon: -65.4321, place: { name, source, confidence: 0.95, address: "x" } };
}
const spineDay = {
  spine: [
    { type: "dwell", id: "d0", major: true, start_ms: T(23, 54), end_ms: T(9, 1), place: { name: "Home (Eastside)", tier: "corroborated", lat: 12.3456, lon: -65.4321 } },
    { type: "dwell", id: "d1", major: true, start_ms: T(10, 0), end_ms: T(13, 11), place: { name: "Home (Eastside)", tier: "corroborated", lat: 12.3457, lon: -65.4321 }, witnessed_min: 0 },
    { type: "dwell", id: "d2", major: true, start_ms: T(13, 40), end_ms: T(16, 35), place: { name: "Example Theatre", tier: "user-confirmed", lat: 12.3620, lon: -65.4214 } },
    { type: "dwell", id: "d3", major: false, start_ms: T(16, 45), end_ms: T(16, 50), place: { name: "Home (Eastside)", tier: "corroborated", lat: 12.3456, lon: -65.4321 } },
    { type: "dwell", id: "d4", major: true, start_ms: T(17, 57), end_ms: T(23, 52), place: { name: "Home (Eastside)", tier: "stay-point", lat: 12.3456, lon: -65.4321 } },
  ],
};

test("the home stint clustering lost becomes a stop, borrowing Home's place object", () => {
  const stops = [rdStop("a", "Home (Eastside)", "00:02", "09:06"), rdStop("b", "skip", "09:08", "09:09", "user_confirmed"),
                 rdStop("c", "Example Theatre", "13:40", "16:35", "user_confirmed"), rdStop("d", "Home (Eastside)", "16:46", "23:59")];
  stops[1].user_non_stop = true;
  const added = rd.addSpineDwells(stops, spineDay);
  assert.equal(added.length, 1);
  assert.equal(added[0].spine_id, "d1");
  assert.equal(added[0].borrowed_place_from, "a");
  const ns = stops.find(s => s.from_spine);
  assert.equal(ns.place.source, "known_recurring");
  assert.equal(ns.start, "10:00");
  assert.equal(ns.end, "13:11");
  assert.deepEqual(stops.map(s => s.start), ["00:02", "09:08", "10:00", "13:40", "16:46"]);
});

test("a dwell a stop already covers is not added twice, and a minor one never is", () => {
  const stops = [rdStop("a", "Home (Eastside)", "23:54", "09:06"), rdStop("b", "Home (Eastside)", "09:53", "13:13"),
                 rdStop("c", "Example Theatre", "13:40", "16:35", "user_confirmed"), rdStop("d", "Home (Eastside)", "16:46", "23:59")];
  assert.equal(rd.addSpineDwells(stops, spineDay).length, 0);
});

const theatreStop = (s, e) => ({ ...rdStop("c", "Example Theatre", s, e, "user_confirmed"), lat: 12.3620, lon: -65.4214 });

test("a same-place stop touching the dwell is widened to it, bounded by its neighbours", () => {
  const stops = [rdStop("a", "Home (Eastside)", "00:04", "11:03"), theatreStop("13:03", "16:45")];
  const added = rd.addSpineDwells(stops, spineDay);
  assert.equal(stops[0].start, "00:04");
  assert.equal(stops[0].end, "13:03");                 // widened to the dwell, stopped by the theatre
  assert.equal(added.find(x => x.spine_id === "d1").widened_from, "00:04–11:03");
  // the evening at home (d4) has no stop near it in time, so it is added
  assert.deepEqual(stops.filter(s => s.from_spine).map(s => s.spine_id), ["d4"]);
  assert.equal(stops.length, 3);
});

test("a dwell with no same-place stop near it becomes a new stop in the free window", () => {
  const stops = [theatreStop("12:53", "16:35")];
  const day = { spine: [spineDay.spine[1]] };            // Home 10:00–13:11, nothing at home in the list
  rd.addSpineDwells(stops, day);
  const ns = stops.find(s => s.from_spine && s.spine_id === "d1");
  assert.equal(ns.start, "10:00");
  assert.equal(ns.end, "12:53");
});

test("an unnamed stay point carries spine_dwell provenance, not a borrowed name", () => {
  const day = { spine: [{ type: "dwell", id: "d9", major: true, start_ms: T(14, 53), end_ms: T(15, 23),
                          place: { name: null, tier: "stay-point", lat: 12.3530, lon: -65.4231 } }] };
  const stops = [rdStop("a", "Home (Eastside)", "23:54", "09:06")];
  rd.addSpineDwells(stops, day);
  const ns = stops.find(s => s.from_spine);
  assert.equal(ns.place.source, "spine_dwell");
  assert.equal(ns.place.name, null);
  assert.equal(ns.place.confidence, 0.5);
});

test("the map img carries a version so a rebuilt map is not served from the proxy cache", () => {
  const html = buildSkeleton({ ...resolved, generated_at: "2023-10-12T15:00:00.000Z" });
  assert.match(html, /example\.test\/map\.png\?v=1697122800000"/);
});

// ---- resolve-day: the spine's verdicts clip and drop stops ------------------
test("a ghost stop is clipped to the dwell the fixes support; a real stop is untouched", () => {
  const day = { spine: [
    { type: "dwell", id: "d1", start_ms: T(11, 1), end_ms: T(11, 55), place: { name: "Example Square Farmers Market", lat: 12.3389, lon: -65.4240 } },
    { type: "dwell", id: "d2", start_ms: T(12, 3), end_ms: T(12, 17), place: { name: "10 Example St", lat: 12.347539, lon: -65.422256 } }, // kernel-guard-ok: synthetic fixture coordinates offset from 12.3456, -65.4321
    { type: "dwell", id: "d3", start_ms: T(12, 30), end_ms: T(13, 34), place: { name: "Example Grill", lat: 12.3566, lon: -65.4236 } },
    { type: "dwell", id: "d4", start_ms: T(14, 5), end_ms: T(18, 42), place: { name: "Home (Eastside)", lat: 12.3456, lon: -65.4321 } },
  ] };
  const ghost = { ...rdStop("g", null, "12:09", "23:31", "unknown"), lat: 12.347539, lon: -65.422256, end_ts_ms: T(29, 58) }; // kernel-guard-ok: synthetic fixture coordinates offset from 12.3456, -65.4321
  const grill = { ...rdStop("k", "Example Grill", "12:30", "13:34", "user_confirmed"), lat: 12.3566, lon: -65.4236 };
  const home = rdStop("h", "Home (Eastside)", "14:05", "18:48");
  const r = rd.applySpineVerdicts([ghost, grill, home], day);
  assert.equal(r.stops.length, 3);
  assert.equal(r.clipped.length, 2);
  assert.equal(r.clipped[0].id, "g");
  assert.equal(r.stops[0].start, "12:09");
  assert.equal(r.stops[0].end, "12:17");
  assert.equal(r.stops[1].start, "12:30");           // the grill untouched
  assert.equal(r.stops[1].end, "13:34");
  assert.equal(r.clipped[1].id, "h");                // 18:48 -> 18:42, 6 min
  assert.equal(r.dropped.length, 0);
});

test("a stop the trace places elsewhere is dropped; one the trace is silent on stays", () => {
  const day = { spine: [
    { type: "dwell", id: "d3", start_ms: T(12, 30), end_ms: T(13, 34), place: { name: "Example Grill", lat: 12.3566, lon: -65.4236 } },
  ] };
  const phantom = { ...rdStop("p", "Somewhere", "12:33", "13:23", "osm_overpass"), lat: 12.3030, lon: -65.4386 };
  const silent = { ...rdStop("q", "Calendar place", "19:53", "20:53", "calendar"), lat: 12.3030, lon: -65.4386 };
  const r = rd.applySpineVerdicts([phantom, silent], day);
  assert.deepEqual(r.stops.map(s => s.id), ["q"]);
  assert.equal(r.dropped[0].id, "p");
  assert.deepEqual(r.dropped[0].elsewhere, ["Example Grill"]);
});

test("a same-place remnant is widened to the dwell, not given a neighbour", () => {
  const day = { spine: [{ type: "dwell", id: "d5", major: true, start_ms: T(12, 3), end_ms: T(12, 17),
                          place: { name: "10 Example St", tier: "corroborated", lat: 12.347539, lon: -65.422256 } }] }; // kernel-guard-ok: synthetic fixture coordinates offset from 12.3456, -65.4321
  const remnant = { ...rdStop("g", null, "12:09", "12:11", "unknown"), lat: 12.347539, lon: -65.422256 }; // kernel-guard-ok: synthetic fixture coordinates offset from 12.3456, -65.4321
  const market = { ...rdStop("m", "Example Square Farmers Market", "11:03", "11:55", "user_confirmed"), lat: 12.3389, lon: -65.4240 };
  const stops = [market, remnant];
  const added = rd.addSpineDwells(stops, day);
  assert.equal(stops.length, 2);
  assert.equal(added[0].id, "g");
  assert.equal(added[0].widened_from, "12:09–12:11");
  assert.equal(remnant.start, "12:03");
  assert.equal(remnant.end, "12:17");
  assert.equal(remnant.place.name, "10 Example St");
});

test("the caption is the walking lines and walk blocks it sits over, summed (2026-10-25)", () => {
  // A walk's leg was moded riding, so a caption summing the
  // spine's walking legs said "1.0 miles walked" while the lines and the walk block
  // over that leg printed 0.3 + 0.1 + 0.4 + 1.0 + 0.2.
  const r = JSON.parse(JSON.stringify(resolved));
  const block = { ...stop("w", "Walk along the river", "16:35", "16:45"),
                  place: { name: "Walk along the river", source: "excursion" }, excursion: { routed_m: 2630 } };
  r.stops = [home, theatre, block, home2];
  const { printedWalkMeters } = _internal;
  assert.equal(Math.round(printedWalkMeters(r, r.stops)), 2317 + 2630);
  assert.match(buildSkeleton(r), /3\.1 miles walked/);
  // the old sum of walking legs, behind its switch
  process.env.JORI_WALKED_FROM_LINES = "0";
  try { assert.match(buildSkeleton(r), /1\.4 miles walked/); } finally { delete process.env.JORI_WALKED_FROM_LINES; }
});

// Ground the spine never joined: two dwells in a row with no leg between them (a
// pass-through dropped as no rest, no fix on the way) leave metres the legs never
// held, while the stops' edges and the steps time all of it. The walk line adds the
// straight line between those dwells as a floor and says "at least".
const hopText = (html) => html.replace(/<[^>]+>/g, "");
const hopBase = stop("a", "Base", "07:53", "12:01");
const hopCafe = stop("b", "Cafe", "12:33", "13:23");
// 0.0068 degrees of latitude is about 756 m
const hopDwell = (id, name, lat, start, end) => ({ type: "dwell", id, place: { name, tier: "corroborated", lat, lon: -75 }, // kernel-guard-ok: synthetic fixture coordinates
  start, end, start_ms: T(...start.split(":").map(Number)), end_ms: T(...end.split(":").map(Number)), major: true });
const hopLeg = (id, start, end, routed) => ({ type: "leg", id, start, end,
  start_ms: T(...start.split(":").map(Number)), end_ms: T(...end.split(":").map(Number)), mins: 5, mode: "walking",
  routed_m: routed, straight_m: routed, walked_m: routed, geometry: "map_matched", streets: ["Main Street"],
  holes: [], confidence: "observed", fixes: 3 });
const hopDay = (spine) => ({ date: "2026-09-06", stops: [hopBase, hopCafe], routes: [], path: { stats: {}, segments: [], spine } });
const hopSpine = (passedLat = 40.0068) => [ // kernel-guard-ok: synthetic fixture coordinates
  hopDwell("d0", "Base", 40.0, "07:53", "12:09"),
  hopDwell("d1", "Passed", passedLat, "12:09", "12:20"),
  hopLeg("l0", "12:20", "12:25", 784),
  hopDwell("d2", "Cafe", 40.0136, "12:25", "13:27"),
];

test("the hop no leg covers is walked ground, so the line states a floor", () => {
  const line = hopText(movementHtml(hopDay(hopSpine()), hopBase, hopCafe));
  assert.match(line, /Walked at least 1\.0 miles along Main Street, about 32 min\./);
});

test("the header's sum is marked a floor when a line is, and not otherwise", () => {
  const { printedWalkMeters } = _internal;
  const info = {};
  const m = printedWalkMeters(hopDay(hopSpine()), [hopBase, hopCafe], info);
  assert.ok(m > 1500 && m < 1600, `expected about 1.54 km, got ${m}`);
  assert.equal(info.floor, true);
  assert.ok(info.hop_m > 700 && info.hop_m < 800, `expected about 756 m of hop, got ${info.hop_m}`);
  const joined = [
    hopDwell("d0", "Base", 40.0, "07:53", "12:01"),
    hopLeg("l0", "12:01", "12:09", 800),
    hopDwell("d1", "Passed", 40.0068, "12:09", "12:20"),
    hopLeg("l1", "12:20", "12:25", 784),
    hopDwell("d2", "Cafe", 40.0136, "12:25", "13:27"),
  ];
  const info2 = {};
  const line = hopText(movementHtml(hopDay(joined), hopBase, hopCafe, {}));
  assert.match(line, /Walked 1\.0 miles along Main Street, about 32 min\./);
  assert.doesNotMatch(line, /at least/);
  printedWalkMeters(hopDay(joined), [hopBase, hopCafe], info2);
  assert.equal(info2.floor, undefined);
  assert.equal(info2.hop_m, undefined);
});

test("a hop that would make the stretch faster than a walk is not added", () => {
  // the dropped dwell 3 km away: 3 km and the leg in 32 minutes is over 7 km/h, a ride, not a walk
  const line = hopText(movementHtml(hopDay(hopSpine(40.0275)), hopBase, hopCafe)); // kernel-guard-ok: synthetic fixture coordinates
  assert.doesNotMatch(line, /at least/);
  assert.match(line, /Walked 0\.5 miles along Main Street, about 32 min\./);
});

test("JORI_WALK_UNSEEN_HOPS=0 gives the old line", () => {
  process.env.JORI_WALK_UNSEEN_HOPS = "0";
  try {
    assert.match(hopText(movementHtml(hopDay(hopSpine()), hopBase, hopCafe)), /Walked 0\.5 miles along Main Street, about 32 min\./);
  } finally { delete process.env.JORI_WALK_UNSEEN_HOPS; }
});

// A stop the spine has no dwell for (a quick shop the user named on a walk, where the
// phone never saw a rest), inside a leg that runs on through it. The time test gave
// that whole leg, metres and steps, to the side holding most of its minutes, and the
// other side kept only the legs before it. The leg is now cut at the stop, each line
// is at least the straight line between its stops, and its steps are the walking in
// its own minutes.
const cutStop = (id, name, s, e, lat) => ({ ...stop(id, name, s, e), lat, lon: -75 }); // kernel-guard-ok: synthetic fixture coordinates
const cutShop = cutStop("shop", "Shop", "13:23", "13:45", 40.0);
const cutBakery = cutStop("bakery", "Bakery", "13:59", "14:05", 40.008);
const cutHome = cutStop("home", "Home", "14:22", "22:53", 40.017);
const cutLeg = (id, start, end, routed, steps, extra = {}) => ({ ...hopLeg(id, start, end, routed), steps, ...extra });
const cutDay = () => ({
  date: "2026-09-06", stops: [cutShop, cutBakery, cutHome], routes: [],
  steps: { walks: [{ start_ms: T(13, 43), end_ms: T(14, 22), mins: 39, steps: 3600, kind: "leg", leg_id: "l1" }] },
  path: { stats: {}, segments: [], spine: [
    hopDwell("d0", "Shop", 40.0, "13:23", "13:43"),
    cutLeg("l0", "13:43", "13:48", 400, 400, { streets: [] }),
    hopDwell("d1", "Passed", 40.0036, "13:48", "13:54"),
    cutLeg("l1", "13:54", "14:22", 1100, 2600, { fixes: 5, walk_steps: 3600,
      walks: [{ start_ms: T(13, 43), end_ms: T(14, 22), mins: 39, steps: 3600 }] }),
    hopDwell("d2", "Home", 40.017, "14:22", "22:53"),
  ] },
});

test("a leg that runs through a stop the spine never saw is cut at the stop", () => {
  const d = cutDay();
  const before = hopText(movementHtml(d, cutShop, cutBakery));
  const after = hopText(movementHtml(d, cutBakery, cutHome));
  assert.match(before, /Walked at least 0\.6 miles along Main Street, about 14 min, 1,292 steps\./);
  assert.match(after, /Walked at least 0\.6 miles along Main Street, about 17 min, 1,569 steps\./);
  const { printedWalkMeters } = _internal;
  const info = {};
  const m = printedWalkMeters(d, [cutShop, cutBakery, cutHome], info);
  assert.ok(m > 1850 && m < 1950, `expected the two straight lines, about 1.89 km, got ${m}`);
  assert.equal(info.floor, true);
});

test("JORI_WALK_CUT_AT_STOP=0 gives the old lines", () => {
  process.env.JORI_WALK_CUT_AT_STOP = "0";
  try {
    const d = cutDay();
    assert.match(hopText(movementHtml(d, cutShop, cutBakery)), /Walked 0\.2 miles, about 14 min, 400 steps\./);
    assert.match(hopText(movementHtml(d, cutBakery, cutHome)), /Walked 0\.7 miles along Main Street, about 17 min, 2,600 steps\./);
  } finally { delete process.env.JORI_WALK_CUT_AT_STOP; }
});

// 2026-11-07: three ways a day's report disagreed with its own numbers at the edge of a
// stop. A 12-minute stay at a known place came out of the rests re-cut as 9 minutes and
// fell under the 10-minute bar though the phone's own visit record had it at 12, so the
// stop vanished from the email while the fact sheet still listed it; and a walk the step
// counter found was printed with its own times under a stop that began after it.
const EDGE_T0 = Date.parse("2026-11-07T13:00:00Z");
const edgeAt = (min) => EDGE_T0 + min * 60000;
const edgeKnown = (extra = {}) => ({
  id: "s-1", place: { name: "Home", source: "named_location" }, duration_min: 9,
  start_ts_ms: edgeAt(0), end_ts_ms: edgeAt(9), ...extra,
});
const edgeRow = (fromMin, toMin) => ({ start_ms: edgeAt(fromMin), end_ms: edgeAt(toMin), place_type: "named" });

test("a known stop the rests re-cut left at 9 minutes counts when the phone's own visit record holds it at 12", () => {
  assert.equal(_internal.isMainStop(edgeKnown({ confirmed_row: edgeRow(-3, 9) })), true);
  assert.equal(_internal.isMainStop(edgeKnown()), false, "no visit record: the 9 minutes stand");
});

test("a visit record far longer than the stop is a container, not the stop's own", () => {
  // the overnight row behind a step out of the door
  assert.equal(_internal.isMainStop(edgeKnown({ confirmed_row: edgeRow(-500, 9) })), false);
});

test("a stop whose end gave its silent tail back to the walk is measured against its span before that", () => {
  // the row's departure ran past the user's, so resolve-day ended the stop 4 minutes early
  const trimmed = { duration_min: 5, end_ts_ms: edgeAt(5), confirmed_row: edgeRow(-3, 9) };
  assert.equal(_internal.isMainStop(edgeKnown({ ...trimmed, travel_trimmed_from_ms: edgeAt(9) })), true);
  assert.equal(_internal.isMainStop(edgeKnown(trimmed)), false, "without the trim's record the row reads as a container");
});

test("a visit record under the bar changes nothing, and JORI_STOP_OWN_VISIT=0 turns the rule off", () => {
  assert.equal(_internal.isMainStop(edgeKnown({ duration_min: 6, end_ts_ms: edgeAt(6), confirmed_row: edgeRow(-1, 6) })), false);
  process.env.JORI_STOP_OWN_VISIT = "0";
  try { assert.equal(_internal.isMainStop(edgeKnown({ confirmed_row: edgeRow(-3, 9) })), false); }
  finally { delete process.env.JORI_STOP_OWN_VISIT; }
});

const edgeWalk = (fromMin, toMin, steps) => ({
  kind: "in_stop", stop_id: "s-2", start_ms: edgeAt(fromMin), end_ms: edgeAt(toMin), mins: toMin - fromMin, steps,
});
const edgeVenue = { id: "s-2", start_ts_ms: edgeAt(4), end_ts_ms: edgeAt(100), tz: "UTC" };
const edgeDay = (walks) => ({ date: "2026-11-07", tz: "UTC", steps: { walks } });

test("a walk that began before its stop is printed from the stop's start, with its share of the steps", () => {
  const [w] = _internal.stopWalks(edgeDay([edgeWalk(0, 16, 1600)]), edgeVenue, [edgeVenue]);
  assert.equal(w.start_ms, edgeAt(4));
  assert.equal(w.end_ms, edgeAt(16));
  assert.equal(w.mins, 12);
  assert.equal(w.steps, 1200);
});

test("a walk inside its stop is untouched", () => {
  const whole = edgeWalk(20, 32, 900);
  const [w] = _internal.stopWalks(edgeDay([whole]), edgeVenue, [edgeVenue]);
  assert.deepEqual(w, whole);
});

test("what is left of a walk after the cut must still be a walk", () => {
  // 3 of its 10 minutes are inside the stop: not enough to print
  assert.deepEqual(_internal.stopWalks(edgeDay([edgeWalk(-7, 7, 800)]), edgeVenue, [edgeVenue]), []);
  // 12 of its 76 minutes are inside, and its share of the steps is under the bar
  assert.deepEqual(_internal.stopWalks(edgeDay([edgeWalk(-60, 16, 2000)]), edgeVenue, [edgeVenue]), []);
});

test("JORI_WALK_CLIP_TO_STOP=0 brings back the whole walk", () => {
  process.env.JORI_WALK_CLIP_TO_STOP = "0";
  try {
    const [w] = _internal.stopWalks(edgeDay([edgeWalk(0, 16, 1600)]), edgeVenue, [edgeVenue]);
    assert.equal(w.start_ms, edgeAt(0));
  } finally { delete process.env.JORI_WALK_CLIP_TO_STOP; }
});

// A walk block's distance is the path's routed metres inside its own window, so a spine leg
// inside that window is the block's ground. A walk from the house with a turnaround the phone
// briefly rested at has a pass-through dwell inside the block; the way home from that dwell
// printed again as the walk between the block and the stay after it, and the header summed
// both ("Walk · 0.3 mi" then "Walked 0.3 miles", "at least 0.6 miles walked").
const blkBase = stop("base", "Home", "07:53", "17:27");
const blkWalk = { ...stop("w", "Walk", "17:29", "17:47"), place: { name: "Walk", source: "excursion" },
                  excursion: { routed_m: 458, mode: "walking", geometry: "matched", home_loop: true } };
const blkAfter = stop("after", "Home", "17:48", "22:47");
const blkSpine = (extra = []) => [
  hopDwell("d0", "Home", 40.0, "07:53", "17:30"),
  ...extra,
  hopDwell("d1", "Turnaround", 40.0, "17:31", "17:36"),
  hopLeg("l0", "17:36", "17:42", 458),
  hopDwell("d2", "Home", 40.0, "17:42", "22:47"),
];
const blkDay = (spine, walk = blkWalk) => ({ date: "2026-09-06", stops: [blkBase, walk, blkAfter], routes: [], map_url: "https://example.test/map.png",
  path: { stats: {}, segments: [], spine } });

test("a leg inside a walk block is the block's: the line after it does not walk it again", () => {
  const { printedWalkMeters } = _internal;
  const d = blkDay(blkSpine());
  assert.doesNotMatch(hopText(movementHtml(d, blkWalk, blkAfter)), /Walked/);
  assert.equal(Math.round(printedWalkMeters(d, d.stops)), 458);
  assert.match(buildSkeleton(d), /0\.3 miles walked/);
  assert.doesNotMatch(buildSkeleton(d), /0\.6 miles walked/);
});

test("JORI_WALK_BLOCK_LEGS=0 gives the old lines", () => {
  process.env.JORI_WALK_BLOCK_LEGS = "0";
  try {
    const d = blkDay(blkSpine());
    assert.match(hopText(movementHtml(d, blkWalk, blkAfter)), /Walked 0\.3 miles along Main Street/);
    assert.equal(Math.round(_internal.printedWalkMeters(d, d.stops)), 916);
  } finally { delete process.env.JORI_WALK_BLOCK_LEGS; }
});

test("a leg outside the block's window is still walked ground", () => {
  const before = hopLeg("lx", "17:23", "17:28", 300);
  const d = blkDay(blkSpine([before]));
  // the walk to the block's start, before its window opens, keeps its line
  assert.match(hopText(movementHtml(d, blkBase, blkWalk)), /Walked 0\.2 miles along Main Street/);
  assert.equal(Math.round(_internal.printedWalkMeters(d, d.stops)), 458 + 300);
});

test("a block that prints no distance of its own leaves its legs where they were", () => {
  const bare = { ...blkWalk, excursion: { mode: "walking", home_loop: true } };
  const d = blkDay(blkSpine(), bare);
  assert.match(hopText(movementHtml(d, bare, blkAfter)), /Walked 0\.3 miles along Main Street/);
  assert.equal(Math.round(_internal.printedWalkMeters(d, d.stops)), 458);
});
