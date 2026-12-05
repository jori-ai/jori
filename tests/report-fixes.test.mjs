// lib/report-fixes.mjs and lib/speak-gate-second.mjs — the final check's
// corrections reach the report that is sent, and a part the reviewer did not
// verify is taken by a second pass. All names are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyReportFixes, parseFixes, withdrawnFinding, flagReport } from "../lib/report-fixes.mjs";
import { partsLeft, mergeSecond, secondReviewBlock } from "../lib/speak-gate-second.mjs";

const HTML = `<html><body><h2>Brief</h2><p>Dana, your host, says the stay ends Friday.</p><ul><li>Pay the Smith &amp; Sons invoice</li><li>Renew the pass</li></ul></body></html>`;

test("a span found once is swapped in place", () => {
  const r = applyReportFixes(HTML, "Dana, your host, says the stay ends Friday. → Dana told Sam, a guest, that the stay ends Friday.", { html: true });
  assert.equal(r.applied.length, 1);
  assert.equal(r.noted.length, 0);
  assert.ok(r.body.includes("<p>Dana told Sam, a guest, that the stay ends Friday.</p>"));
  assert.ok(!r.body.includes("your host"));
  assert.ok(!r.body.includes("Corrections from the final check"));
});

test("a span with an ampersand matches its escaped form and the fix is escaped", () => {
  const r = applyReportFixes(HTML, "Pay the Smith & Sons invoice → Pay the Smith & Sons <final> invoice", { html: true });
  assert.equal(r.applied.length, 1);
  assert.ok(r.body.includes("Pay the Smith &amp; Sons &lt;final&gt; invoice"));
});

test("a span found twice or not at all becomes a note at the top, and the body is otherwise untouched", () => {
  const twice = `<body><p>Call Sam today</p><p>Call Sam today</p></body>`;
  const r = applyReportFixes(twice, "Call Sam today → Call Sam tomorrow\nNot in the report at all → whatever here", { html: true });
  assert.equal(r.applied.length, 0);
  assert.equal(r.noted.length, 2);
  assert.ok(r.body.startsWith("<body><div "), "the note is the first thing in the body");
  assert.ok(r.body.includes("Where it says “Call Sam today”: Call Sam tomorrow"));
  assert.equal(r.body.split("<p>Call Sam today</p>").length - 1, 2);
});

test("a short span is never swapped blindly", () => {
  const r = applyReportFixes("<body><p>It is on Friday</p></body>", "Friday → Monday", { html: true });
  assert.equal(r.applied.length, 0);
  assert.equal(r.noted.length, 1);
});

test("a line with no arrow is kept as a note; bullets and quotes are tolerated", () => {
  const { fixes, notes } = parseFixes("- “the old line” → “the new line”\nRemove the stray fragment at the end");
  assert.deepEqual(fixes, [{ said: "the old line", should: "the new line" }]);
  assert.deepEqual(notes, ["Remove the stray fragment at the end"]);
});

test("plain text: swapped in place, unplaced fixes lead the text", () => {
  const body = "Hello,\nThe card was updated on Monday.\nThanks";
  const r = applyReportFixes(body, "The card was updated on Monday. → The card was updated on Friday.\nNothing like this → nothing", { html: false });
  assert.equal(r.applied.length, 1);
  assert.ok(r.body.includes("The card was updated on Friday."));
  assert.ok(r.body.startsWith("Corrections from the final check before this was sent:\n- Where it says “Nothing like this”: nothing"));
});

test("no fixes leaves the body byte for byte", () => {
  assert.equal(applyReportFixes(HTML, "", { html: true }).body, HTML);
});

// ─── a withdrawn correction still reaches the reader ─────────────────────

const withdrawn = (extra = {}, trueNote = "Overnight line cast the user as the guest; the email shows the user's household is the host.") =>
  ({ verdict: "send", checks: { true: trueNote, rewrite_check: { added_claim: true, added: ["wrote to the guest"], contradicted: [], withdrawn: "old → new", ...extra } } });

test("a withdrawn correction of a line the reviewer found wrong becomes a flag", () => {
  const f = withdrawnFinding(withdrawn());
  assert.ok(f && f.includes("cast the user as the guest"));
  const out = flagReport(HTML, f, { html: true });
  assert.ok(out.startsWith("<html><body><div "));
  assert.ok(out.includes("Flagged by the final check before this was sent (not corrected)"));
  assert.ok(out.includes("<p>Dana, your host, says the stay ends Friday.</p>"), "the report's own text is untouched");
});

test("no flag when nothing was withdrawn, the note is ok, or the records contradict the note", () => {
  assert.equal(withdrawnFinding({ checks: { true: "problem" } }), null);
  assert.equal(withdrawnFinding(withdrawn({}, "ok: all matches")), null);
  assert.equal(withdrawnFinding(withdrawn({ contradicted: ["the claim"] })), null);
  assert.equal(withdrawnFinding(null), null);
  assert.equal(flagReport(HTML, null, { html: true }), HTML);
});

// ─── the second review ────────────────────────────────────────────────────

test("partsLeft keeps clean, non-empty strings", () => {
  assert.deepEqual(partsLeft({ unchecked: [" the overnight email line ", "", null, "weather"] }), ["the overnight email line", "weather"]);
  assert.deepEqual(partsLeft({}), []);
  assert.deepEqual(partsLeft(null), []);
});

test("the second pass's corrections are merged with the first's", () => {
  const first = { verdict: "rewrite", message: "old task → done task", reason: "stale task", checks: { true: "task stale" }, sources: ["chat"], unchecked: ["overnight email"] };
  const second = { verdict: "rewrite", message: "Dana, your host → Dana, hosting a guest", reason: "wrong role", checks: { true: "overnight line cast the user as the guest" }, sources: ["gmail 1"], unchecked: [] };
  const m = mergeSecond(first, second, ["overnight email"]);
  assert.equal(m.verdict, "rewrite");
  assert.equal(m.message, "old task → done task\nDana, your host → Dana, hosting a guest");
  assert.deepEqual(m.sources, ["chat", "gmail 1"]);
  assert.ok(m.checks.true.includes("task stale") && m.checks.true.includes("cast the user as the guest"));
  assert.deepEqual(m.unchecked, []);
  assert.equal(m.checks.second_review.verdict, "rewrite");
});

test("a second pass that finds nothing leaves the first pass's verdict", () => {
  const first = { verdict: "send", reason: "fine", checks: { true: "ok" }, unchecked: ["weather"] };
  const second = { verdict: "send", reason: "weather matches", checks: { true: "ok" }, unchecked: [] };
  const m = mergeSecond(first, second, ["weather"]);
  assert.equal(m.verdict, "send");
  assert.equal(m.message, undefined);
  assert.deepEqual(m.unchecked, []);
});

test("a second pass that could not run keeps the first result and records why", () => {
  const first = { verdict: "rewrite", message: "a → b", reason: "x", checks: { true: "a is wrong" }, unchecked: ["news"] };
  const m = mergeSecond(first, null, ["news"], { error: "no time left" });
  assert.equal(m.verdict, "rewrite");
  assert.equal(m.message, "a → b");
  assert.deepEqual(m.unchecked, ["news"]);
  assert.equal(m.checks.second_review.error, "no time left");
});

test("the second judge is told what to verify and what is already found", () => {
  const b = secondReviewBlock(["the Airbnb line"], { reason: "stale task", checks: { true: "task stale" } });
  assert.ok(b.includes("- the Airbnb line"));
  assert.ok(b.includes("stale task"));
  assert.ok(b.includes("gog gmail get"));
});

// ─── through the gate: a report's rewrite arrives as corrections that apply ──

const dir = mkdtempSync(path.join(tmpdir(), "rfx-"));
process.env.SPEAK_GATE_LIVE = "1";
process.env.SPEAK_GATE_REVIEW_SINK = path.join(dir, "reviews.jsonl");
function fakeJudge(result) {
  const f = path.join(dir, `judge-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(f, `process.stdin.resume();process.stdin.on("end",()=>console.log(${JSON.stringify(JSON.stringify(result))}));`);
  process.env.SPEAK_GATE_BIN = f;
}
const { gateOutbound } = await import("../lib/speak-gate-live.mjs");

test("a report the gate corrects is delivered with the correction applied, never held", async () => {
  fakeJudge({ verdict: "rewrite", message: "Dana, your host, says the stay ends Friday. → Dana told Sam, a guest, that the stay ends Friday.", reason: "wrong role", checks: { true: "wrong role" }, unchecked: [] });
  const g = await gateOutbound({ message: "Dana, your host, says the stay ends Friday.", channel: "email", kind: "report", sender: "chief-of-staff" });
  assert.equal(g.deliver, true);
  assert.equal(g.verdict, "rewrite");
  const fx = applyReportFixes(HTML, g.text, { html: true });
  assert.equal(fx.applied.length, 1);
  assert.ok(fx.body.includes("Dana told Sam, a guest"));
});
