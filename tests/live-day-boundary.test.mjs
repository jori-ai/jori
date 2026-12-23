// Regression fixture: a day abroad, invented names and times. It
// reported covered_min 1487 of a possible 1440, because the evening stop was
// still open and ran 155 minutes past the local midnight boundary while the
// accuracy math measured against a home-zone day. The record also
// carried the home zone while every interval in it was anchored to local
// midnight (22:00Z).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { at } from "./fixtures/fake-geo.mjs";

const require = createRequire(import.meta.url);
const { computeAccuracy, farCorrections, judgeSamePlaces, _internal } = require("../lib/live-day.js");
const { tzOffsetMinutes, offsetIso, dayWindowMs } = _internal;

const ms = (iso) => Date.parse(iso);
const iv = (id, start, end, source = "google_places", confidence = 0.9) => ({
  id,
  start,
  end,
  start_ts_ms: ms(start),
  end_ts_ms: ms(end),
  duration_min: Math.round((ms(end) - ms(start)) / 60_000),
  place: { name: id, source, confidence },
});

// Nine intervals of one day.
const AUG10 = [
  iv("Example Cafe overnight", "2023-08-13T22:00:00.000Z", "2023-08-14T07:22:20.685Z"),
  iv("Harvest sliver", "2023-08-14T07:26:03.000Z", "2023-08-14T07:27:03.000Z"),
  iv("The airbnb", "2023-08-14T07:28:53.057Z", "2023-08-14T08:31:45.000Z"),
  iv("Coffee correction", "2023-08-14T08:31:46.000Z", "2023-08-14T08:33:12.000Z", "user_confirmed", 1),
  iv("Les Exemples", "2023-08-14T09:18:49.000Z", "2023-08-14T10:24:56.409Z"),
  iv("Example Arena", "2023-08-14T10:37:05.590Z", "2023-08-14T10:44:36.000Z"),
  iv("Bistro Modèle", "2023-08-14T10:57:40.000Z", "2023-08-14T11:46:29.596Z"),
  iv("Le Sample", "2023-08-14T12:13:48.403Z", "2023-08-14T12:54:46.000Z"),
  iv("Example Hideaway", "2023-08-14T12:59:46.000Z", "2023-08-15T00:28:48.000Z"),
];

test("tzOffsetMinutes reads the zone, not a hardcoded ET literal", () => {
  assert.equal(tzOffsetMinutes("2023-08-14", "Europe/Paris"), 120);
  assert.equal(tzOffsetMinutes("2023-08-14", "America/New_York"), -240);
  // DST actually moves it — a fixed -04:00 literal is wrong half the year.
  assert.equal(tzOffsetMinutes("2023-01-19", "America/New_York"), -300);
});

test("offsetIso renders an offset the calendar CLI can parse", () => {
  assert.equal(offsetIso(120), "+02:00");
  assert.equal(offsetIso(-240), "-04:00");
  assert.equal(offsetIso(-330), "-05:30");
});

test("a Paris day starts at 22:00Z the previous evening", () => {
  const win = dayWindowMs("2023-08-14", "Europe/Paris");
  assert.equal(new Date(win.start).toISOString(), "2023-08-13T22:00:00.000Z");
  assert.equal(win.end - win.start, 24 * 3600_000);
});

test("2023-08-14 no longer reports more minutes than a day holds", () => {
  const acc = computeAccuracy({ date: "2023-08-14", tz: "Europe/Paris", intervals: AUG10 });
  // The bug: 1487.
  assert.ok(acc.covered_min <= 1440, `covered_min ${acc.covered_min} exceeds a day`);
  // The evening stop is credited up to the boundary and no further: it began
  // 12:59:46Z and the Paris day ends 22:00:00Z, so 533 of its 689 minutes count.
  assert.equal(acc.covered_min, 1331);
});

test("rates stay within [0,1] once the window is clamped", () => {
  const acc = computeAccuracy({ date: "2023-08-14", tz: "Europe/Paris", intervals: AUG10 });
  assert.ok(acc.resolution_rate >= 0 && acc.resolution_rate <= 1, `rate ${acc.resolution_rate}`);
  assert.ok(acc.user_confirmed_share >= 0 && acc.user_confirmed_share <= 1);
});

test("a home-zone day is unchanged — the home case keeps its old answer", () => {
  const home = [
    iv("Home Example", "2023-08-14T04:00:00.000Z", "2023-08-14T13:00:00.000Z"),
    iv("Office", "2023-08-14T14:00:00.000Z", "2023-08-14T18:00:00.000Z"),
  ];
  const acc = computeAccuracy({ date: "2023-08-14", tz: "America/New_York", intervals: home });
  assert.equal(acc.covered_min, 540 + 240);
});

test("a missing tz falls back to the home zone rather than throwing", () => {
  const acc = computeAccuracy({
    date: "2023-08-14",
    intervals: [iv("x", "2023-08-14T12:00:00.000Z", "2023-08-14T13:00:00.000Z")],
  });
  assert.equal(acc.covered_min, 60);
});

test("a night's sleep in Paris is not reported as a daytime coverage gap", () => {
  // 00:30 -> 07:30 Paris = 22:30Z -> 05:30Z. Midpoint 02:00 Paris is 20:00 ET,
  // which the old ET-anchored test treated as daytime.
  const withNight = [
    iv("evening", "2023-08-13T22:00:00.000Z", "2023-08-13T22:30:00.000Z"),
    iv("morning", "2023-08-14T05:30:00.000Z", "2023-08-14T09:00:00.000Z"),
  ];
  const acc = computeAccuracy({ date: "2023-08-14", tz: "Europe/Paris", intervals: withNight });
  assert.equal(acc.coverage_gaps.length, 0);
});

// A clock-change day is 23 or 25 hours, and no bucket may hold more minutes
// than the day did. The shape: an overnight seed running in from the evening
// before, an arrival stop overlapping its tail, and a stay running past the
// next midnight. Summing raw durations gave 1913 unexamined minutes.
test("a clock-change day is as long as it was lived", () => {
  const fall = dayWindowMs("2023-11-05", "America/Chicago");
  assert.equal(new Date(fall.start).toISOString(), "2023-11-05T05:00:00.000Z");
  assert.equal(fall.end - fall.start, 25 * 3600_000);
  const spring = dayWindowMs("2023-03-12", "America/Chicago");
  assert.equal(new Date(spring.start).toISOString(), "2023-03-12T06:00:00.000Z");
  assert.equal(spring.end - spring.start, 23 * 3600_000);
});

test("overlapping and boundary-crossing intervals count each minute once", () => {
  const acc = computeAccuracy({ date: "2023-11-05", tz: "America/Chicago", intervals: [
    iv("overnight seed", "2023-11-04T22:05:00.000Z", "2023-11-05T09:55:00.000Z", "calendar_seed", 0.5),
    iv("arrival", "2023-11-05T09:30:00.000Z", "2023-11-05T10:33:00.000Z", "user_confirmed", 1),
    iv("stay", "2023-11-05T12:00:00.000Z", "2023-11-06T07:00:00.000Z"),
  ] });
  // 295 (05:00Z-09:55Z) + 38 (past the seed) + 1080 (to 06:00Z).
  assert.equal(acc.covered_min, 1413);
  assert.equal(acc.unexamined_min, 1413);
  assert.equal(acc.corroborated_min + acc.contradicted_min + acc.unexamined_min, acc.covered_min);
});

// Name grading: an answer 60-500 m off is a contradiction unless a model says
// the two names are one place. Synthetic: a school named the same 98 m apart.
const SCHOOL = at(0, 0), GATE = at(98, 0), MARKET = at(900, 0);
const named = (id, from, to, name, p, source = "spine_dwell") => ({
  ...iv(id, from, to), place: { name, source, confidence: 0.85, lat: p.lat, lon: p.lon, address: `${name}, 2 Sample St` },
});
const answer = (from, to, name, p) => ({ place_type: "user-confirmed", place_name: name,
  arrived_at: from, departed_at: to, latitude: p.lat, longitude: p.lon });
const DAY = { date: "2023-10-31", tz: "UTC", intervals: [
  named("market", "2023-10-31T13:00:00.000Z", "2023-10-31T13:48:00.000Z", "Sample Market", MARKET),
  named("school", "2023-10-31T14:00:00.000Z", "2023-10-31T14:24:00.000Z", "Example School", SCHOOL),
] };
const ANSWERS = [
  answer("2023-10-31T13:00:00.000Z", "2023-10-31T13:48:00.000Z", "Sample Market", MARKET),
  answer("2023-10-31T14:00:00.000Z", "2023-10-31T14:24:00.000Z", "Example School (North Gate)", GATE),
];

test("only the far answer is asked about, with names, address and distance only", async () => {
  const pairs = farCorrections(DAY, ANSWERS);
  assert.deepEqual(pairs.map((p) => [p.id, p.off_by_m]), [["school", 98]]);
  const calls = [];
  const same = await judgeSamePlaces(pairs, { decideImpl: async (o) => { calls.push(o); return { value: true }; } });
  assert.equal(calls[0].site, "live-day-same-place");
  assert.deepEqual(calls[0].state, { asserted: { name: "Example School", address: "Example School, 2 Sample St" },
    corrected: { name: "Example School (North Gate)" }, distance_m: 98 });
  const acc = computeAccuracy(DAY, ANSWERS, { samePlace: same });
  assert.equal(acc.name_accuracy, 1);
  assert.equal(acc.contradictions.length, 0);
  assert.equal(acc.judged_same_place[0].he_said, "Example School (North Gate)");
});

test("no answer, or a no, keeps the distance rule's verdict", async () => {
  assert.equal(computeAccuracy(DAY, ANSWERS).name_accuracy, 0.667);
  const pairs = farCorrections(DAY, ANSWERS);
  for (const decideImpl of [async () => { throw new Error("jev down, ladder down"); }, async () => ({ value: false })]) {
    const same = await judgeSamePlaces(pairs, { decideImpl });
    assert.equal(same.size, 0);
    const acc = computeAccuracy(DAY, ANSWERS, { samePlace: same });
    assert.equal(acc.name_accuracy, 0.667);
    assert.equal(acc.contradictions[0].off_by_m, 98);
  }
});

test("past 500 m a same-place yes is never asked for, and never counted", () => {
  const far = [ANSWERS[0], answer("2023-10-31T14:00:00.000Z", "2023-10-31T14:17:00.000Z", "Example School", at(700, 0))];
  assert.equal(farCorrections(DAY, far).length, 0);
  assert.equal(computeAccuracy(DAY, far, { samePlace: new Set(["school"]) }).name_accuracy, 0.667);
});
