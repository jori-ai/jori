// change-asks: the user's own task changes are queued for a turn that checks them,
// never asked at once; the same change is never queued twice; tap choices stay in code.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ca = require(path.join(HERE, "..", "lib", "change-asks.js"));
const BIN = path.join(HERE, "..", "bin", "projects");

const tick = { id: "pt-a1", kind: "completed", title: "Follow up on the bank", project: "project_x", due: "2026-12-07" };
const move = (from, to) => ({ id: "pt-b2", kind: "rescheduled", title: "Book the tour", project: "project_x", from, to });
const T0 = Date.parse("2026-12-07T12:00:00Z");

test("changes are queued with their facts; renames and reopens are not questions", () => {
  const s = { v: 1, items: {} };
  const r = ca.queue(s, [tick, move("2026-12-08", "2026-12-10"), { id: "pt-c3", kind: "retitled" }, { id: "pt-d4", kind: "reopened" }], { project_x: "Project X" }, T0);
  assert.deepEqual(r.queued, ["pt-a1:completed", "pt-b2:rescheduled"]);
  assert.equal(s.items["pt-b2:rescheduled"].facts, "2026-12-08->2026-12-10");
  assert.equal(s.items["pt-a1:completed"].project_name, "Project X");
});

test("the same change already asked, held or settled is known, not queued again; a new date is", () => {
  const s = { v: 1, items: {} };
  ca.queue(s, [tick, move("2026-12-08", "2026-12-10")], {}, T0);
  ca.mark(s.items["pt-a1:completed"], "settled", { note: "the bank email shows it" }, T0);
  ca.mark(s.items["pt-b2:rescheduled"], "held", {}, T0);
  const again = ca.queue(s, [tick, move("2026-12-08", "2026-12-10")], {}, T0 + 3600e3);
  assert.deepEqual(again.queued, []);
  assert.equal(again.known.length, 2);
  const later = ca.queue(s, [move("2026-12-10", "2026-12-15")], {}, T0 + 7200e3);
  assert.deepEqual(later.queued, ["pt-b2:rescheduled"]);
  const fortnight = ca.queue(s, [tick], {}, T0 + 15 * 864e5);
  assert.deepEqual(fortnight.queued, ["pt-a1:completed"]);
});

test("claim, time out once, then leave unasked; stale changes are skipped", () => {
  const s = { v: 1, items: {} };
  ca.queue(s, [tick], {}, T0);
  assert.equal(ca.claim(s, T0).length, 1);
  assert.equal(ca.claim(s, T0 + 60e3).length, 0, "a fresh claim is not handed out twice");
  assert.equal(ca.claim(s, T0 + ca.CLAIM_MS + 1).length, 1, "a claim the turn never finished is offered once more");
  assert.equal(ca.claim(s, T0 + 2 * ca.CLAIM_MS + 2).length, 0);
  assert.equal(s.items["pt-a1:completed"].status, "skipped");
  const old = { v: 1, items: {} };
  ca.queue(old, [move("2026-12-01", "2026-12-02")], {}, T0);
  assert.equal(ca.claim(old, T0 + (ca.STALE_DAYS + 1) * 864e5).length, 0);
  assert.equal(old.items["pt-b2:rescheduled"].status, "skipped");
});

test("release puts a claim back when the turn could not be dispatched", () => {
  const s = { v: 1, items: {} };
  ca.queue(s, [tick], {}, T0);
  ca.claim(s, T0);
  assert.equal(ca.release(s, T0), 1);
  assert.equal(s.items["pt-a1:completed"].status, "due");
  assert.equal(ca.claim(s, T0).length, 1);
});

test("the tap choices and the card footer are code-owned", () => {
  assert.deepEqual(ca.optionsFor("completed"), ["Finished it", "Don't need it any more", "Something else|type it"]);
  assert.equal(ca.optionsFor("retitled").length, 0);
  assert.equal(ca.footer({ id: "pt-a1", kind: "completed" }), "(project task · pt-a1 · completed)");
  assert.deepEqual(ca.brief({ ...tick, ref: "pt-a1:completed" }).options, ["Finished it", "Don't need it any more", "Something else"]);
});

test("CLI: claim, items, skip; settle and send refuse an item the turn does not hold", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "change-asks-"));
  const env = { ...process.env, PROJECTS_CHANGE_ASKS_FILE: path.join(dir, "change-asks.json") };
  const s = { v: 1, items: {} };
  ca.queue(s, [tick], {}, Date.now());
  ca.save(s, env.PROJECTS_CHANGE_ASKS_FILE);
  const run = (...a) => spawnSync(process.execPath, [BIN, "change-asks", ...a], { encoding: "utf8", env });
  assert.equal(run("items").stdout.trim(), "[]");
  assert.equal(run("claim").status, 0);
  assert.equal(run("claim").status, 3, "nothing more is due");
  const items = JSON.parse(run("items").stdout);
  assert.equal(items[0].ref, "pt-a1:completed");
  assert.notEqual(run("send", "pt-zz:completed", "--text", "Q?").status, 0);
  assert.notEqual(run("settle", "pt-a1:completed", "--as", "maybe", "--note", "x").status, 0);
  assert.notEqual(run("settle", "pt-a1:completed", "--as", "reason", "--note", "x").status, 0, "a tick is done or dropped, never a reason");
  assert.equal(run("skip", "pt-a1:completed", "--note", "made and closed within the hour").status, 0);
  assert.equal(ca.load(env.PROJECTS_CHANGE_ASKS_FILE).items["pt-a1:completed"].status, "skipped");
  assert.notEqual(run("skip", "pt-a1:completed", "--note", "again").status, 0, "a closed item is not the turn's any more");
});
