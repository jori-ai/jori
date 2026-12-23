// `jori pause` (lib/global-pause.cjs, agent/scripts/lib/global-pause.sh): the
// sentinel, its end time, the exempt switch, the fail-open shell check, and the
// two shell gates (max_auth_scrub exits 0 while paused; launchd_kick skips).
// Run: node --test tests/global-pause.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const gp = require(path.join(ROOT, "lib", "global-pause.cjs"));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "global-pause-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const F = path.join(TMP, ".jori-paused");
const env = (extra = {}) => ({ ...process.env, JORI_PAUSE_FILE: F, JORI_PAUSE_EXEMPT: "", ...extra });

test("parseUntil: durations, default, cap, junk", () => {
  const now = Date.parse("2023-12-23T12:00:00Z");
  assert.equal(gp.parseUntil("90m", now), now + 90 * 60e3);
  assert.equal(gp.parseUntil("2h", now), now + 2 * 3600e3);
  assert.equal(gp.parseUntil(null, now), now + gp.DEFAULT_MS);
  assert.equal(gp.parseUntil("30d", now), now + gp.MAX_MS, "capped at 7 days");
  assert.equal(gp.parseUntil("banana", now), null);
  assert.equal(gp.parseUntil("2020-01-01", now), null, "a past time is refused");
});

test("current(): none, in force, ended, corrupt, exempt", () => {
  fs.rmSync(F, { force: true });
  assert.equal(gp.current(Date.now(), F), null);
  gp.write({ since: new Date().toISOString(), until: new Date(Date.now() + 3600e3).toISOString(), reason: "test" }, F);
  assert.equal(gp.current(Date.now(), F).reason, "test");
  assert.equal(gp.current(Date.now() + 7200e3, F), null, "ended");
  fs.writeFileSync(F, "{not json");
  assert.ok(gp.current(Date.now(), F).corrupt, "corrupt counts as paused");
  assert.equal(gp.current(Date.now() + 25 * 3600e3, F), null, "…for 24h only");
  process.env.JORI_PAUSE_EXEMPT = "1";
  try { assert.equal(gp.current(Date.now(), F), null); } finally { delete process.env.JORI_PAUSE_EXEMPT; }
});

test("--check exit codes", () => {
  gp.write({ until: new Date(Date.now() + 3600e3).toISOString(), reason: "r" }, F);
  let r = spawnSync(process.execPath, [path.join(ROOT, "lib", "global-pause.cjs"), "--check"], { env: env(), encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /paused until .* \(r\)/);
  fs.rmSync(F, { force: true });
  r = spawnSync(process.execPath, [path.join(ROOT, "lib", "global-pause.cjs"), "--check"], { env: env(), encoding: "utf8" });
  assert.equal(r.status, 1);
});

test("max_auth_scrub ends the caller with exit 0 while paused, runs on when not", () => {
  const guard = path.join(ROOT, "agent", "scripts", "lib", "max-auth-guard.sh");
  const script = `source "${guard}"; max_auth_scrub; echo AFTER`;
  gp.write({ until: new Date(Date.now() + 3600e3).toISOString() }, F);
  let r = spawnSync("bash", ["-c", script], { env: env({ JORI_NODE: process.execPath }), encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout, /AFTER/);
  assert.match(r.stderr, /skipped: Jori is paused/);
  r = spawnSync("bash", ["-c", script], { env: env({ JORI_NODE: process.execPath, JORI_PAUSE_EXEMPT: "1" }), encoding: "utf8" });
  assert.match(r.stdout, /AFTER/, "exempt");
  fs.rmSync(F, { force: true });
  r = spawnSync("bash", ["-c", script], { env: env({ JORI_NODE: process.execPath }), encoding: "utf8" });
  assert.match(r.stdout, /AFTER/, "not paused");
});

test("the shell check: no node needed, ends on time, unreadable file counts 24h", () => {
  const helper = path.join(ROOT, "agent", "scripts", "lib", "global-pause.sh");
  const run = () => spawnSync("/bin/bash", ["-c", `source "${helper}"; if jori_paused; then echo "PAUSED $JORI_PAUSE_LINE"; else echo GO; fi`],
    { env: { PATH: "/usr/bin:/bin", JORI_PAUSE_FILE: F, HOME: TMP }, encoding: "utf8" }).stdout;
  gp.write({ until: new Date(Date.now() + 3600e3).toISOString() }, F);
  assert.match(run(), /PAUSED paused until/);
  gp.write({ until: new Date(Date.now() - 1000).toISOString() }, F);
  assert.match(run(), /GO/, "ended");
  fs.writeFileSync(F, "garbage");
  assert.match(run(), /PAUSED/, "unreadable: 24h from mtime");
  fs.rmSync(F, { force: true });
  assert.match(run(), /GO/);
});
