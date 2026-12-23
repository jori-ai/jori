// resolve-day-shrunk-companions.test.mjs — a stop cut down after it took its
// visit rows' people keeps only the ones whose rows it still overlaps.
//
// The incident: a bakery stop took two people from the home row while it was still
// a long overnight cluster; the wake hold and the spine cut it to a few minutes and
// it kept them, though the user went to get pastries for others and one person's
// phone was elsewhere. A person with him at the stops on both sides (the coffee
// before, the home after) stays.
//
// Run: node --test tests/resolve-day-shrunk-companions.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import { at as fakeAt } from "./fixtures/fake-geo.mjs";
// Synthetic places (tests/fixtures/fake-geo.mjs): `e` metres east and `n` north
// of an obviously fake origin, keeping the distances between the points.
const LL = (e, n, suf = "") => { const p = fakeAt(e, n); return { [`lat${suf}`]: p.lat, [`lon${suf}`]: p.lon }; };
const LLR = (e, n) => { const p = fakeAt(e, n); return { latitude: p.lat, longitude: p.lon }; };
const LLG = (e, n) => { const p = fakeAt(e, n); return { lat: p.lat, lng: p.lon }; };

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { pruneShrunkCompanions, pieceCompanions, mergeDuplicateStops, mergeTouchingSameName, annotateCompanionJoins, settleJoinsOnFindMy, dateCarriedGuestsOnFindMy, loadCompanionReadings } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;
const { stopHeaderHtml } = require(path.join(ROOT, "lib/daily-summary-render.js"))._internal;

const iso = (s) => Date.parse(s);
const FLAT = { ...LL(0.0, 0.0) };
const BAKERY = { ...LL(112.24, 173.04) };
// A short overnight-place row carrying two companions.
const rows = [{ arrived_at: "2023-10-27T09:12:56Z", departed_at: "2023-10-27T09:30:55Z",
                latitude: FLAT.lat, longitude: FLAT.lon, companions: ["Olin", "Paige"] }];
const CLUSTER = { start_ts_ms: iso("2023-10-26T21:05:00Z"), end_ts_ms: iso("2023-10-27T10:20:00Z"), ...FLAT };

function bakery(over = {}) {
  return { id: "s-1", start: "09:00", end: "09:10", start_ts_ms: iso("2023-10-27T06:00:00Z"), end_ts_ms: iso("2023-10-27T06:10:00Z"),
           ...BAKERY, companions: ["Olin", "Paige"], companion_merge_window: { ...CLUSTER }, ...over };
}

test("a stop cut down from the cluster drops the people only the cluster's rows gave it", () => {
  const stops = [bakery()];
  const out = pruneShrunkCompanions(stops, rows, []);
  assert.deepEqual(stops[0].companions, []);
  assert.deepEqual(out, [{ id: "s-1", dropped: ["Olin", "Paige"], window: "09:00–09:10" }]);
  assert.equal("companion_merge_window" in stops[0], false, "the bookkeeping field never reaches the JSON");
});

test("a name his words put on the stop stays", () => {
  const stops = [bakery()];
  pruneShrunkCompanions(stops, rows, [{ id: "s-1", companions: ["Paige"] }]);
  assert.deepEqual(stops[0].companions, ["Paige"]);
});

test("a piece whose own window still overlaps the row keeps its people", () => {
  const flat = { id: "s-2", start: "09:12", end: "13:58", start_ts_ms: iso("2023-10-27T06:12:00Z"),
                 end_ts_ms: iso("2023-10-27T10:58:00Z"), ...FLAT, companions: ["Olin", "Paige"],
                 companion_merge_window: { ...CLUSTER } };
  pruneShrunkCompanions([flat], rows, []);
  assert.deepEqual(flat.companions, ["Olin", "Paige"]);
});

test("a stop that did not shrink, a name no row gave, and the kill switch are left alone", () => {
  const whole = bakery({ start_ts_ms: CLUSTER.start_ts_ms, end_ts_ms: CLUSTER.end_ts_ms });
  pruneShrunkCompanions([whole], rows, []);
  assert.deepEqual(whole.companions, ["Olin", "Paige"]);

  const tagged = bakery({ companions: ["Olin", "Rover"] });
  pruneShrunkCompanions([tagged], rows, []);
  assert.deepEqual(tagged.companions, ["Rover"], "Rover came from no visit row: kept");

  process.env.JORI_PIECE_COMPANIONS = "0";
  try {
    const off = bakery();
    pruneShrunkCompanions([off], rows, []);
    assert.deepEqual(off.companions, ["Olin", "Paige"]);
  } finally {
    delete process.env.JORI_PIECE_COMPANIONS;
  }
});

test("a person with him at the stops on both sides stays; one on a single side goes", () => {
  const cafe = { id: "s-a1", start: "08:07", end: "08:59", start_ts_ms: iso("2023-10-27T05:07:00Z"),
                 end_ts_ms: iso("2023-10-27T05:59:00Z"), ...LL(-44.13, 29.7), companions: ["Paige", "Rover"] };
  const flat = { id: "s-p2", start: "09:12", end: "13:58", start_ts_ms: iso("2023-10-27T06:12:00Z"),
                 end_ts_ms: iso("2023-10-27T10:58:00Z"), ...FLAT, companions: ["Olin", "Paige"] };
  const stops = [cafe, bakery(), flat];
  const out = pruneShrunkCompanions(stops, rows, []);
  assert.deepEqual(stops[1].companions, ["Paige"]);
  assert.deepEqual(out, [{ id: "s-1", dropped: ["Olin"], window: "09:00\u201309:10" }]);
  assert.deepEqual(cafe.companions, ["Paige", "Rover"], "neighbours are never touched");
});

test("both sides must be close: a long gap on either side is no bracket", () => {
  const before = { id: "s-0", start: "06:00", end: "06:30", start_ts_ms: iso("2023-10-27T03:00:00Z"),
                   end_ts_ms: iso("2023-10-27T03:30:00Z"), ...FLAT, companions: ["Paige"] };
  const after = { id: "s-2", start: "09:12", end: "13:58", start_ts_ms: iso("2023-10-27T06:12:00Z"),
                  end_ts_ms: iso("2023-10-27T10:58:00Z"), ...FLAT, companions: ["Olin", "Paige"] };
  const stops = [before, bakery(), after];
  pruneShrunkCompanions(stops, rows, []);
  assert.deepEqual(stops[1].companions, []);
});

// A row the piece only grazes is not the piece's. A long stay at the flat was cut
// on its rests; the café piece's own row ran a few seconds past the café's end into
// the flat piece after it, and the two friends from breakfast rode on the whole
// afternoon at the flat.
test("a row that runs a few seconds into the next piece gives that piece nobody", () => {
  const CAFE = { ...LL(90.0, 120.0) };
  const blend = { start_ts_ms: iso("2023-10-26T22:49:00Z"), end_ts_ms: iso("2023-10-27T17:12:00Z"), ...FLAT,
                  companions: ["Paige", "Olin", "Otis"] };
  const graze = [
    // breakfast photo row, wholly inside the café piece
    { arrived_at: "2023-10-27T09:23:48Z", departed_at: "2023-10-27T09:28:48Z",
      ...LLR(90.0, 120.0), companions: ["Paige", "Olin", "Otis"] },
    // the café row that ends five seconds into the flat piece
    { arrived_at: "2023-10-27T11:00:25Z", departed_at: "2023-10-27T11:42:55Z",
      ...LLR(90.0, 120.0), companions: ["Paige", "Olin", "Otis"] },
    // the flat's own afternoon row
    { arrived_at: "2023-10-27T12:00:00Z", departed_at: "2023-10-27T16:00:00Z",
      ...LLR(0.0, 0.0), companions: ["Paige"] },
  ];
  const cafe = { start_ts_ms: iso("2023-10-27T08:57:40Z"), end_ts_ms: iso("2023-10-27T11:40:40Z"), ...CAFE };
  const flat = { start_ts_ms: iso("2023-10-27T11:42:50Z"), end_ts_ms: iso("2023-10-27T17:12:00Z"), ...FLAT };
  assert.deepEqual(pieceCompanions(blend, cafe, graze), ["Paige", "Olin", "Otis"]);
  assert.deepEqual(pieceCompanions(blend, flat, graze), ["Paige"]);
});

test("a short row wholly inside a piece, or one it holds minutes of, still counts", () => {
  const blend = { start_ts_ms: iso("2023-10-26T22:49:00Z"), end_ts_ms: iso("2023-10-27T17:12:00Z"), ...FLAT,
                  companions: ["Paige", "Olin"] };
  const piece = { start_ts_ms: iso("2023-10-27T12:00:00Z"), end_ts_ms: iso("2023-10-27T13:00:00Z"), ...FLAT };
  const short = [{ arrived_at: "2023-10-27T12:10:00Z", departed_at: "2023-10-27T12:22:00Z",
                   ...LLR(0.0, 0.0), companions: ["Olin"] }];
  assert.deepEqual(pieceCompanions(blend, piece, short), ["Paige", "Olin"], "Paige came from no row: kept");
  const minutes = [{ arrived_at: "2023-10-27T11:00:00Z", departed_at: "2023-10-27T12:14:00Z",
                     ...LLR(0.0, 0.0), companions: ["Olin"] }];
  assert.deepEqual(pieceCompanions(blend, piece, minutes), ["Paige", "Olin"]);
  const sliver = [{ arrived_at: "2023-10-27T11:00:00Z", departed_at: "2023-10-27T12:00:30Z",
                    ...LLR(0.0, 0.0), companions: ["Olin"] }];
  assert.deepEqual(pieceCompanions(blend, piece, sliver), ["Paige"]);
});

// ---------------------------------------------------------------------------
// A stop that absorbs a neighbour takes the window the neighbour's people came from. A
// long stay took a photo-made row's guest through a merge, but its window still
// ended where that row began, so the guest looked like a name no row had given and rode on
// every piece cut from the stop afterwards, a later one included.
// ---------------------------------------------------------------------------
const HOMEWIN = { ...FLAT };
const afternoonStop = () => ({ id: "s-1", start: "09:00", end: "17:57", place: { name: "Home" },
  start_ts_ms: iso("2023-10-28T13:00:00Z"), end_ts_ms: iso("2023-10-28T21:57:54.688Z"), ...HOMEWIN,
  companions: ["Paige"], companion_merge_window: { start_ts_ms: iso("2023-10-28T13:00:00Z"), end_ts_ms: iso("2023-10-28T21:57:54.688Z"), ...HOMEWIN } });
const guestStop = () => ({ id: "s-2", start: "17:57", end: "18:30", place: { name: "Home" },
  start_ts_ms: iso("2023-10-28T21:57:54.688Z"), end_ts_ms: iso("2023-10-28T22:30:00Z"), ...HOMEWIN,
  companions: ["Olin", "Paige"], companion_merge_window: { start_ts_ms: iso("2023-10-28T21:57:54.688Z"), end_ts_ms: iso("2023-10-28T22:02:54.688Z"), ...HOMEWIN } });
const guestRows = () => [
  { arrived_at: "2023-10-28T13:00:00Z", departed_at: "2023-10-28T21:00:00Z", ...LLR(0, 0), companions: ["Paige"] },
  { arrived_at: "2023-10-28T21:57:54.688Z", departed_at: "2023-10-28T22:02:54.688Z", ...LLR(0, 0), companions: ["Olin", "Paige"] },
];
// What the day makes of the merged stop: the afternoon to the walk, then the evening piece cut from it.
const eveningPieces = (merged) => {
  const afternoon = { ...merged, id: "s-1", end_ts_ms: iso("2023-10-29T00:27:26Z") };
  const evening = { ...merged, id: "s-1-back", start: "19:43", end: "23:10",
    start_ts_ms: iso("2023-10-29T00:43:55Z"), end_ts_ms: iso("2023-10-29T04:10:13Z"),
    companions: [...merged.companions] };
  return [afternoon, evening];
};

test("a merge takes the neighbour's window, so a guest from the neighbour's row is pruned from the evening piece", () => {
  const merged = mergeDuplicateStops([afternoonStop(), guestStop()], null);
  assert.equal(merged.length, 1, "the two touching stops at one place are one stay");
  assert.deepEqual(merged[0].companions, ["Paige", "Olin"]);
  assert.equal(merged[0].companion_merge_window.start_ts_ms, iso("2023-10-28T13:00:00Z"));
  assert.equal(merged[0].companion_merge_window.end_ts_ms, iso("2023-10-28T22:02:54.688Z"), "grows to the neighbour's window");
  const [afternoon, evening] = eveningPieces(merged[0]);
  const out = pruneShrunkCompanions([afternoon, evening], guestRows(), []);
  assert.deepEqual(afternoon.companions, ["Paige", "Olin"], "the afternoon still overlaps the guest's row");
  assert.deepEqual(evening.companions, [], "no row names anyone in the evening piece");
  assert.deepEqual(out, [{ id: "s-1-back", dropped: ["Paige", "Olin"], window: "19:43\u201323:10" }]);
});

test("the switch restores the old window: the guest rides on into the evening piece", () => {
  process.env.JORI_COMPANION_WINDOW_UNION = "0";
  try {
    const merged = mergeDuplicateStops([afternoonStop(), guestStop()], null);
    assert.equal(merged[0].companion_merge_window.end_ts_ms, iso("2023-10-28T21:57:54.688Z"));
    const [afternoon, evening] = eveningPieces(merged[0]);
    pruneShrunkCompanions([afternoon, evening], guestRows(), []);
    assert.deepEqual(evening.companions, ["Olin"], "the old window ends where the guest's row begins, so it never sees the row");
  } finally {
    delete process.env.JORI_COMPANION_WINDOW_UNION;
  }
});

test("touching stays of one name take the window too, and a neighbour with no window or no people changes nothing", () => {
  const a = afternoonStop();
  const b = { ...guestStop(), start_ts_ms: iso("2023-10-28T21:57:54.688Z"), place: { name: "Home", source: "confirmed_stop" } };
  const { stops } = mergeTouchingSameName([a, b]);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].companion_merge_window.end_ts_ms, iso("2023-10-28T22:02:54.688Z"));

  const c = afternoonStop();
  const bare = { ...guestStop() };
  delete bare.companion_merge_window;
  const m1 = mergeDuplicateStops([c, bare], null)[0];
  assert.equal(m1.companion_merge_window.end_ts_ms, iso("2023-10-28T21:57:54.688Z"), "a neighbour with no window adds none");

  const d = afternoonStop();
  const alone = { ...guestStop(), companions: [] };
  const m2 = mergeDuplicateStops([d, alone], null)[0];
  assert.equal(m2.companion_merge_window.end_ts_ms, iso("2023-10-28T21:57:54.688Z"), "a neighbour with nobody adds none");

  const none = { ...afternoonStop(), companions: [] };
  delete none.companion_merge_window;
  const m3 = mergeDuplicateStops([none, guestStop()], null)[0];
  assert.deepEqual(m3.companion_merge_window, { start_ts_ms: iso("2023-10-28T21:57:54.688Z"), end_ts_ms: iso("2023-10-28T22:02:54.688Z"), ...HOMEWIN },
    "a stop that had no window takes the neighbour's");
});

// ---------------------------------------------------------------------------
// A guest who arrives partway through a long stay is noted with when. A stop's
// people are the union of every visit row it holds, so a stay from midnight to
// evening listed a visitor whose first row began in the afternoon from its first
// minute (annotateCompanionJoins; the header prints it "(from 1:14pm)").
// ---------------------------------------------------------------------------
const STAY = (over = {}) => ({ id: "s-9", start: "00:00", end: "18:10", tz: "UTC",
  start_ts_ms: iso("2023-10-28T00:00:00Z"), end_ts_ms: iso("2023-10-28T18:10:00Z"), ...FLAT,
  companions: ["Paige", "Olin"], ...over });
const stayRows = () => [
  { arrived_at: "2023-10-27T18:00:00Z", departed_at: "2023-10-28T18:05:00Z", ...LLR(0, 0), companions: ["Paige"] },
  { arrived_at: "2023-10-28T13:14:00Z", departed_at: "2023-10-28T13:19:00Z", ...LLR(0, 0), companions: ["Olin", "Paige"] },
  { arrived_at: "2023-10-28T14:44:00Z", departed_at: "2023-10-28T15:10:00Z", ...LLR(0, 0), companions: ["Paige", "Olin"] },
];

test("a guest whose rows begin hours into a long stay is noted with the time their first row began", () => {
  const stop = STAY();
  const out = annotateCompanionJoins([stop], stayRows());
  assert.deepEqual(stop.companion_joins, { Olin: "13:14" });   // Paige is on the row the stay began with
  assert.deepEqual(stop.companions, ["Paige", "Olin"], "nobody leaves the stop");
  assert.deepEqual(out, [{ id: "s-9", window: "00:00\u201318:10", joins: { Olin: "13:14" } }]);
});

test("no note for a short stay, a late row under two hours in, a name the user's words or the fixes placed, or one no row names", () => {
  const short = STAY({ start: "12:00", end: "15:00", start_ts_ms: iso("2023-10-28T12:00:00Z"), end_ts_ms: iso("2023-10-28T15:00:00Z") });
  annotateCompanionJoins([short], stayRows());
  assert.equal("companion_joins" in short, false, "a stay under four hours cannot hide a late arrival");
  const early = STAY();
  annotateCompanionJoins([early], [{ arrived_at: "2023-10-28T01:30:00Z", departed_at: "2023-10-28T02:00:00Z", ...LLR(0, 0), companions: ["Olin"] }]);
  assert.equal("companion_joins" in early, false, "first seen 90 minutes into the stay is not a late arrival");
  const told = STAY();
  annotateCompanionJoins([told], stayRows(), [{ id: "s-9", companions: ["Olin"] }]);
  assert.equal("companion_joins" in told, false, "the user's words put the guest there");
  const fixed = STAY();
  annotateCompanionJoins([fixed], stayRows(), [], [{ id: "s-9", name: "Home", added: ["Olin"], fixes: 9 }]);
  assert.equal("companion_joins" in fixed, false, "the fixes put the guest there");
  const stranger = STAY({ companions: ["Paige", "Quinn"] });
  annotateCompanionJoins([stranger], stayRows());
  assert.equal("companion_joins" in stranger, false, "a name no row gives is not this pass's to date");
  const off = STAY();
  process.env.JORI_COMPANION_JOINS = "0";
  try { annotateCompanionJoins([off], stayRows()); } finally { delete process.env.JORI_COMPANION_JOINS; }
  assert.equal("companion_joins" in off, false);
});

// A person on the stop that ended just before this one began came along: a late first row (a ship
// at sea logs no row for hours) says when the phone first logged them, not when they arrived.
const CARRY_ROWS = () => [{ arrived_at: "2023-10-28T13:14:00Z", departed_at: "2023-10-28T13:19:00Z", ...LLR(0, 0), companions: ["Olin"] }];
const BEFORE = (over = {}) => ({ id: "s-8", start: "09:00", end: "12:40", tz: "UTC",
  start_ts_ms: iso("2023-10-28T09:00:00Z"), end_ts_ms: iso("2023-10-28T12:40:00Z"), ...FLAT, companions: ["Olin"], ...over });
const LATER = (over = {}) => ({ id: "s-9", start: "12:45", end: "20:00", tz: "UTC",
  start_ts_ms: iso("2023-10-28T12:45:00Z"), end_ts_ms: iso("2023-10-28T20:00:00Z"), ...FLAT, companions: ["Olin"], ...over });

test("a person on the stop that ended minutes before this one began has no 'from' time", () => {
  const stop = LATER({ start: "09:00", start_ts_ms: iso("2023-10-28T09:00:00Z") });
  const before = BEFORE({ id: "s-7", start: "05:00", end: "08:55", start_ts_ms: iso("2023-10-28T05:00:00Z"), end_ts_ms: iso("2023-10-28T08:55:00Z") });
  annotateCompanionJoins([before, stop], CARRY_ROWS());
  assert.equal("companion_joins" in stop, false, "they came along from the stop before");
  const alone = LATER({ start: "09:00", start_ts_ms: iso("2023-10-28T09:00:00Z") });
  annotateCompanionJoins([alone], CARRY_ROWS());
  assert.deepEqual(alone.companion_joins, { Olin: "13:14" }, "with no stop before, the first row still dates them");
});

test("a stop before that ended long before, or without that person, does not carry them", () => {
  const late = LATER({ start: "09:00", start_ts_ms: iso("2023-10-28T09:00:00Z") });
  annotateCompanionJoins([BEFORE({ start: "04:00", end: "08:20", start_ts_ms: iso("2023-10-28T04:00:00Z"), end_ts_ms: iso("2023-10-28T08:20:00Z") }), late], CARRY_ROWS());
  assert.deepEqual(late.companion_joins, { Olin: "13:14" }, "a 40-minute gap is not coming along");
  const other = LATER({ start: "09:00", start_ts_ms: iso("2023-10-28T09:00:00Z") });
  annotateCompanionJoins([BEFORE({ companions: ["Paige"], start: "05:00", end: "08:55", start_ts_ms: iso("2023-10-28T05:00:00Z"), end_ts_ms: iso("2023-10-28T08:55:00Z") }), other], CARRY_ROWS());
  assert.deepEqual(other.companion_joins, { Olin: "13:14" }, "someone else on the stop before says nothing about this person");
  const off = LATER({ start: "09:00", start_ts_ms: iso("2023-10-28T09:00:00Z") });
  process.env.JORI_JOIN_CARRY = "0";
  try { annotateCompanionJoins([BEFORE({ start: "05:00", end: "08:55", start_ts_ms: iso("2023-10-28T05:00:00Z"), end_ts_ms: iso("2023-10-28T08:55:00Z") }), off], CARRY_ROWS()); } finally { delete process.env.JORI_JOIN_CARRY; }
  assert.deepEqual(off.companion_joins, { Olin: "13:14" }, "the switch restores the first-row time");
});

test("the header reads the guest's time, and only when it is after the stop's own start", () => {
  const day = { date: "2023-10-28", tz: "UTC", stops: [] };
  const stop = { id: "s-9", start: "00:00", end: "18:10", place: { name: "Home" }, companions: ["Paige", "Olin"],
                 companion_joins: { Olin: "13:14" } };
  const text = (s) => stopHeaderHtml(s, day).replace(/<[^>]+>/g, "");
  assert.match(text(stop), /with Paige \+ Olin \(from 1:14pm\)/);
  assert.doesNotMatch(text({ ...stop, start: "13:14" }), /from/, "a stop that begins when the guest arrived needs no note");
  assert.doesNotMatch(text({ ...stop, companion_joins: undefined }), /from/);
});

// ---------------------------------------------------------------------------
// Find My dates a guest better than a visit row does. A long stay's own row cannot
// carry anyone who stepped out for a while, so the first row naming the household's
// people was a short one hours in and the header said they arrived then; the 10-minute
// readings had them with the user from the first one of the day (settleJoinsOnFindMy).
// ---------------------------------------------------------------------------
const rd = (person, hm, verdict = "together") => ({ person, t: iso(`2023-10-28T${hm}:00Z`), verdict });
const joined = () => { const stop = STAY(); const noted = annotateCompanionJoins([stop], stayRows()); return { stop, noted }; };

test("a guest Find My had with the user from the stop's first hours has no 'from' time", () => {
  const { stop, noted } = joined();
  assert.deepEqual(stop.companion_joins, { Olin: "13:14" });
  const changed = settleJoinsOnFindMy([stop], [rd("Olin", "00:20"), rd("Olin", "00:43"), rd("Olin", "09:00", "apart"), rd("Olin", "13:05")]);
  assert.equal("companion_joins" in stop, false, "they were there from the start");
  assert.deepEqual(changed, [{ id: "s-9", name: "Olin", was: "13:14", now: null, findmy_at: "00:20" }]);
  assert.deepEqual(noted[0].joins, {}, "the noted entry shares the joins object, so the day-level list can drop it");
});

test("a tracked guest who arrives mid-stay is dated by their first run of readings when it is earlier than the row", () => {
  const { stop } = joined();
  const changed = settleJoinsOnFindMy([stop], [rd("Olin", "01:00", "apart"), rd("Olin", "12:00", "apart"), rd("Olin", "12:50"), rd("Olin", "13:00")]);
  assert.deepEqual(stop.companion_joins, { Olin: "12:50" });
  assert.deepEqual(changed, [{ id: "s-9", name: "Olin", was: "13:14", now: "12:50", findmy_at: "12:50" }]);
});

test("Find My never adds a join, never moves one later, and a lone reading is not evidence", () => {
  const later = joined().stop;
  assert.deepEqual(settleJoinsOnFindMy([later], [rd("Olin", "13:20"), rd("Olin", "13:30")]), []);
  assert.deepEqual(later.companion_joins, { Olin: "13:14" }, "the row's earlier time stands");
  const lone = joined().stop;
  assert.deepEqual(settleJoinsOnFindMy([lone], [rd("Olin", "00:20"), rd("Olin", "09:00")]), []);
  assert.deepEqual(lone.companion_joins, { Olin: "13:14" }, "one reading with nothing near it settles nothing");
  const none = STAY();
  assert.deepEqual(settleJoinsOnFindMy([none], [rd("Olin", "00:20"), rd("Olin", "00:43")]), []);
  assert.equal("companion_joins" in none, false, "a stop with no join gains none");
});

test("a guest Find My does not follow keeps the row's time; so do readings of someone else", () => {
  const { stop } = joined();
  assert.deepEqual(settleJoinsOnFindMy([stop], [rd("Paige", "00:20"), rd("Paige", "00:43")]), []);
  assert.deepEqual(settleJoinsOnFindMy([stop], []), []);
  assert.deepEqual(stop.companion_joins, { Olin: "13:14" });
});

test("the switch turns the Find My pass off", () => {
  const { stop } = joined();
  process.env.JORI_JOINS_FINDMY = "0";
  try { assert.deepEqual(settleJoinsOnFindMy([stop], [rd("Olin", "00:20"), rd("Olin", "00:43")]), []); } finally { delete process.env.JORI_JOINS_FINDMY; }
  assert.deepEqual(stop.companion_joins, { Olin: "13:14" });
});

test("the readings come from the day files, and a missing or broken file changes nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readings-"));
  try {
    const { stop } = joined();
    assert.deepEqual(loadCompanionReadings([stop], dir), [], "no files, no readings");
    fs.writeFileSync(path.join(dir, "readings-2023-10-28.json"), JSON.stringify([
      { person: "Olin", t: "2023-10-28T00:20:00+00:00", verdict: "together" },
      { person: "Olin", t: "2023-10-29T00:20:00+00:00", verdict: "together" },
      { person: "Paige", t: "not a time", verdict: "together" },
    ]));
    fs.writeFileSync(path.join(dir, "readings-2023-10-27.json"), "{ not json");
    assert.deepEqual(loadCompanionReadings([stop], dir), [{ person: "Olin", t: iso("2023-10-28T00:20:00Z"), verdict: "together" }]);
    assert.deepEqual(loadCompanionReadings([STAY()], dir), [], "no stop with a join, no files read");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// A guest who came along from the stop before and then stepped out for hours. The carry
// rule gives a person on the stop just before no "from" time; but one Find My shows apart
// soon after arriving and back hours later was "with" the whole stay in the header
// (dateCarriedGuestsOnFindMy).
// ---------------------------------------------------------------------------
const carried = () => {
  const before = BEFORE();                      // s-8, an earlier stop, one companion
  const stop = LATER();                         // s-9, a later stop, one companion
  annotateCompanionJoins([before, stop], CARRY_ROWS());
  assert.equal("companion_joins" in stop, false, "the carry rule left no time");
  return stop;
};
const away = (...rest) => [rd("Olin", "12:30"), rd("Olin", "12:55", "apart"), rd("Olin", "14:00", "apart"), rd("Olin", "15:00", "apart"), ...rest];

test("a carried guest Find My shows out soon after arriving and back hours later is dated by their return", () => {
  const stop = carried();
  const added = dateCarriedGuestsOnFindMy([stop], away(rd("Olin", "16:00"), rd("Olin", "16:10")));
  assert.deepEqual(stop.companion_joins, { Olin: "16:00" });
  assert.deepEqual(added, [{ id: "s-9", name: "Olin", was: null, now: "16:00", findmy_at: "16:00", carried: true }]);
});

test("a carried guest who stayed, was back within two hours, left late, or has one lone reading back keeps the carry", () => {
  const stayed = carried();
  assert.deepEqual(dateCarriedGuestsOnFindMy([stayed], [rd("Olin", "12:50"), rd("Olin", "13:10"), rd("Olin", "15:00"), rd("Olin", "16:00")]), []);
  assert.equal("companion_joins" in stayed, false, "together throughout is coming along");
  const soon = carried();
  assert.deepEqual(dateCarriedGuestsOnFindMy([soon], [rd("Olin", "12:55", "apart"), rd("Olin", "13:20"), rd("Olin", "13:30")]), []);
  assert.equal("companion_joins" in soon, false, "back inside two hours of the stay's start");
  const late = carried();
  assert.deepEqual(dateCarriedGuestsOnFindMy([late], [rd("Olin", "12:50"), rd("Olin", "13:10"), rd("Olin", "14:00", "apart"), rd("Olin", "17:00"), rd("Olin", "17:10")]), []);
  assert.equal("companion_joins" in late, false, "stepping out later in the stay is not what this pass dates");
  const lone = carried();
  assert.deepEqual(dateCarriedGuestsOnFindMy([lone], away(rd("Olin", "16:00"))), []);
  assert.equal("companion_joins" in lone, false, "one reading with nothing near it is not evidence");
});

test("a guest Find My does not follow, readings of someone else, and a name the user's words placed change nothing", () => {
  const none = carried();
  assert.deepEqual(dateCarriedGuestsOnFindMy([none], []), []);
  assert.deepEqual(dateCarriedGuestsOnFindMy([none], [{ person: "Paige", t: iso("2023-10-28T12:55:00Z"), verdict: "apart" }, { person: "Paige", t: iso("2023-10-28T16:00:00Z"), verdict: "together" }, { person: "Paige", t: iso("2023-10-28T16:10:00Z"), verdict: "together" }]), []);
  assert.equal("companion_joins" in none, false);
  const before = BEFORE();
  const told = LATER();
  annotateCompanionJoins([before, told], CARRY_ROWS(), [{ id: "s-9", companions: ["Olin"] }]);
  assert.deepEqual(dateCarriedGuestsOnFindMy([told], away(rd("Olin", "16:00"), rd("Olin", "16:10"))), []);
  assert.equal("companion_joins" in told, false, "the user's words put them there");
});

test("the switches turn the carried-guest pass off, and a stop with no carried guest is never touched", () => {
  const off = carried();
  process.env.JORI_CARRY_FINDMY = "0";
  try { assert.deepEqual(dateCarriedGuestsOnFindMy([off], away(rd("Olin", "16:00"), rd("Olin", "16:10"))), []); } finally { delete process.env.JORI_CARRY_FINDMY; }
  assert.equal("companion_joins" in off, false);
  const fresh = LATER();
  assert.deepEqual(dateCarriedGuestsOnFindMy([fresh], away(rd("Olin", "16:00"), rd("Olin", "16:10"))), [], "never run through the carry rule");
});

test("the readings are loaded for a stop with a carried guest, though it has no join yet", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readings-"));
  try {
    const stop = carried();
    fs.writeFileSync(path.join(dir, "readings-2023-10-28.json"), JSON.stringify([
      { person: "Olin", t: "2023-10-28T12:55:00+00:00", verdict: "apart" },
      { person: "Olin", t: "2023-10-28T16:00:00+00:00", verdict: "together" },
      { person: "Olin", t: "2023-10-28T16:10:00+00:00", verdict: "together" },
    ]));
    const readings = loadCompanionReadings([stop], dir);
    assert.equal(readings.length, 3);
    assert.deepEqual(dateCarriedGuestsOnFindMy([stop], readings).map((a) => a.now), ["16:00"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
