// vehicle-pause.test.mjs — a pause between two drives is a stop.
//
// A drop-off at a house on the way somewhere: the phone's visit detector logged a
// 6-minute visit, and the tracker logged two fixes in it, five minutes apart and 170 m
// apart, both still tagged `driving`. The visit was under the 10-minute bar for promoting
// an iOS visit nobody clustered, the stop would then have fallen under SHORT_STOP_MIN,
// and dropUnrestedStops would have read two driving-tagged fixes as traffic, so the stop
// vanished into the drive.
//
// Geometry below is that case's, as metres east / north of a fake origin.
// Run: node --test tests/vehicle-pause.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { at } from "./fixtures/fake-geo.mjs";
import { pointsFrom, classifyWindow } from "../lib/stop-passage.mjs";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { vehiclePause } = require(path.join(ROOT, "lib/vehicle-pause.cjs"));
const { _internal: R } = require(path.join(ROOT, "lib/resolve-day.js"));
const { _internal: RENDER } = require(path.join(ROOT, "lib/daily-summary-render.js"));

const T = (hhmmss) => Date.parse(`2026-11-30T${hhmmss}Z`);
const P = (e, n) => at(e, n);

// The visit row's own spot, and the fixes around it, each 5 minutes apart.
const ROW = { ...P(0, 0), startMs: T("14:52:48"), endMs: T("14:58:48") };
const rowOf = (over = {}) => ({ startMs: ROW.startMs, endMs: ROW.endMs, lat: ROW.lat, lon: ROW.lon, ...over });
const fx = (t, e, n, activity = "driving", acc = 2, kind = "transit") => ({ t: T(t), ...P(e, n), acc, activity, kind });

const KELLY = [
  fx("14:43:45", -3300, 1900),               // the drive in
  fx("14:48:46", -1260, 150),                // 1.3 km out, still driving
  fx("14:53:46", 120, 100),                  // inside the window, 150 m from the row
  fx("14:58:44", -20, 10),                   // inside, at the row
  fx("15:04:24", 5800, 2400),                // the drive out, 6 km on
];

test("the sitter's drop-off: a 6-minute visit between two drives is a pause", () => {
  const p = vehiclePause(rowOf(), KELLY);
  assert.ok(p, "should be a pause");
  assert.equal(p.minutes, 6);
  assert.equal(p.fixes_inside, 2);
  assert.ok(p.before.apart_m >= 1000 && p.after.apart_m >= 5000);
});

test("an on-foot blip in a city is not: the legs either side are walking", () => {
  const walking = KELLY.map((f) => ({ ...f, activity: "walking" }));
  assert.equal(vehiclePause(rowOf(), walking), null);
});

test("one leg on foot is not a pause between two DRIVES", () => {
  const inOnly = KELLY.map((f) => (f.t > ROW.endMs ? { ...f, activity: "walking" } : f));
  assert.equal(vehiclePause(rowOf(), inOnly), null);
  const outOnly = KELLY.map((f) => (f.t < ROW.startMs ? { ...f, activity: "unknown" } : f));
  assert.equal(vehiclePause(rowOf(), outOnly), null);
});

test("under five minutes is the detector's blip at a light", () => {
  // Without the closing fix inside the row, so the leg out is the one 6 km on.
  const trace = KELLY.filter((f) => f.t !== T("14:58:44"));
  assert.equal(vehiclePause(rowOf({ endMs: ROW.startMs + 4.5 * 60000 }), trace), null);
  assert.ok(vehiclePause(rowOf({ endMs: ROW.startMs + 5 * 60000 }), trace));
});

test("a fix inside the window far from the row means the car moved on", () => {
  const moved = [...KELLY, fx("14:56:00", 900, 0)];
  assert.equal(vehiclePause(rowOf(), moved), null);
});

test("a leg fix too near the row is jitter, not a leg in", () => {
  const near = KELLY.map((f) => (f.t === T("14:48:46") ? { ...f, ...P(120, 0) } : f));
  assert.equal(vehiclePause(rowOf(), near), null);
});

test("a leg fix more than 15 minutes away is another drive's", () => {
  const late = KELLY.filter((f) => f.t !== T("14:48:46"));
  assert.equal(vehiclePause(rowOf(), late.map((f) => (f.t === T("14:43:45") ? { ...f, t: T("14:30:00") } : f))), null);
});

test("photos and visit rows are not fixes; a loose fix places nobody", () => {
  // The only fix before is a cell-tower reading: no leg in.
  const loose = KELLY.map((f) => (f.t === T("14:48:46") ? { ...f, acc: 1000 } : f)).filter((f) => f.t !== T("14:43:45"));
  assert.equal(vehiclePause(rowOf(), loose), null);
  // A photo or a visit row 1 km out does not stand in for a driving fix.
  const photo = KELLY.filter((f) => f.t !== T("14:48:46")).concat([{ t: T("14:49:00"), ...P(-1200, 0), acc: null, activity: null, kind: "photo" },
    { t: T("14:49:30"), ...P(-1200, 0), acc: 5, activity: "driving", kind: "visit" }]);
  assert.equal(vehiclePause(rowOf(), photo.filter((f) => f.t !== T("14:43:45"))), null);
});

test("JORI_VEHICLE_PAUSE=0 turns it off", () => {
  process.env.JORI_VEHICLE_PAUSE = "0";
  try { assert.equal(vehiclePause(rowOf(), KELLY), null); }
  finally { delete process.env.JORI_VEHICLE_PAUSE; }
});

test("bad input fails closed, never throws", () => {
  assert.equal(vehiclePause(null, KELLY), null);
  assert.equal(vehiclePause(rowOf({ lat: NaN }), KELLY), null);
  assert.equal(vehiclePause(rowOf(), null), null);
});

// ---- the resolver keeps it ------------------------------------------------

const stopAt = (id, startHm, endHm, extra = {}) => {
  const clock = (hm) => (hm.length === 5 ? `${hm}:00` : hm);
  const s = Date.parse(`2026-11-30T${clock(startHm)}Z`), e = Date.parse(`2026-11-30T${clock(endHm)}Z`);
  return { id, start: startHm, end: endHm, start_ts_ms: s, end_ts_ms: e, duration_min: Math.round((e - s) / 60000),
    place: { name: null, source: "unknown", confidence: 0 }, lat: ROW.lat, lon: ROW.lon, ...extra };
};

test("dropShortStops keeps a pause and still drops an unnamed 6-minute guess", () => {
  const home = stopAt("s-1", "10:00", "12:00", { place: { name: "Home", source: "user_confirmed", confidence: 1 } });
  const kept = R.dropShortStops([stopAt("s-0", "14:52", "14:58", { vehicle_pause: { minutes: 6 } }), home]);
  assert.deepEqual(kept.map((s) => s.start), ["14:52", "10:00"]);
  const dropped = R.dropShortStops([stopAt("s-0", "14:52", "14:58"), home]);
  assert.deepEqual(dropped.map((s) => s.start), ["10:00"], "the same window with no pause evidence is still a blip");
});

test("askableStops keeps a pause askable, so the summary can ask where it was", () => {
  const ids = (l) => l.map((s) => s.id);
  assert.deepEqual(ids(R.askableStops([stopAt("p", "14:52", "14:58", { vehicle_pause: { minutes: 6 } })])), ["p"]);
  assert.deepEqual(ids(R.askableStops([stopAt("b", "14:52", "14:58")])), []);
});

test("dropUnrestedStops does not call a pause's two driving fixes traffic", () => {
  const pings = [
    { ts: T("14:48:46"), ...P(-1260, 150), acc: 2, activity: "driving", kind: "transit" },
    { ts: T("14:53:46"), ...P(120, 100), acc: 2, activity: "driving", kind: "transit" },
    { ts: T("14:58:44"), ...P(-20, 10), acc: 2, activity: "driving", kind: "transit" },
  ];
  const mk = (extra) => stopAt("s", "14:52:48", "14:58:48", extra);
  const withPause = R.dropUnrestedStops([mk({ vehicle_pause: { minutes: 6 } })], pings);
  assert.equal(withPause.stops.length, 1);
  assert.equal(withPause.dropped.length, 0);
  const without = R.dropUnrestedStops([mk({})], pings);
  assert.equal(without.stops.length, 0, "without the pause evidence it is still read as traffic");
  assert.match(without.dropped[0].reason, /vehicle|passing|traffic/);
});

// ---- the report shows it --------------------------------------------------

test("render: a pause is a main stop at six minutes, even when pace called it movement", () => {
  assert.equal(RENDER.isMainStop(stopAt("p", "14:52", "14:58", { vehicle_pause: { minutes: 6 }, is_movement: true })), true);
  assert.equal(RENDER.isMainStop(stopAt("b", "14:52", "14:58", { is_movement: true })), false);
  assert.equal(RENDER.isMainStop(stopAt("n", "14:52", "14:58", { vehicle_pause: { minutes: 6 }, user_non_stop: true })), false,
    "the user's own 'not a stop' still wins");
});

// ---- the passage layer does not withdraw it --------------------------------

test("stop-passage: a pause between two drives is inconclusive, not a passage", () => {
  const fixes = KELLY.map((f) => ({ arrived_at: new Date(f.t).toISOString(), latitude: f.lat, longitude: f.lon,
    accuracy_m: f.acc, activity: f.activity }));
  const win = { start: new Date(ROW.startMs).toISOString(), end: new Date(ROW.endMs).toISOString(),
    center: { lat: ROW.lat, lon: ROW.lon } };
  const l1 = classifyWindow({ points: pointsFrom({ fixes }), ...win });
  assert.equal(l1.verdict, "inconclusive");
  assert.ok(l1.features.vehicle_pause);
  assert.match(l1.reason, /pause between two drives/);
  // The same fixes with no visit row's centre keep the old reading: geometry alone cannot tell.
  const bare = classifyWindow({ points: pointsFrom({ fixes }), start: win.start, end: win.end });
  assert.equal(bare.features.vehicle_pause, null);
});

// ---- the user's own word lands on it --------------------------------------

test("a place the user named for the pause's own window names the pause, though the visit row sits 190 m off", () => {
  // The visit row's coordinate is a rough position; the user named the door the car stopped at.
  const centroid = P(190, 0);
  const entry = { name: "The sitter's", ask_id: "lc-at-20261130-000001", centroid,
    stop_window: { start: "2026-11-30T14:52:48Z", end: "2026-11-30T14:58:48Z" } };
  const mk = (extra) => stopAt("s-2", "14:52:48", "14:58:48", { ...extra });
  const dayFrom = Date.parse("2026-11-30T05:00:00Z"), dayTo = Date.parse("2026-12-01T05:00:00Z");

  const pause = mk({ vehicle_pause: { minutes: 6 } });
  const added = R.addSavedAtStops([pause], [entry], dayFrom, dayTo, []);
  assert.equal(added.length, 1);
  assert.equal(added[0].same_visit, true, "it is the same visit, not a second stop beside it");
  assert.equal(pause.place.name, "The sitter's");
  assert.equal(pause.place.source, "user_confirmed");
  assert.equal(pause.lat, centroid.lat, "the place he named is where it was");

  // An ordinary stop 190 m from the named place is not the same visit: the rule is unchanged.
  const ordinary = mk({});
  const stops = [ordinary];
  const added2 = R.addSavedAtStops(stops, [entry], dayFrom, dayTo, []);
  assert.equal(ordinary.place.name, null);
  assert.ok(!added2.some((x) => x.same_visit));
});
