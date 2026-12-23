// wiki-guard.test.mjs — what a clean-up run may not delete, supersede or rewrite
// (lib/wiki-guard.cjs), as bin/wiki enforces it.
// Run: node --test tests/wiki-guard.test.mjs
// Isolated fixture wiki DB.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-guard-"));
fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
process.env.JORI_HOME = dir; // nothing here may write into the live data files
process.env.MEMORY_INDEX_DIR = path.join(dir, "memory");
process.env.MEMORY_INDEX_DB = path.join(dir, "memory-index.db");
process.env.MEMORY_DB_AUTHORITATIVE = "1";
delete process.env.JORI_WIKI_GUARD;

const require = createRequire(import.meta.url);
const ws = require(path.join(ROOT, "lib/wiki-store.js"));
const guard = require(path.join(ROOT, "lib/wiki-guard.cjs"));

const page = (id, type = "user") =>
  ws.savePage(id, `---\nname: ${id}\ndescription: ${id}\ntype: ${type}\n---\n\nferry timetable notes\n`, { editedBy: "chat" });
page("notes_a");
page("notes_b");
page("locked_page");
ws.setPinLocked("locked_page", true);
page("watch_page", "watch");
page("day_2023-01-05", "day");

test("who is refused what", () => {
  const locked = { id: "x", type: "user", pin_locked: 1 };
  const day = { id: "d", type: "day" };
  const plain = { id: "p", type: "user" };
  for (const op of ["save", "delete", "supersede"]) {
    assert.ok(guard.refusal(locked, op, { by: "dream-cleanup:2023-01-06", env: {} }));
    assert.ok(guard.refusal(day, op, { by: "dream-cleanup:2023-01-06", env: {} }));
    assert.equal(guard.refusal(plain, op, { by: "dream-cleanup:2023-01-06", env: {} }), null);
    assert.equal(guard.refusal(locked, op, { by: "cli:delete", env: {} }), null);
  }
  const inRun = { JORI_WIKI_GUARD: "dream" };
  assert.ok(guard.refusal(day, "delete", { by: "cli:delete", env: inRun }));
  assert.ok(guard.refusal(locked, "supersede", { by: "cli:supersede", env: inRun }));
  assert.equal(guard.refusal(locked, "save", { by: "dream:2023-01-06", env: inRun }), null);
});

test("bin/wiki refuses a protected page and keeps a deleted page's last revision", () => {
  const wiki = (args, env = {}) => spawnSync(process.execPath, [path.join(ROOT, "bin/wiki"), ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  const no = wiki(["delete", "locked_page", "--by", "dream-cleanup:2023-01-06"]);
  assert.equal(no.status, 3, no.stderr);
  assert.ok(ws.getPage("locked_page"));
  assert.equal(wiki(["delete", "day_2023-01-05"], { JORI_WIKI_GUARD: "dream" }).status, 3);
  assert.equal(wiki(["supersede", "notes_a", "watch_page", "--by", "dream-cleanup:2023-01-06"]).status, 3);
  const yes = wiki(["delete", "notes_b", "--by", "dream-cleanup:2023-01-06"], { JORI_WIKI_GUARD: "dream" });
  assert.equal(yes.status, 0, yes.stderr);
  const revs = ws.getRevisions("notes_b");
  assert.equal(revs[0].edited_by, "dream-cleanup:2023-01-06");
  assert.match(ws.getRevision("notes_b", revs[0].rev).raw_md, /ferry/);
});
