// stop-passage-turnaround.test.mjs — the far end of a drive is not a "passage".
//
// An airport drop-off run, UTC (local +2h): fixes every five minutes, all
// `driving`. Geometry reads the window as a passage — the user covered 3 km in it —
// which would mark the only record of the airport `non-stop`. A turnaround row
// (bin/day-segments) must reach the evidence step instead, which is where "do
// we already know why the user drove out" is answered.
// Run: node --test tests/stop-passage-turnaround.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { pointsFrom, classifyWindow, isTurnaround, asTurnaround, TURNAROUND_TOKEN } from "../lib/stop-passage.mjs";

// Synthetic coordinates: metres east/north of an obviously fake origin, so the
// fixtures keep the real traces' geometry without pinning a real place.
const ORIGIN = [12.3456, -65.4321];
const M_PER_DEG = 6371000 * Math.PI / 180;
const fakePt = (e, n) => { const lat = ORIGIN[0] + n / M_PER_DEG; return [lat, ORIGIN[1] + e / (M_PER_DEG * Math.cos(lat * Math.PI / 180))]; };
const fakeAt = (e, n) => { const [lat, lon] = fakePt(e, n); return { lat, lon }; };
const fakeRow = (e, n) => { const [latitude, longitude] = fakePt(e, n); return { latitude, longitude }; };

const fix = (t, lat, lon, acc = 5, activity = "driving") =>
  ({ arrived_at: `2023-11-01T${t}Z`, latitude: lat, longitude: lon, accuracy_m: acc, activity });

const TRACE = [
  fix("03:48:59", ...fakePt(0, 0)), fix("03:53:59", ...fakePt(-1046.49, 5353.34)),
  fix("03:59:34", ...fakePt(-462.06, 5256.54)), fix("04:04:34", ...fakePt(-547.03, 4322.28)),
  fix("04:09:34", ...fakePt(-1218.44, 6562.54)), fix("04:14:35", ...fakePt(-654.82, 1758.85)),
];
const WINDOW = { start: "2023-11-01T03:53:59Z", end: "2023-11-01T04:09:34Z" };

test("geometry alone calls the airport window a passage (the bug)", () => {
  const l1 = classifyWindow({ points: pointsFrom({ fixes: TRACE }), ...WINDOW });
  assert.equal(l1.verdict, "passage");
});

test("a turnaround row is inconclusive instead, so evidence runs and the ask can go out", () => {
  const l1 = classifyWindow({ points: pointsFrom({ fixes: TRACE }), ...WINDOW });
  const t = asTurnaround(l1);
  assert.equal(t.verdict, "inconclusive");
  assert.match(t.reason, /drive out and back/);
  assert.deepEqual(t.features, l1.features);              // the evidence step still reads them
});

test("only the token marks a turnaround; an ordinary row is untouched", () => {
  assert.equal(TURNAROUND_TOKEN, "[turnaround]");
  assert.equal(isTurnaround(`${TURNAROUND_TOKEN} drove 15.4 km out and back`), true);
  assert.equal(isTurnaround("day-segments: osm rung, 4/4 fixes contained"), false);
  assert.equal(isTurnaround(null), false);
});
