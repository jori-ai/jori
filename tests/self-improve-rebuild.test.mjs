// self-improve-rebuild.test.mjs — an approved card that failed on a conflict is
// queued for ONE rebuild (a chat-build request), never twice, and a rebuild is
// never rebuilt again. Regression for a 2023-10-11
// card, which failed on a conflict, was never rebuilt, and let the same question
// reach the user again on 2023-10-22.
//
// Run: node --test tests/self-improve-rebuild.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canRebuild, queueCardRebuild, rebuildSpec, rebuildStatePath, queuedRebuild, withdrawQueuedRebuild } from "../lib/self-improve-rebuild.mjs";

const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "si-rebuild-test-"));
const row = (extra = {}) => ({
  id: "3f1c2a90-aaaa-bbbb-cccc-000000000001",
  item_type: "code-fix",
  summary: "Don't ask about the flat you're sleeping in",
  rationale: "What's wrong: ...",
  item_json: { files: { "bin/segment-ask": "x" } },
  ...extra,
});
const now = new Date("2023-10-26T12:00:00Z");

test("a conflicted card is queued once as a chat-build request with the brief", () => {
  const r = root();
  const out = queueCardRebuild({ root: r, row: row(), error: "bin/segment-ask changed on disk", now });
  assert.equal(out.queued, true);
  const file = path.join(r, "data/build-queue/pending", `${out.requestId}.json`);
  const req = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(req.source, "approval-rebuild");
  assert.equal(req.rebuild_of, row().id);
  assert.match(req.spec, /REBUILD OF AN APPROVED CARD/);
  assert.match(req.spec, /self-improve-show 3f1c2a90-aaaa-bbbb-cccc-000000000001 --full/);
  assert.match(req.spec, /bin\/segment-ask/);
  assert.ok(req.spec.length < 6000, "fits build-request's cap");
  assert.ok(JSON.parse(fs.readFileSync(rebuildStatePath(r), "utf8"))[row().id]);

  // The retry path hits the same conflict again: no second request.
  const again = queueCardRebuild({ root: r, row: row(), error: "same", now });
  assert.equal(again.queued, false);
  assert.equal(again.already, true);
  assert.equal(fs.readdirSync(path.join(r, "data/build-queue/pending")).length, 1);
});

test("a rebuild runs on the model the user named for the build behind the card", () => {
  const r = root();
  const done = path.join(r, "data/build-queue/done");
  fs.mkdirSync(done, { recursive: true });
  fs.writeFileSync(path.join(done, "20231224-153104-34607.json"), JSON.stringify({ id: "20231224-153104-34607", source: "chat", model: "opus", effort: "high" }));
  const card = row({ item_json: { files: { "bin/wechat": "x" }, owner_request: { build_request: "20231224-153104-34607" } } });
  const out = queueCardRebuild({ root: r, row: card, error: "bin/wechat changed on disk", now });
  assert.equal(out.queued, true);
  const req = JSON.parse(fs.readFileSync(path.join(r, "data/build-queue/pending", `${out.requestId}.json`), "utf8"));
  assert.equal(req.model, "opus");
  assert.equal(req.effort, "high");

  // A card whose build named no model (or names no build) gets none.
  const r2 = root();
  const plain = queueCardRebuild({ root: r2, row: row({ item_json: { files: { a: "1" }, owner_request: { build_request: "../../etc/x" } } }), error: "e", now });
  const req2 = JSON.parse(fs.readFileSync(path.join(r2, "data/build-queue/pending", `${plain.requestId}.json`), "utf8"));
  assert.equal("model" in req2, false);
  assert.equal("effort" in req2, false);
});

test("a rebuild that conflicts again is never rebuilt a second time", () => {
  const r = root();
  const out = queueCardRebuild({ root: r, row: row({ id: "9e9e9e9e-1", item_json: { files: { a: "1" }, rebuild_of: row().id } }), error: "e", now });
  assert.equal(out.queued, false);
  assert.equal(out.already, true);
  assert.equal(fs.existsSync(path.join(r, "data/build-queue/pending")), false);
});

test("only code-fix cards are rebuilt", () => {
  assert.equal(canRebuild(row({ item_type: "new-capability" })).ok, false);
  assert.equal(canRebuild(row({ item_type: "new-capability" })).already, undefined);
  assert.equal(canRebuild(row()).ok, true);
});

test("a long rationale is truncated so the brief stays small", () => {
  const spec = rebuildSpec(row({ rationale: "x".repeat(10_000) }), "conflict");
  assert.ok(spec.length < 4000);
});

test("never throws: an unwritable root reports why", () => {
  const out = queueCardRebuild({ root: "/dev/null/nope", row: row(), error: "e", now });
  assert.equal(out.queued, false);
  assert.match(out.reason, /could not queue/);
});

test("a card that went in but whose tests fail is queued once for a repair, not a rebuild", () => {
  const r = root();
  const card = row({ item_json: { files: { "bin/segment-ask": "x", "tests/segment-ask.test.mjs": "y" } } });
  const out = queueCardRepair(r, card);
  assert.equal(out.queued, true);
  assert.match(out.requestId, /-rp3f1c2a90$/);
  const req = JSON.parse(fs.readFileSync(path.join(r, "data/build-queue/pending", `${out.requestId}.json`), "utf8"));
  assert.equal(req.source, "approval-rebuild", "same landing rules as a rebuild");
  assert.equal(req.kind, "repair");
  assert.equal(req.rebuild_of, card.id);
  assert.match(req.spec, /^REPAIR OF AN APPLIED CARD — approval 3f1c2a90/);
  assert.match(req.spec, /- asks once \(boom\)/);
  assert.match(req.spec, /Do not revert the change/);
  assert.match(req.spec, /Its test files: tests\/segment-ask\.test\.mjs/);
  assert.ok(req.spec.length < 6000);
  // Retried, same failure: no second request, and it says it is a repair already queued.
  const again = queueCardRepair(r, card);
  assert.equal(again.queued, false);
  assert.match(again.reason, /^repair already queued/);
});

function queueCardRepair(r, card) {
  return queueCardRebuild({ root: r, row: card, kind: "repair", error: "its tests fail: asks once (boom).", failures: ["asks once (boom)"], now });
}

// 2023-11-23: a retry said "already rebuilt once" of a rebuild that was only
// waiting in held/; and if the original then goes in, the waiting rebuild would
// come back as a second card for a live change.
test("a waiting rebuild is reported where it is, and withdrawn once the original applies", () => {
  const r = root();
  const out = queueCardRebuild({ root: r, row: row(), error: "x", now });
  const q = path.join(r, "data/build-queue");
  fs.mkdirSync(path.join(q, "held"), { recursive: true });
  fs.renameSync(path.join(q, "pending", `${out.requestId}.json`), path.join(q, "held", `${out.requestId}.json`));
  assert.deepEqual(queuedRebuild({ root: r, id: row().id }), { requestId: out.requestId, kind: "rebuild", where: "held" });
  const wd = withdrawQueuedRebuild({ root: r, id: row().id, now });
  assert.equal(wd.withdrawn, true);
  assert.equal(fs.existsSync(path.join(q, "held", `${out.requestId}.json`)), false);
  assert.equal(queuedRebuild({ root: r, id: row().id }).where, "withdrawn");
  // The once-rule still holds after a withdrawal.
  assert.equal(queueCardRebuild({ root: r, row: row(), error: "x", now }).queued, false);
  assert.equal(withdrawQueuedRebuild({ root: r, id: row().id, now }).withdrawn, false);
});

test("a running rebuild is never withdrawn; no rebuild means nothing to do", () => {
  const r = root();
  const out = queueCardRebuild({ root: r, row: row(), error: "x", now });
  const q = path.join(r, "data/build-queue");
  fs.renameSync(path.join(q, "pending", `${out.requestId}.json`), path.join(q, "running", `${out.requestId}.json`));
  assert.equal(withdrawQueuedRebuild({ root: r, id: row().id, now }).withdrawn, false);
  assert.equal(fs.existsSync(path.join(q, "running", `${out.requestId}.json`)), true);
  assert.equal(queuedRebuild({ root: r, id: "nope" }), null);
  assert.equal(withdrawQueuedRebuild({ root: r, id: "nope", now }).withdrawn, false);
});
