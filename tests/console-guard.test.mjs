// console-guard.test.mjs — scripts/macos-console-guard/jori-console-guard
// reboots an always-on Mac whose auto-login GUI session ended, after a grace
// period, at most once per gap, and only when auto-login is configured. Driven
// in dry-run mode through its env overrides; nothing here reboots anything.
//
// Run: node --test tests/console-guard.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = path.join(ROOT, "scripts/macos-console-guard/jori-console-guard");
const BOOT = 1_000_000;

function harness() {
  const dir = mkdtempSync(path.join(tmpdir(), "console-guard-"));
  const state = path.join(dir, "state");
  const logFile = path.join(dir, "log");
  const run = ({ now, console = "root", autologin = "someone" }) => {
    execFileSync("bash", [GUARD], {
      env: {
        PATH: process.env.PATH,
        JORI_CONSOLE_GUARD_DRY_RUN: "1",
        JORI_CONSOLE_GUARD_STATE: state,
        JORI_CONSOLE_GUARD_LOG: logFile,
        JORI_CONSOLE_GUARD_CONSOLE_USER: console,
        JORI_CONSOLE_GUARD_AUTOLOGIN: autologin,
        JORI_CONSOLE_GUARD_BOOT: String(BOOT),
        JORI_CONSOLE_GUARD_NOW: String(now),
      },
    });
  };
  const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
  const reboots = () => (log().match(/DRY RUN: would run/g) || []).length;
  return { dir, state, run, log, reboots, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a logged-in console never reboots", () => {
  const h = harness();
  for (let m = 0; m < 30; m++) h.run({ now: BOOT + 3600 + m * 60, console: "someone" });
  assert.equal(h.reboots(), 0);
  assert.equal(h.log(), "");
  h.done();
});

test("no auto-login configured: idle even with nobody logged in", () => {
  const h = harness();
  for (let m = 0; m < 30; m++) h.run({ now: BOOT + 3600 + m * 60, autologin: "" });
  assert.equal(h.reboots(), 0);
  h.done();
});

test("waits for boot to settle before counting", () => {
  const h = harness();
  h.run({ now: BOOT + 60 });
  assert.equal(existsSync(path.join(h.state, "since")), false);
  h.done();
});

test("nobody at the console for the grace period: one reboot", () => {
  const h = harness();
  const t0 = BOOT + 3600;
  h.run({ now: t0 });
  assert.match(h.log(), /rebooting in 5m unless a session starts/);
  h.run({ now: t0 + 4 * 60 });
  assert.equal(h.reboots(), 0, "not before the grace period");
  h.run({ now: t0 + 5 * 60 });
  assert.equal(h.reboots(), 1);
  h.done();
});

test("a session that comes back within the grace period resets the clock", () => {
  const h = harness();
  const t0 = BOOT + 3600;
  h.run({ now: t0 });
  h.run({ now: t0 + 3 * 60, console: "someone" });
  h.run({ now: t0 + 6 * 60 });
  h.run({ now: t0 + 9 * 60 });
  assert.equal(h.reboots(), 0);
  h.done();
});

test("at most one reboot per gap: a broken auto-login cannot loop", () => {
  const h = harness();
  const t0 = BOOT + 3600;
  h.run({ now: t0 });
  h.run({ now: t0 + 5 * 60 });
  assert.equal(h.reboots(), 1);
  for (let m = 6; m < 120; m++) h.run({ now: t0 + m * 60 });
  assert.equal(h.reboots(), 1);
  assert.match(h.log(), /holding \(auto-login may be broken\)/);
  h.run({ now: t0 + 6 * 3600 + 10 * 60 });
  h.run({ now: t0 + 6 * 3600 + 16 * 60 });
  assert.equal(h.reboots(), 2, "allowed again after the gap");
  h.done();
});
