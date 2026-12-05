import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as A from "../lib/promise-audit.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "promise-audit");

const msg = (id, at, content, conv = "chat") => ({ id, created_at: at, content, channel: "chat", conversation_id: conv, role: "assistant" });

test("validCommitments keeps only verbatim quotes from a message in the batch", () => {
  const batch = [msg("m1", "2026-12-01T10:00:00Z", "Done. I'll check the delivery status tomorrow morning and tell you.")];
  const out = A.validCommitments({ commitments: [
    { message_id: "m1", quote: "I'll check the delivery status tomorrow morning", what: "check delivery", by_when: "tomorrow" },
    { message_id: "m1", quote: "I will call the bank", what: "invented" },
    { message_id: "m9", quote: "I'll check the delivery status", what: "wrong id" },
  ] }, batch);
  assert.equal(out.length, 1);
  assert.equal(out[0].what, "check delivery");
  assert.equal(out[0].conversation_id, "chat");
});

test("coverFor: source message id first, then a task or watch made in the next 15 minutes", () => {
  const c = { message_id: "m1", created_at: "2026-12-01T10:00:00Z", quote: "x" };
  assert.deepEqual(A.coverFor(c, { tasks: [{ id: "pt-1", source: { message_id: "m1" }, created_at: "2026-11-01T00:00:00Z" }] }), { kind: "task", id: "pt-1", by: "source" });
  assert.deepEqual(A.coverFor(c, { tasks: [{ id: "pt-2", created_at: "2026-12-01T10:05:00Z" }] }), { kind: "task", id: "pt-2", by: "time" });
  assert.deepEqual(A.coverFor(c, { watches: [{ id: "w1", created_at: "2026-12-01T10:14:00Z" }] }), { kind: "watch", id: "w1", by: "time" });
  assert.equal(A.coverFor(c, { tasks: [{ id: "pt-3", created_at: "2026-12-01T11:00:00Z" }], watches: [{ id: "w2", created_at: "2026-12-01T09:00:00Z" }] }), null);
});

test("batches: bounded by size and count; empty messages skipped", () => {
  const ms = Array.from({ length: 10 }, (_, i) => msg(`m${i}`, "2026-12-01T10:00:00Z", "x".repeat(1000)));
  ms.push(msg("blank", "2026-12-01T10:00:00Z", "  "));
  const b = A.batches(ms, { batchChars: 2500, maxBatches: 3 });
  assert.equal(b.length, 3);
  assert.deepEqual(b.map((x) => x.length), [2, 2, 2]);
});

test("validVerdict: kept-untracked needs a verbatim quote; junk verdicts become unclear", () => {
  const ev = "- [2026-12-02] assistant: The package was delivered at 3pm, as I said I'd check.";
  assert.equal(A.validVerdict({ verdict: "kept-untracked", evidence_quote: "The package was delivered at 3pm" }, ev).verdict, "kept-untracked");
  assert.equal(A.validVerdict({ verdict: "kept-untracked", evidence_quote: "I called them" }, ev).verdict, "unclear");
  assert.equal(A.validVerdict({ verdict: "maybe" }, ev).verdict, "unclear");
  assert.equal(A.validVerdict({ verdict: "dropped", why: "nothing" }, ev).verdict, "dropped");
});

test("run end to end: uncovered promise written, watermark moved, then rechecked a day later", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-"));
  const data = path.join(dir, "data");
  fs.mkdirSync(data);
  const msgs = path.join(dir, "msgs.json");
  fs.writeFileSync(msgs, JSON.stringify([
    msg("m1", "2026-12-01T10:00:00Z", "I'll follow up with the dentist's office on Wednesday and let you know."),
    msg("m2", "2026-12-01T12:00:00Z", "Here is today's weather."),
    { ...msg("m3", "2026-12-02T09:00:00Z", "The dentist's office confirmed Thursday at 2pm."), role: "assistant" },
  ]));
  const fx = path.join(dir, "model.json");
  const env = { ...process.env, PROMISE_AUDIT_DATA_DIR: data, PROMISE_AUDIT_MESSAGES_FIXTURE: msgs, PROMISE_AUDIT_MODEL_FIXTURE: fx,
    PROMISE_AUDIT_NO_BRAKE: "1", PROMISE_AUDIT_NO_WATCHES: "1", PROMISE_AUDIT_SENT_LOG: path.join(dir, "none.jsonl"), PROJECTS_TASKS_FILE: path.join(dir, "tasks.json") };
  fs.writeFileSync(fx, JSON.stringify([{ commitments: [{ message_id: "m1", quote: "I'll follow up with the dentist's office on Wednesday", what: "follow up with dentist", by_when: "Wednesday" }] }]));
  let r = spawnSync(process.execPath, [BIN, "run", "--since", "2026-11-30T00:00:00Z"], { env: { ...env, PROMISE_AUDIT_NOW_MS: String(Date.parse("2026-12-01T13:00:00Z")) }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout);
  assert.equal(res.find.commitments, 1, r.stdout);
  assert.equal(res.find.uncovered, 1);
  assert.equal(res.recheck.due, 0);
  const rows = A.readRows(path.join(data, "promise-audit", "2026-12-01.jsonl"));
  assert.equal(rows.length, 1);
  assert.equal(A.readState(path.join(data, "promise-audit", "state.json")).through, "2026-12-02T09:00:00Z");

  fs.writeFileSync(fx, JSON.stringify([{ verdict: "kept-untracked", evidence_quote: "The dentist's office confirmed Thursday at 2pm.", why: "done" }]));
  r = spawnSync(process.execPath, [BIN, "recheck"], { env: { ...env, PROMISE_AUDIT_NOW_MS: String(Date.parse("2026-12-03T02:00:00Z")) }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const v = A.readRows(path.join(data, "promise-audit", "verdicts.jsonl"));
  assert.equal(v.length, 1);
  assert.equal(v[0].verdict, "kept-untracked");

  r = spawnSync(process.execPath, [BIN, "stats", "--json"], { env: { ...env, PROMISE_AUDIT_NOW_MS: String(Date.parse("2026-12-03T02:00:00Z")) }, encoding: "utf8" });
  const s = JSON.parse(r.stdout);
  assert.equal(s.uncovered, 1);
  assert.equal(s.kept_untracked, 1);

  fs.writeFileSync(path.join(data, ".promise-audit-off"), "");
  r = spawnSync(process.execPath, [BIN, "run"], { env, encoding: "utf8" });
  assert.match(r.stdout, /off/);
});
