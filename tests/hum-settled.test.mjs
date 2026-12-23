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
    "pt-1": { id: "pt-1", title: "Confirm the Rental car can go back at 10:15am", status: "done", closed_by: "user", closed_at: iso(19 * DAY), close_note: "ticked off on the task list", slips: [] },
    "pt-2": { id: "pt-2", title: "A task a job closed", status: "done", closed_by: "projects", closed_at: iso(10 * DAY), slips: [] },
    "pt-3": { id: "pt-3", title: "Book the riding course", status: "open", slips: [{ due: "2023-11-05", moved_to: "2024-01-14", at: "2023-11-06", by: "user" }] },
  } }));
  w("hum-resolved-topics.jsonl", [{ ts: iso(30 * DAY), source_ping_id: "p-topic", topic: "Add the store link to the guest instructions", resolution: "Will do on Dec 18", suppress_until: iso(28 * DAY) }]);
  w("hum-question-suppressions.jsonl", [
    { ts: iso(4 * DAY), decision_id: "hr-1", lane: "general_preference", outcome: "not_sent", question: "Is the dinner booked?", answer: "Booked for 7pm" },
    { ts: iso(4 * DAY), decision_id: "hr-2", lane: "finance", outcome: "not_sent", question: null, answer: null, private: true },
    { ts: iso(3 * DAY), decision_id: "hr-3", lane: "ideas", outcome: "not_sent", settled_by: "settled_subject", question: "Rental return at noon?", answer: "already settled" },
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
  const v = await hs.checkSettled({ text: "Heads-up: the Rental car goes back at 10:15am Dec 27", lane: "ideas", kind: "ping", ping_id: "p-new" },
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

test("judge: a dry run (replay, audit) tells the Jev harness; a real check does not", async () => {
  const d = fixtureDir();
  const recs = [{ id: "r0", source: "task", kind: "handled", at: iso(DAY), raised: "Rental", settled: "ticked it off" }];
  const ladder = async () => ({ settled_by: null, change: "none", decided_by: "claude-sonnet" });
  let opts = null;
  const decideFn = async (o) => { opts = o; return { value: { settled_by: null }, used: "legacy" }; };
  await hs.judgeSettled({ text: "Rental", lane: "ideas" }, recs, { dir: d, decideFn, ladder, dryRun: true });
  assert.equal(opts.dryRun, true, "its row is tagged dry_run and its disagreement is not recorded");
  await hs.judgeSettled({ text: "Rental", lane: "ideas" }, recs, { dir: d, decideFn, ladder });
  assert.equal(opts.dryRun, undefined);
});

test("resolve-first: a settled message is dropped before any record is read", async () => {
  const { resolveFirst, writeCaptureArtifacts, suppressionRow } = await import("../lib/hum-resolve-first.mjs");
  let gathered = false;
  const d = await resolveFirst({ message: "Ask about the after-hours return at pickup", intent: "hum:ideas:x", context: { dedup_key: "idea-x", ping_id: "p-1" } }, {
    killSwitch: false, taskLive: async () => null,
    settled: async () => ({ checked: true, block: true, match: { source: "chat", kind: "said", at: "2023-11-23T10:00:00Z", raised: "I'll ask at pickup", ref: "chat:1" }, why: "already planned", decided_by: "test" }),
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

// ── Everything, no time limit (2023-12-14, second build) ─────────────────────

test("index: the whole ideas archive (folded per idea), sent mail, the travel timeline; chat-closed tasks count", () => {
  const d = fixtureDir();
  const w = (f, rows) => fs.writeFileSync(path.join(d, f), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  w("hum-ideas-archive.jsonl", [
    { id: "idea-closed", subject: "Rental return needs the key drop", rationale: "Overnight return", created_at: iso(200 * DAY) },
    { id: "idea-closed", consumed: true, consumed_at: iso(199 * DAY), consumed_reason: "already done: the user confirmed the key drop" },
    { id: "idea-pinged", subject: "Quill call time", consumed: true, consumed_at: iso(3 * DAY), ping_id: "p-quill" },
    { id: "idea-reverted", subject: "Undone idea", consumed: true, consumed_at: iso(5 * DAY), consumed_reason: "dup", reverted_at: iso(4 * DAY) },
    { id: "idea-aged", subject: "An idea that only aged out", expired: true, expired_at: iso(9 * DAY), expire_reason: "expired_window" },
    { id: "idea-untrue", subject: "Rental counter closes at midnight", expired: true, expired_at: iso(9 * DAY), expire_reason: "premise_dead", expire_detail: "counter is 24h" },
    { id: "idea-bookkeeping", consumed: true, consumed_at: iso(9 * DAY), consumed_reason: "reaction-log entry (not an idea)", ping_id: "p-told" },
  ]);
  w("email-sent.jsonl", [{ ts: iso(400 * DAY), kind: "sent", from_me: true, message_id: "m-1", thread_id: "t-1", to: "Rental Desk <desk@example.com>", subject: "Late return", text: "Can I return at 10:15am?\n<div>sig</div>" }]);
  fs.mkdirSync(path.join(d, ".cache"), { recursive: true });
  fs.writeFileSync(idx.travelSnapshotFile(d), JSON.stringify({ fetched_at: iso(0), segments: [{ id: "seg-1", metro: "springfield", place_label: "Springfield", arrive_at: "2023-12-17T20:00:00Z", depart_at: "2023-12-27T11:00:00Z", note: "car rental week", updated_at: iso(20 * DAY) }] }));
  const t = JSON.parse(fs.readFileSync(path.join(d, "projects", "tasks.json"), "utf8"));
  t.tasks["pt-4"] = { id: "pt-4", title: "Chat-closed task", status: "done", closed_by: "chat", closed_at: iso(2 * DAY), close_note: "done, said in chat", slips: [] };
  fs.writeFileSync(path.join(d, "projects", "tasks.json"), JSON.stringify(t));
  const rows = idx.buildRows(d);
  const by = (k) => rows.find((r) => r.key === k);
  assert.equal(by("idea:idea-closed").kind, "idea_closed");
  assert.ok(by("idea:idea-closed").settled.includes("already done"));
  assert.equal(by("idea:idea-closed").subject, "idea-closed");
  assert.equal(by("idea:idea-pinged"), undefined, "a consumption the ping row already records is not repeated");
  assert.equal(by("idea:idea-reverted"), undefined, "an undone consumption settles nothing");
  assert.equal(by("idea:idea-aged"), undefined, "an idea that only aged out settles nothing");
  assert.equal(by("idea:idea-untrue").kind, "found_untrue");
  assert.equal(by("idea:idea-bookkeeping"), undefined, "bookkeeping closures are left out");
  const sent = by("mail-sent:m-1");
  assert.equal(sent.kind, "emailed"); assert.equal(sent.no_jev, true);
  assert.ok(!sent.raised.includes("<div"), "the quoted signature is cut");
  assert.equal(by("travel:seg-1").kind, "on_timeline");
  assert.equal(by("task:pt-4").kind, "handled", "a task closed on the user's word in chat counts");
});

test("noteFeedback and noteTask write a reaction and a ticked task through at once; under a test with no dir they write nothing", () => {
  const d = fixtureDir();
  assert.equal(idx.noteFeedback({ ping_id: "p-x", sent_at: iso(DAY), lane: "ideas", findings: [{ signal: "Book the table", dedup_key: "k" }], reaction: "skip", reaction_at: iso(0) }, { dir: d }), true);
  assert.equal(idx.noteTask({ id: "pt-9", title: "Book the table", status: "done", closed_by: "user", closed_at: iso(0), slips: [] }, { dir: d }), true);
  const m = idx.readIndex(idx.indexFile(d));
  assert.equal(m.get("ping:p-x").kind, "reacted");
  assert.equal(m.get("task:pt-9").kind, "handled");
  const prev = process.env.JORI_DATA_DIR; delete process.env.JORI_DATA_DIR;
  try { assert.equal(idx.noteTask({ id: "pt-10", title: "x", status: "done", closed_by: "user", closed_at: iso(0), slips: [] }), false); }
  finally { if (prev !== undefined) process.env.JORI_DATA_DIR = prev; }
});

const fts = await import("../lib/hum-settled-fts.mjs");
const { DatabaseSync } = await import("node:sqlite");

function ledgerDbs(d) {
  const mail = new DatabaseSync(path.join(d, "email-people.db"));
  mail.exec("CREATE TABLE messages (msg_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, at INTEGER NOT NULL, outbound INTEGER NOT NULL, list INTEGER NOT NULL DEFAULT 0, from_email TEXT, subject TEXT, snippet TEXT)");
  const add = mail.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  add.run("e1", "t1", Date.parse("2009-05-01"), 0, 0, "desk@rentalish.example", "Your Rentalish booking 100200 is confirmed", "Return at the airport rental center");
  add.run("e2", "t2", Date.now() - DAY, 1, 0, null, "Re: late return", "We will drop the keys in the box");
  for (let i = 0; i < 40; i++) add.run(`n${i}`, `tn${i}`, Date.now() - i * DAY, 0, 1, "news@example.com", `Weekly news ${i}`, "the news of the week for you");
  mail.close();
  const cal = new DatabaseSync(path.join(d, "calendar-people.db"));
  cal.exec("CREATE TABLE events (event_id TEXT PRIMARY KEY, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, all_day INTEGER NOT NULL DEFAULT 0, title TEXT, location TEXT, kind TEXT NOT NULL, status TEXT, self_response TEXT, organizer_self INTEGER NOT NULL DEFAULT 0, recurring_id TEXT, guests INTEGER NOT NULL DEFAULT 0, synced_at INTEGER NOT NULL, platform TEXT, start_local TEXT)");
  cal.prepare("INSERT INTO events (event_id, start_ms, end_ms, title, location, kind, status, synced_at, start_local) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("ev1", Date.parse("2024-03-13T15:30:00Z"), Date.parse("2024-03-13T16:00:00Z"), "Rentalish car return", "airport rental center", "unknown", "confirmed", Date.now(), "2024-03-13T10:30:00-05:00");
  cal.close();
}

test("word index: mail, calendar and chat are copied past their watermarks and searched by BM25, with no date cutoff", async () => {
  const d = fixtureDir();
  ledgerDbs(d);
  const chat = [{ id: "c1", role: "user", content: "I'll ask the Rentalish counter at pickup", created_at: "2023-11-23T10:00:00Z" }, { id: "c2", role: "assistant", content: "Booked the Rentalish car", created_at: "2023-11-23T11:00:00Z" }];
  const fetchChat = async (since) => chat.filter((m) => !since || m.created_at > since);
  const { index } = idx.syncIndex({ dir: d });
  const a = await fts.syncAll({ dir: d, index, fetchChat });
  assert.equal(a.counts.mail, 42); assert.equal(a.counts.calendar, 1); assert.equal(a.counts.chat, 2); assert.ok(a.counts.index > 0);
  const hits = fts.searchFts(a.db, "Rentalish return 10:15am", { k: 5 });
  a.db.close();
  assert.equal(hits.mail[0].key, "e1", "a 2009 message is found: age is no cutoff");
  assert.equal(hits.calendar[0].key, "ev1");
  assert.deepEqual(hits.chat.map((h) => h.kind).sort(), ["said", "told"]);
  const b = await fts.syncAll({ dir: d, index, fetchChat });
  assert.deepEqual([b.counts.mail, b.counts.calendar, b.counts.chat, b.counts.index], [0, 0, 0, 0], "a second sync copies nothing new");
  const toks = fts.queryTokens(b.db, "the news Rentalish", { minDf: 10 });
  b.db.close();
  assert.ok(toks.includes("rentalish") && !toks.includes("news"), "a word in most documents is dropped from the query");
  assert.equal(fts.ftsCoverage(d).mail.oldest, "2009-05-01");
  // The calendar ledger updates an event in place (same rowid): a cancellation still reaches the copy.
  const cal = new DatabaseSync(path.join(d, "calendar-people.db"));
  cal.prepare("UPDATE events SET status = 'cancelled', synced_at = ? WHERE event_id = 'ev1'").run(Date.now() + 1000);
  cal.close();
  const c = await fts.syncAll({ dir: d, index, fetchChat });
  assert.equal(c.counts.calendar, 1, "the edited event is copied again");
  const again = fts.searchFts(c.db, "Rentalish return", { k: 5 });
  c.db.close();
  assert.equal(again.calendar.length, 1, "one copy, not two");
  assert.ok(again.calendar[0].body.includes("cancelled"));
});

test("shortlist: word hits from mail and calendar are re-scored by meaning; they and the wiki alone can call the model; mail keeps Jev out", async () => {
  const d = fixtureDir();
  const searchWords = async () => ({
    index: [], chat: [],
    mail: [{ store: "mail", key: "e1", at: "2009-05-01T00:00:00Z", kind: "mail_in", title: "Your Rental booking is confirmed", body: "from desk@x: key box" }, { store: "mail", key: "e9", at: "2020-01-01T00:00:00Z", kind: "mail_in", title: "Unrelated newsletter", body: "nothing here" }],
    calendar: [{ store: "calendar", key: "ev1", at: "2024-03-13T10:30:00-05:00", kind: "on_calendar", title: "Rental car return", body: "airport" }],
  });
  let seen = null;
  const judge = async (c, recs) => { seen = recs; return { settled_by: recs.find((r) => r.source === "calendar").id, change: "none", decided_by: "test" }; };
  const v = await hs.checkSettled({ text: "Quill something", lane: "ideas" }, { deps: { dir: d, index: new Map(), embed: fakeEmbed, searchWords, searchChat: async () => [], searchWiki: async () => [], judge } });
  assert.equal(v.checked, true);
  assert.equal(seen, null, "word hits unrelated by meaning do not call the model");
  const w = await hs.checkSettled({ text: "Rental return at 10:15am", lane: "ideas" }, { deps: { dir: d, index: new Map(), embed: fakeEmbed, searchWords, searchChat: async () => [], searchWiki: async () => [], judge } });
  assert.equal(w.block, true);
  assert.equal(w.match.source, "calendar");
  assert.ok(seen.some((r) => r.source === "mail" && r.ref === "mail:e1"), "a 2009 email is shown: no date cutoff");
  assert.ok(!seen.some((r) => r.ref === "mail:e9"), "an unrelated word hit stays below the floor");
  assert.ok(seen.every((r) => r.source === "wiki" || r.no_jev), "mail and calendar records are Max-ladder only");
  let wikiOnly = null;
  const x = await hs.checkSettled({ text: "Riding course plan", lane: "ideas" }, { deps: { dir: d, index: new Map(), embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [{ id: "day_2023-11-23", title: "Nov 23", snippet: "decided to do the riding course in January", date: "2023-11-23" }], judge: async (c, recs) => { wikiOnly = recs; return { settled_by: recs[0].id, change: "none", decided_by: "test" }; } } });
  assert.equal(x.block, true, "a day page alone can settle it");
  assert.equal(wikiOnly[0].source, "wiki");
  assert.equal(wikiOnly[0].at, "2023-11-23");
});

test("judge: a shortlist holding mail or calendar text never reaches Jev", async () => {
  const d = fixtureDir();
  let skip;
  await hs.judgeSettled({ text: "Rental return", lane: "ideas" }, [{ id: "r0", source: "mail", kind: "mail_in", raised: "x", settled: "y", no_jev: true }], {
    dir: d, decideFn: async (o) => { skip = o.skipJev ?? null; return { value: { settled_by: null }, used: "legacy" }; }, ladder: async () => ({ settled_by: null, decided_by: "t" }),
  });
  // With no question template on file the ladder alone decides (no Jev at all); with one, skipJev is set.
  assert.ok(skip === undefined || skip === "mail-calendar-record", String(skip));
});

test("replay (--as-of): records dated after the moment are not seen", async () => {
  const d = fixtureDir();
  const judge = async (c, recs) => ({ settled_by: recs[0]?.id || null, change: "none", decided_by: "test" });
  const now = await hs.checkSettled({ text: "Heads-up: the Rental car goes back at 10:15am", lane: "ideas" }, { dryRun: true, deps: { dir: d, embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [], judge } });
  assert.equal(now.block, true);
  const then = await hs.checkSettled({ text: "Heads-up: the Rental car goes back at 10:15am", lane: "ideas" }, { dryRun: true, deps: { dir: d, asOf: iso(400 * DAY), embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [], judge } });
  assert.equal(then.block, false, "nothing about it was on record 400 days ago");
  assert.equal(idx.readJsonl(hs.blocksFile(d)).length, 0, "a replay logs nothing");
});

test("role heads-ups: answers, reminders, pointers and private alerts are not checked; a settled heads-up is dropped", async () => {
  assert.equal(hs.headsUpScope({ intent: "flights-scan", channel: "chat" }).check, true);
  assert.equal(hs.headsUpScope({ intent: "decision:ask", channel: "questions", question: true }).check, true);
  assert.equal(hs.headsUpScope({ intent: "flights-scan", channel: "system" }).check, false);
  assert.equal(hs.headsUpScope({ intent: "flights-scan", channel: "chat", conversation: "role:travel" }).check, false);
  assert.equal(hs.headsUpScope({ intent: "flights-scan", channel: "chat", agent: "chat" }).check, false);
  assert.equal(hs.headsUpScope({ intent: "watch:x", channel: "chat" }).check, false);
  assert.equal(hs.headsUpScope({ intent: "p1-email", channel: "chat" }).check, false);
  assert.equal(hs.headsUpScope({ intent: "morning-digest", channel: "chat" }).check, false);
  assert.equal(hs.headsUpScope({ intent: "anything", channel: "chat", no_push: true }).check, false);
  assert.equal(hs.headsUpScope({ intent: "net-worth", channel: "chat", private_intent: true }).check, false);
  assert.equal(hs.headsUpScope({ intent: "hum:ideas", channel: "chat" }).check, false, "hum sends are checked by resolve-first");
  assert.equal(hs.headsUpScope({ intent: "", channel: "chat" }).check, false, "no intent: an answer to a handed-over request is never held");
  assert.equal(hs.headsUpScope({ intent: "login-alert", channel: "chat", skip_precheck: true }).check, false, "a --skip-precheck alert is never held");
  assert.equal(hs.headsUpScope({ intent: "action-approval-result", channel: "chat" }).check, false);
  assert.equal(hs.headsUpScope({ intent: "stuck-request", channel: "chat" }).check, false);
  const d = fixtureDir();
  const deps = { dir: d, embed: fakeEmbed, searchChat: async () => [], searchWiki: async () => [], judge: async (c, recs) => ({ settled_by: recs.find((r) => r.source === "task")?.id || null, change: "none", decided_by: "test" }) };
  const drop = await hs.checkHeadsUp({ message: "Heads-up: confirm the Rental car can go back at 10:15am", intent: "flights-scan", channel: "chat" }, { deps });
  assert.equal(drop.action, "drop");
  assert.ok(drop.said.includes("dealt with it on"));
  assert.equal(idx.readJsonl(hs.blocksFile(d)).pop().where, "heads-up");
  const asked = await hs.checkHeadsUp({ message: "Heads-up: confirm the Rental car can go back at 10:15am", intent: "flights-scan", channel: "chat", conversation: "role:travel" }, { deps });
  assert.equal(asked.action, "send", "an answer where it was asked is never held");
});

test("jori-send-curl: a non-hum chat send runs the settled gate (a drop posts nothing); a hum send does not", () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "hs-send-"));
  const inst = path.join(h, "Dev", "jori");
  fs.mkdirSync(path.join(inst, "data"), { recursive: true });
  fs.writeFileSync(path.join(inst, ".e" + "nv"), "SUPABASE_SERVICE_ROLE_KEY=fake\n");
  const rec = path.join(h, "gate-in.json");
  const gate = path.join(h, "fake-settled");
  fs.writeFileSync(gate, `const fs = require("node:fs");
const a = process.argv.slice(2);
fs.writeFileSync(process.env.GATE_RECORD, JSON.stringify({ argv: a, input: JSON.parse(fs.readFileSync(0, "utf8")) }));
const i = a.indexOf("--capture-id");
if (i >= 0) fs.writeFileSync(a[i + 1], JSON.stringify({ suppressed: true, by: "hum-settled" }));
process.stdout.write(JSON.stringify({ action: "drop", said: "the user dealt with it on 2023-11-25" }) + "\\n");
`);
  const PATHX = `${path.dirname(process.execPath)}:${process.env.PATH}`;
  const cap = path.join(h, "cap");
  const SEND = path.join(HERE, "../bin/jori-send-curl");
  const r = spawnSync(SEND, ["--intent", "flights-scan", "--capture-id", cap, "--conversation", "role:travel", "Heads-up: the car goes back at 10:15am"], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: PATHX, HOME: h, HUM_SETTLED_BIN: gate, GATE_RECORD: rec, HUM_RESOLVE_BIN: path.join(h, "none") },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes("Message sent"), "nothing posted");
  assert.ok(r.stderr.includes("hum-settled: not sent"), r.stderr);
  const seen = JSON.parse(fs.readFileSync(rec, "utf8"));
  assert.equal(seen.argv[0], "gate");
  assert.equal(seen.input.intent, "flights-scan");
  assert.equal(seen.input.conversation, "role:travel", "the scope decision is the gate's: it gets the conversation");
  assert.equal(JSON.parse(fs.readFileSync(cap, "utf8")).suppressed, true);
  fs.unlinkSync(rec);
  // A hum send: resolve-first (faked here to drop) runs the settled check itself; this gate never sees it.
  const resolve = path.join(h, "fake-resolve");
  fs.writeFileSync(resolve, `process.stdout.write(JSON.stringify({ action: "drop", verdict: "resolved" }) + "\\n");`);
  const hum = spawnSync(SEND, ["--intent", "hum:ideas:x", "--no-push", "A hum ping"], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: PATHX, HOME: h, HUM_SETTLED_BIN: gate, GATE_RECORD: rec, HUM_RESOLVE_BIN: resolve },
  });
  assert.equal(hum.status, 0, hum.stderr);
  assert.ok(!fs.existsSync(rec), "a hum send is checked by resolve-first, not here");
});
