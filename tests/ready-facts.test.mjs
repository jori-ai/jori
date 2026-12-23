// ready-facts.test.mjs — facts kept ready on disk for a chat turn (lib/ready-facts.mjs)
// and the trip block that reads them (lib/trip-ready.mjs, tripTurn). Made-up people,
// trips and flights; no network.
//
// Run: node --test tests/ready-facts.test.mjs
import "./synthetic-instance.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFact, refreshFact, refreshSoon } from "../lib/ready-facts.mjs";
import { tripFacts, planVersion, flightsNow, PLAN, FLIGHTS } from "../lib/trip-ready.mjs";
import { forAudience } from "../lib/trip-db.mjs";
import { tripTurn, OLD_MS } from "../lib/trip-plan-turn.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ready-facts-"));
const MIN = 60_000;
const inHours = (h) => new Date(Date.now() + h * 3600e3).toISOString();
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

test("a copy is only ever read by the person it was made for", async () => {
  const dir = tmp();
  await refreshFact({ name: "x", person: "one", build: async () => ({ value: 1 }) }, { dir });
  assert.deepEqual(readFact("x", "one", { dir }).data, { value: 1 });
  for (const p of ["two", "", " ", null, undefined, "on", {}, ["one"]]) assert.equal(readFact("x", p, { dir }), null);
  assert.equal(readFact("y", "one", { dir }), null);
  // Even a file put under the wrong name stays shut: the person is checked inside it.
  const [file] = fs.readdirSync(dir);
  await refreshFact({ name: "x", person: "two", build: async () => 2 }, { dir });
  const other = fs.readdirSync(dir).find((f) => f !== file);
  fs.copyFileSync(path.join(dir, file), path.join(dir, other));
  assert.equal(readFact("x", "two", { dir }), null);
  let built = 0;
  assert.equal((await refreshFact({ name: "x", person: "", build: async () => { built++; } }, { dir })).state, "failed");
  assert.equal(built, 0, "nothing is built for nobody");
});

test("the files are private to this user and replaced whole", async () => {
  const dir = path.join(tmp(), "facts");
  await refreshFact({ name: "x", person: "one", build: async () => 1 }, { dir });
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1, "no temp file is left");
  assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  fs.writeFileSync(path.join(dir, files[0]), "{ half");
  assert.equal(readFact("x", "one", { dir }), null, "a broken file is no copy");
});

test("it rebuilds when the check changes or the copy is old, and otherwise only notes that it is current", async () => {
  const dir = tmp();
  let v = "a", builds = 0, t = Date.now() - 60 * MIN;
  const fact = { name: "x", person: "one", check: async () => v, build: async () => ++builds };
  const run = () => refreshFact(fact, { dir, now: () => t });
  assert.equal((await run()).state, "built");
  t += 5 * MIN;
  assert.equal((await run()).state, "current");
  assert.equal(readFact("x", "one", { dir, now: t }).age_ms < 1000, true, "checked now, so current now");
  v = "b"; t += MIN;
  assert.equal((await run()).state, "built");
  t += 11 * MIN;
  assert.equal((await run()).state, "built", "every 10 minutes at the latest");
  assert.equal(readFact("x", "one", { dir }).data, 3);
});

test("a failed check or build keeps the last copy, and its age keeps growing", async () => {
  const dir = tmp();
  const t = Date.now() - 20 * MIN;
  await refreshFact({ name: "x", person: "one", build: async () => "good" }, { dir, now: () => t });
  for (const bad of [{ build: async () => { throw new Error("no network"); } }, { check: async () => { throw new Error("no network"); }, build: async () => "bad" }]) {
    const r = await refreshFact({ name: "x", person: "one", ...bad }, { dir });
    assert.deepEqual([r.state, r.error], ["failed", "no network"]);
  }
  const f = readFact("x", "one", { dir });
  assert.equal(f.data, "good");
  assert.ok(f.age_ms >= 19 * MIN);
});

// Two trips: "both" is shared, "solo" is one's alone.
const raw = (members) => ({
  read_at: "now",
  trips: ["both", "solo"].map((id) => ({ id, name: `${id} trip`, starts: day(-1), ends: day(3), travellers: [] })),
  days: ["both", "solo"].map((id) => ({ id: `${id}-d`, trip_id: id, date: day(0), data: { title: id, city: `${id} city` } })),
  items: ["both", "solo"].map((id) => ({ id: `${id}-i`, trip_id: id, day_id: `${id}-d`, sort: 1, start_time: "10:00", data: { title: `${id} stop` } })),
  reservations: [], places: [], members,
  people: [{ id: "one", emails: ["one@example.com"] }, { id: "two", emails: ["two@example.com"] }],
});
const ALL = [{ trip_id: "both", person_id: "one" }, { trip_id: "both", person_id: "two" }, { trip_id: "solo", person_id: "one" }];

/** A stand-in for the database's REST reads, from the same rows. */
const restOf = (get) => ({
  requestCounted: async () => ({ rows: [{ updated_at: "same" }], count: 2 }),
  requestAll: async (q) => (q.includes("tc_trip_members") ? get().members : get().people),
});

test("each person's copy has only their trips, and someone taken off a trip loses it at the next check", async () => {
  const dir = tmp();
  let db = raw(ALL);
  const facts = (person) => tripFacts(person, {
    version: () => planVersion({ rest: restOf(() => db) }),
    load: async ({ audience }) => forAudience(db, audience),
    flights: async ({ audience }) => ({ ok: true, flights: db.members.filter((m) => m.person_id === audience).map((m) => ({ trip_id: m.trip_id })) }),
  });
  const refresh = async (p) => { const out = []; for (const f of facts(p)) out.push((await refreshFact(f, { dir })).state); return out; };
  const has = (p, word) => [PLAN, FLIGHTS].map((n) => JSON.stringify(readFact(n, p, { dir })?.data ?? null).includes(word));

  await refresh("one"); await refresh("two"); await refresh("nobody");
  assert.deepEqual(has("one", "solo"), [true, true]);
  assert.deepEqual(has("two", "both"), [true, true]);
  for (const p of ["two", "nobody"]) assert.deepEqual(has(p, "solo"), [false, false], p);
  assert.deepEqual(has("nobody", "both"), [false, false]);
  assert.equal((await refresh("two"))[0], "current", "nothing changed: the plan is not rebuilt");

  // No row's updated_at moves when a member is removed; the check must see it anyway.
  db = raw(ALL.filter((m) => m.person_id !== "two"));
  assert.equal((await refresh("two"))[0], "built");
  assert.deepEqual(has("two", "both"), [false, false]);
  assert.deepEqual(has("one", "both"), [true, true]);
});

test("a stale read or a failed flight read is never stored as new", async () => {
  const dir = tmp();
  const [plan, flights] = tripFacts("one", { version: async () => "v", load: async () => ({ stale: "old copy" }), flights: async () => ({ ok: false, error: "down" }) });
  assert.equal((await refreshFact(plan, { dir })).error, "old copy");
  assert.equal((await refreshFact(flights, { dir })).error, "down");
  assert.equal(readFact(PLAN, "one", { dir }), null);
});

test("kept flights lose what has expired: landed flights and old security minutes", () => {
  const wait = (m) => ({ general: 9, precheck: 3, read_at: new Date(Date.now() - m * MIN).toISOString(), source_url: "https://example.com" });
  const out = flightsNow([
    { number: "OLD", dep: inHours(-12), arr: inHours(-7) },
    { number: "AIR", dep: inHours(-3), arr: inHours(2) },
    { number: "NEW", dep: inHours(2), security: wait(5) },
    { number: "LATE", dep: inHours(3), security: wait(25) },
  ]);
  assert.deepEqual(out.map((f) => f.number), ["AIR", "NEW", "LATE"]);
  assert.equal(out[1].security.general, 9);
  assert.deepEqual(out[2].security, { source_url: "https://example.com" });
});

// The chat turn, reading copies.
const flight = { number: "XX 12", dep: inHours(20), dep_tz: "UTC", dep_local: "Thu 06:00", from: "AAA", to: "BBB", from_terminal: "2" };
const copy = (data, age) => ({ data, age_ms: age, current_at: new Date(Date.now() - age).toISOString() });
const turn = (copies, over = {}) => {
  const asked = { refresh: 0, slow: [] };
  return tripTurn({
    text: "hello", tz: "UTC", read: (name, person) => (person === "owner" ? copies[name] || null : null), refresh: () => { asked.refresh++; },
    slow: { loader: async () => { asked.slow.push("plan"); return forAudience(raw(ALL), "one"); }, flightLoader: async () => { asked.slow.push("flights"); return { ok: true, flights: [flight] }; } },
    ...over,
  }).then((r) => ({ ...r, asked }));
};
const PLAN_DATA = forAudience(raw(ALL), "one");

test("with fresh copies the turn has both parts and asks nobody else", async () => {
  const r = await turn({ [PLAN]: copy(PLAN_DATA, MIN), [FLIGHTS]: copy([flight], MIN) });
  assert.ok(r.block.includes("both stop") || r.block.includes("solo stop"));
  assert.ok(r.block.includes("XX 12"));
  assert.ok(!r.block.includes("as of"));
  assert.deepEqual([r.reason, r.asked.refresh, r.asked.slow], ["", 0, []]);
});

test("copies over 15 minutes old are used, say their age, and ask for a refresh", async () => {
  const r = await turn({ [PLAN]: copy(PLAN_DATA, MIN), [FLIGHTS]: copy([flight], OLD_MS + MIN) });
  assert.ok(r.block.includes("XX 12"));
  assert.ok(r.block.includes("The flight details below are as of "));
  assert.ok(r.block.includes("Check trip_flights before giving a gate, delay or terminal"));
  assert.ok(!r.block.includes("trip plan below"));
  assert.deepEqual([r.asked.refresh, r.asked.slow], [1, []]);
  const both = await turn({ [PLAN]: copy(PLAN_DATA, 3 * 864e5), [FLIGHTS]: copy([flight], OLD_MS + MIN) });
  assert.ok(both.block.includes(`The trip plan below is as of ${day(-3)} `), "an older day is named");
});

test("a part with no copy is read the old way, and one part failing never drops the other", async () => {
  const noFlights = await turn({ [PLAN]: copy(PLAN_DATA, MIN) });
  assert.deepEqual([noFlights.asked.slow, noFlights.asked.refresh], [["flights"], 1]);
  const down = { loader: async () => { throw new Error("down"); }, flightLoader: async () => { throw new Error("down"); } };
  const planOnly = await turn({ [PLAN]: copy(PLAN_DATA, MIN) }, { slow: down });
  assert.ok(planOnly.block.includes(" stop"));
  assert.equal(planOnly.reason, "");
  const flightsOnly = await turn({ [FLIGHTS]: copy([flight], MIN) }, { slow: down });
  assert.ok(flightsOnly.block.includes("XX 12"));
  assert.ok(flightsOnly.reason.includes("didn't answer: down"));
});

test("a turn with nothing to say gives the reason", async () => {
  const r = await turn({ [PLAN]: copy({ trips: [], days: [], bookings: [] }, MIN), [FLIGHTS]: copy([], MIN) });
  assert.deepEqual([r.block, r.reason], ["", "no trip near and no trip date named"]);
});

test("a refresh is asked for once in 30 seconds, in a process of its own", () => {
  const runs = [];
  const run = (bin, args, o) => { runs.push([args.at(-1), o.detached]); return { on() {}, unref() {} }; };
  const now = Date.now() + 1e6;
  assert.deepEqual([refreshSoon({ now, run }), refreshSoon({ now: now + 1000, run }), refreshSoon({ now: now + 31_000, run })], [true, false, true]);
  assert.deepEqual(runs, [["refresh", true], ["refresh", true]]);
});
