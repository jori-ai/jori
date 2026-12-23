// A confirmed place name must stay attached to the window the user confirmed.
//
// Regression source: a live-day archive (its shape; synthetic places via
// tests/fixtures/fake-geo.mjs). An interval runs 21:54Z -> 07:23Z (569
// minutes, overnight) and is named "Corner Cafe". Its own evidence_log holds
// both halves of the story:
//
//   gps_dwell           | 569min cluster at the rental -> The airbnb (user_confirmed, conf 1)
//   user_confirmed_carry| Prior user_confirmed "Corner Cafe" carried forward; current GPS resolution overridden
//
// resolve-day had already identified the overnight cluster correctly. A stale
// 23-minute cafe confirmation from earlier the same day overwrote it, so the
// permanent record says the user slept nine and a half hours at a cafe.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { at } from "./fixtures/fake-geo.mjs";

// Resolve relative to this file so the test exercises the checkout it lives in.
const require = createRequire(import.meta.url);
const RENTAL = at(0, 0); // the overnight rental
const { _internal: {
  preservePriorBeliefs, isDegenerate, shouldReplaceDay, hasObservedIntervals,
} } = require("../lib/live-day.js");

const MIN = 60_000;
const T0 = Date.parse("2023-08-13T22:00:00.000Z");

function interval(id, startMin, durMin, name, source, extra = {}) {
  const start_ts_ms = T0 + startMin * MIN;
  const end_ts_ms = start_ts_ms + durMin * MIN;
  return {
    id,
    start: new Date(start_ts_ms).toISOString(),
    end: new Date(end_ts_ms).toISOString(),
    start_ts_ms,
    end_ts_ms,
    open: false,
    type: "stop",
    place: {
      name,
      source,
      confidence: 1,
      lat: extra.lat ?? RENTAL.lat,
      lon: extra.lon ?? RENTAL.lon,
      address: null,
    },
    calendar: null,
    gps_status: "supports",
    companions: [],
    photos: [],
    duration_min: durMin,
    pattern: "dwell",
    activity_hint: null,
    evidence_log: [],
  };
}

const carryLines = (iv) =>
  iv.evidence_log.filter((e) => e.source === "user_confirmed_carry");

test("a 23-minute confirmation cannot rename the 569-minute overnight stop", () => {
  // The real shape: the cafe visit sits inside the overnight cluster.
  const overnight = interval("iv-overnight", 0, 569, "The airbnb", "user_confirmed", RENTAL);
  const priorCafe = interval("iv-cafe-prior", 540, 23, "Corner Cafe", "user_confirmed", at(223.48, -256.20));

  const newIntervals = [overnight];
  preservePriorBeliefs(newIntervals, [priorCafe]);

  assert.equal(overnight.place.name, "The airbnb",
    "the overnight stop keeps the name resolve-day gave it");
  assert.equal(overnight.place.lat, RENTAL.lat, "and keeps its own coordinates");
  assert.equal(carryLines(overnight).length, 0, "no carry was performed");

  // The confirmation is not lost — it is recorded as evidence on the host stop.
  const contained = overnight.evidence_log.filter(
    (e) => e.source === "user_confirmed_contained");
  assert.equal(contained.length, 1);
  assert.match(contained[0].claim, /Corner Cafe/);

  // ...and it is NOT re-added as its own interval, which would double-count
  // 23 minutes that the overnight stop already covers.
  assert.equal(newIntervals.length, 1);
});

test("a confirmation still renames the stop it actually describes", () => {
  const LUNCH = at(-178.32, 387.44);
  const lunch = interval("iv-lunch", 0, 35, "Rue Example", "osm_overpass", LUNCH);
  const priorLunch = interval("iv-lunch-prior", 2, 30, "Bistro Example", "user_confirmed", at(-223.59, 329.72));

  const newIntervals = [lunch];
  preservePriorBeliefs(newIntervals, [priorLunch]);

  assert.equal(lunch.place.name, "Bistro Example");
  assert.equal(lunch.place.source, "user_confirmed");
  assert.equal(lunch.gps_status, "confirmed");
  // Geometry stays with the interval GPS actually measured.
  assert.equal(lunch.place.lat, LUNCH.lat);
  assert.equal(carryLines(lunch).length, 1);
});

test("a stop that merely grew a little still adopts its confirmation", () => {
  // 30min confirmed -> 80min settled is the same lunch, not a different stop.
  const grown = interval("iv-grown", 0, 80, "unresolved", "osm_overpass");
  const prior = interval("iv-grown-prior", 0, 30, "Cafe Five", "user_confirmed");

  const newIntervals = [grown];
  preservePriorBeliefs(newIntervals, [prior]);

  assert.equal(grown.place.name, "Cafe Five");
});

test("a confirmation with no overlapping interval is carried forward whole", () => {
  const morning = interval("iv-morning", 0, 60, "Example Hideaway", "accommodation");
  const orphan = interval("iv-orphan", 300, 45, "Cafe Three", "user_confirmed");

  const newIntervals = [morning];
  preservePriorBeliefs(newIntervals, [orphan]);

  assert.equal(newIntervals.length, 2);
  assert.ok(newIntervals.some((i) => i.place.name === "Cafe Three"));
  assert.equal(morning.place.name, "Example Hideaway");
});

test("two confirmations cannot both claim the same interval", () => {
  const stop = interval("iv-shared", 0, 60, "unresolved", "osm_overpass");
  const longer = interval("iv-p1", 0, 55, "Sample Noodle Bar", "user_confirmed");
  const shorter = interval("iv-p2", 5, 40, "Le Sample", "user_confirmed");

  const newIntervals = [stop];
  preservePriorBeliefs(newIntervals, [shorter, longer]);

  // Longest confirmation wins the interval. The other is NOT re-added as a
  // second interval over the same minutes — it is kept as evidence.
  assert.equal(stop.place.name, "Sample Noodle Bar");
  assert.equal(carryLines(stop).length, 1, "renamed exactly once");
  assert.equal(newIntervals.length, 1, "no duplicate stop over the same minutes");
  assert.ok(stop.evidence_log.some(
    (e) => e.source === "user_confirmed_contained" && /Le Sample/.test(e.claim)));
});

test("a partly-clipped confirmation is not re-added as an overlapping stop", () => {
  // resolve-day re-cut a 60-minute confirmed dwell down to 12 minutes. Those
  // minutes are already represented; pushing the prior back produced a second
  // stop over the same window, a duplicate iv-gps-<start> id, and a
  // covered_min that can exceed the 1440 minutes a day actually holds.
  const clipped = interval("iv-clipped", 48, 12, "unresolved", "osm_overpass");
  const prior = interval("iv-clipped-prior", 0, 60, "Example Arena", "user_confirmed");

  const newIntervals = [clipped];
  preservePriorBeliefs(newIntervals, [prior]);

  assert.equal(newIntervals.length, 1);
  assert.ok(newIntervals[0].evidence_log.some(
    (e) => e.source === "user_confirmed_contained"));
});

test("preservePriorBeliefs never emits overlapping intervals or duplicate ids", () => {
  // Adversarial mix: contained, clipped, contending and genuinely orphaned
  // confirmations against one settled stop.
  const stop = interval("iv-host", 0, 600, "The airbnb", "user_confirmed");
  const priors = [
    interval("iv-a", 10, 20, "Corner Cafe", "user_confirmed"),
    interval("iv-b", 100, 45, "Bistro Example", "user_confirmed"),
    interval("iv-c", 580, 60, "Cafe Three", "user_confirmed"),
    interval("iv-d", 900, 30, "Sample Noodle Bar", "user_confirmed"),
  ];

  const newIntervals = [stop];
  preservePriorBeliefs(newIntervals, priors);

  const ids = newIntervals.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, "no duplicate interval ids");

  const sorted = [...newIntervals].sort((a, b) => a.start_ts_ms - b.start_ts_ms);
  for (let i = 0; i < sorted.length - 1; i++) {
    assert.ok(sorted[i].end_ts_ms <= sorted[i + 1].start_ts_ms,
      `intervals ${sorted[i].id} and ${sorted[i + 1].id} overlap`);
  }
  // The one confirmation that shares no minutes with the stop is still kept.
  assert.ok(newIntervals.some((i) => i.place.name === "Sample Noodle Bar"));
});

test("re-running a refresh does not accumulate duplicate carry lines", () => {
  const first = interval("iv-repeat", 0, 35, "unresolved", "osm_overpass");
  const prior = interval("iv-repeat-prior", 0, 30, "Cafe Four", "user_confirmed");

  preservePriorBeliefs([first], [prior]);
  assert.equal(carryLines(first).length, 1);

  // Next 10-minute tick: today's belief becomes the prior, GPS rebuilds the
  // interval fresh. The carry line must not be appended a second time.
  const rebuilt = interval("iv-repeat", 0, 35, "unresolved", "osm_overpass");
  rebuilt.evidence_log = [...first.evidence_log];
  preservePriorBeliefs([rebuilt], [first]);
  assert.equal(carryLines(rebuilt).length, 1, "carry line deduped across refreshes");
});

// ---------------------------------------------------------------------------
// A day we failed to resolve must never overwrite a day we had already resolved.
//
// Regression source: data/live-day-archive/2023-08-11.json — 776 bytes,
// "intervals": [], "interval_count": 0, against 19-26KB either side. The raw
// data was never missing: location_history holds 178 rows and 30 visits for
// 2023-08-11. resolve-day produced no stops on one tick, live-day.json was
// overwritten with nothing, and the midnight rollover filed that as the
// permanent record of his day. Nothing ever goes back for a day.
// ---------------------------------------------------------------------------

const day = (date, n) => ({
  date,
  intervals: Array.from({ length: n }, (_, i) => ({ id: `iv-${i}` })),
});

test("a day with no intervals is recognised as a failure, not a quiet day", () => {
  assert.equal(isDegenerate(day("2023-08-11", 0)), true);
  assert.equal(isDegenerate(day("2023-08-11", 3)), false);
  assert.equal(isDegenerate(null), true);
  assert.equal(isDegenerate({ date: "2023-08-11" }), true, "missing intervals array");
});

test("an empty rebuild does not replace an archive that already had intervals", () => {
  // The exact 2023-08-11 shape: 30 visits believed, then a tick that resolved 0.
  assert.equal(shouldReplaceDay(day("2023-08-11", 0), day("2023-08-11", 30)), false);
});

test("a day of nothing but calendar seeds has observed nothing worth keeping", () => {
  // Seeds are re-derived from Google every tick, so freezing the file to
  // protect them would stall the day for no gain.
  const seeded = { date: "2023-08-11", intervals: [{ place: { source: "calendar_seed" } }] };
  const observed = { date: "2023-08-11", intervals: [{ place: { source: "osm_overpass" } }] };
  assert.equal(hasObservedIntervals(seeded), false);
  assert.equal(hasObservedIntervals(observed), true);
  assert.equal(hasObservedIntervals({ date: "x", intervals: [] }), false);
  assert.equal(hasObservedIntervals(null), false);
});

test("a real rebuild always replaces, including a smaller-but-nonempty one", () => {
  assert.equal(shouldReplaceDay(day("2023-08-11", 9), day("2023-08-11", 30)), true);
  assert.equal(shouldReplaceDay(day("2023-08-11", 30), day("2023-08-11", 1)), true);
});

test("the guard only applies within one date", () => {
  // Rollover: yesterday's rich file must not block today's fresh empty start.
  assert.equal(shouldReplaceDay(day("2023-08-12", 0), day("2023-08-11", 30)), true);
});

test("with nothing on disk, anything is written", () => {
  assert.equal(shouldReplaceDay(day("2023-08-11", 0), null), true);
  assert.equal(shouldReplaceDay(day("2023-08-11", 0), undefined), true);
});

test("two empties are harmless — the guard does not wedge the file", () => {
  assert.equal(shouldReplaceDay(day("2023-08-11", 0), day("2023-08-11", 0)), true);
});

// ── A carried name must still be the user's answer (2023-11-19) ──
// A prior interval can say user_confirmed without the user's answer behind it (a name
// taken from a nearby earlier answer, a row since trimmed or reverted). Once
// carried it used to be locked for good: nights at one place a few metres from a
// cafe stayed "the cafe" even after resolve-day named them correctly.
const ans = (name, startMin, durMin) => ({ name, start_ms: T0 + startMin * MIN, end_ms: T0 + (startMin + durMin) * MIN });

test("a prior name with no answer of his behind it is not carried; the current resolution stands", () => {
  const night = interval("iv-night", 0, 500, "The rental", "confirmed_stop");
  const prior = interval("iv-night-prior", 0, 480, "Corner Cafe", "user_confirmed");
  const newIntervals = [night];
  // His only answer for the café is a morning visit, not this night.
  preservePriorBeliefs(newIntervals, [prior], [ans("Corner Cafe", 560, 40)]);
  assert.equal(night.place.name, "The rental");
  assert.equal(carryLines(night).length, 0);
  assert.equal(night.evidence_log.filter((e) => e.source === "user_confirmed_released").length, 1);
});

test("a prior name his answer still covers is carried, matching the name across case and accents", () => {
  const stop = interval("iv-stop", 0, 60, "12 Example St", "visit_address");
  const prior = interval("iv-stop-prior", 0, 55, "Corner Café", "user_confirmed");
  preservePriorBeliefs([stop], [prior], [ans("corner cafe", 10, 30)]);
  assert.equal(stop.place.name, "Corner Café");
  assert.equal(carryLines(stop).length, 1);
});

test("without the day's answers (fetch failed) the carry behaves as before", () => {
  const stop = interval("iv-stop", 0, 60, "12 Example St", "visit_address");
  const prior = interval("iv-stop-prior", 0, 55, "Corner Cafe", "user_confirmed");
  preservePriorBeliefs([stop], [prior], null);
  assert.equal(stop.place.name, "Corner Cafe");
});

test("an unbacked prior with no overlapping interval is not re-added as a stop of its own", () => {
  const other = interval("iv-later", 600, 30, "Somewhere", "confirmed_stop");
  const orphan = interval("iv-orphan", 0, 120, "Corner Cafe", "user_confirmed");
  const list = [other];
  preservePriorBeliefs(list, [orphan], []);
  assert.deepEqual(list.map((i) => i.id), ["iv-later"]);
  const backed = [interval("iv-later", 600, 30, "Somewhere", "confirmed_stop")];
  preservePriorBeliefs(backed, [orphan], [ans("Corner Cafe", 0, 120)]);
  assert.deepEqual(backed.map((i) => i.id).sort(), ["iv-later", "iv-orphan"]);
});

test("an answer saved only to the confirmed-stops list counts as his answer", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { _internal: { confirmedStopAnswers } } = require("../lib/live-day.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-day-answers-"));
  const file = path.join(dir, "confirmed-stops.json");
  fs.writeFileSync(file, JSON.stringify([
    { name: "Corner Cafe", stop_window: { start: new Date(T0 + 10 * MIN).toISOString(), end: new Date(T0 + 40 * MIN).toISOString() } },
    { name: "Elsewhere", stop_window: { start: "2023-01-05T10:00:00Z", end: "2023-01-05T11:00:00Z" } },
    { name: "No window" },
  ]));
  const prev = process.env.JORI_CONFIRMED_STOPS_FILE;
  process.env.JORI_CONFIRMED_STOPS_FILE = file;
  try {
    const answers = confirmedStopAnswers({ start: T0, end: T0 + 24 * 60 * MIN });
    assert.deepEqual(answers.map((a) => a.name), ["Corner Cafe"]);
    const stop = interval("iv-stop", 0, 60, "12 Example St", "visit_address");
    preservePriorBeliefs([stop], [interval("iv-stop-prior", 0, 55, "Corner Cafe", "user_confirmed")], answers);
    assert.equal(stop.place.name, "Corner Cafe");
  } finally {
    if (prev === undefined) delete process.env.JORI_CONFIRMED_STOPS_FILE; else process.env.JORI_CONFIRMED_STOPS_FILE = prev;
  }
});

// A span cut out of a stop because the phone sat silent while the steps show the
// user out (resolve-day / lib/day-steps.js) is the one place the user was NOT: a
// prior name for the stop it was cut from never lands on it, even when it holds
// the most of the prior's window and an answer row covers it.
test("a prior name never renames a span the phone never saw", () => {
  const prior = [interval("iv-old", 0, 260, "Home", "user_confirmed")];
  const head = interval("iv-head", 0, 100, "Home", "named_location");
  const away = { ...interval("iv-away", 100, 150, null, "moved_place_unknown"), moved_silence: true };
  const answers = [{ name: "Home", start_ms: T0 - 600 * MIN, end_ms: T0 + 300 * MIN }];
  preservePriorBeliefs([head, away], prior, answers);
  assert.equal(away.place.name, null);
  assert.equal(away.place.source, "moved_place_unknown");
  const answered = { ...interval("iv-cafe", 100, 150, "Corner Cafe", "user_confirmed"), moved_silence: true };
  preservePriorBeliefs([interval("iv-head2", 0, 100, "Home", "named_location"), answered], prior, answers);
  assert.equal(answered.place.name, "Corner Cafe");
});
