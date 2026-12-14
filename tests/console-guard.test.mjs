// console-guard.test.mjs — scripts/macos-console-guard/jori-console-guard
// reboots an always-on Mac whose auto-login GUI session ended, after a grace
// period, at most once per gap, only when auto-login is configured, and gives
// up after reboots that bring no session back. Its port watch records the
// window server's Mach-port count, writes the status the watchdog pages on, and
// reboots before the kernel's port limit (which ended the session on
// 2026-12-11). Driven in dry-run mode through its env overrides; nothing here
// reboots anything or reads the real window server.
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
  const run = ({ now, console = "root", autologin = "someone", wsPid = "none", wsPorts, hour, top, keep }) => {
    const over = {};
    if (keep !== undefined) over.JORI_CONSOLE_GUARD_PORT_KEEP = String(keep);
    if (wsPorts !== undefined) over.JORI_CONSOLE_GUARD_WS_PORTS = String(wsPorts);
    if (hour !== undefined) over.JORI_CONSOLE_GUARD_HOUR = String(hour);
    if (top !== undefined) over.JORI_CONSOLE_GUARD_TOP = top;
    execFileSync("/bin/bash", [GUARD], {
      env: {
        PATH: process.env.PATH,
        ...over,
        JORI_CONSOLE_GUARD_WS_PID: String(wsPid),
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
  const file = (n) => (existsSync(path.join(state, n)) ? readFileSync(path.join(state, n), "utf8") : "");
  const status = () => {
    const line = file("ports-status").trim();
    const m = line.match(/^at=(\S+) level=(\S+) ports=(\S+) rate_per_h=(\S+) pid=(\S+) top=(.*)$/);
    return m ? { at: m[1], level: m[2], ports: m[3], rate: m[4], pid: m[5], top: m[6] } : null;
  };
  return { dir, state, run, log, reboots, file, status, done: () => rmSync(dir, { recursive: true, force: true }) };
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

test("a session that never comes back: two reboots, then the guard gives up", () => {
  const h = harness();
  let t = BOOT + 3600;
  for (let m = 0; m < 3 * 6 * 60 + 60; m += 5) h.run({ now: t + m * 60 });
  assert.equal(h.reboots(), 2, "MAX_LOST reboots, no more");
  assert.ok(h.file("gave-up"), "gave-up marker for the watchdog");
  assert.match(h.log(), /not rebooting again until someone logs in/);
  // A session clears it; the next loss gets its reboots again.
  t += 3 * 6 * 3600 + 3600;
  h.run({ now: t, console: "someone" });
  assert.equal(h.file("gave-up"), "");
  h.run({ now: t + 60 });
  h.run({ now: t + 6 * 60 });
  assert.equal(h.reboots(), 3);
  h.done();
});

// ── Port watch ──
const T0 = BOOT + 86400;
const WS = 4242;
const TOP = "PID    COMMAND        #PORTS\n4242   WindowServer   160000\n33525  Google Chrome  9211+\n1      launchd        4217";

test("port watch: a normal reading is recorded, status ok, nothing logged", () => {
  const h = harness();
  h.run({ now: T0, console: "someone", wsPid: WS, wsPorts: "12288 " });
  assert.deepEqual(h.status(), { at: String(T0), level: "ok", ports: "12288", rate: "-", pid: String(WS), top: "-" });
  assert.equal(h.file("ports.history"), `${T0} ${WS} 12288\n`);
  assert.equal(h.log(), "");
  h.done();
});

test("port watch samples every 10 minutes, not every run", () => {
  const h = harness();
  for (let m = 0; m < 30; m++) h.run({ now: T0 + m * 60, console: "someone", wsPid: WS, wsPorts: 12000 + m });
  assert.equal(h.file("ports.history").trim().split("\n").length, 3);
  h.done();
});

test("an unreadable count is unknown and never reboots", () => {
  const h = harness();
  for (let i = 0; i < 6; i++)
    h.run({ now: T0 + i * 600, console: "someone", wsPid: WS, wsPorts: "n/a", hour: 3, top: TOP });
  assert.equal(h.status().level, "unknown");
  assert.equal(h.reboots(), 0);
  assert.equal(h.file("ports.history"), "");
  h.done();
});

test("top's abbreviated counts parse (150K is over the line, not 150)", () => {
  const h = harness();
  h.run({ now: T0, console: "someone", wsPid: WS, wsPorts: "150K", hour: 12, top: TOP });
  assert.equal(h.status().ports, "150000");
  assert.equal(h.status().level, "high");
  h.run({ now: T0 + 600, console: "someone", wsPid: WS, wsPorts: "1.2M", hour: 12, top: TOP });
  assert.equal(h.status().ports, "1200000");
  h.done();
});

test("high: reboots only in the quiet hours, after 3 readings in a row", () => {
  const h = harness();
  for (let i = 0; i < 6; i++)
    h.run({ now: T0 + i * 600, console: "someone", wsPid: WS, wsPorts: 160000, hour: 14, top: TOP });
  assert.equal(h.reboots(), 0, "not in the afternoon");
  assert.equal(h.status().level, "high");
  assert.equal(h.status().top, "WindowServer 160000, Google Chrome 9211+, launchd 4217");
  const h2 = harness();
  h2.run({ now: T0, console: "someone", wsPid: WS, wsPorts: 160000, hour: 3, top: TOP });
  h2.run({ now: T0 + 600, console: "someone", wsPid: WS, wsPorts: 160000, hour: 3, top: TOP });
  assert.equal(h2.reboots(), 0, "not before 3 readings");
  h2.run({ now: T0 + 1200, console: "someone", wsPid: WS, wsPorts: 160000, hour: 3, top: TOP });
  assert.equal(h2.reboots(), 1);
  assert.match(h2.log(), /quiet-hours reboot/);
  h.done(); h2.done();
});

test("a reading back under the line resets the 3-in-a-row count", () => {
  const h = harness();
  const seq = [160000, 160000, 140000, 160000, 160000];
  seq.forEach((p, i) => h.run({ now: T0 + i * 600, console: "someone", wsPid: WS, wsPorts: p, hour: 4, top: TOP }));
  assert.equal(h.reboots(), 0);
  h.done();
});

test("critical: reboots at any hour after 3 readings, once per gap", () => {
  const h = harness();
  for (let i = 0; i < 12; i++)
    h.run({ now: T0 + i * 600, console: "someone", wsPid: WS, wsPorts: 260000, hour: 15, top: TOP });
  assert.equal(h.reboots(), 1);
  assert.match(h.log(), /critical line/);
  h.done();
});

test("no auto-login: the port watch reports but never reboots", () => {
  const h = harness();
  for (let i = 0; i < 6; i++)
    h.run({ now: T0 + i * 600, console: "someone", autologin: "", wsPid: WS, wsPorts: 260000, hour: 3, top: TOP });
  assert.equal(h.reboots(), 0);
  assert.equal(h.status().level, "critical");
  h.done();
});

test("fast growth over the window is flagged; a one-off jump is not", () => {
  const h = harness();
  // +100 per 10 min = 600/h, steady for 5 hours.
  for (let i = 0; i <= 30; i++)
    h.run({ now: T0 + i * 600, console: "someone", wsPid: WS, wsPorts: 20000 + i * 100, top: TOP });
  assert.equal(h.status().level, "fast");
  assert.equal(h.status().rate, "600");
  assert.equal(h.reboots(), 0, "fast alone pages, it does not reboot");
  // Flat, with one +800 jump (a screen-sharing session starting).
  const h2 = harness();
  for (let i = 0; i <= 36; i++)
    h2.run({ now: T0 + i * 600, console: "someone", wsPid: WS, wsPorts: 20000 + (i >= 10 ? 800 : 0) });
  assert.equal(h2.status().level, "ok");
  h.done(); h2.done();
});

test("a restarted WindowServer (new pid) starts its own baseline", () => {
  const h = harness();
  for (let i = 0; i <= 30; i++)
    h.run({ now: T0 + i * 600, console: "someone", wsPid: WS, wsPorts: 90000 });
  for (let i = 31; i <= 40; i++)
    h.run({ now: T0 + i * 600, console: "someone", wsPid: WS + 1, wsPorts: 3000 + i });
  assert.equal(h.status().rate, "-", "under 4.5h of the new server: no rate");
  assert.equal(h.status().level, "ok");
  h.done();
});

test("the history is capped", () => {
  const h = harness();
  for (let i = 0; i < 60; i++) h.run({ now: T0 + i * 600, console: "someone", wsPid: WS, wsPorts: 5000, keep: 40 });
  assert.equal(h.file("ports.history").trim().split("\n").length, 40);
  h.done();
});

test("the login ramp after boot is not read as fast growth", () => {
  const h = harness();
  // From boot: 1,000 ports climbing to 9,000 over the first hour, then flat.
  for (let i = 1; i <= 42; i++) {
    const t = BOOT + i * 600;
    h.run({ now: t, console: "someone", wsPid: WS, wsPorts: i <= 6 ? 1000 + i * 1333 : 9000 });
  }
  assert.equal(h.status().level, "ok");
  assert.ok(h.status().rate === "-" || Number(h.status().rate) < 300, `rate ${h.status().rate}`);
  h.done();
});
