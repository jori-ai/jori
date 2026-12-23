// lib/delegated-ops.mjs — the standing "someone else's job" check (no model is run:
// the runner is injected).
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dops-"));
process.env.DELEGATED_OPS_LOG = path.join(tmp, "log.jsonl");
const RULES = { rules: [{ id: "cabin-cleaning-sam", rule: "Cleaning the lake cabin between guests is Sam's, assigned automatically by the booking tool.", still_theirs: "damage and refunds", said: "Owner, 2023-01-05: \"Sam does the cleaning.\"", wiki: "feedback_cabin_cleaning" }] };
const { checkDelegated, refusal, promptFor, loadRules } = await import("../lib/delegated-ops.mjs");

const answer = (o) => async () => ({ out: JSON.stringify(o), error: null });

test("no rules: nothing is asked and nothing refused", async () => {
  process.env.DELEGATED_OPS_RULES = JSON.stringify({ rules: [] });
  let called = false;
  const r = await checkDelegated([{ id: "a", text: "anything" }], { run: async () => { called = true; return { out: "", error: null }; } });
  assert.equal(called, false);
  assert.deepEqual(r.matches, {});
  assert.equal(r.checked, true);
});

test("a match names the rule; none and unknown rule ids are not matches", async () => {
  process.env.DELEGATED_OPS_RULES = JSON.stringify(RULES);
  const r = await checkDelegated([
    { id: "a", text: "Confirm who cleans the lake cabin before Friday's guests" },
    { id: "b", text: "Guest broke the cabin window; decide on the deposit" },
    { id: "c", text: "Something else" },
  ], { run: answer({ items: [{ n: 1, rule: "cabin-cleaning-sam", why: "routine cleaning" }, { n: 2, rule: "none" }, { n: 3, rule: "made-up" }, { n: 9, rule: "cabin-cleaning-sam" }] }) });
  assert.equal(r.checked, true);
  assert.deepEqual(Object.keys(r.matches), ["a"]);
  assert.equal(r.matches.a.rule, "cabin-cleaning-sam");
  assert.match(refusal(r.matches.a), /cabin-cleaning-sam/);
  assert.match(refusal(r.matches.a), /feedback_cabin_cleaning/);
});

test("fail-open: a model error or an unparseable answer refuses nothing", async () => {
  process.env.DELEGATED_OPS_RULES = JSON.stringify(RULES);
  const e = await checkDelegated([{ id: "a", text: "x" }], { run: async () => ({ out: "", error: { kind: "timeout", message: "t" } }) });
  assert.equal(e.checked, false);
  assert.deepEqual(e.matches, {});
  const u = await checkDelegated([{ id: "a", text: "x" }], { run: async () => ({ out: "not json", error: null }) });
  assert.equal(u.checked, false);
  assert.deepEqual(u.matches, {});
});

test("DELEGATED_OPS_OFF turns the check off", async () => {
  process.env.DELEGATED_OPS_RULES = JSON.stringify(RULES);
  process.env.DELEGATED_OPS_OFF = "1";
  let called = false;
  const r = await checkDelegated([{ id: "a", text: "x" }], { run: async () => { called = true; return { out: "", error: null }; } });
  delete process.env.DELEGATED_OPS_OFF;
  assert.equal(called, false);
  assert.deepEqual(r.matches, {});
});

test("the prompt carries the rule, what stays the user's, and every item", () => {
  process.env.DELEGATED_OPS_RULES = JSON.stringify(RULES);
  const p = promptFor(loadRules(), [{ id: "a", text: "one" }, { id: "b", text: "two" }]);
  assert.match(p, /cabin-cleaning-sam/);
  assert.match(p, /damage and refunds/);
  assert.match(p, /\[1\] "one"/);
  assert.match(p, /\[2\] "two"/);
});
