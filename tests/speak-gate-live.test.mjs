// lib/speak-gate-live.mjs — the speak gate in front of delivery acts on its
// verdict: send / rewrite deliver, drop / digest / resolve hold a proactive
// message (recorded, never delivered), a reply is never held, and any gate
// failure delivers the original. The judge is a stand-in script.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "sgl-"));
const sink = path.join(dir, "reviews.jsonl");
process.env.SPEAK_GATE_LIVE = "1";
process.env.SPEAK_GATE_REVIEW_SINK = sink;

function fakeJudge(result) {
  const f = path.join(dir, `judge-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(f, `process.stdin.resume();process.stdin.on("end",()=>console.log(${JSON.stringify(JSON.stringify(result))}));`);
  process.env.SPEAK_GATE_BIN = f;
}
const rows = () => (existsSync(sink) ? readFileSync(sink, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

const { gateOutbound, recordReview, queueDigest } = await import("../lib/speak-gate-live.mjs");

test("send delivers as written with a review to link", async () => {
  fakeJudge({ verdict: "send", reason: "fine" });
  const r = await gateOutbound({ message: "hello", channel: "chat", sender: "cfo" });
  assert.equal(r.deliver, true);
  assert.equal(r.text, "hello");
  assert.equal(r.review.verdict, "send");
  assert.equal(r.review.original, "hello");
  assert.equal(r.review.conversation_id, "role:cfo");
});

test("rewrite delivers the gate's text and keeps the original", async () => {
  fakeJudge({ verdict: "rewrite", message: "better", reason: "clearer" });
  const r = await gateOutbound({ message: "worse", channel: "chat" });
  assert.equal(r.text, "better");
  assert.equal(r.review.verdict, "rewrite");
  assert.equal(r.review.original, "worse");
});

test("a rewrite the gate withdrew (its check found an added claim) delivers the original and records why", async () => {
  fakeJudge({ verdict: "send", reason: "Rewrite withdrawn, sent as written (nothing shows the 3pm time).",
    checks: { true: "ok", rewrite_check: { added_claim: true, added: ["the 3pm time"], contradicted: [], withdrawn: "Call at 3pm" } }, rewrite_added_claim: true });
  const r = await gateOutbound({ message: "Call this afternoon", channel: "chat" });
  assert.equal(r.text, "Call this afternoon");
  assert.equal(r.review.verdict, "send");
  assert.equal(r.review.checks.rewrite_check.added_claim, true);
  assert.equal(r.review.checks.rewrite_check.withdrawn, "Call at 3pm");
});

test("a proactive drop is held and recorded with no message id", async () => {
  fakeJudge({ verdict: "drop", reason: "nothing new" });
  const before = rows().length;
  const r = await gateOutbound({ message: "noise", channel: "chat", sender: "ops-x" });
  assert.equal(r.deliver, false);
  const added = rows().slice(before);
  assert.equal(added.length, 1);
  assert.equal(added[0].held, true);
  assert.equal(added[0].message_id, null);
  assert.equal(added[0].original, "noise");
});

test("resolve keeps what the gate found as the suggestion", async () => {
  fakeJudge({ verdict: "resolve", research_plan: "answered in email", reason: "findable" });
  const before = rows().length;
  const r = await gateOutbound({ message: "did X happen?", channel: "questions" });
  assert.equal(r.deliver, false);
  assert.equal(rows().slice(before)[0].suggestion, "answered in email");
});

test("a reply is never held", async () => {
  fakeJudge({ verdict: "drop", reason: "x" });
  const r = await gateOutbound({ message: "answer", channel: "chat", kind: "reply" });
  assert.equal(r.deliver, true);
  assert.equal(r.review.verdict, "send");
});

test("a gate error delivers the original and records the error", async () => {
  fakeJudge({ verdict: "send", reason: "gate_error:judge_unavailable:timeout" });
  const r = await gateOutbound({ message: "m", channel: "chat" });
  assert.equal(r.deliver, true);
  assert.equal(r.text, "m");
  assert.equal(r.review.verdict, "error");
});

test("a judge that prints nothing fails open", async () => {
  const f = path.join(dir, "silent.mjs");
  writeFileSync(f, "process.stdin.resume();");
  process.env.SPEAK_GATE_BIN = f;
  const r = await gateOutbound({ message: "m2", channel: "chat" });
  assert.equal(r.deliver, true);
  assert.equal(r.text, "m2");
});

test("a system alert is gated like any message (rewritten, fact-checked)", async () => {
  fakeJudge({ verdict: "rewrite", message: "🔐 Oak House back door lock is offline", reason: "clearer" });
  const r = await gateOutbound({ message: "🔐 Lock problem: the lock didn't answer it", channel: "system", intent: "lock-health" });
  assert.equal(r.skipped, undefined);
  assert.equal(r.text, "🔐 Oak House back door lock is offline");
  assert.equal(r.review.channel, "system");
});

test("a message about the gate itself is not judged by it", async () => {
  fakeJudge({ verdict: "drop", reason: "x" });
  const a = await gateOutbound({ message: "relay could not install", channel: "system", intent: "speak-gate-relay" });
  assert.equal(a.deliver, true);
  assert.equal(a.skipped, true);
  process.env.SPEAK_GATE_SELF = "1";
  try {
    const b = await gateOutbound({ message: "🔴 Max auth is DOWN", channel: "system", intent: "watchdog-alert" });
    assert.equal(b.skipped, true);
  } finally { delete process.env.SPEAK_GATE_SELF; }
});

test("recordReview links the review to the delivered row", async () => {
  const before = rows().length;
  await recordReview({ verdict: "send", original: "a" }, "11111111-1111-1111-1111-111111111111");
  assert.equal(rows().slice(before)[0].message_id, "11111111-1111-1111-1111-111111111111");
});

test("the daily summary prints held messages verbatim, in their own section, email only", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const { _internal } = require("../lib/daily-summary-render.js");
  const day = { tz: "America/New_York", held_digests: [
    { judged_at: "2026-11-11T14:05:00Z", from: "Ada (CFO)", text: "Card statement posted: $1,240\nNothing due." },
  ] };
  const html = _internal.heldDigestsHtml(day).join("\n");
  for (const want of ["Held for this summary", 'class="held-digest"', "9:05 AM", "Ada (CFO)", "$1,240<br>Nothing due."]) {
    assert.ok(html.includes(want), `missing ${want}`);
  }
  assert.deepEqual(_internal.heldDigestsHtml({}), []);
  assert.ok(_internal.heldDigestsHtml({ held_digests_error: "boom" }).join("").includes("Couldn't read the held messages"));
});

test("an email to the user is gated; a report email is never held", async () => {
  fakeJudge({ verdict: "drop", reason: "noise" });
  const p = await gateOutbound({ message: "FYI nothing changed", channel: "email", kind: "proactive" });
  assert.equal(p.deliver, false);
  const r = await gateOutbound({ message: "Morning brief text", channel: "email", kind: "report" });
  assert.equal(r.deliver, true);
  assert.equal(r.review.verdict, "send");
  assert.equal(r.review.kind, "report");
  fakeJudge({ verdict: "rewrite", message: "fixed line", reason: "wrong date" });
  const w = await gateOutbound({ message: "Report", channel: "email", kind: "report" });
  assert.equal(w.verdict, "rewrite");
  assert.equal(w.text, "fixed line");
});

test("a parked build's question is never held: a drop sends it as written", async () => {
  fakeJudge({ verdict: "drop", reason: "pipeline test" });
  const r = await gateOutbound({ message: "🛠️ a build question", channel: "chat", intent: "chat-build-question" });
  assert.equal(r.deliver, true);
  assert.equal(r.text, "🛠️ a build question");
  assert.equal(r.review.verdict, "send");
});

test("an improvement card is never held: a drop sends it as written", async () => {
  fakeJudge({ verdict: "drop", reason: "plumbing" });
  const r = await gateOutbound({ message: "🔧 a card", channel: "improvements", intent: "improvement-card" });
  assert.equal(r.deliver, true);
  assert.equal(r.text, "🔧 a card");
  assert.equal(r.review.verdict, "send");
});

test("queueDigest writes a held digest the audit skips (live false), and refuses empty text", async () => {
  const before = rows().length;
  const id = await queueDigest({ text: "  a quiet line for the summary  ", sender: "some-job" });
  const r = rows().slice(before);
  assert.equal(r.length, 1);
  assert.equal(r[0].id, id);
  assert.equal(r[0].verdict, "digest");
  assert.equal(r[0].held, true);
  assert.equal(r[0].live, false);
  assert.equal(r[0].original, "a quiet line for the summary");
  await assert.rejects(() => queueDigest({ text: "   " }));
});

test("the held list leaves the improvements channel out, in the query, and keeps rows with no channel", async () => {
  const { heldDigestsPath } = await import("../lib/speak-gate-live.mjs");
  const path1 = heldDigestsPath("2026-11-30", "2026-12-01T05:00:00.000Z");
  assert.ok(path1.includes("and=(or(channel.is.null,channel.neq.improvements),or(and(digested_on.is.null,judged_at.lt.2026-12-01T05%3A00%3A00.000Z),digested_on.eq.2026-11-30))"), path1);
  assert.ok(path1.includes("held=eq.true&verdict=eq.digest") && path1.includes("limit=100"));
  process.env.JORI_HELD_IMPROVEMENTS = "1";
  try {
    const path2 = heldDigestsPath("2026-11-30", "2026-12-01T05:00:00.000Z");
    assert.ok(!path2.includes("improvements"), path2);
    assert.ok(path2.includes("&or=(and(digested_on.is.null,judged_at.lt.2026-12-01T05%3A00%3A00.000Z),digested_on.eq.2026-11-30)"), path2);
  } finally {
    delete process.env.JORI_HELD_IMPROVEMENTS;
  }
});

test("a booking receipt (trip-review) is corrected by the gate but never held", async () => {
  const { NEVER_HELD_INTENTS } = await import("../lib/speak-gate-live.mjs");
  assert.ok(NEVER_HELD_INTENTS.has("trip-review"));
});
