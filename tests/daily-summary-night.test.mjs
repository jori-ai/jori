// daily-summary-night.test.mjs — the night line and the night paragraph the
// daily summary renders from lib/sleep-night.js (lib/daily-summary-render.js).
// The pure night model is tested in tests/sleep-night.test.mjs. The Watch
// stages below are a synthetic night (the shape of a real export: ~22 rows,
// a settled stretch, a short wake near the end and a final doze).
//
// Run: node --test tests/daily-summary-night.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const SN = require("../lib/sleep-night.js");

const TZ = "Europe/Athens"; // EEST = UTC+3 in October
// The daily summary opens with the night that led into the day.
const R = require("../lib/daily-summary-render.js")._internal;

test("summary night line: previous night's sleep, then wake, then Watch duration", () => {
  const day = { tz: TZ, stops: [],
    sleep: { at: "23:42", source: "night_watch" },
    wake: { at: "06:46", source: "night_watch", asleep_min: 414 } };
  assert.equal(R.nightLine(day, [], (hm) => hm), "Fell asleep 23:42 (Watch) · Woke 06:46 (Watch) · 6h 54m asleep");
});

test("summary night line: phone-only night", () => {
  const day = { tz: TZ, stops: [],
    sleep: { at: "23:14", source: "night_phone_down" }, wake: { at: "06:59", source: "night_phone_up" } };
  assert.equal(R.nightLine(day, [], (hm) => hm), "Phone down 23:14 · Woke 06:59");
});

// A weak sleep reading is a time with no date: on the day's own page it must not read as the day's own evening.
test("summary night line: a weak reading from before the day's midnight says it was the evening before", () => {
  const day = { date: "2023-10-13", tz: TZ, stops: [],
    sleep: { at: "21:20", source: "last_user_message", ts_ms: Date.parse("2023-10-12T21:20:00+03:00") },
    wake: { at: "11:22", source: "first_photo", ts_ms: Date.parse("2023-10-13T11:22:00+03:00") } };
  assert.equal(R.nightLine(day, [], (hm) => hm), "Last seen up 21:20 the evening before (last message) · Up by 11:22 (first photo)");
  const phone = { ...day, sleep: { at: "23:52", source: "phone_usage", ts_ms: Date.parse("2023-10-12T23:52:00+03:00") } };
  assert.equal(R.nightLine(phone, [], (hm) => hm), "Phone last used 23:52 the evening before · Up by 11:22 (first photo)");
});

test("summary night line: a weak reading after the day's midnight, one with no instant, or the Watch keep their wording", () => {
  const wake = { at: "11:22", source: "first_photo", ts_ms: Date.parse("2023-10-13T11:22:00+03:00") };
  const after = { date: "2023-10-13", tz: TZ, stops: [], wake,
    sleep: { at: "00:35", source: "last_user_message", ts_ms: Date.parse("2023-10-13T00:35:00+03:00") } };
  assert.equal(R.nightLine(after, [], (hm) => hm), "Last seen up 00:35 (last message) · Up by 11:22 (first photo)");
  const noInstant = { date: "2023-10-13", tz: TZ, stops: [], wake, sleep: { at: "21:20", source: "last_user_message" } };
  assert.equal(R.nightLine(noInstant, [], (hm) => hm), "Last seen up 21:20 (last message) · Up by 11:22 (first photo)");
  const watch = { date: "2023-10-13", tz: TZ, stops: [], sleep: { at: "23:42", source: "night_watch", ts_ms: Date.parse("2023-10-12T23:42:00+03:00") },
    wake: { at: "06:46", source: "night_watch", asleep_min: 414 } };
  assert.equal(R.nightLine(watch, [], (hm) => hm), "Fell asleep 23:42 (Watch) · Woke 06:46 (Watch) · 6h 54m asleep");
});

test("summary night line: JORI_SLEEP_LINE_DAY=0 keeps the old wording", () => {
  const day = { date: "2023-10-13", tz: TZ, stops: [],
    sleep: { at: "21:20", source: "last_user_message", ts_ms: Date.parse("2023-10-12T21:20:00+03:00") } };
  process.env.JORI_SLEEP_LINE_DAY = "0";
  try { assert.equal(R.nightLine(day, [], (hm) => hm), "Last seen up 21:20 (last message)"); }
  finally { delete process.env.JORI_SLEEP_LINE_DAY; }
});

const NIGHT = [
  ["23:04:09", "23:17:39", 3], ["23:17:39", "23:43:11", 4], ["23:43:11", "23:55:11", 3],
  ["23:55:11", "23:56:11", 2], ["23:56:11", "00:51:44", 3], ["00:51:44", "01:06:14", 5],
  ["01:06:14", "01:10:44", 3], ["01:10:44", "01:12:44", 5], ["01:12:44", "01:17:44", 3],
  ["01:17:44", "01:26:14", 5], ["01:26:14", "01:31:14", 3], ["01:31:14", "01:40:15", 5],
  ["01:40:15", "01:45:15", 3], ["01:45:15", "01:55:15", 5], ["01:55:15", "03:17:49", 3],
  ["03:17:49", "03:27:19", 5], ["03:27:19", "04:16:51", 3], ["04:16:51", "04:17:51", 2],
  ["04:17:51", "04:26:52", 3], ["04:26:52", "04:41:22", 5], ["04:41:22", "04:51:52", 2],
  ["04:51:52", "04:59:23", 3],
].map(([s, e, value]) => ({
  start_date: `${s < "12" ? "2023-10-13" : "2023-10-12"}T${s}Z`,
  end_date: `${e < "12" ? "2023-10-13" : "2023-10-12"}T${e}Z`, value,
}));

test("summary night sentence: an open last stretch with no wake-up before it starts the range at the row", () => {
  const noEnd = [...NIGHT.slice(0, -2), { start_date: NIGHT[NIGHT.length - 3].end_date, end_date: null, value: 3 }];
  const n2 = SN.describeNight(SN.watchNight(noEnd), TZ);
  assert.match(R.nightSentence(n2), /were up some time after 7:41am/);
});

const sampleNight = () => SN.describeNight(SN.watchNight(NIGHT), TZ);

test("summary night sentence: a whole night, in words", () => {
  assert.equal(R.nightSentence(sampleNight()),
    "You fell asleep around 2:04am, surfaced at 7:41am for about 10 minutes, dozed a little longer and were up"
    + " for good at 7:59am: about 5¾ hours of actual sleep. Before that, a settled night, with just two brief stirrings.");
});

test("summary night sentence: open last stretch → a range, 'at least', no wake time", () => {
  const n = { fell_asleep: "02:04", woke: null, woke_range: { from: "07:41", to: "07:51" }, asleep_min: 336,
    wakeups: [{ at: "02:55", min: 1 }, { at: "07:16", min: 1 }, { at: "07:41", min: 10, notable: true, final_doze: true }] };
  const s = R.nightSentence(n);
  assert.match(s, /woke somewhere between 7:41am and a little after 7:51am/);
  assert.match(s, /no end time/);
  assert.match(s, /at least 5½ hours/);
  assert.doesNotMatch(s, /up for good/);
});

test("summary night sentence: wake-ups worth naming, and an unbroken night", () => {
  const base = { fell_asleep: "23:34", woke: "06:59", woke_range: null, asleep_min: 420 };
  assert.equal(R.nightSentence({ ...base, wakeups: [] }),
    "You fell asleep around 11:34pm and woke at 6:59am: about 7 hours of actual sleep. It was an unbroken night.");
  assert.match(R.nightSentence({ ...base, wakeups: [{ at: "03:04", min: 22, notable: true }, { at: "03:54", min: 2 }] }),
    /You were awake for about 20 minutes around 3:04am, plus one brief stirring\.$/);
  assert.match(R.nightSentence({ ...base, wakeups: [{ at: "01:54", min: 12, notable: true }, { at: "04:24", min: 6, notable: true }] }),
    /You were up two times in the night \(1:54am for about 10 minutes, 4:24am for 6 minutes\)\.$/);
  // A zone-crossing day labels every time.
  assert.match(R.nightSentence({ ...base, wakeups: [], tz_abbr: "EEST" }), /11:34pm EEST and woke at 6:59am EEST/);
});

test("narrator's night paragraph: only the night's own times get through", () => {
  const n = sampleNight();
  assert.ok(R.nightTimesOk("You drifted off around 2:04am and were up for good at 7:59am, after a short wake at 7:41am.", n));
  assert.ok(R.nightTimesOk("Asleep around 2am, up at 7:59am.", n));                  // bare hour within 30 min
  assert.ok(!R.nightTimesOk("You fell asleep at 2:04am and stirred at 6:16am.", n)); // the UTC+2 slip
  assert.ok(!R.nightTimesOk("Up around 6am after falling asleep at 2:04am.", n));
  assert.ok(!R.nightTimesOk("A decent night overall.", n));                         // states no time at all
  assert.equal(R.nightText("", n, "CODE"), "CODE");
  assert.equal(R.nightText("Out by 2:04am, up at 7:59am.", n, "CODE"), "Out by 2:04am, up at 7:59am.");
  assert.equal(R.nightText("Out by 2:04am, up at 6:59am.", n, "CODE"), "CODE");
  assert.ok(!R.nightTimesOk("Asleep by 2:04am, up at 19:59.", n));                 // a 24-hour time is never 7:59am
  // A night with only a wake range always ships code's sentence.
  const open = { ...n, woke: null, woke_range: { from: "07:41", to: "07:51" } };
  assert.equal(R.nightText("You fell asleep at 2:04am and woke at 7:51am.", open, "CODE"), "CODE");
});

test("skeleton → assemble: the night paragraph replaces the stat line, prose only when its times check out", () => {
  const { buildSkeleton, assemble, buildMarkdown, buildManifest } = require("../lib/daily-summary-render.js");
  const day = { date: "2023-10-13", tz: TZ, stops: [], travel_legs: [], night: sampleNight(),
    sleep: { at: "02:04", source: "night_watch" }, wake: { at: "07:59", source: "night_watch", asleep_min: 343 } };
  const skel = buildSkeleton(day, {});
  assert.match(skel, /\{\{NIGHT:/);
  assert.doesNotMatch(skel, /\(Watch\)/);
  assert.match(assemble(skel, {}), /You fell asleep around 2:04am, surfaced at 7:41am/);
  assert.match(assemble(skel, { night: "You were out by 2:04am and up for good at 7:59am." }), /You were out by 2:04am and up for good at 7:59am\./);
  assert.match(assemble(skel, { night: "You were out by 2:04am and up at 6:59am." }), /You fell asleep around 2:04am, surfaced/);
  assert.match(buildMarkdown(day, {}), /You fell asleep around 2:04am/);
  const m = buildManifest(day);
  assert.equal(m.night.fell_asleep, "2:04am");
  assert.equal(m.night.wakeups[1].at, "7:16am");
  assert.equal(m.night.asleep, "about 5¾ hours");
  // No Watch night: the one-line night stays.
  const { night, ...noWatch } = day;
  assert.match(buildSkeleton(noWatch, {}), /Fell asleep 2:04am \(Watch\) · Woke 7:59am \(Watch\) · 5h 43m asleep/);
});
