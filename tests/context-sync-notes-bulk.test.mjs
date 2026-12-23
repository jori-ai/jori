// context-sync-notes-bulk.test.mjs — the Apple Notes sync reads every note in
// ONE `notes dump` call. A `notes read` per note launched an osascript process
// (a new window-server client) per note every 30 min; the macOS window server
// leaked Mach ports per client until the kernel killed it (port space full)
// and the GUI session, and every LaunchAgent with it, ended.
//
// Run: node --test tests/context-sync-notes-bulk.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(path.join(ROOT, "bin/context-sync"), "utf8");
const notesCli = readFileSync(path.join(ROOT, "bin/notes"), "utf8");

function syncNotesBody() {
  const start = src.indexOf("async function syncNotes(");
  assert.ok(start >= 0, "syncNotes not found");
  const end = src.indexOf("\nasync function ", start + 1);
  return src.slice(start, end < 0 ? undefined : end);
}

test("syncNotes reads every note with one `notes dump` call", () => {
  const body = syncNotesBody();
  assert.match(body, /\["dump"/);
  assert.doesNotMatch(body, /\["read"/, "no per-note `notes read` in the sync");
  assert.equal((body.match(/await run\(/g) || []).length, 1, "exactly one CLI call per sync");
});

test("a failed dump keeps the index (no removeStale on error)", () => {
  const body = syncNotesBody();
  const bail = body.indexOf("no notes found or error.");
  const stale = body.indexOf("cm.removeStale(");
  assert.ok(bail >= 0 && stale > bail, "the error path returns before removeStale");
});

test("`notes dump` is one osascript process", () => {
  const start = notesCli.indexOf("\n  dump)");
  assert.ok(start >= 0, "notes dump command missing");
  const block = notesCli.slice(start, notesCli.indexOf("\n    ;;", start));
  assert.equal((block.match(/^\s*osascript /gm) || []).length, 1);
});
