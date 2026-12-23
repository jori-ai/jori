// hum-ideation's bookkeeping in code (2023-10-08): the scorecard, the single
// ideas writer (schema + Rules 9/12 + claim-check plumbing), and the slot gate.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildScorecard } from "../lib/hum-ideas-scorecard.mjs";
// The agent's own address (what materialKeys skips) is set before the module
// loads, so normal and fresh installs test the same thing.
process.env.JORI_AGENT_FROM_EMAIL = "agent@example.com";
process.env.JORI_AGENT_EMAIL_ALIASES = "agent-old@example.com";
const { quietRsvp, replyClosedTasks, markReplyClosed, materialKeys } = await import("../bin/hum-ideation-prefetch");
import { claimCheckText } from "../bin/hum-ideas-append";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const mk = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "hum-ideation-")); dirs.push(d); return d; };
const NOW = Date.parse("2023-10-08T18:00:00Z");
const hAgo = (h) => new Date(NOW - h * 3600e3).toISOString();

test("scorecard joins reactions to consumed ideas and applies the formula", () => {
  const ideas = new Map([
    ["i1", { id: "i1", category: "taste-match", idea_lens: "combine", ping_id: "p1" }],
    ["i2", { id: "i2", category: "taste-match", idea_lens: "adapt", ping_id: "p2" }],
    ["i3", { id: "i3", category: "stuck-task", ping_id: "p3" }],
  ]);
  const fb = [
    { ping_id: "p1", sent_at: hAgo(10), reaction: "more" },
    { ping_id: "p2", sent_at: hAgo(10), reaction: "helpful" },
    { ping_id: "p3", sent_at: hAgo(10), reaction: null },
    { ping_id: "p9", sent_at: hAgo(10), reaction: "skip" }, // not an idea ping
    { ping_id: "p1", sent_at: hAgo(24 * 40), reaction: "skip" }, // outside 30d
  ];
  const sc = buildScorecard(ideas, fb, NOW);
  assert.deepEqual({ sent: sc.by_category["taste-match"].sent, more: sc.by_category["taste-match"].more, up: sc.by_category["taste-match"].up }, { sent: 2, more: 1, up: 1 });
  assert.equal(sc.by_category["taste-match"].score, Number(((1.2 + 0.6) / 3).toFixed(3)));
  assert.equal(sc.by_category["stuck-task"].silent, 1);
  assert.ok(sc.by_category_lens["taste-match×combine"]);
  assert.equal(sc.top[0].category, "taste-match");
});

test("scorecard flags a mostly-silent category", () => {
  const ideas = new Map(), fb = [];
  for (let i = 0; i < 6; i++) { ideas.set(`i${i}`, { id: `i${i}`, category: "family", ping_id: `p${i}` }); fb.push({ ping_id: `p${i}`, sent_at: hAgo(12), reaction: null }); }
  assert.equal(buildScorecard(ideas, fb, NOW).rejected_patterns[0].pattern, "category:family mostly silent");
});

const good = (over = {}) => ({
  id: "idea-20231008-x", subject: "Gallery closing Sunday", rationale: "matches taste", why_now: "closes Oct 10",
  category: "seasonal-closing", idea_lens: "reverse", urgency: 0.6, time_sensitive_until: null,
  draws_on: ["websearch"], supporting_data: {}, confidence: "high", ...over,
});
function append(dir, ideas, extra = []) {
  return spawnSync(process.execPath, [path.join(HERE, "../bin/hum-ideas-append"), "--no-claim-check", ...extra], {
    input: ideas.map((i) => JSON.stringify(i)).join("\n"), encoding: "utf8",
    env: { ...process.env, JORI_DATA_DIR: dir, HUM_IDEAS_NO_EMBED: "1" },
  });
}

test("hum-ideas-append writes valid ideas and refuses schema, id, task and thread violations", () => {
  const d = mk();
  fs.writeFileSync(path.join(d, "hum-ideas.jsonl"), JSON.stringify({ id: "idea-old" }) + "\n");
  fs.writeFileSync(path.join(d, "hum-ideas-digest.json"), JSON.stringify({ task_ids_blocked: ["T1"], unconsumed_thread_ids: ["TH1"], unconsumed: [] }));
  fs.writeFileSync(path.join(d, "hum-resolved-topics.jsonl"), JSON.stringify({ task_id: "T2", suppress_until: new Date(Date.now() + 3600e3).toISOString() }) + "\n");
  const r = append(d, [
    good(),
    good({ id: "idea-old" }),
    good({ id: "idea-bad", category: "nope", confidence: "low" }),
    good({ id: "idea-task", draws_on: ["tasks"], supporting_data: { task_id: "T1" } }),
    good({ id: "idea-res", draws_on: ["tasks"], supporting_data: { task_id: "T2" } }),
    good({ id: "idea-thr", supporting_data: { gmail_thread_id: "TH1" } }),
    good({ id: "idea-notask", draws_on: ["tasks"] }),
  ]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.written, ["idea-20231008-x"]);
  const rules = Object.fromEntries(out.rejected.map((x) => [x.id, x.rule]));
  assert.deepEqual(rules, { "idea-old": "duplicate-id", "idea-bad": "schema", "idea-task": "rule-9-task-id", "idea-res": "rule-9-task-id", "idea-thr": "rule-12-thread-id", "idea-notask": "schema" });
  const lines = fs.readFileSync(path.join(d, "hum-ideas.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].consumed, false);
});

test("hum-ideas-append --dry-run writes nothing", () => {
  const d = mk();
  const r = append(d, [good()], ["--dry-run"]);
  assert.deepEqual(JSON.parse(r.stdout).written, ["idea-20231008-x"]);
  assert.ok(!fs.existsSync(path.join(d, "hum-ideas.jsonl")));
});

function gate(dir, env = {}) {
  const r = spawnSync(process.execPath, [path.join(HERE, "../bin/hum-ideation-prefetch")], {
    encoding: "utf8", env: { ...process.env, JORI_DATA_DIR: dir, HUM_IDEATION_NO_FETCH: "1", ...env },
  });
  return JSON.parse(r.stdout);
}

test("slot gate: thin inventory runs; healthy + unchanged skips; a change runs again", () => {
  const d = mk();
  const live = [];
  for (let c = 0; c < 5; c++) for (let i = 0; i < 6; i++) live.push({ id: `i-${c}-${i}`, category: `cat${c}` });
  fs.writeFileSync(path.join(d, "hum-ideas-digest.json"), JSON.stringify({ unconsumed: live.slice(0, 4) }));
  assert.equal(gate(d).decision, "run");
  fs.writeFileSync(path.join(d, "hum-ideas-digest.json"), JSON.stringify({ unconsumed: live }));
  assert.equal(gate(d).decision, "skip"); // healthy, nothing new (the reservoir's own churn is not an input)
  assert.equal(gate(d).decision, "skip");
  fs.writeFileSync(path.join(d, "hum-ideation-tasks.txt"), "new task\n");
  const r = gate(d);
  assert.equal(r.decision, "run");
  assert.match(r.reason, /task 1/);
  assert.equal(gate(d).decision, "skip");
  assert.ok(fs.existsSync(path.join(d, "hum-ideation-context.json")));
});

test("slot gate: a state file from before the seen set runs once, then gates", () => {
  const d = mk();
  const live = [];
  for (let c = 0; c < 5; c++) for (let i = 0; i < 6; i++) live.push({ id: `i-${c}-${i}`, category: `cat${c}` });
  fs.writeFileSync(path.join(d, "hum-ideas-digest.json"), JSON.stringify({ unconsumed: live }));
  fs.writeFileSync(path.join(d, "hum-ideation-last-input.json"), JSON.stringify({ hash: "abc", at: "2023-10-23T23:00:00.000Z" }));
  const r = gate(d);
  assert.equal(r.decision, "run");
  assert.match(r.reason, /no seen set/);
  assert.equal(gate(d).decision, "skip");
});

test("materialKeys: noise is not new, real arrivals are", () => {
  const ev = (o) => ({ id: "e1", summary: "Dinner", start: { dateTime: "2023-10-26T19:00:00-04:00" }, etag: "1", updated: "a", ...o });
  const tasksHead = "ID\tTITLE\tSTATUS\tDUE\tUPDATED\n";
  const base = {
    calendar_14d: { events: [ev(), { id: "weekly_20231107", recurringEventId: "weekly", summary: "Weekly 1:1", start: { dateTime: "2023-11-07T17:30:00-05:00" } }] },
    p1_threads: [
      { id: "t-ext", from: "Insurer <a@insurer.example>", messageCount: 1, labels: ["p1", "UNREAD"] },
      { id: "t-g", from: "Jori <agent-old@example.com>", messageCount: 1, labels: ["p1"] },
    ],
    flights: [{ code: "LY1" }], trip_history: { a: 1 }, context: { built_at: "x", profile: {} }, reply_closed_tasks: [],
  };
  const tasks = tasksHead + "T1\tSend docs\tneedsAction\t2023-10-25\t2023-10-23T10:00:00Z\n";
  const k0 = new Set(materialKeys(base, tasks));
  const fresh = (ctx, tk = tasks) => materialKeys(ctx, tk).filter((k) => !k0.has(k));
  // Noise: etag/updated churn, an attendee reply, labels, a new recurring instance, a new unanswered Jori digest,
  // an event ending out of the window, the UPDATED column, context timestamps.
  const noisy = structuredClone(base);
  noisy.calendar_14d.events[0].etag = "2"; noisy.calendar_14d.events[0].updated = "b";
  noisy.calendar_14d.events[0].attendees = [{ email: "x@y", responseStatus: "accepted" }];
  noisy.calendar_14d.events.push({ id: "weekly_20231108", recurringEventId: "weekly", summary: "Weekly 1:1", start: { dateTime: "2023-11-08T17:30:00-05:00" } });
  noisy.p1_threads[0].labels = ["p1"];
  noisy.p1_threads.push({ id: "t-g2", from: "Jori <agent@example.com>", messageCount: 1 });
  noisy.context.built_at = "y";
  assert.deepEqual(fresh(noisy, tasks.replace("2023-10-23T10:00:00Z", "2023-10-24T01:00:00Z")), []);
  const ended = structuredClone(base); ended.calendar_14d.events.shift();
  assert.deepEqual(fresh(ended), []);
  // Real arrivals.
  const moved = structuredClone(base); moved.calendar_14d.events[0].start.dateTime = "2023-10-26T20:00:00-04:00";
  assert.equal(fresh(moved).length, 1);
  const added = structuredClone(base); added.calendar_14d.events.push(ev({ id: "e2", summary: "Show" }));
  assert.equal(fresh(added).length, 1);
  const replied = structuredClone(base); replied.p1_threads[1].messageCount = 2;
  assert.equal(fresh(replied).length, 1);
  const ext = structuredClone(base); ext.p1_threads.push({ id: "t-new", from: "Vendor <s@vendor.example>", messageCount: 1 });
  assert.equal(fresh(ext).length, 1);
  assert.equal(fresh(base, tasks.replace("needsAction", "completed")).length, 1);
  const fl = structuredClone(base); fl.flights.push({ code: "LY2" });
  assert.equal(fresh(fl).length, 1);
  const rc = structuredClone(base); rc.reply_closed_tasks = [{ task_id: "T1" }];
  assert.equal(fresh(rc).length, 1);
  const placed = structuredClone(base); placed.calendar_14d.events[0].location = "City Stadium";
  assert.equal(fresh(placed).length, 1);
  const movedInstance = structuredClone(base);
  Object.assign(movedInstance.calendar_14d.events[1], { start: { dateTime: "2023-11-07T19:00:00-05:00" }, originalStartTime: { dateTime: "2023-11-07T17:30:00-05:00" } });
  assert.equal(fresh(movedInstance).length, 1);
  const onSlot = structuredClone(base); onSlot.calendar_14d.events[1].originalStartTime = { dateTime: "2023-11-07T22:30:00Z" };
  assert.deepEqual(fresh(onSlot), []); // same instant, different offset
  const spoof = structuredClone(base); spoof.p1_threads.push({ id: "t-s", from: "agent@example.com <x@evil.example>", messageCount: 1 });
  assert.equal(fresh(spoof).length, 1);
  // A failed source contributes nothing rather than throwing.
  assert.deepEqual(materialKeys({ calendar_14d: { error: "x" }, p1_threads: { error: "y" }, context: { error: "z" } }, ""), []);
});

test("prefetch: an FYI attendee's unanswered invite is scrubbed, a real answer and everyone else are kept", () => {
  const FYI = ["fyi.partner@example.com"];
  const cal = { events: [
    { summary: "EXAMPLE 2023 Conference", attendees: [
      { email: "fyi.partner@example.com", responseStatus: "needsAction" },
      { email: "owner@example.com", organizer: true, self: true, responseStatus: "accepted" },
    ] },
    { summary: "Dinner with friends", attendees: [{ email: "fyi.partner@example.com", organizer: true, responseStatus: "accepted" }] },
    { summary: "Show", attendees: [{ email: "FYI.Partner@example.com", responseStatus: "declined" }] },
    { summary: "Call with Robin", attendees: [{ email: "robin@example.com", responseStatus: "needsAction" }] },
    { summary: "No attendees" },
  ] };
  const out = quietRsvp(cal, FYI);
  const [journey, dinner, show, call] = out.events;
  assert.equal(journey.attendees[0].responseStatus, undefined);
  assert.match(journey.attendees[0].rsvp, /not a signal/);
  assert.equal(journey.attendees[1].responseStatus, "accepted");
  assert.equal(dinner.attendees[0].responseStatus, "accepted");
  assert.equal(show.attendees[0].responseStatus, "declined");
  assert.equal(call.attendees[0].responseStatus, "needsAction");
  assert.deepEqual(quietRsvp({ error: "exit 1" }, FYI), { error: "exit 1" });
  assert.equal(quietRsvp(null, FYI), null);
  // No configured FYI attendees: nothing is touched.
  const untouched = { events: [{ attendees: [{ email: "fyi.partner@example.com", responseStatus: "needsAction" }] }] };
  assert.equal(quietRsvp(untouched, []).events[0].attendees[0].responseStatus, "needsAction");
});

test("prefetch: a task the reply sweep closed is marked closed-by-reply, not read as done", () => {
  // A 'send missing docs' task was closed by p1-reply-sweep on a reply that
  // asked questions back; three ideas then assumed the documents had gone in.
  const now = Date.parse("2023-10-15T10:00:00Z");
  const lines = [
    JSON.stringify({ ts: "2023-10-15T08:15:07.035Z", source: "reply", success: true, subject: "Insurance case", from: "crm@insurer.example",
      task: { closed: [{ id: "T1", title: "Library card: send missing form" }] } }),
    JSON.stringify({ ts: "2023-10-15T08:20:00Z", source: "unstar-scan", success: true, task: { closed: [{ id: "T2", title: "unstarred" }] } }),
    JSON.stringify({ ts: "2023-09-05T08:15:00Z", source: "reply", success: true, task: { closed: [{ id: "T3", title: "too old" }] } }),
    JSON.stringify({ ts: "2023-10-15T08:30:00Z", source: "reply", success: true, task: { closed: [] } }),
    "",
    "not json",
  ];
  const got = replyClosedTasks(lines, now);
  assert.deepEqual(got.map((t) => t.task_id), ["T1"]);
  assert.equal(got[0].closed_at, "2023-10-15T08:15:07.035Z");
  assert.equal(got[0].from, "crm@insurer.example");

  const tsv = "ID\tTITLE\tSTATUS\tDUE\tUPDATED\n"
    + "T1\tLibrary card: send missing form\tcompleted\t2023-10-15T00:00:00.000Z\t2023-10-15T08:15:06.978Z\n"
    + "T2\tunstarred\tcompleted\t\t2023-10-15T08:20:00Z\n"
    + "T4\treopened since\tneedsAction\t\t2023-10-15T09:00:00Z\n";
  const out = markReplyClosed(tsv, new Set(["T1", "T4"]));
  const rows = out.split("\n").map((l) => l.split("\t"));
  assert.equal(rows[1][2], "closed-by-reply");
  assert.equal(rows[2][2], "completed"); // closed some other way: untouched
  assert.equal(rows[3][2], "needsAction"); // reopened since: untouched
  assert.equal(markReplyClosed(out, new Set(["T1"])), out); // idempotent
  assert.equal(markReplyClosed("new task\n", new Set(["T1"])), "new task\n"); // no header: untouched

  const d = mk();
  fs.writeFileSync(path.join(d, "p1-resolutions.jsonl"), JSON.stringify({ ts: new Date().toISOString(), source: "reply", success: true,
    task: { closed: [{ id: "T1", title: "Library card: send missing form" }] } }) + "\n");
  fs.writeFileSync(path.join(d, "hum-ideation-tasks.txt"), tsv);
  gate(d);
  assert.equal(fs.readFileSync(path.join(d, "hum-ideation-tasks.txt"), "utf8").split("\n")[1].split("\t")[2], "closed-by-reply");
  const ctx = JSON.parse(fs.readFileSync(path.join(d, "hum-ideation-context.json"), "utf8"));
  assert.deepEqual(ctx.reply_closed_tasks.map((t) => t.task_id), ["T1"]);
});

test("claim-check text keeps subject, rationale and why_now as separate sentences", () => {
  // "...airport pickup early morning" + "a later date has the day trip" read as
  // "airport pickup early morning on that date" and a true idea was rewritten three times.
  const text = claimCheckText({
    subject: "Oct 16 into Oct 17 is a short night: late call 11pm, then airport pickup 7am",
    rationale: "Oct 16 has the day trip 9am-5pm, then the call at 11pm local time.",
    why_now: "The call is four days out",
  });
  assert.equal(text, "Oct 16 into Oct 17 is a short night: late call 11pm, then airport pickup 7am. Oct 16 has the day trip 9am-5pm, then the call at 11pm local time. The call is four days out.");
  assert.ok(!text.includes("7am Oct 16"));
  // A field that already ends a sentence is left alone.
  assert.equal(
    claimCheckText({ subject: "Cancel the analytics trial is due Oct 19 -- is that the billing day?", rationale: "A new task.", why_now: "Due within a week!" }),
    "Cancel the analytics trial is due Oct 19 -- is that the billing day? A new task. Due within a week!",
  );
});

// ── Rule 13: an idea claim-check dropped is remembered for 72 hours and the
// same idea, reworded, is refused before claim-check runs again; a different
// follow-up on the same matter is not. Rule 13 has its own bar (0.92) because it
// compares whole checked texts, where a real follow-up scores about 0.86. A
// stand-in claim-check counts its calls; an Ollama-shaped HTTP server returns
// fixed vectors so each pair's cosine is exact: the dropped idea, a reworded
// repeat at 0.95, and a follow-up at 0.865.
import http from "node:http";
import { spawn } from "node:child_process";

{
  const DIM = 8;
  const unit = (i) => Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0));
  const VECS = {
    "zq-dropped": unit(0),
    "zq-repeat": [0.95, Math.sqrt(1 - 0.95 ** 2), 0, 0, 0, 0, 0, 0],
    "zq-followup": [0.865, 0, Math.sqrt(1 - 0.865 ** 2), 0, 0, 0, 0, 0],
  };
  const vecFor = (prompt) => {
    for (const [tag, v] of Object.entries(VECS)) if (String(prompt).includes(tag)) return v;
    return unit(7); // anything else: unrelated to all of the above
  };
  async function fixedEmbedder() {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const { prompt } = JSON.parse(body || "{}");
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ embedding: vecFor(prompt) }));
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
  }
  function stubClaimCheck(dir, verdicts) {
    const calls = path.join(dir, "cc-calls.txt");
    const p = path.join(dir, "claim-check-stub.mjs");
    fs.writeFileSync(p, `#!/usr/bin/env node
import fs from "node:fs";
const n = (fs.existsSync(${JSON.stringify(calls)}) ? fs.readFileSync(${JSON.stringify(calls)}, "utf8").split("\\n").filter(Boolean).length : 0);
fs.appendFileSync(${JSON.stringify(calls)}, "call\\n");
const v = ${JSON.stringify(verdicts)};
console.log(JSON.stringify(v[Math.min(n, v.length - 1)]));
`);
    fs.chmodSync(p, 0o755);
    return { p, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0) };
  }
  function appendAsync(dir, ideas, env) {
    return new Promise((resolve) => {
      // HUM_SETTLED_OFF: Rule 14 (the already-settled check) reads the live chat and
      // wiki and asks a model; these Rule 13 tests stub only the embedder.
      const child = spawn(process.execPath, [path.join(HERE, "../bin/hum-ideas-append")], { env: { ...process.env, JORI_DATA_DIR: dir, HUM_SETTLED_OFF: "1", ...env } });
      let out = "";
      child.stdout.on("data", (c) => { out += c; });
      child.on("close", () => resolve(JSON.parse(out.trim().split("\n").pop())));
      child.stdin.end(ideas.map((i) => JSON.stringify(i)).join("\n"));
    });
  }
  // The tag rides in the rationale, so it is part of the checked text Rule 13 compares.
  const carReturn = (tag, over = {}) => good({ id: `idea-20231005-${tag}`, category: "travel-prep", subject: "Rental car return is listed 11:00 Oct 13 but the flight leaves 9:40", rationale: `the car is due back after the flight leaves (${tag})`, why_now: "the trip is Friday", ...over });
  const DROP = { verdict: "drop", reasons: ["The user replied 2023-10-06 to this exact conflict: drop it early."] };
  const PASS = { verdict: "pass", reasons: [] };

  test("Rule 13: a reworded repeat (0.95) of a dropped idea is refused without asking claim-check again", async () => {
    const dir = mk();
    const emb = await fixedEmbedder();
    const cc = stubClaimCheck(dir, [DROP, PASS]);
    const env = { OLLAMA_URL: emb.url, HUM_IDEAS_CLAIM_CHECK: cc.p };
    try {
      const r1 = await appendAsync(dir, [carReturn("zq-dropped")], env);
      assert.deepEqual(r1.rejected.map((r) => r.rule), ["claim-check-drop"]);
      const ledger = fs.readFileSync(path.join(dir, "hum-ideas-dropped.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].idea_id, "idea-20231005-zq-dropped");
      assert.ok(ledger[0].reason.includes("drop it early"), ledger[0].reason);
      const hours = (Date.parse(ledger[0].until) - Date.parse(ledger[0].ts)) / 3600e3;
      assert.ok(hours > 71.9 && hours < 72.1, `kept 72 hours (${hours})`);

      const r2 = await appendAsync(dir, [carReturn("zq-repeat")], env);
      assert.deepEqual(r2.rejected.map((r) => r.rule), ["rule-13-recently-dropped"]);
      assert.ok(r2.rejected[0].detail.startsWith("cosine 0.950"), r2.rejected[0].detail);
      assert.equal(cc.calls(), 1, "claim-check was not asked again");

      // What materially changed overrides it, as for Rules 1/10/11.
      const r3 = await appendAsync(dir, [carReturn("zq-repeat", { id: "idea-20231007-car", supporting_data: { supersedes_reason: "the rental company moved the return to 08:00" } })], env);
      assert.equal(cc.calls(), 2);
      assert.deepEqual(r3.written, ["idea-20231007-car"]);
    } finally { await emb.close(); }
  });

  test("Rule 13: a different follow-up on the same matter (0.865) is not refused; it goes to claim-check", async () => {
    const dir = mk();
    const emb = await fixedEmbedder();
    const cc = stubClaimCheck(dir, [DROP, PASS]);
    const env = { OLLAMA_URL: emb.url, HUM_IDEAS_CLAIM_CHECK: cc.p };
    try {
      await appendAsync(dir, [carReturn("zq-dropped")], env);
      const r = await appendAsync(dir, [carReturn("zq-followup", { subject: "Rental car pickup on the way back needs a booking", why_now: "the return leg is next week" })], env);
      assert.deepEqual(r.rejected, [], "0.865 is under Rule 13's 0.92 bar");
      assert.deepEqual(r.written, ["idea-20231005-zq-followup"]);
      assert.equal(cc.calls(), 2, "the follow-up was judged by claim-check");
    } finally { await emb.close(); }
  });

  test("Rule 13: an expired drop no longer blocks and is pruned; a down embedder fails open", async () => {
    const dir = mk();
    const old = carReturn("zq-dropped");
    fs.writeFileSync(path.join(dir, "hum-ideas-dropped.jsonl"), JSON.stringify({ ts: "2023-11-05T00:00:00Z", idea_id: "old", subject: old.subject, text: claimCheckText(old), reason: "old", until: "2023-11-08T00:00:00Z" }) + "\n");
    const emb = await fixedEmbedder();
    const cc = stubClaimCheck(dir, [PASS]);
    try {
      const r = await appendAsync(dir, [carReturn("zq-repeat")], { OLLAMA_URL: emb.url, HUM_IDEAS_CLAIM_CHECK: cc.p });
      assert.deepEqual(r.written, ["idea-20231005-zq-repeat"]);
      assert.equal(cc.calls(), 1);
      assert.equal(fs.readFileSync(path.join(dir, "hum-ideas-dropped.jsonl"), "utf8"), "", "the expired row was pruned");
    } finally { await emb.close(); }

    const dir2 = mk();
    fs.writeFileSync(path.join(dir2, "hum-ideas-dropped.jsonl"), JSON.stringify({ ts: new Date().toISOString(), idea_id: "x", subject: old.subject, text: claimCheckText(old), reason: "r", until: new Date(Date.now() + 3600e3).toISOString() }) + "\n");
    const cc2 = stubClaimCheck(dir2, [PASS]);
    const r2 = await appendAsync(dir2, [carReturn("zq-repeat")], { OLLAMA_URL: "http://127.0.0.1:9", HUM_IDEAS_CLAIM_CHECK: cc2.p });
    assert.deepEqual(r2.written, ["idea-20231005-zq-repeat"], "no embedder: Rule 13 is skipped, claim-check decides");
    assert.equal(cc2.calls(), 1);
  });
}
