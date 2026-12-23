// scripts/bootstrap.sh must leave the checkout as git has it: any changed file
// makes `jori update` refuse to pull.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lines = fs.readFileSync(path.join(REPO, "scripts/bootstrap.sh"), "utf8").split("\n");

test("bootstrap marks executable what git records as executable, and nothing else", () => {
  const cmd = lines.filter((l) => l.includes("chmod +x"));
  assert.equal(cmd.length, 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-"));
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  git("init", "-q");
  for (const f of ["tool", "a tool", "plain.json"]) fs.writeFileSync(path.join(dir, f), "x");
  git("add", ".");
  git("update-index", "--chmod=+x", "tool", "a tool");
  const r = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", cmd[0]], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git("diff", "--name-only"), "");
  assert.ok(fs.statSync(path.join(dir, "a tool")).mode & 0o100);
  assert.ok(!(fs.statSync(path.join(dir, "plain.json")).mode & 0o111));
  fs.rmSync(dir, { recursive: true });
});

test("bootstrap never lets npm rewrite a lock file", () => {
  const calls = lines.filter((l) => /npm install --/.test(l) && !/^\s*(#|warn)/.test(l));
  assert.equal(calls.length, 2);
  for (const l of calls) assert.match(l, / --no-save /);
});
