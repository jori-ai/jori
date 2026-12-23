// resolve-day-word-companions.test.mjs — the people the user named are on the stop they named.
//
// A message said they had dinner at a place (with a maps link) with two named
// people. day-statements (a model) read it as that restaurant with both people,
// but only Find My proximity ever wrote a companion, so the summary's header
// carried no one.
//
// Run: node --test tests/resolve-day-word-companions.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { applyStatementCompanions, applyNonStopCompanions } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;

const U = (hms) => Date.parse(`2023-10-20T${hms}Z`);
const stop = (id, name, from, to) => ({ id, start_ts_ms: U(from), end_ts_ms: U(to),
  place: { name, source: "confirmed_stop" }, companions: [] });
const TZ = { _meta: { tz: "Europe/Athens" } };

test("the companions he named land on the stop he named, by the model's time", () => {
  const dinner = stop("s-20231020-p3", "Shawarma Example", "17:21:00", "18:36:40");
  const home = stop("s-20231020-6", "The Harbor Flat", "18:36:40", "20:54:00");
  const statements = { ...TZ, places: [
    { venue: "Shawarma Example", said_at: "22:41", when_hint: "earlier", companions: ["Otis", "Paige"],
      evidence: "had dinner here - https://maps.app.goo.gl/EXAMPLEexample0001 with Alex and Kim" },
    { venue: "The Airbnb", said_at: "15:09", when_hint: "05:33", companions: [] },
  ] };
  const applied = applyStatementCompanions([dinner, home], statements, "2023-10-20");
  assert.deepEqual(dinner.companions, ["Otis", "Paige"]);
  assert.deepEqual(home.companions, []);
  assert.equal(applied.length, 1);
});

test("a name said 'now' binds to the stop he was at as he wrote", () => {
  const first = stop("s-a", "August", "08:54:00", "09:54:00");
  const second = stop("s-b", "August", "15:09:00", "16:10:00");
  applyStatementCompanions([first, second], { ...TZ, places: [
    { venue: "August", said_at: "18:13", when_hint: "now", companions: ["Otis"] }] }, "2023-10-20");
  assert.deepEqual(first.companions, []);
  assert.deepEqual(second.companions, ["Otis"]);
});

test("no statements file, no companions", () => {
  const s = stop("s-x", "Shawarma Example", "17:21:00", "18:36:40");
  assert.deepEqual(applyStatementCompanions([s], null, "2023-10-20"), []);
  assert.deepEqual(s.companions, []);
});

test("the people on a walk he described ride onto the walk block, by the model's window", () => {
// A message saying a group had their morning coffee at a café, then took
// a pet for a long walk along the beach left the walk with nobody on it.
  const cafe = stop("s-a1", "Café Corvina", "05:54:00", "06:50:00");
  const walk = { ...stop("s-loop", "Walk along the beach", "06:50:00", "07:31:00"), excursion: { away_m: 651 } };
  const home = stop("s-p1", "The Harbor Flat", "07:31:00", "11:16:00");
  const statements = { ...TZ,
    places: [{ venue: "Corvina", said_at: "10:40", when_hint: "earlier", companions: ["Paige", "Rover"],
               evidence: "We (Paige, Rover and I) had our morning coffee at Corvina" }],
    non_stops: [
      { evidence: "took rover for a long walk along the beach", said_at: "10:40", from: "10:08", to: "10:33", companions: ["Paige", "Rover"] },
      { evidence: "then I drove Quinn back home", said_at: "22:18", from: "19:19", to: "19:49", companions: ["Quinn"] },
      { evidence: "walked around", said_at: "12:00", from: null, to: null, companions: ["Otis"] },
    ] };
  const placed = applyStatementCompanions([cafe, walk, home], statements, "2023-10-20");
  assert.deepEqual(cafe.companions, ["Paige", "Rover"]);
  assert.deepEqual(walk.companions, [], "the places pass never binds a non-stop: the walk block is often built later");
  const applied = applyNonStopCompanions([cafe, walk, home], statements, "2023-10-20");
  assert.deepEqual(walk.companions, ["Paige", "Rover"]);
  assert.deepEqual(home.companions, [], "a stop that is not movement is never bound by a non-stop's window");
  assert.deepEqual(applied.map(a => a.id), ["s-loop"]);
  assert.ok(placed.every(a => !a.non_stop));
});

// A message naming a hotel for a conference, the user's reply to an earlier
// ask. The row they answered reads "Hotel Example", so no name test binds
// "Hotel example"; the stop is their own answer for that window, and the model put
// the statement inside the minute the stop began.
test("what he said he was there for binds to the stop he answered, by the model's time (2023-10-25)", () => {
  const { applyStatementWords } = require(path.join(ROOT, "lib/resolve-day.js"))._internal;
  const D = (hms) => Date.parse(`2023-10-25T${hms}Z`);
  const corvina = { id: "s-1", start_ts_ms: D("05:58:45"), end_ts_ms: D("07:10:57"),
    place: { name: "Café Corvina", source: "user_confirmed" }, confirmed_row: { place_type: "named" } };
  const merrow = { id: "s-2", start_ts_ms: D("07:24:56"), end_ts_ms: D("07:50:22"),
    place: { name: "Hotel Example", source: "user_confirmed" }, confirmed_row: { place_type: "user-confirmed" } };
  const flat = { id: "s-7", start_ts_ms: D("14:07:17"), end_ts_ms: D("17:30:58"),
    place: { name: "The Harbor Flat", source: "confirmed_stop" }, confirmed_row: { place_type: "named" } };
  const statements = { _meta: { tz: "Europe/Athens" }, places: [
    { venue: "Hotel example", activity: "Ports conference", when_hint: "10:24", evidence: "the hotel for the fair" },
    // A plan said at the flat about a place he had not reached: the flat is neither that place nor his answer.
    { venue: "Rowan", activity: "meeting Evan and Ivy", when_hint: "20:26", evidence: "We're going to meet Evan and Ivy at Rowan" },
  ] };
  const applied = applyStatementWords([corvina, merrow, flat], statements, "2023-10-25");
  assert.deepEqual(applied.map(a => a.id), ["s-2"]);
  assert.equal(merrow.his_words[0].activity, "Ports conference");
  assert.equal(corvina.his_words, undefined);
  assert.equal(flat.his_words, undefined);
  assert.deepEqual(applyStatementWords([merrow], null, "2023-10-25"), []);
});
