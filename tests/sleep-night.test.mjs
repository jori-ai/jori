// sleep-night: the phone's last lock / first unlock + the Watch's sleep
// session make one night. Pure core only — no Supabase.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const SN = require("../lib/sleep-night.js");

const TZ = "Europe/Athens"; // EEST = UTC+3 in October (until the last Sunday)
const at = (d, hm) => new Date(`${d}T${hm}:00+03:00`).toISOString();
const ev = (d, hm, state) => ({ ts: at(d, hm), state });
const NOW = Date.parse(at("2023-10-13", "15:54"));

const reading = [
  ev("2023-10-12", "20:54", "unlocked"),
  ev("2023-10-12", "21:24", "locked"),
  ev("2023-10-12", "22:34", "unlocked"),  // reading in bed
  ev("2023-10-12", "23:14", "locked"),    // phone down
  ev("2023-10-13", "00:54", "sample_locked"),
  ev("2023-10-13", "06:59", "unlocked"),  // up
  ev("2023-10-13", "07:04", "locked"),
];

test("phone only: last lock before the long locked stretch, first unlock after it", () => {
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: reading, nowMs: NOW });
  assert.equal(n.phone_down_at, at("2023-10-12", "23:14"));
  assert.equal(n.phone_down_exact, true);
  assert.equal(n.phone_up_at, at("2023-10-13", "06:59"));
  assert.equal(n.sleep_source, "phone_down");
  assert.equal(n.wake_source, "phone_up");
  assert.equal(n.in_bed_now, false);
});

test("a brief 02:54 check does not end the night; a 06:04 glance is not merged", () => {
  const evs = [...reading.slice(0, 5),
    ev("2023-10-13", "02:54", "unlocked"), ev("2023-10-13", "02:56", "locked"),
    ...reading.slice(5)];
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: evs, nowMs: NOW });
  assert.equal(n.phone_down_at, at("2023-10-12", "23:14"));
  assert.equal(n.phone_up_at, at("2023-10-13", "06:59"));
  assert.equal(n.night_wakes, 1);
});

test("insomnia: up 03:24–03:49, back down until 07:14 → one night, wake 07:14", () => {
  const evs = [
    ev("2023-10-12", "23:14", "locked"),
    ev("2023-10-13", "03:24", "unlocked"), ev("2023-10-13", "03:49", "locked"),
    ev("2023-10-13", "07:14", "unlocked"),
  ];
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: evs, nowMs: NOW });
  assert.equal(n.phone_down_at, at("2023-10-12", "23:14"));
  assert.equal(n.phone_up_at, at("2023-10-13", "07:14"));
  assert.equal(n.night_wakes, 1);
});

test("reading again after a first lock: phone-down is the LAST lock", () => {
  const evs = [
    ev("2023-10-12", "22:44", "locked"),
    ev("2023-10-12", "22:59", "unlocked"), ev("2023-10-12", "23:34", "locked"),
    ev("2023-10-13", "06:54", "unlocked"),
  ];
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: evs, nowMs: NOW });
  assert.equal(n.phone_down_at, at("2023-10-12", "23:34"));
});

const watch = [
  { start_date: at("2023-10-12", "23:42"), end_date: at("2023-10-13", "01:54"), value: 3 },
  { start_date: at("2023-10-13", "01:54"), end_date: at("2023-10-13", "02:04"), value: 2 },
  { start_date: at("2023-10-13", "02:04"), end_date: at("2023-10-13", "06:46"), value: 5 },
];

test("the Watch wins for both ends once it lands; reading latency is measured", () => {
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: reading, watchSamples: watch, nowMs: NOW });
  assert.equal(n.sleep_at, at("2023-10-12", "23:42"));
  assert.equal(n.wake_at, at("2023-10-13", "06:46"));
  assert.equal(n.sleep_source, "watch");
  assert.equal(n.latency_min, 28);
  assert.equal(n.watch_asleep_min, 414);
});

test("without the Watch, typical latency (≥3 nights) shifts phone-down to an onset estimate", () => {
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: reading, priorLatencies: [20, 30, 25], nowMs: NOW });
  assert.equal(n.sleep_source, "phone_down+typical_latency");
  assert.equal(n.sleep_at, at("2023-10-12", "23:39"));
  const few = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: reading, priorLatencies: [20], nowMs: NOW });
  assert.equal(few.sleep_source, "phone_down");
});

test("live: still locked at 01:54 → in bed now, no wake yet", () => {
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: reading.slice(0, 5),
                               nowMs: Date.parse(at("2023-10-13", "01:54")) });
  assert.equal(n.in_bed_now, true);
  assert.equal(n.phone_down_at, at("2023-10-12", "23:14"));
  assert.equal(n.wake_at, null);
});

test("a lock first seen by a sample is bounded, not exact", () => {
  const evs = [ev("2023-10-12", "22:34", "unlocked"), ev("2023-10-13", "00:09", "sample_locked"), ev("2023-10-13", "06:54", "unlocked")];
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: evs, nowMs: NOW });
  assert.equal(n.phone_down_at, at("2023-10-13", "00:09"));
  assert.equal(n.phone_down_exact, false);
});

test("silence after an unlock is the night: the app never wrote the bedtime lock (as seen in practice)", () => {
  const evs = [
    ev("2023-10-26", "21:14", "locked"),
    ev("2023-10-26", "21:15", "unlocked"),
    ev("2023-10-26", "21:39", "sample_locked"),
    ev("2023-10-26", "21:56", "sample_locked"),
    ev("2023-10-27", "00:00", "sample_unlocked"),  // reading in bed
    ev("2023-10-27", "00:16", "sample_unlocked"),  // last sign of use
    ev("2023-10-27", "07:23", "sample_unlocked"),  // first row of the morning
    ev("2023-10-27", "07:37", "unlocked"),
  ];
  const n = SN.resolveNight({ nightOf: "2023-10-26", tz: TZ, lockEvents: evs, nowMs: Date.parse(at("2023-10-27", "15:54")) });
  assert.equal(n.phone_down_at, at("2023-10-27", "00:16"));
  assert.equal(n.phone_down_exact, false);
  assert.equal(n.phone_up_at, at("2023-10-27", "07:23"));
  assert.equal(n.phone_up_exact, false);
  assert.equal(n.in_bed_now, false);
});

test("a long silence that runs into a lock is one stretch; a short one is not a night", () => {
  const long = SN.lockedIntervals([
    ev("2023-10-12", "22:54", "unlocked"),
    ev("2023-10-13", "03:54", "sample_locked"),
    ev("2023-10-13", "06:54", "unlocked"),
  ], { nowMs: NOW });
  assert.equal(long.length, 1);
  assert.equal(long[0].start_ms, Date.parse(at("2023-10-12", "22:54")));
  assert.equal(long[0].end_ms, Date.parse(at("2023-10-13", "06:54")));
  const short = SN.lockedIntervals([
    ev("2023-10-12", "22:54", "unlocked"),
    ev("2023-10-13", "00:24", "sample_unlocked"),
  ], { nowMs: NOW });
  assert.equal(short.length, 0);
});

test("a long afternoon lock is not a night", () => {
  const evs = [ev("2023-10-12", "18:24", "locked"), ev("2023-10-12", "20:24", "unlocked")];
  const n = SN.resolveNight({ nightOf: "2023-10-12", tz: TZ, lockEvents: evs, nowMs: NOW });
  assert.equal(n.phone_down_at, null);
});

test("currentNightOf flips at 13:54 local", () => {
  assert.equal(SN.currentNightOf(TZ, Date.parse(at("2023-10-13", "07:54"))), "2023-10-12");
  assert.equal(SN.currentNightOf(TZ, Date.parse(at("2023-10-13", "14:54"))), "2023-10-13");
});

// ---------- the night in words ----------
// A synthetic Watch night of 2023-10-12 → 09 in a UTC+3 zone, in the shape
// HealthKit writes one: core/deep/REM segments back to back, two one-minute
// "awake" seams and a final 11-minute wake-up with a short doze after it.
const REAL = [
  ["22:53:09", "23:06:39", 3], ["23:06:39", "23:32:11", 4], ["23:32:11", "23:44:11", 3],
  ["23:44:11", "23:45:11", 2], ["23:45:11", "00:40:44", 3], ["00:40:44", "00:55:14", 5],
  ["00:55:14", "00:59:44", 3], ["00:59:44", "01:01:44", 5], ["01:01:44", "01:06:44", 3],
  ["01:06:44", "01:15:14", 5], ["01:15:14", "01:20:14", 3], ["01:20:14", "01:29:15", 5],
  ["01:29:15", "01:34:15", 3], ["01:34:15", "01:44:15", 5], ["01:44:15", "03:06:49", 3],
  ["03:06:49", "03:16:19", 5], ["03:16:19", "04:05:51", 3], ["04:05:51", "04:06:51", 2],
  ["04:06:51", "04:15:52", 3], ["04:15:52", "04:30:22", 5], ["04:30:22", "04:40:52", 2],
  ["04:40:52", "04:48:23", 3],
].map(([s, e, value]) => ({
  start_date: `${s < "12" ? "2023-10-13" : "2023-10-12"}T${s}Z`,
  end_date: `${e < "12" ? "2023-10-13" : "2023-10-12"}T${e}Z`, value,
}));

test("watchNight: a whole night — onset, wake, hours and every wake-up, as the saved row has them", () => {
  const w = SN.watchNight(REAL);
  const s = SN.watchSession(REAL);
  assert.equal(w.onset_ms, s.onset_ms);
  assert.equal(w.wake_ms, s.wake_ms);
  assert.equal(w.asleep_min, 343);
  assert.equal(w.wake_open, false);
  assert.deepEqual(w.wakeups.map(x => [new Date(x.start_ms).toISOString().slice(11, 16), x.min, !!x.final_doze]),
    [["23:44", 1, false], ["04:05", 1, false], ["04:30", 11, true]]);
});

test("describeNight reads UTC in the night's zone: 04:05Z is 07:05 at UTC+3, not 06:05", () => {
  const n = SN.describeNight(SN.watchNight(REAL), TZ);
  assert.equal(n.fell_asleep, "01:53");
  assert.equal(n.woke, "07:48");
  assert.equal(n.woke_range, null);
  assert.deepEqual(n.wakeups, [
    { at: "02:44", min: 1 }, { at: "07:05", min: 1 }, { at: "07:30", min: 11, notable: true, final_doze: true }]);
  // The same instants read in a UTC−5 zone.
  assert.equal(SN.describeNight(SN.watchNight(REAL), "America/Chicago").fell_asleep, "17:53");
});

test("an open last stretch gives a range and a floor, never a wake time", () => {
  const open = REAL.map((r, i) => (i === REAL.length - 1 ? { ...r, end_date: r.start_date } : r));
  const w = SN.watchNight(open);
  assert.equal(w.wake_open, true);
  assert.equal(w.wake_ms, null);
  const n = SN.describeNight(w, TZ);
  assert.equal(n.woke, null);
  assert.deepEqual(n.woke_range, { from: "07:30", to: "07:40" });
  assert.equal(n.asleep_min, 335); // the open 7½ minutes don't count: a floor
  // A null end is open too; with no wake-up just before it the range starts at the row.
  const noEnd = [...REAL.slice(0, -2), { start_date: REAL[REAL.length - 3].end_date, end_date: null, value: 3 }];
  const n2 = SN.describeNight(SN.watchNight(noEnd), TZ);
  assert.deepEqual(n2.woke_range, { from: "07:30", to: "07:30" });
});

test("the saved row ignores an open row exactly as before", () => {
  const open = REAL.map((r, i) => (i === REAL.length - 1 ? { ...r, end_date: r.start_date } : r));
  assert.equal(new Date(SN.watchSession(open).wake_ms).toISOString(), "2023-10-13T04:30:22.000Z");
});

test("watchSamplesQuery is the window fetchNight reads", () => {
  const q = SN.watchSamplesQuery("2023-10-12", TZ);
  assert.match(q, /hk_type=eq\.HKCategoryTypeIdentifierSleepAnalysis/);
  assert.match(q, /start_date=gte\.2023-10-12T09%3A00%3A00\.000Z/); // 17:54 IDT − 6 h
  assert.match(q, /start_date=lt\.2023-10-13T11%3A00%3A00\.000Z/);  // 13:54 IDT next day
  assert.match(q, /source_name=ilike\.\*watch\*/);
});


// ── asleepNow: the live "is the user asleep right now?" every ping gate asks ──
{
  const LIVE_TZ = "America/New_York";
  const at = (hm, day = "2023-11-25") => `${day}T${hm}:00-05:00`;
  const ms = (hm, day) => Date.parse(at(hm, day));
  const tl = (rows) => rows.map(([hm, state, day]) => ({ ts: at(hm, day), state }));
  const asleepNow = SN.asleepNow;

  test("asleepNow: silence after the last unlock reads as the phone down, then asleep after liveDownMin", () => {
    const ev = tl([["23:34", "unlocked", "2023-11-24"], ["00:07", "unlocked"]]);
    assert.equal(asleepNow({ events: ev, nowMs: ms("00:24"), tz: LIVE_TZ }).asleep, false, "17 min down: not yet");
    const r = asleepNow({ events: ev, nowMs: ms("01:04"), tz: LIVE_TZ });
    assert.equal(r.asleep, true, "57 min of silence since a night-start unlock: asleep");
    assert.equal(r.down_since, new Date(ms("00:07")).toISOString());
  });

  test("asleepNow: an unlock means awake at any hour; a brief 3am glance merges back into the night", () => {
    const ev = tl([["00:07", "unlocked"], ["02:32", "sample_locked"], ["07:06", "unlocked"]]);
    assert.equal(asleepNow({ events: ev, nowMs: ms("07:07"), tz: LIVE_TZ }).asleep, false, "up at 07:06, not held to 08:54");
    const glance = tl([["00:07", "unlocked"], ["02:32", "sample_locked"], ["02:55", "unlocked"], ["02:56", "locked"]]);
    assert.equal(asleepNow({ events: glance, nowMs: ms("03:04"), tz: LIVE_TZ }).asleep, true);
  });

  test("asleepNow: an afternoon with the phone face-down is never a night", () => {
    const ev = tl([["12:59", "unlocked"]]);
    assert.equal(asleepNow({ events: ev, nowMs: ms("15:24"), tz: LIVE_TZ }).asleep, false);
  });

  test("asleepNow: the Watch's wake or a chat message after the phone went down means awake", () => {
    const ev = tl([["00:07", "unlocked"], ["02:32", "sample_locked"]]);
    assert.equal(asleepNow({ events: ev, nowMs: ms("07:44"), tz: LIVE_TZ }).asleep, true);
    assert.equal(asleepNow({ events: ev, nowMs: ms("07:44"), tz: LIVE_TZ, awakeAtMs: [ms("06:59")] }).asleep, false);
  });

  test("asleepNow: the night's last chat message restarts the count instead of cancelling the night", () => {
    const ev = tl([["00:07", "unlocked"]]);
    const msg = [ms("00:35")];
    assert.equal(asleepNow({ events: ev, nowMs: ms("00:54"), tz: LIVE_TZ, awakeAtMs: msg }).asleep, false, "19 min since the message");
    const r = asleepNow({ events: ev, nowMs: ms("01:24"), tz: LIVE_TZ, awakeAtMs: msg });
    assert.equal(r.asleep, true, "45+ min since the last message, still in the night");
    assert.equal(r.down_since, new Date(ms("00:35")).toISOString());
  });

  test("asleepNow: back down after a short wake before 05:54 carries the night on", () => {
    const ev = tl([["00:07", "unlocked"], ["02:32", "sample_locked"], ["05:24", "unlocked"], ["05:26", "locked"], ["05:26", "sample_unlocked"]]);
    assert.equal(asleepNow({ events: ev, nowMs: ms("05:34"), tz: LIVE_TZ }).asleep, true, "a 2-minute glance");
    const longer = tl([["00:07", "unlocked"], ["02:32", "sample_locked"], ["05:04", "unlocked"], ["05:34", "sample_unlocked"]]);
    assert.equal(asleepNow({ events: longer, nowMs: ms("05:54"), tz: LIVE_TZ }).asleep, false, "up 30 min: back down only 20 min");
    assert.equal(asleepNow({ events: longer, nowMs: ms("06:24"), tz: LIVE_TZ }).asleep, true, "down 50 min again");
  });

  test("asleepNow: no rows, or a silence longer than any night, is unknown (never holds)", () => {
    assert.equal(asleepNow({ events: [], nowMs: ms("02:54"), tz: LIVE_TZ }).asleep, null);
    const ev = tl([["21:54", "unlocked", "2023-11-23"]]);
    assert.equal(asleepNow({ events: ev, nowMs: ms("15:54"), tz: LIVE_TZ }).asleep, null);
  });
}
