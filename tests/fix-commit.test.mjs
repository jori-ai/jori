// fix-commit.test.mjs — a fix's commit names the code it changes; the reason stays on the installation.
// Run: node --test tests/fix-commit.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const F = require("../lib/fix-commit.cjs");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fix-commit-"));
process.env.JORI_COMMIT_NOTES = path.join(dir, "notes.jsonl");
const git = (...a) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" });
git("init", "-q");
fs.writeFileSync(path.join(dir, ".gitignore"), "local/\nnotes.jsonl\n");

test("the message holds the files and a reference, never the reason", () => {
  F.writeNote("card-1", { subject: "self-improve: approved fix — Ann's reminder came late", body: "Ann waited" });
  const m = F.commitMessage("approved", "card-1", ["lib/a.mjs", "bin/b", "tests/a.test.mjs"], dir);
  assert.equal(m, `${F.commitKey("approved", "card-1")} — lib/a.mjs and 2 more files`);
  assert.ok(!m.includes("Ann"));
  assert.ok(!m.includes("card-1"));
});

test("a path git ignores is counted, not named", () => {
  assert.ok(F.commitMessage("auto", "x", ["local/ann.json", "lib/a.mjs"], dir).endsWith(" — lib/a.mjs and 1 more file"));
  assert.equal(F.commitMessage("auto", "x", ["local/ann.json"], dir), F.commitKey("auto", "x"));
});

test("outside a git repo no path is named", () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "fix-commit-none-"));
  assert.equal(F.commitMessage("auto", "x", ["lib/a.mjs"], bare), F.commitKey("auto", "x"));
  fs.rmSync(bare, { recursive: true });
});

test("the reason comes back by the reference; other subjects are left alone", () => {
  const m = F.commitMessage("approved", "card-1", ["lib/a.mjs"], dir);
  assert.equal(F.privateSubject(m), "self-improve: approved fix — Ann's reminder came late");
  assert.equal(F.privateSubject(F.commitKey("approved", "unknown")), F.commitKey("approved", "unknown"));
  assert.equal(F.privateSubject("Add a file"), "Add a file");
});

test("the notes are readable by the owner only, and a cut-off line is skipped", () => {
  assert.equal(fs.statSync(process.env.JORI_COMMIT_NOTES).mode & 0o777, 0o600);
  fs.appendFileSync(process.env.JORI_COMMIT_NOTES, '{"ref":"abc');
  assert.equal(F.readNotes().size, 1);
});

test("the commit is found again by its key", () => {
  fs.writeFileSync(path.join(dir, "a"), "1");
  git("add", "a");
  git("commit", "-qm", F.commitMessage("approved", "card-2", ["a"], dir));
  assert.equal(git("log", "--format=%s", "-F", `--grep=${F.commitKey("approved", "card-2")}`).trim(), F.commitMessage("approved", "card-2", ["a"], dir));
  fs.rmSync(dir, { recursive: true });
});
