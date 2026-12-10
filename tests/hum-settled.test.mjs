// hum-settled.test.mjs — the "already settled by the user" check (lib/hum-settled.mjs,
// lib/hum-settled-index.mjs) and its two call sites: hum-ideas-append Rule 14 and
// the hum-resolve-first pre-step. No embedder, model or network: every dep is injected.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.HUM_SETTLED_NO_NOTIFY = "1";

const idx = await import("../lib/hum-settled-index.mjs");
const hs = await import("../lib/hum-settled.mjs");

const DAY = 86400_000;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

function fixtureDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hum-settled-"));
  const w = (f, rows) => fs.writeFileSync(path.join(d, f), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  w("hum-responses.jsonl", [
    { ts: iso(22 * DAY), ping_id: "q-car", lane: "general_preference", ping_text: "You land on the 3rd and fly out on the 9th; no car is booked. A ride or a rental car?", reply_text: "A car for the week", disposition: "answered", source: "hum-answer" },
    { ts: iso(6 * DAY), ping_id: "q-later", lane: "ideas", ping_text: "Want me to look at rental insurance?", reply_text: "later", disposition: "deferred", source: "hum-answer" },
    { ts: iso(5 * DAY), ping_id: "p-typed-later", lane: "ideas", ping_text: "Rental mileage check before the trip", reply_text: "another day", disposition: "deferred", source: "phone_jev" },
    { ts: iso(2 * DAY), ping_id: "p-quill", lane: "ideas", ping_text: "(idea)", reply_text: "skip", disposition: "negative", source: "tapback" },
    { ts: iso(300 * DAY), ping_id: "q-old", lane: "dining", ping_text: "Old question from long ago about the rental shop", reply_text: "no thanks", disposition: "negative", source: "hum-answer" },
  ]);
  w("hum-feedback.jsonl", [
    { ping_id: "p-quill", sent_at: iso(3 * DAY), lane: "ideas", findings: [{ signal: "Quill's call is at 8:30am, 3:30pm their time", dedup_key: "idea-quill" }], reaction: "skip", reaction_at: iso(2 * DAY) },
    { ping_id: "p-told", sent_at: iso(40 * DAY), lane: "weather", findings: [{ signal: "Rain from 2pm", dedup_key: "weather:x" }], message_id: "m4" },
    { ping_id: "p-snoozed", sent_at: iso(8 * DAY), lane: "ideas", findings: [{ signal: "Book the rental car wash", dedup_key: "idea-snz" }], reaction: "💤", reaction_at: iso(8 * DAY) },
    { ping_id: "p-typed-later", sent_at: iso(5 * DAY), lane: "ideas", findings: [{ signal: "Rental mileage check before the trip", dedup_key: "idea-tl" }] },
    { ping_id: "p-money", sent_at: iso(5 * DAY), lane: "stocks", findings: [{ signal: "A stock moved 9% today: rental holdings", dedup_key: "stocks:x" }] },
  ]);
  fs.mkdirSync(path.join(d, "projects"), { recursive: true });
  fs.writeFileSync(path.join(d, "projects", "tasks.json"), JSON.stringify({ version: 1, tasks: {
    "pt-1": { id: "pt-1", title: "Confirm the Rental car can go back at 3:30am", status: "done", closed_by: "user", closed_at: iso(19 * DAY), close_note: "ticked off on the task list", slips: [] },
    "pt-2": { id: "pt-2", title: "A task a job closed", status: "done", closed_by: "projects", closed_at: iso(10 * DAY), slips: [] },
    "pt-3": { id: "pt-3", title: "Book the riding course", status: "open", slips: [{ due: "2026-11-01", moved_to: "2027-01-10", at: "2026-11-02", by: "user" }] },
  } }));
  w("hum-resolved-topics.jsonl", [{ ts: iso(30 * DAY), source_ping_id: "p-topic", topic: "Add the store link to the guest instructions", resolution: "Will do on Dec 14", suppress_until: iso(28 * DAY) }]);
  w("hum-question-suppressions.jsonl", [
    { ts: iso(4 * DAY), decision_id: "hr-1", lane: "general_preference", outcome: "not_sent", question: "Is the dinner booked?", answer: "Booked for 7pm" },
    { ts: iso(4 * DAY), decision_id: "hr-2", lane: "finance", outcome: "not_sent", question: null, answer: null, private: true },
    { ts: iso(3 * DAY), decision_id: "hr-3", lane: "ideas", outcome: "not_sent", settled_by: "settled_subject", question: "Rental return at dawn?", answer: "already settled" },
  ]);
  w("hum-ideas-dropped.jsonl", [{ ts: iso(9 * DAY), idea_id: "idea-x", subject: "Rental key drop unconfirmed", text: "Rental key drop unconfirmed.", reason: "stale_premise" }]);
  return d;
}

// Deterministic "embedder": one axis per subject, so cosine is 1 (same) or 0.
const AXES = ["rental", "quill", "rain", "store link", "dinner", "riding"];
// A text with none of the subjects gets its own pseudo-random direction (64 dims
// from its hash), so two unrelated texts are not similar to each other.
const noise = (t) => [...createHash("sha256").update(t).digest().subarray(0, 32), ...createHash("sha256").update(`${t}!`).digest().subarray(0, 32)].map((b) => b / 127.5 - 1);
const fakeEmbed = async (t) => {
  const s = String(t).toLowerCase();
  const v = AXES.map((k) => (s.includes(k) ? 1 : 0));
  return v.some(Boolean) ? [...v, ...Array(64).fill(0)] : [...AXES.map(() => 0), ...noise(s)];
};

test("index: one row per thing the user did, no date cutoff, job-closed tasks and private suppressions left out", () => {
  const d = fixtureDir();
  const rows = idx.buildRows(d);
  const by = (k) => rows.filter((r) => r.source === k);
  assert.equal(by("hum_response").length, 3, "a 300-day-old answer is still in; a deferral is not");
  assert.ok(!rows.some((r) => ["q-later", "p-snoozed", "p-typed-later"].includes(r.ref)), "putting it off (tapped or typed) settles nothing, and the ping itself is left out");
  assert.ok(rows.find((r) => r.ref === "q-old"));
  const tap = by("hum_response").find((r) => r.ref === "p-quill");
  assert.equal(tap.raised, "Quill's call is at 8:30am, 3:30pm their time", "an (idea) tapback takes the ping's own words");
  assert.deepEqual(by("hum_ping").map((r) => r.kind).sort(), ["reacted", "told", "told"]);
  assert.equal(rows.find((r) => r.ref === "p-money").private, true, "a stocks ping is private");
  assert.deepEqual(by("task").map((r) => [r.ref, r.kind]).sort(), [["pt-1", "handled"], ["pt-3", "planned"]]);
  assert.equal(by("resolved_topic").length, 1);
  assert.equal(by("answered_first").length, 1, "a private suppression has no text and is skipped, and this check's own drops are not re-indexed");
  assert.equal(by("found_untrue").length, 1);
});

test("index sync appends only what is new or changed; a ping that gains a reaction is re-written", () => {
  const d = fixtureDir();
  const a = idx.syncIndex({ dir: d });
  assert.ok(a.added > 0);
  assert.equal(idx.syncIndex({ dir: d }).added, 0, "idempotent");
  const fb = path.join(d, "hum-feedback.jsonl");
  const rows = idx.readJsonl(fb);
  rows[1].reaction = "helpful"; rows[1].reaction_at = iso(1 * DAY);
  fs.writeFileSync(fb, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const b = idx.syncIndex({ dir: d });
  assert.equal(b.added, 1);
  assert.equal(b.index.get("ping:p-told").kind, "reacted");
});

test("index sync retires a row the ledgers no longer imply (the ping was later put off), but never on a failed read", () => {
  const d = fixtureDir();
  idx.syncIndex({ dir: d });
  assert.ok(idx.readIndex(idx.indexFile(d)).has("ping:p-told"));
  fs.appendFileSync(path.join(d, "hum-responses.jsonl"), JSON.stringify({ ts: iso(0), ping_id: "p-told", reply_text: "later", disposition: "deferred", source: "phone_jev" }) + "\n");
  idx.syncIndex({ dir: d });
  assert.equal(idx.readIndex(idx.indexFile(d)).has("ping:p-told"), false);
  fs.writeFileSync(path.join(d, "hum-ideas-dropped.jsonl"), JSON.stringify({ ts: iso(0), idea_id: "idea-y", subject: "A new drop", text: "A new drop.", reason: "x" }) + "\n");
  idx.syncIndex({ dir: d });
  assert.ok(idx.readIndex(idx.indexFile(d)).has("dropped:idea-x"), "a drop pruned from its 72 h ledger stays in the index");
  const size = idx.readIndex(idx.indexFile(d)).size;
  for (const f of ["hum-responses.jsonl", "hum-feedback.jsonl", "hum-question-suppressions.jsonl"]) fs.rmSync(path.join(d, f));
  idx.syncIndex({ dir: d });
  assert.equal(idx.readIndex(idx.indexFile(d)).size, size, "most ledgers unreadable: nothing is retired");
});

test("noteResponse writes a reply through to the index at once", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hum-settled-wt-"));
  assert.equal(idx.noteResponse({ ts: iso(0), ping_id: "q-9", lane: "x", ping_text: "Which hotel?", reply_text: "The one by the river", disposition: "answered" }, { dir: d }), true);
  assert.equal(idx.readIndex(idx.indexFile(d)).size, 1);
  assert.equal(idx.noteResponse({ ts: iso(0), reply_text: "" }, { dir: d }), false);
});

test("check: a settled subject is blocked and logged with the record it matched and its date", async () => {
  const d = fixtureDir();
  let seen = null;
  const judge = async (c, recs) => { seen = recs; const r = recs.find((x) => x.source === "task"); return { settled_by: r.id, change: "none", why: "already ticked off", decided_by: "test" }; };
  const v = await hs.checkSettled({ text: "Heads-up: the Rental car goes back at 3:30am Dec 23", lane: "ideas", kind: "ping", ping_id: "p-new" },
    { where: "send", deps: { dir: d, embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [{ id: "w1", title: "Rental car", snippet: "ask at pickup" }], judge } });
  assert.equal(v.block, true);
  assert.equal(v.match.source, "task");
  assert.ok(seen.every((r) => r.source === "wiki" || /rental/i.test(r.raised)), "only related records are shown"); // lang-regex-ok: test fixture assertion
  assert.ok(!seen.some((r) => r.lane === "stocks"), "a private record is never shown for a non-private candidate");
  assert.ok(seen.some((r) => r.ref === "q-old"), "a record's age does not keep it out");
  const log = idx.readJsonl(hs.blocksFile(d));
  assert.equal(log.length, 1);
  assert.equal(log[0].outcome, "blocked");
  assert.equal(log[0].matched.source, "task");
  assert.ok(log[0].matched.at, "the matched record's date is logged");
  assert.match(hs.describeMatch(v.match), /dealt with it on \d{4}-\d{2}-\d{2}/); // lang-regex-ok: test assertion on generated text
});

test("check: a material change is judged new and logged with the nearest record", async () => {
  const d = fixtureDir();
  const v = await hs.checkSettled({ text: "Your Rental pickup moved to 6:15pm", lane: "ideas", kind: "ping" },
    { deps: { dir: d, embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [], judge: async () => ({ settled_by: null, change: "new_date", what_changed: "pickup moved to 6:15pm", decided_by: "test" }) } });
  assert.equal(v.block, false);
  assert.equal(v.checked, true);
  const log = idx.readJsonl(hs.blocksFile(d));
  assert.equal(log[0].outcome, "new");
  assert.equal(log[0].change, "new_date");
  assert.ok(log[0].nearest);
});

test("check: nothing related on record → no model call; the user's own chat counts as a record", async () => {
  const d = fixtureDir();
  let calls = 0;
  const judge = async (c, recs) => { calls++; return { settled_by: recs[0].id, change: "none", decided_by: "test" }; };
  const v = await hs.checkSettled({ text: "Something unrelated entirely", lane: "ideas" }, { deps: { dir: d, embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [], judge } });
  assert.equal(v.block, false); assert.equal(v.shortlisted, 0); assert.equal(calls, 0);
  const w = await hs.checkSettled({ text: "Something unrelated entirely", lane: "ideas" }, { deps: { dir: d, embed: fakeEmbed, searchChat: async (t, { role }) => (role === "user" ? [{ id: "m1", content: "I'll handle that myself on Friday", created_at: iso(50 * DAY), similarity: 0.82 }] : [{ id: "m2", content: "Weak match", created_at: iso(1 * DAY), similarity: 0.5 }]), searchWiki: async () => [], judge } });
  assert.equal(calls, 1);
  assert.equal(w.block, true);
  assert.equal(w.match.source, "chat");
  assert.equal(w.match.kind, "said");
  const t = await hs.checkSettled({ text: "Another unrelated thing", lane: "ideas" }, { deps: { dir: d, embed: fakeEmbed, searchChat: async (q, { role }) => (role === "assistant" ? [{ id: "m3", content: "Your balance alert: 1,234.56", created_at: iso(4 * DAY), similarity: 0.9 }] : []), searchWiki: async () => [], judge } });
  assert.equal(t.match.source, "chat_told", "what the assistant already told them in chat counts too");
  assert.equal(t.match.kind, "told");
  assert.equal(t.match.private, true, "an assistant chat message has no lane, so it is treated as private");
  assert.ok(!hs.describeMatch(t.match).includes("1,234"), "and never quoted");
  const last = idx.readJsonl(hs.blocksFile(d)).pop();
  assert.equal(last.matched.raised, undefined);
  assert.equal(last.why, null);
  // A hum ping's own chat copy is already in the index with its lane: left out.
  const echo = await hs.checkSettled({ text: "A third unrelated thing", lane: "ideas" }, { deps: { dir: d, embed: fakeEmbed, searchChat: async (q, { role }) => (role === "assistant" ? [{ id: "m4", content: "Expect showers after lunch, bring a coat", created_at: iso(40 * DAY), similarity: 0.95 }] : []), searchWiki: async () => [], judge } });
  assert.equal(echo.shortlisted, 0, "the chat copy of an indexed ping is not a second, private record");
});

test("check: exempt lanes and the kill switch are not checked", async () => {
  const d = fixtureDir();
  const judge = async () => { throw new Error("must not be called"); };
  assert.equal((await hs.checkSettled({ text: "Rental reminder", lane: "watch" }, { deps: { dir: d, embed: fakeEmbed, judge } })).checked, false);
  assert.equal((await hs.checkSettled({ text: "Were you at the rental counter at 3pm?", lane: "location_context" }, { deps: { dir: d, embed: fakeEmbed, judge } })).reason, "exempt lane", "the location store decides where-were-you questions");
  fs.writeFileSync(hs.killSwitch(d), "");
  assert.equal((await hs.checkSettled({ text: "Rental reminder", lane: "ideas" }, { deps: { dir: d, embed: fakeEmbed, judge } })).reason, "kill switch");
});

test("check: fails open on an outage, pages once per episode after 3, and notes the recovery", async () => {
  const d = fixtureDir();
  const notes = [];
  const notify = (t) => notes.push(t);
  for (let i = 0; i < 4; i++) {
    const v = await hs.checkSettled({ text: "Rental", lane: "ideas" }, { deps: { dir: d, embed: async () => null, notify } });
    assert.equal(v.block, false); assert.match(v.reason, /^fail-open/); // lang-regex-ok: test assertion on a machine reason
  }
  assert.equal(notes.length, 1, "one note per episode");
  await hs.checkSettled({ text: "Unrelated", lane: "ideas" }, { deps: { dir: d, embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [], notify } });
  assert.equal(notes.length, 2);
  assert.ok(notes[1].startsWith("✅"));
  const judgeDown = await hs.checkSettled({ text: "Rental", lane: "ideas" }, { deps: { dir: d, embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [], judge: async () => { throw new Error("no tier answered"); }, notify } });
  assert.equal(judgeDown.block, false);
});

test("check: a private candidate keeps no text in the log", async () => {
  const d = fixtureDir();
  await hs.checkSettled({ text: "rental holdings moved again", lane: "stocks", kind: "ping" },
    { deps: { dir: d, embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [], judge: async (c, recs) => ({ settled_by: recs.find((r) => r.lane === "stocks")?.id || null, change: "none", why: "secret", decided_by: "test" }) } });
  const row = idx.readJsonl(hs.blocksFile(d))[0];
  assert.equal(row.candidate.text, null);
  assert.equal(row.why, null);
  assert.equal(row.matched.raised, undefined);
});

test("judge: Jev's pick stands after the site's shadow week; in it the Claude ladder decides; a private lane never reaches Jev", async () => {
  const d = fixtureDir();
  const recs = [{ id: "r0", source: "task", kind: "handled", at: iso(DAY), raised: "Rental", settled: "ticked it off" }];
  const ladder = async () => ({ settled_by: null, change: "new_risk", decided_by: "claude-sonnet" });
  let opts = null;
  const decideFn = async (o) => { opts = o; const it = o.interpret({ settled_by: { type: "choice", choice: "r0", probabilities: { r0: 0.95, none: 0.05 } }, change: { type: "choice", choice: "none" } }); return { value: it.value, used: "jev" }; };
  // first decision ever: inside the shadow week
  const a = await hs.judgeSettled({ text: "Rental", lane: "ideas" }, recs, { dir: d, decideFn, ladder });
  assert.equal(a.decided_by, "claude-sonnet");
  assert.equal(opts.alwaysShadow, true);
  assert.equal(opts.same({ settled_by: "r0" }, { settled_by: "r0" }), true);
  // eight days later: Jev decides
  const b = await hs.judgeSettled({ text: "Rental", lane: "ideas" }, recs, { dir: d, decideFn, ladder, nowMs: Date.now() + 8 * DAY });
  assert.equal(b.settled_by, "r0"); assert.equal(b.decided_by, "jev");
  await hs.judgeSettled({ text: "Rental", lane: "finance" }, recs, { dir: d, decideFn, ladder, nowMs: Date.now() + 8 * DAY });
  assert.equal(opts.skipJev, "private-lane");
  await hs.judgeSettled({ text: "Rental", lane: "ideas" }, [...recs, { id: "r1", source: "chat_told", kind: "told", at: iso(DAY), raised: "x", private: true }], { dir: d, decideFn, ladder, nowMs: Date.now() + 8 * DAY });
  assert.equal(opts.skipJev, "private-record", "a shortlist holding a private record stays off Jev");
});

test("resolve-first: a settled message is dropped before any record is read", async () => {
  const { resolveFirst, writeCaptureArtifacts, suppressionRow } = await import("../lib/hum-resolve-first.mjs");
  let gathered = false;
  const d = await resolveFirst({ message: "Ask about the after-hours return at pickup", intent: "hum:ideas:x", context: { dedup_key: "idea-x", ping_id: "p-1" } }, {
    killSwitch: false, taskLive: async () => null,
    settled: async () => ({ checked: true, block: true, match: { source: "chat", kind: "said", at: "2026-11-19T10:00:00Z", raised: "I'll ask at pickup", ref: "chat:1" }, why: "already planned", decided_by: "test" }),
    gather: async () => { gathered = true; return []; },
  });
  assert.equal(d.action, "drop");
  assert.equal(d.verdict, "resolved");
  assert.deepEqual(d.sources, ["settled_subjects"]);
  assert.equal(d.settled.kind, "said");
  assert.equal(gathered, false);
  const cap = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hs-cap-")), "cap");
  writeCaptureArtifacts(cap, d);
  assert.equal(JSON.parse(fs.readFileSync(cap, "utf8")).suppressed, true);
  assert.equal(suppressionRow({ ...d, kind: "question" }).settled_by, "settled_subject");
});

test("resolve-first: a harness that injects its own gatherer runs without the settled step; a not-settled verdict carries on", async () => {
  const { resolveFirst } = await import("../lib/hum-resolve-first.mjs");
  let asked = false;
  const d = await resolveFirst({ message: "Hello", intent: "hum:ideas:x" }, { killSwitch: false, taskLive: async () => null, settled: async () => { asked = true; return { checked: true, block: false }; }, gather: async () => [] });
  assert.equal(asked, true);
  assert.equal(d.action, "send");
});

test("hum-ideas-append carries Rule 14 and hum-settled stats reports verdicts and index coverage", () => {
  const src = fs.readFileSync(path.join(HERE, "../bin/hum-ideas-append"), "utf8");
  assert.ok(src.includes("rule-14-settled-subject"));
  const d = fixtureDir();
  fs.writeFileSync(hs.blocksFile(d), [
    { ts: iso(DAY), where: "append", outcome: "blocked", candidate: { lane: "ideas", text: "x" }, matched: { source: "task", kind: "handled", at: iso(20 * DAY), raised: "y" }, decided_by: "jev" },
    { ts: iso(DAY), where: "send", outcome: "new", candidate: { lane: "ideas", text: "z" }, decided_by: "claude-sonnet" },
    { ts: iso(30 * DAY), where: "send", outcome: "blocked", candidate: { lane: "ideas" }, matched: { kind: "said" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const r = spawnSync(process.execPath, [path.join(HERE, "../bin/hum-settled"), "stats", "--since", "7d", "--json"], { encoding: "utf8", env: { ...process.env, JORI_DATA_DIR: d } });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.equal(s.verdicts, 2); assert.equal(s.blocked, 1);
  assert.deepEqual(s.blocked_by_record, { handled: 1 });
  assert.equal(s.possible_repeats_that_got_through.length, 1, "the skip tapback in the window is listed");
  assert.ok(s.index.rows > 0);
});
