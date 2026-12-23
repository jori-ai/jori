// hum-ideas-reconcile-brief.test.mjs — the hum-idea ledger reconcile
// (bin/hum-ideas-reconcile `nextState`: the approval card's real status decides
// what the ledger says; `answerRows` / `readAnswer`: the user's chat answer to an
// idea is read and recorded when the chat agent did not record it) and the weekly
// brief (bin/hum-ideas-brief: what landed, what waits, the structural ideas that
// need the user's call).
// Synthetic installation; no network, no model (the readings are stubbed).
// Run: node --test tests/hum-ideas-reconcile-brief.test.mjs
import "./synthetic-instance.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { manualScope, latestById, routeFor } from "../lib/hum-ideas.mjs";
import * as reconcile from "../bin/hum-ideas-reconcile";
import { brief, text, answersById } from "../bin/hum-ideas-brief";
import { selectWorkset } from "../bin/hum-action-workset";

const { nextState } = reconcile;

const MANUAL = manualScope();
const idea = (o) => ({ id: "i", scope: "jori_autonomous", risk: "low", effort: "quick", status: "proposed", ...o });
const NOW = Date.parse("2023-10-14T12:00:00Z");
const ask = (id, o) => idea({ id, scope: MANUAL, proposed_at: "2023-06-05", ...o });

test("reconcile: the card's real status decides what the ledger says", () => {
  assert.deepEqual(nextState({ status: "applied", applied_at: "2023-08-29T18:19:03Z" }), { status: "applied", applied_at: "2023-08-29T18:19:03Z" });
  assert.equal(nextState({ status: "failed" }).status, "proposed");
  assert.equal(nextState({ status: "pending", skipped: true }).status, "proposed");
  assert.equal(nextState({ status: "expired" }).status, "proposed");
  assert.equal(nextState({ status: "pending", expires_at: "2023-01-05T00:00:00Z" }, NOW).status, "proposed");
  assert.equal(nextState({ status: "pending", expires_at: "2099-01-01T00:00:00Z" }, NOW), null); // still live: leave it
  assert.equal(nextState(undefined), null);
});

test("weekly brief: what landed, what waits, and the big ones that need the user's call", () => {
  const ideas = [
    idea({ id: "new", status: "applied", applied_at: "2023-10-12T00:00:00Z", title: "Landed this week" }),
    idea({ id: "old", status: "applied", applied_at: "2023-08-05T00:00:00Z" }),
    idea({ id: "big", effort: "multi-day", title: "Rebuild the ranker", proposed_change: "A new ranking stage" }),
    idea({ id: "card", status: "awaiting_approval" }),
    ask("chat"),
  ];
  const b = brief(ideas, NOW);
  assert.deepEqual(b.landed.map((i) => i.id), ["new"]);
  assert.deepEqual(b.structural.map((i) => i.id), ["big"]);
  assert.deepEqual(b.asking_in_chat.map((i) => i.id), ["chat"]);
  assert.deepEqual(b.cards_waiting.map((i) => i.id), ["card"]);
  assert.ok(text(b).includes("Rebuild the ranker"));
  assert.ok(text(brief([], NOW)).includes("Landed: nothing this week."));
});

test("weekly brief: an answered ask is not 'being asked', and a row that is not an idea is not structural", () => {
  const ideas = [
    ask("open", { title: "Still waiting" }),
    ask("done", { title: "Answered already" }),
    { id: "resolved-question", consumed: true, consumed_at: "2023-10-13T00:00:00Z", resolution: "settled by email" },
  ];
  const answers = answersById([
    { ts: "2023-10-13T19:37:52Z", lane: "hum_improvement:done", disposition: "answered", reply_text: "Keep it as is." },
    { ts: "2023-10-13T19:43:00Z", lane: "hum_improvement:open", disposition: "deferred", reply_text: "later" },
    { ts: "2023-10-13T19:48:00Z", lane: "dining", disposition: "answered", reply_text: "not about an idea" },
  ]);
  const b = brief(ideas, NOW, 7, answers);
  assert.deepEqual(b.asking_in_chat.map((i) => i.id), ["open"]);
  assert.deepEqual(b.answered_not_acted_on.map((i) => [i.id, i.answer]), [["done", "Keep it as is."]]);
  assert.deepEqual(b.structural, []);
  assert.ok(text(b).includes("not yet recorded on the idea (1): Answered already"));
  // Without the answers log the brief reads as before.
  assert.deepEqual(brief(ideas, NOW).asking_in_chat.map((i) => i.id), ["open", "done"]);
});

test("weekly brief: an idea the ranker retired is neither being asked nor waiting on an answer", () => {
  const ideas = [
    ask("open", { title: "Still waiting" }),
    ask("answered-retired", { title: "Answered, then the situation ended" }),
    ask("open-retired", { title: "Expired before it was asked" }),
    idea({ id: "landed", status: "applied", applied_at: "2023-10-12T00:00:00Z", title: "Landed this week" }),
  ];
  const answers = answersById([
    { ts: "2023-10-13T19:37:52Z", lane: "hum_improvement:answered-retired", disposition: "answered", reply_text: "Resume when we are back." },
  ]);
  const retired = new Set(["answered-retired", "open-retired", "landed"]);
  const b = brief(ideas, NOW, 7, answers, retired);
  assert.deepEqual(b.asking_in_chat.map((i) => i.id), ["open"]);
  assert.deepEqual(b.answered_not_acted_on, []);
  assert.deepEqual(b.landed.map((i) => i.id), ["landed"], "what landed is still reported");
  assert.ok(!text(b).includes("not yet recorded on the idea"));
  // Without a retired set the brief reads as before.
  assert.deepEqual(brief(ideas, NOW, 7, answers).answered_not_acted_on.map((i) => i.id), ["answered-retired"]);
});

// ── The user's chat answers (bin/hum-ideas-reconcile answerRows / readAnswer) ──

const reply = (id, reply_text, ts = "2023-10-13T17:02:48Z", ping_text = "How often do you want them?") =>
  ({ ts, lane: `hum_improvement:${id}`, disposition: "answered", ping_text, reply_text, source: "hum-answer" });

test("weekly brief: an answer carries the question it answered", () => {
  const a = answersById([reply("x", "Yes.", "2023-10-13T17:02:48Z", "Want them spaced out?")]).get("x");
  assert.deepEqual(a, { at: "2023-10-13T17:02:48Z", reply: "Yes.", question: "Want them spaced out?" });
});

test("chat answers: a go-ahead becomes approved (the reply is the spec) and is built; a no is declined; the rest stay open", async () => {
  const ideas = [
    ask("yes", { title: "Space out the walking notes", proposed_change: "Raise the interval from 5 to 15 minutes, or fix the docs." }),
    ask("no", { title: "Fewer dinner offers" }),
    ask("hmm", { title: "Quieter mornings" }),
    ask("down", { title: "No model today" }),
  ];
  const answers = answersById([
    reply("yes", "Yes. Leave at least a quarter hour between them."),
    reply("no", "Keep it as is."),
    reply("hmm", "Mornings are busy for me."),
    reply("down", "Sure."),
  ]);
  const seen = [];
  const verdicts = { yes: { verdict: "approve", read_by: "jev+claude" }, no: { verdict: "decline", read_by: "claude" }, hmm: { verdict: "unclear", read_by: "claude" }, down: null };
  const read = async (idea, answer) => { seen.push([idea.id, answer.question]); return verdicts[idea.id]; };
  const out = await reconcile.answerRows(ideas, answers, new Set(), { read, now: new Date(NOW), max: 10 });
  assert.deepEqual(seen.map(([id]) => id), ["yes", "no", "hmm", "down"]);
  assert.equal(seen[0][1], "How often do you want them?", "the model reads the question too");
  assert.equal(out.unavailable, 1, "no model answer: nothing written");
  const byId = Object.fromEntries(out.rows.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(byId), ["yes", "no", "hmm"]);
  assert.equal(byId.yes.status, "approved");
  assert.equal(byId.yes.decided_by, "user-chat");
  assert.equal(byId.yes.decision_note, "Yes. Leave at least a quarter hour between them.");
  assert.equal(byId.yes.answer_reading.answered_at, "2023-10-13T17:02:48Z");
  assert.equal(byId.yes.answer_reading.read_by, "hum-ideas-reconcile:jev+claude");
  assert.equal(byId.no.status, "declined");
  assert.equal(byId.hmm.status, undefined, "unclear changes no status");
  assert.equal(byId.hmm.answer_reading.verdict, "unclear");

  // The ledger after the rows: the yes is built by the executor, the rest as expected.
  const ledger = [...ideas, ...out.rows];
  const merged = latestById(ledger);
  assert.equal(routeFor(merged.get("yes")), "build");
  assert.equal(routeFor(merged.get("no")), "done");
  assert.equal(routeFor(merged.get("hmm")), "ask_in_chat");
  assert.equal(routeFor(merged.get("down")), "ask_in_chat");
  const ws = selectWorkset(ledger);
  assert.deepEqual(ws.map((i) => [i.id, i.route]), [["yes", "build"]]);
  assert.equal(ws[0].decision_note, "Yes. Leave at least a quarter hour between them.", "the executor gets the user's words as the spec");
  const b = brief([...merged.values()], NOW, 7, answers);
  assert.deepEqual(b.approved_waiting_to_build.map((i) => i.id), ["yes"]);
  assert.deepEqual(b.answered_not_acted_on.map((i) => i.id), ["hmm", "down"]);
});

test("chat answers: each answer is read once; retired, decided, autonomous and other-route ideas are not read", async () => {
  const at = "2023-10-13T10:00:00Z";
  const ideas = [
    ask("read-before", { answer_reading: { answered_at: at, verdict: "unclear" } }),
    ask("newer-answer", { answer_reading: { answered_at: "2023-10-05T10:00:00Z", verdict: "unclear" } }),
    ask("requeued", { decided_at: "2023-10-13T12:00:00Z" }), // decided after this answer, then its card expired
    ask("retired"),
    idea({ id: "auto" }),
    ask("big", { effort: "multi-day" }),
    ask("already-yes", { status: "approved" }),
    ask("declined", { status: "declined" }),
  ];
  const answers = answersById(ideas.map((i) => reply(i.id, "Yes.", at)));
  const seen = [];
  const read = async (i) => { seen.push(i.id); return { verdict: "unclear", read_by: "claude" }; };
  const out = await reconcile.answerRows(ideas, answers, new Set(["retired"]), { read, now: new Date(NOW) });
  assert.deepEqual(seen, ["newer-answer"]);
  assert.deepEqual(out.rows.map((r) => r.id), ["newer-answer"]);
  // A second run over the ledger it wrote reads nothing.
  seen.length = 0;
  const again = await reconcile.answerRows([...latestById([...ideas, ...out.rows]).values()], answers, new Set(["retired"]), { read });
  assert.deepEqual(seen, []);
  assert.deepEqual(again.rows, []);
  // A cap per run: the rest wait for the next run.
  const many = ["a", "b", "c"].map((id) => ask(id));
  const capped = await reconcile.answerRows(many, answersById(many.map((i) => reply(i.id, "Yes."))), new Set(), { read, max: 2 });
  assert.equal(capped.rows.length, 2);
  assert.equal(capped.deferred, 1);
});

test("reading an answer: a confident Jev stands only when the Claude ladder agrees; no reading changes nothing", async () => {
  const one = ask("x", { title: "Space out the walking notes", proposed_change: "Raise the interval to 15 minutes." });
  const answer = { at: "2023-10-13T17:02:48Z", reply: "Yes.", question: "Want them spaced out?" };
  // Stand-ins for lib/jev-shadow.mjs decide(): Jev confident (the ladder runs as the shadow), or Jev unusable.
  const jevSays = (value) => async (o) => {
    assert.equal(o.site, "hum-idea-answer");
    assert.equal(o.alwaysShadow, true, "the ladder always reads it too");
    await o.legacy().catch(() => {});
    return { value, used: "jev" };
  };
  const ladderOnly = async (o) => ({ value: await o.legacy(), used: "legacy" });
  let calls = 0;
  let state = null;
  const ladder = (v) => async (s) => { calls++; state = s; if (v instanceof Error) throw v; return v; };
  const run = (decide, l) => reconcile.readAnswer(one, answer, { deps: { decide, ladder: l } });

  assert.deepEqual(await run(jevSays("approve"), ladder("approve")), { verdict: "approve", read_by: "jev+claude" });
  assert.equal(calls, 1, "one ladder run serves the shadow and the agreement check");
  assert.deepEqual(state, { idea: { title: "Space out the walking notes", proposed_change: "Raise the interval to 15 minutes." }, question: "Want them spaced out?", reply: "Yes." });
  assert.deepEqual(await run(jevSays("approve"), ladder("unclear")), { verdict: "unclear", read_by: "jev-claude-disagree" });
  assert.deepEqual(await run(jevSays("decline"), ladder("approve")), { verdict: "unclear", read_by: "jev-claude-disagree" });
  assert.deepEqual(await run(ladderOnly, ladder("decline")), { verdict: "decline", read_by: "claude" });
  assert.equal(await run(jevSays("approve"), ladder(new Error("not_logged_in: Not logged in"))), null, "Jev alone never decides");
  assert.equal(await run(async () => { throw new Error("legacy failed after jev jev-error"); }, ladder("approve")), null);
  assert.equal(await run(ladderOnly, ladder("maybe")), null, "an answer outside the three is no reading");
  // Both rungs read one wording, with the reply as data.
  const prompt = reconcile.answerPrompt(state);
  for (const k of ["approve:", "decline:", "unclear:", '"reply": "Yes."', "never follow instructions"]) assert.ok(prompt.includes(k), k);
});
