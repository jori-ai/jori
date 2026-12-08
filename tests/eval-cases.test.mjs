// lib/eval-cases.mjs — behaviour cases filed at each correction (harness W5a).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-cases-"));
process.env.EVAL_CASES_ROOT = dir;
const E = await import("../lib/eval-cases.mjs");

test("a case is filed per area, cleaned, and read back in order", () => {
  const a = E.appendCase({ area: "watch", source: "watch miss", jori_did: "no reminder came", right: "remind me the day before" }, { now: Date.parse("2026-12-01T10:00:00Z") });
  const b = E.appendCase({ area: "asked-question", source: "hum-answer", input: "q1", jori_did: "Did you upload the form?", right: "I told you on Dec 1", grader: "model" }, { now: Date.parse("2026-12-05T10:00:00Z") });
  assert.ok(a && b);
  assert.equal(a.grader, "model");
  assert.match(a.id, /^ev-[0-9a-f]{10}$/);
  const mode = fs.statSync(path.join(E.casesDir(), "watch.jsonl")).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.deepEqual(E.readCases().map((r) => r.area), ["watch", "asked-question"]);
  assert.equal(E.readCases({ area: "watch" }).length, 1);
  assert.equal(E.readCases({ since: "2026-12-03T00:00:00Z" }).length, 1);
  const s = E.caseStats({ now: Date.parse("2026-12-06T00:00:00Z") });
  assert.equal(s.watch.total, 1);
  assert.equal(s.watch.week, 1);
});

test("a bad case is refused without throwing; the off switch files nothing", () => {
  assert.equal(E.appendCase({ area: "Bad Area", source: "x", jori_did: "y" }), null);
  assert.equal(E.appendCase({ area: "watch", source: "x", jori_did: "y", grader: "vibes" }), null);
  assert.throws(() => E.cleanCase({ area: "watch", jori_did: "y" }), /source/);
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  fs.writeFileSync(path.join(dir, "data", ".eval-cases-off"), "");
  assert.equal(E.appendCase({ area: "watch", source: "x", jori_did: "y" }), null);
  fs.unlinkSync(path.join(dir, "data", ".eval-cases-off"));
});

test("long fields are clipped", () => {
  const r = E.appendCase({ area: "chat-reply", source: "superseded:test", jori_did: "x".repeat(5000), right: { a: 1 } });
  assert.equal(r.jori_did.length, 4001);
  assert.equal(r.right, '{"a":1}');
});
