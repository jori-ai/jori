// The owner's calendars read as one (lib/commitment-calendars.cjs, 2026-12-08).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const CC = require("../lib/commitment-calendars.cjs");
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("commitment calendars: primary first, then conflict_calendars, repeats and own addresses left out", () => {
  const cals = CC.commitmentCalendars({ self_addresses: ["me@x.test"], conflict_calendars: [{ id: "re@group.test", name: "Real Estate Work" }, "re@group.test", "primary", "me@x.test", "", null] });
  assert.deepEqual(cals, [{ id: "primary", name: "primary" }, { id: "re@group.test", name: "Real Estate Work" }]);
  assert.deepEqual(CC.commitmentCalendars({ conflict_calendars: "nope" }), [{ id: "primary", name: "primary" }]);
});

test("argvFor puts the calendar after the verb, and leaves --all or another calendar alone", () => {
  assert.deepEqual(CC.argvFor(["calendar", "list", "--json"], "re"), ["calendar", "list", "re", "--json"]);
  assert.deepEqual(CC.argvFor(["--account", "a", "calendar", "events", "primary", "-j"], "re"), ["--account", "a", "calendar", "events", "re", "-j"]);
  assert.equal(CC.argvFor(["calendar", "list", "--all"], "re"), null);
  assert.equal(CC.argvFor(["calendar", "events", "stays@group.test"], "re"), null);
  assert.equal(CC.argvFor(["calendar", "create", "primary"], "re"), null);
});

test("merge: one list in primary's shape, the same meeting once, the owner's row marked self", () => {
  const p = { events: [{ id: "a", iCalUID: "u1", summary: "Call", start: { dateTime: "2026-12-08T15:00:00Z" } }], nextPageToken: "x" };
  const r = [
    { id: "a2", iCalUID: "u1", summary: "Call", start: { dateTime: "2026-12-08T15:00:00Z" } },
    { id: "w", iCalUID: "u2", summary: "Walkthrough", start: { dateTime: "2026-12-08T13:00:00Z" }, attendees: [{ email: "Me@x.test", responseStatus: "declined" }] },
    { id: "c", iCalUID: "u3", summary: "call", start: { dateTime: "2026-12-08T15:00:00Z" } },
  ];
  const out = CC.merge([{ cal: { id: "primary" }, json: p }, { cal: { id: "re" }, json: { events: r } }], new Set(["me@x.test"]));
  assert.deepEqual(out.events.map((e) => e.id), ["w", "a"]);
  assert.equal(out.events[0].calendarId, "re");
  assert.equal(out.events[0].attendees[0].self, true);
  assert.equal(out.nextPageToken, undefined);
  // a bare array stays a bare array; an unreadable calendar is skipped
  assert.deepEqual(CC.merge([{ cal: { id: "primary" }, json: [] }, { cal: { id: "re" }, json: null }]), []);
  // two events of ONE calendar are never merged
  const same = CC.merge([{ cal: { id: "primary" }, json: [{ id: 1, summary: "X", start: { date: "2026-12-08" } }, { id: 2, summary: "X", start: { date: "2026-12-08" } }] }]);
  assert.equal(same.length, 2);
});

test("CLI: reads every calendar through the same gog argv; primary failing is the read failing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-"));
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.writeFileSync(path.join(dir, "config", "calendar.json"), JSON.stringify({ conflict_calendars: [{ id: "re@group.test", name: "Real Estate Work" }] }));
  fs.writeFileSync(path.join(dir, "instance.json"), JSON.stringify({ owner_email: "me@x.test" }));
  const gog = path.join(dir, "gog");
  fs.writeFileSync(gog, `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$*" in
  *re@group.test*) echo '{"events":[{"id":"w","iCalUID":"u2","summary":"Walkthrough","start":{"dateTime":"2026-12-08T13:00:00Z"}}]}' ;;
  *) if [ -f "${dir}/fail" ]; then echo boom >&2; exit 4; fi; echo '{"events":[{"id":"a","iCalUID":"u1","summary":"Call","start":{"dateTime":"2026-12-08T15:00:00Z"}}]}' ;;
esac
`);
  fs.chmodSync(gog, 0o755);
  const env = { ...process.env, JORI_LOCAL_DIR: dir };
  const run = () => spawnSync(process.execPath, [path.join(ROOT, "bin", "commitment-calendar-events"), gog, "calendar", "list", "--from", "2026-12-08", "--json"], { encoding: "utf8", env });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).events.map((e) => e.id), ["w", "a"]);
  assert.match(fs.readFileSync(path.join(dir, "calls"), "utf8"), /calendar list re@group\.test --from/);
  fs.writeFileSync(path.join(dir, "fail"), "");
  const f = run();
  assert.equal(f.status, 4);
  assert.match(f.stderr, /boom/);
  // kill switch
  fs.rmSync(path.join(dir, "fail"));
  const k = spawnSync(process.execPath, [path.join(ROOT, "bin", "commitment-calendar-events"), gog, "calendar", "list", "--json"], { encoding: "utf8", env: { ...env, JORI_ONE_CALENDAR: "0" } });
  assert.deepEqual(JSON.parse(k.stdout).events.map((e) => e.id), ["a"]);
});
