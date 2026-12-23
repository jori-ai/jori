// watchdog-console-guard.test.mjs — pins the "Window server Mach ports (console
// guard)" section of agent/scripts/watchdog.sh.
//
// THE ALERTS THIS DEFENDS: the window server keeps about one Mach port per
// short-lived GUI client, and at its limit (305,834 on 2023-12-15) the kernel
// kills it and the login session ends. The root console guard samples the
// count and reboots near the limit, but cannot page; this section pages from
// its status file: "⚠️ <host> window server Mach ports growing fast",
// "... holds N Mach ports" (⚠️ high, 🔴 critical), "🔴 <host> login session is
// down and the console guard has stopped rebooting", and a silent guard.
//
// Each tick runs the real section with the real incident_* / notify machinery
// in a fresh bash, with the sender stubbed and the guard's files in a temp dir.
//
// Run: node --test tests/watchdog-console-guard.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { REPO_ROOT } from "../lib/root.cjs";
const SRC = fs.readFileSync(
  process.env.WATCHDOG_SH || path.join(REPO_ROOT, "agent/scripts/watchdog.sh"), "utf8");

const HEADER = "# --- Window server Mach ports (console guard) ---";
const NEXT = "# --- Data-volume free space ---";

function fnSrc(name) {
  const start = SRC.indexOf(`\n${name}() {`);
  assert.notEqual(start, -1, `${name} must be defined in watchdog.sh`);
  const end = SRC.indexOf("\n}\n", start);
  return SRC.slice(start + 1, end + 3);
}

function sectionSrc() {
  const start = SRC.indexOf(HEADER);
  assert.notEqual(start, -1, `expected a "${HEADER}" section`);
  const end = SRC.indexOf(NEXT, start);
  assert.notEqual(end, -1, "the section must end before the disk section");
  return SRC.slice(start, end);
}

const NOW = 1_800_000_000;

function ticker({ installed = true, guardVersion = "port-watch" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wd-cg-"));
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const state = path.join(root, "guard");
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  fs.mkdirSync(path.join(home, "Dev/jori/data"), { recursive: true });
  const plist = path.join(root, "guard.plist");
  if (installed) fs.writeFileSync(plist, "<plist/>");
  const guardBin = path.join(root, "jori-console-guard");
  fs.writeFileSync(guardBin, guardVersion === "port-watch" ? "#!/bin/bash\n# writes ports-status\n" : "#!/bin/bash\n# console watch only\n");
  const send = path.join(bin, "send");
  fs.writeFileSync(send, '#!/bin/bash\nline=""; for a; do line="$line$a"$\'\\x1f\'; done; printf "%s\\n" "$line" >> "$STUB_LOG_DIR/sent"\n');
  fs.chmodSync(send, 0o755);
  const harness = [
    'LOG="$HOME/watchdog.log"',
    'log() { echo "$(date \'+%Y-%m-%d %H:%M:%S\') $1" >> "$LOG"; }',
    `SEND=${JSON.stringify(send)}`,
    'EMAIL_SEND="/nonexistent/email-send"',
    'PENDING_ALERT_KEY=""',
    'INCIDENT_DIR="$HOME/Dev/jori/data/watchdog-incidents"',
    'mkdir -p "$INCIDENT_DIR"',
    'ISSUES=""',
    fnSrc("notify"),
    fnSrc("_incident_label"),
    fnSrc("incident_seen"),
    fnSrc("incident_clear"),
    fnSrc("incident_should_alert"),
    sectionSrc(),
    'printf "ISSUES=%s\\n" "$ISSUES"',
  ].join("\n");
  let seen = 0;
  const status = ({ at = NOW - 60, level = "ok", ports = 12000, rate = "-", top = "-" } = {}) =>
    fs.writeFileSync(path.join(state, "ports-status"),
      `at=${at} level=${level} ports=${ports} rate_per_h=${rate} pid=4242 top=${top}\n`);
  const tick = ({ env = {} } = {}) => {
    const out = execFileSync("/bin/bash", ["-c", harness], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`, HOME: home, STUB_LOG_DIR: root,
        JORI_HOST_TITLE: "Server",
        WATCHDOG_CONSOLE_GUARD_PLIST: plist, WATCHDOG_CONSOLE_GUARD_STATE: state,
        WATCHDOG_CONSOLE_GUARD_BIN: guardBin,
        WATCHDOG_NOW: String(NOW), ...env,
      },
    });
    const sentFile = path.join(root, "sent");
    const sent = fs.existsSync(sentFile) ? fs.readFileSync(sentFile, "utf8").split("\n").filter(Boolean) : [];
    const fresh = sent.slice(seen).map((l) => l.split("\x1f").filter(Boolean));
    seen = sent.length;
    return { issues: (out.match(/^ISSUES=(.*)$/m) || [])[1], pages: fresh.map((a) => a[a.length - 1]), args: fresh };
  };
  const gaveUp = (on) => (on ? fs.writeFileSync(path.join(state, "gave-up"), `${NOW}\n`) : fs.rmSync(path.join(state, "gave-up"), { force: true }));
  return { tick, status, gaveUp, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("a normal reading pages nothing and adds no issue", () => {
  const t = ticker();
  try {
    t.status();
    for (let i = 0; i < 3; i++) assert.deepEqual(t.tick(), { issues: "", pages: [], args: [] });
  } finally { t.cleanup(); }
});

test("no guard installed: the section does nothing, even with alarming files", () => {
  const t = ticker({ installed: false });
  try {
    t.status({ level: "critical", ports: 260000 });
    t.gaveUp(true);
    for (let i = 0; i < 3; i++) assert.deepEqual(t.tick().pages, []);
    assert.equal(t.tick().issues, "");
  } finally { t.cleanup(); }
});

test("fast growth pages on the second tick, on the system channel, once", () => {
  const t = ticker();
  try {
    t.status({ ports: 30000, rate: 520, level: "fast", top: "WindowServer 30000, launchd 4217" });
    const t1 = t.tick();
    assert.deepEqual(t1.pages, []);
    assert.equal(t1.issues, " ws-ports(fast)");
    const t2 = t.tick();
    assert.equal(t2.pages.length, 1);
    assert.ok(t2.pages[0].startsWith("⚠️ Server window server Mach ports growing fast: 30000 held, +520/h over 6h."), t2.pages[0]);
    assert.ok(t2.args[0].includes("--channel") && t2.args[0].includes("system"));
    assert.deepEqual(t.tick().pages, [], "cooldown holds the third tick");
  } finally { t.cleanup(); }
});

test("growth under the line, or a falling count, is quiet", () => {
  const t = ticker();
  try {
    for (const rate of ["299", "-52", "-"]) {
      t.status({ rate });
      t.tick();
      assert.deepEqual(t.tick().pages, [], `rate ${rate}`);
    }
  } finally { t.cleanup(); }
});

test("high pages ⚠️ with the top holders; critical pages 🔴", () => {
  const t = ticker();
  try {
    t.status({ level: "high", ports: 160000, top: "WindowServer 160000, Google Chrome 9211" });
    t.tick();
    const hi = t.tick().pages;
    assert.equal(hi.length, 1);
    assert.ok(hi[0].startsWith("⚠️ Server window server holds 160000 Mach ports (warning line 150k"), hi[0]);
    assert.ok(hi[0].includes("reboots between 3 and 5am"));
    assert.ok(hi[0].endsWith("Top holders: WindowServer 160000, Google Chrome 9211"));
    t.status({ level: "critical", ports: 260000, top: "WindowServer 260000" });
    t.tick();
    const crit = t.tick().pages;
    assert.equal(crit.length, 1);
    assert.ok(crit[0].startsWith("🔴 Server window server holds 260000 Mach ports, near the ~305k limit"), crit[0]);
  } finally { t.cleanup(); }
});

test("recovery after a delivered high page: one ✅ after 3 ok ticks", () => {
  const t = ticker();
  try {
    t.status({ level: "high", ports: 160000 });
    t.tick();
    assert.equal(t.tick().pages.length, 1);
    t.status({ level: "ok", ports: 4000 });
    assert.deepEqual(t.tick().pages, []);
    assert.deepEqual(t.tick().pages, []);
    assert.deepEqual(t.tick().pages, [
      "✅ Recovered: window server Mach-port count is back to normal — the window server holds under 150k Mach ports again, stable for 3 checks.",
    ]);
  } finally { t.cleanup(); }
});

test("a stale or missing status pages that the guard is silent", () => {
  const t = ticker();
  try {
    t.status({ at: NOW - 2 * 3600, level: "critical", ports: 260000 });
    const t1 = t.tick();
    assert.equal(t1.issues, " console-guard(silent)", "a stale reading is not trusted for its level");
    const t2 = t.tick();
    assert.equal(t2.pages.length, 1);
    assert.ok(t2.pages[0].startsWith("⚠️ Server console guard has not written its status for over an hour"), t2.pages[0]);
  } finally { t.cleanup(); }
  const t2 = ticker();
  try {
    t2.tick();
    assert.equal(t2.tick().pages.length, 1, "no status file at all");
  } finally { t2.cleanup(); }
});

test("an unknown reading is not counted and clears nothing", () => {
  const t = ticker();
  try {
    t.status({ level: "high", ports: 160000 });
    t.tick();
    assert.equal(t.tick().pages.length, 1);
    t.status({ level: "unknown", ports: "-", top: "unparsed port reading: n/a" });
    for (let i = 0; i < 4; i++) assert.deepEqual(t.tick().pages, [], "no ✅ from an unknown reading");
  } finally { t.cleanup(); }
});

test("the guard giving up pages 🔴, and a session coming back recovers it", () => {
  const t = ticker();
  try {
    t.status();
    t.gaveUp(true);
    assert.equal(t.tick().issues, " console-guard(gave-up)");
    const p = t.tick().pages;
    assert.equal(p.length, 1);
    assert.ok(p[0].startsWith("🔴 Server login session is down and the console guard has stopped rebooting"), p[0]);
    t.gaveUp(false);
    t.tick(); t.tick();
    assert.deepEqual(t.tick().pages, [
      "✅ Recovered: login session (console guard gave up rebooting) is back to normal — a user is logged in at the console again, stable for 3 checks.",
    ]);
  } finally { t.cleanup(); }
});

test("an installed guard from before the port watch: no 'silent' page while it awaits the sudo reinstall", () => {
  const t = ticker({ guardVersion: "old" });
  try {
    for (let i = 0; i < 4; i++) assert.deepEqual(t.tick(), { issues: "", pages: [], args: [] });
  } finally { t.cleanup(); }
});
