// lib/monitor-gate.mjs + bin/monitor-gate: hash-gated model wake-ups.
// Run: node --test tests/monitor-gate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, commit, lineDiff } from "../lib/monitor-gate.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-gate-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const SRC = path.join(TMP, "src.txt");
const cat = ["cat", SRC];

test("first run, unchanged, changed, commit only after success", () => {
  fs.writeFileSync(SRC, "a\nb\n");
  let r = check({ root: TMP, key: "job", cmd: cat });
  assert.equal(r.reason, "first");
  assert.equal(r.run, true);
  // Job failed: no commit → still "first" next time.
  assert.equal(check({ root: TMP, key: "job", cmd: cat }).reason, "first");
  assert.equal(commit({ root: TMP, key: "job" }), true);
  assert.equal(check({ root: TMP, key: "job", cmd: cat }).run, false, "unchanged");
  fs.writeFileSync(SRC, "a\nc\n");
  r = check({ root: TMP, key: "job", cmd: cat });
  assert.equal(r.reason, "changed");
  assert.match(fs.readFileSync(r.diff, "utf8"), /-b\n\+c/);
});

test("a failing source runs the job and keeps the baseline", () => {
  const r = check({ root: TMP, key: "job", cmd: ["false"] });
  assert.equal(r.reason, "source_failed");
  assert.equal(r.run, true);
});

test("lineDiff caps its size", () => {
  const big = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
  assert.ok(lineDiff("", big, 500).length < 600);
});

test("CLI exit codes", () => {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "monitor-gate");
  const env = { ...process.env, JORI_HOME: TMP };
  fs.writeFileSync(SRC, "x\n");
  let r = spawnSync(process.execPath, [bin, "check", "--key", "cli", "--", "cat", SRC], { env, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /reason=first/);
  spawnSync(process.execPath, [bin, "commit", "--key", "cli"], { env });
  r = spawnSync(process.execPath, [bin, "check", "--key", "cli", "--", "cat", SRC], { env, encoding: "utf8" });
  assert.equal(r.status, 1);
});
