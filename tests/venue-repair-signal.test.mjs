// venue-repair-signal.test.mjs — the venue-ingest signal that feeds the
// same-day skill-repair queue (lib/venue-events/store.mjs `repairSignal`): a
// source that produced real events and now returns none ("went_quiet"), or a
// parser throw ("parse_failed"), is a break; transport errors, thin sources,
// never-produced sources and an empty ticketing feed are not. The queue's
// admission rules are in skill-repair.test.mjs. Synthetic source keys.
//
// Second half (repairBaseline): a source that STAYS empty is offered to the
// queue again on later runs, not only on the first empty run. `mergeSource`
// overwrites `last_count` with 0 on the first empty run, so the size of what the
// source used to return is kept in `last_nonzero_count` and fed to repairSignal
// by bin/venue-ingest. How often a repair is attempted stays the queue's call.
// Run: node --test tests/venue-repair-signal.test.mjs

import "./synthetic-instance.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeSource, repairBaseline, repairSignal } from "../lib/venue-events/store.mjs";

test("venue-ingest signal: first empty run after a real one, or a non-transport throw", () => {
  const cdp = { kind: "cdp", key: "riverside-club" };
  assert.deepEqual(repairSignal(cdp, 139, { events: [], error: null }).error, "went_quiet");
  assert.equal(repairSignal(cdp, 2, { events: [], error: null }), null, "a thin source going empty is not a break");
  assert.equal(repairSignal(cdp, null, { events: [], error: null }), null, "never produced");
  assert.equal(repairSignal(cdp, 139, { events: [{}], error: null }), null);
  assert.equal(repairSignal(cdp, 139, { events: [], error: "runtime_exception" }).error, "parse_failed");
  for (const e of ["HTTP 403", "fetch failed", "request timed out after 25s", "ECONNRESET", "eval_timeout"]) {
    assert.equal(repairSignal(cdp, 139, { events: [], error: e }), null, e);
  }
  assert.equal(repairSignal({ kind: "tm", key: "tm-harbour-arena" }, 80, { events: [], error: null }), null, "TM empty = nothing listed");
});

const src = { kind: "cdp", key: "riverside-club", groups: ["jazz"] };
const events = (n, date = "2024-01-02") => Array.from({ length: n }, (_, i) => ({ key: `e${i}`, date, source: src.key }));

/** One venue-ingest step: baseline from the row BEFORE the merge, then merge. */
function run(store, fetched, ref) {
  const prevCount = repairBaseline(store.sources[src.key], { today: ref });
  mergeSource(store, src, { ...fetched, ref }, `${ref}T09:35:00Z`);
  return repairSignal(src, prevCount, { events: fetched.events, error: fetched.error || null });
}

test("mergeSource stores last_nonzero_count and keeps it through an empty streak", () => {
  const store = { sources: {}, events: {} };
  mergeSource(store, src, { events: events(139), ref: "2023-12-19" }, "2023-12-19T09:35:00Z");
  assert.equal(store.sources[src.key].last_nonzero_count, 139);
  mergeSource(store, src, { events: [], ref: "2023-12-20" }, "2023-12-20T09:35:00Z");
  assert.equal(store.sources[src.key].last_count, 0);
  assert.equal(store.sources[src.key].last_nonzero_count, 139, "survives the first empty run");
  mergeSource(store, src, { events: [], ref: "2023-12-21" }, "2023-12-21T09:35:00Z");
  mergeSource(store, src, { events: [], error: "runtime_exception", ref: "2023-12-22" }, "2023-12-22T09:35:00Z");
  assert.equal(store.sources[src.key].last_nonzero_count, 139, "survives later empty and errored runs");
  mergeSource(store, src, { events: events(7), ref: "2023-12-23" }, "2023-12-23T09:35:00Z");
  assert.equal(store.sources[src.key].last_nonzero_count, 7, "a new non-empty run replaces it");
});

test("mergeSource seeds last_nonzero_count from last_count on a row written before the field existed", () => {
  const legacy = { sources: { [src.key]: { kind: "cdp", last_ok: "2023-12-18T09:35:00Z", last_count: 12, zero_streak: 0, error_streak: 0 } }, events: {} };
  mergeSource(legacy, src, { events: [], ref: "2023-12-19" }, "2023-12-19T09:35:00Z");
  assert.equal(legacy.sources[src.key].last_nonzero_count, 12);

  const erroring = { sources: { [src.key]: { kind: "cdp", last_ok: "2023-12-18T09:35:00Z", last_count: 12, zero_streak: 0, error_streak: 0 } }, events: {} };
  mergeSource(erroring, src, { events: [], error: "HTTP 500", ref: "2023-12-19" }, "2023-12-19T09:35:00Z");
  assert.equal(erroring.sources[src.key].last_nonzero_count, 12, "an errored first run after the upgrade cannot lose it");

  const empty = { sources: { [src.key]: { kind: "cdp", last_count: 0, zero_streak: 2, error_streak: 0 } }, events: {} };
  mergeSource(empty, src, { events: [], ref: "2023-12-19" }, "2023-12-19T09:35:00Z");
  assert.equal(empty.sources[src.key].last_nonzero_count, null, "nothing to seed from");
});

test("repairBaseline: last_count first, then the stored pre-streak count", () => {
  assert.equal(repairBaseline(null), null);
  assert.equal(repairBaseline(undefined), null);
  assert.equal(repairBaseline({ last_count: 139, last_nonzero_count: 80 }), 139);
  assert.equal(repairBaseline({ last_count: 2 }), 2, "the first-run value is passed through as before; repairSignal judges thinness");
  const streak = { last_count: 0, last_nonzero_count: 139, last_nonzero: "2023-12-19T09:35:00Z", zero_streak: 3, zero_since: "2023-12-20", listed_through: "2024-01-02", error_streak: 0 };
  assert.equal(repairBaseline(streak, { today: "2023-12-25" }), 139);
});

test("repairBaseline: a stuck legacy row that produced events and has shows ahead gets the minimum baseline", () => {
  const stuck = { last_count: 0, last_nonzero: "2023-12-19T09:35:00Z", zero_streak: 6, zero_since: "2023-12-20", listed_through: "2024-01-02", error_streak: 0 };
  assert.equal(repairBaseline(stuck, { today: "2023-12-25" }), 5);
  assert.equal(repairSignal(src, repairBaseline(stuck, { today: "2023-12-25" }), { events: [], error: null }).error, "went_quiet");
  const undated = { ...stuck, listed_through: null };
  assert.equal(repairBaseline(undated, { today: "2023-12-25" }), 5, "undated rows are never judged ran-out");
  assert.equal(repairBaseline({ ...stuck, listed_through: "2023-12-22" }, { today: "2023-12-25" }), null, "every show it listed has happened by now");
});

test("repairBaseline: no baseline for a ran-out calendar, a never-produced source, an erroring one or no streak", () => {
  const ranOut = { last_count: 0, last_nonzero: "2023-10-18T09:35:00Z", zero_streak: 4, zero_since: "2023-10-19", listed_through: "2023-10-14", error_streak: 0 };
  assert.equal(repairBaseline(ranOut, { today: "2023-12-25" }), null);
  assert.equal(repairBaseline({ ...ranOut, last_nonzero_count: 40 }, { today: "2023-12-25" }), null, "a stored count does not make a ran-out calendar a break");
  assert.equal(repairBaseline({ last_count: 0, last_nonzero: null, zero_streak: 5, error_streak: 0 }), null, "never produced");
  assert.equal(repairBaseline({ last_count: null, last_nonzero: null, zero_streak: 0, error_streak: 0 }), null);
  const stuck = { last_count: 0, last_nonzero: "2023-12-19T09:35:00Z", zero_streak: 6, zero_since: "2023-12-20", listed_through: "2024-01-02" };
  assert.equal(repairBaseline({ ...stuck, error_streak: 1 }), null, "the previous run errored");
  assert.equal(repairBaseline({ ...stuck, last_nonzero_count: 139, error_streak: 2 }), null);
  assert.equal(repairBaseline({ ...stuck, zero_streak: 0, error_streak: 0 }), null, "not in an empty streak");
});

test("repairBaseline: a thin source stays thin, so it is still not a break", () => {
  const thin = { last_count: 0, last_nonzero_count: 2, last_nonzero: "2023-12-19T09:35:00Z", zero_streak: 4, zero_since: "2023-12-20", listed_through: "2024-01-02", error_streak: 0 };
  assert.equal(repairBaseline(thin, { today: "2023-12-25" }), null);
  assert.equal(repairSignal(src, repairBaseline(thin, { today: "2023-12-25" }), { events: [], error: null }), null);
  const store = { sources: {}, events: {} };
  mergeSource(store, src, { events: events(2), ref: "2023-12-19" }, "2023-12-19T09:35:00Z");
  assert.equal(run(store, { events: [] }, "2023-12-20"), null, "first empty run after a thin one");
  assert.equal(run(store, { events: [] }, "2023-12-21"), null, "and every later one");
});

test("end to end: a source that had 139 events is offered for repair on every empty run", () => {
  const store = { sources: {}, events: {} };
  mergeSource(store, src, { events: events(139), ref: "2023-12-19" }, "2023-12-19T09:35:00Z");
  for (const day of ["2023-12-20", "2023-12-21", "2023-12-22", "2023-12-23"]) {
    const sig = run(store, { events: [] }, day);
    assert.equal(sig?.error, "went_quiet", day);
  }
  assert.equal(store.sources[src.key].zero_streak, 4);
  assert.equal(run(store, { events: events(139) }, "2023-12-24"), null, "back to normal: nothing to repair");
  assert.equal(run(store, { events: [] }, "2023-12-25")?.error, "went_quiet", "and a new break is caught on its first run");
});

test("end to end: a transport error in the middle of a streak is not a repair, and the streak resumes after it", () => {
  const store = { sources: {}, events: {} };
  mergeSource(store, src, { events: events(30), ref: "2023-12-19" }, "2023-12-19T09:35:00Z");
  assert.equal(run(store, { events: [] }, "2023-12-20")?.error, "went_quiet");
  assert.equal(run(store, { events: [], error: "HTTP 503" }, "2023-12-21"), null);
  assert.equal(run(store, { events: [] }, "2023-12-22"), null, "the previous run errored: no baseline for this one");
  assert.equal(run(store, { events: [] }, "2023-12-23")?.error, "went_quiet", "next clean empty run is offered again");
});

test("end to end: a calendar that ran out is not offered again after its first empty run", () => {
  const store = { sources: {}, events: {} };
  mergeSource(store, src, { events: events(8, "2023-12-14"), ref: "2023-12-09" }, "2023-12-09T09:35:00Z");
  assert.equal(run(store, { events: [] }, "2023-12-20")?.error, "went_quiet", "first empty run: unchanged behaviour");
  assert.equal(run(store, { events: [] }, "2023-12-21"), null);
  assert.equal(run(store, { events: [] }, "2023-12-22"), null);
});
