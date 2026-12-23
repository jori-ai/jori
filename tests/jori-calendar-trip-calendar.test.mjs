// A booking for a trip that keeps its own calendar is filed on that calendar,
// whatever calendar the caller named, and the duplicate check reads it too
// (bin/jori-calendar, lib/trip-calendars.mjs). Nothing here touches a real
// calendar or database; the trips, places and numbers are invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tripsWithCalendars, tripCalendarFor, tripCalendars } from "../lib/trip-calendars.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "../bin/jori-calendar");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "jori-calendar-trip-"));
const LOG = path.join(TMP, "writes.jsonl"), CALLS = path.join(TMP, "calls.jsonl");
const OWN = "atlantis@group.calendar.example";
const TRIPS = [{ id: "atlantis", calendar: OWN, starts: "2031-05-10", ends: "2031-05-14", refs: ["ATL-7788"] }];
const FILE = path.join(TMP, "trips.json");
fs.writeFileSync(FILE, JSON.stringify(TRIPS));

const GOG = path.join(TMP, "gog.mjs");
fs.writeFileSync(GOG, `#!/usr/bin/env node
import fs from "node:fs";
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify(a) + "\\n");
const held = process.env.HELD ? JSON.parse(process.env.HELD) : {};
const booking = a.includes("--query") || a.includes("--private-prop-filter");
const want = process.env.HELD_ON === "slot" ? !booking : booking;
if (a[1] === "events") console.log(JSON.stringify({ events: want ? held[a[2]] || [] : [] }));
`, { mode: 0o755 });

function create(args, env = {}) {
  fs.rmSync(CALLS, { force: true }); fs.rmSync(LOG, { force: true });
  const r = spawnSync(BIN, ["create", "--summary", "Supper", ...args], {
    encoding: "utf8",
    env: { ...process.env, JORI_CALENDAR_GOG_BIN: GOG, JORI_CALENDAR_LOG_FILE: LOG, JORI_TRIP_CALENDARS_FILE: FILE, ...env },
  });
  const calls = fs.existsSync(CALLS) ? fs.readFileSync(CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const made = calls.filter((c) => c[1] === "create");
  return { code: r.status, err: r.stderr, calls, made, on: made[0]?.[2], log: fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, "utf8").trim()) : null };
}
const at = (day, h = 12) => ["--from", `2031-05-${day}T${h}:00:00+01:00`, "--to", `2031-05-${day}T${h + 1}:00:00+01:00`];
const primary = ["--calendar", "primary"];

test("a booking on the trip's dates goes to the trip's calendar, never to primary", () => {
  const r = create([...primary, ...at(12), "--booking-ref", "NEW-1234"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.on, OWN);
  assert.equal(r.made.length, 1);
  assert.equal(r.log.calendar, OWN);
  assert.equal(r.log.asked_calendar, "primary");
  assert.match(r.err, /its trip's own calendar/);
});

test("the default calendar and a confirmation email without a number are covered too", () => {
  assert.equal(create(at(12)).on, OWN);
  assert.equal(create([...primary, ...at(12), "--from-confirmation", "msg-1"]).on, OWN);
});

test("a confirmation number the trip already holds decides, on any date", () => {
  assert.equal(create([...primary, "--from", "2031-02-01T09:00:00Z", "--to", "2031-02-01T10:00:00Z", "--booking-ref", "atl7788"]).on, OWN);
});

test("an ordinary booking off the trip's dates stays on primary", () => {
  const r = create([...primary, ...at(25), "--booking-ref", "NEW-1234"]);
  assert.equal(r.on, "primary");
  assert.equal(r.log.asked_calendar, null);
});

test("another calendar named on purpose is left as asked", () => {
  assert.equal(create(["--calendar", "work@group.calendar.example", ...at(12)]).on, "work@group.calendar.example");
});

test("--primary-ok keeps an ordinary event on primary, but never a booking", () => {
  const ok = ["--primary-ok", "a call from home, not part of the trip"];
  assert.equal(create([...primary, ...at(12), ...ok]).on, "primary");
  assert.equal(create([...primary, ...at(12), ...ok, "--booking-ref", "NEW-1234"]).on, OWN);
  assert.ok(!create([...primary, ...at(12), ...ok]).made[0].includes("--primary-ok"), "the flag must not reach gog");
});

test("a meeting with guests that isn't a booking stays where it was asked for", () => {
  assert.equal(create([...primary, ...at(12), "--attendees", "ann@example.com", "--attendee-authorized", "invite Ann to the call"]).on, "primary");
});

test("the duplicate check reads the trip's calendar", () => {
  const held = { [OWN]: [{ id: "evt-there", status: "confirmed", summary: "Supper", description: "NEW-1234", start: { dateTime: "2031-05-12T12:00:00+01:00" }, end: { dateTime: "2031-05-12T13:00:00+01:00" } }] };
  for (const day of [12, 25]) {
    const r = create([...primary, ...at(day), "--booking-ref", "NEW-1234"], { HELD: JSON.stringify(held) });
    assert.equal(r.code, 9, r.err);
    assert.match(r.err, /evt-there/);
    assert.equal(r.made.length, 0);
  }
});

test("a copy already on primary in the same slot is still found", () => {
  const held = { primary: [{ id: "evt-p", status: "confirmed", summary: "Supper", start: { dateTime: "2031-05-12T12:00:00+01:00" }, end: { dateTime: "2031-05-12T13:00:00+01:00" } }] };
  const r = create([...primary, ...at(12)], { HELD: JSON.stringify(held), HELD_ON: "slot" });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /evt-p/);
  assert.equal(r.made.length, 0);
});

test("when the trips can't be read a booking is refused, an ordinary event is not", () => {
  const env = { JORI_TRIP_CALENDARS_FILE: path.join(TMP, "missing.json") };
  const r = create([...primary, ...at(12), "--booking-ref", "NEW-1234"], env);
  assert.equal(r.code, 11, r.err);
  assert.equal(r.calls.length, 0);
  assert.equal(create([...primary, ...at(12)], env).on, "primary");
});

test("the dates are read wide enough for every time zone, and no wider", () => {
  const on = (from, to = from) => Boolean(tripCalendarFor({ from, to }, TRIPS));
  assert.ok(on("2031-05-10T00:30:00+14:00"));
  assert.ok(on("2031-05-14T23:30:00-12:00"));
  assert.ok(on("2031-05-10"));
  assert.ok(on("2031-05-01T00:00:00Z", "2031-05-20T00:00:00Z"));
  assert.ok(!on("2031-05-08T12:00:00Z"));
  assert.ok(!on("2031-05-16T12:00:00Z"));
  assert.ok(!on(undefined));
});

test("only trips that name a calendar count, with their live confirmation numbers", () => {
  const got = tripsWithCalendars({
    configs: [{ trip_id: "atlantis", data: { calendar: { calendar_id: OWN } } }, { trip_id: "oz", data: {} }, { trip_id: "gone", data: { calendar: { calendar_id: "x" } } }],
    trips: [{ id: "atlantis", starts: "2031-05-10", ends: "2031-05-14" }, { id: "oz", starts: "2031-06-01", ends: "2031-06-02" }],
    reservations: [{ trip_id: "atlantis", confirmation: "ATL-7788" }, { trip_id: "atlantis", confirmation: "OLD-1", deleted: true }, { trip_id: "atlantis", confirmation: null }],
  });
  assert.deepEqual(got, TRIPS);
});

test("a failed read uses the last copy; without one it says so; no trip tables means no trips", async () => {
  const cache = path.join(TMP, "cache/trips.json");
  const good = { requestAll: async (q) => (q.includes("tc_content") ? [{ trip_id: "atlantis", data: { calendar: { calendar_id: OWN } } }] : q.includes("tc_trips") ? [{ id: "atlantis", starts: "2031-05-10", ends: "2031-05-14" }] : [{ trip_id: "atlantis", confirmation: "ATL-7788", deleted: false }]) };
  const bad = (m) => ({ requestAll: async () => { throw new Error(m); } });
  assert.deepEqual(await tripCalendars({ file: "", rest: bad("HTTP 500"), cache }), { ok: false, trips: [] });
  assert.deepEqual(await tripCalendars({ file: "", rest: bad("HTTP 404 PGRST205"), cache }), { ok: true, trips: [] });
  assert.deepEqual(await tripCalendars({ file: "", rest: good, cache }), { ok: true, trips: TRIPS });
  assert.deepEqual(await tripCalendars({ file: "", rest: bad("HTTP 500"), cache }), { ok: true, trips: TRIPS });
});
