// open-questions.test.mjs — the unanswered-question ledger.
//
// Design: an open question is re-asked until it is answered or it expires;
// questions tied to a single day (location questions) expire with that day.
// The failures that matter: a question that
// silently drops out of the ledger (never re-asked), a location question that
// keeps coming back the next day, a re-ask that files as a new question, and a
// late answer that hum-answer refuses.
//
// Run: node --test tests/open-questions.test.mjs

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// The fixture is found through HOME; an inherited JORI_HOME would point every
// write at the live installation.
delete process.env.JORI_HOME;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "open-questions-"));
process.env.JORI_DATA_DIR = dir;
process.env.SUPABASE_SERVICE_ROLE_KEY = ""; // stampRows must stay offline
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const OQ = await import("../lib/open-questions.mjs");
const { resolveHumTarget, humStateBlock } = await import("../lib/hum-reply-target.mjs");
const H = 3600e3;
const iso = (t) => new Date(t).toISOString();
const reset = () => fs.writeFileSync(OQ.LEDGER(), "");

test("an asked question stays open until answered, and folds re-asks into one", () => {
  reset();
  const t0 = Date.now() - 30 * H;
  OQ.recordAsked({ id: "q-1", question: "Sourdough baking?", lane: "dream_asks", msg_id: "m1", at: iso(t0) });
  OQ.recordAsked({ id: "q-1", question: "Coming back to this: Sourdough baking?", lane: "dream_asks", msg_id: "m2", at: iso(t0 + 21 * H) });
  const [q] = OQ.openQuestions();
  assert.equal(q.id, "q-1");
  assert.equal(q.asks, 2);
  assert.deepEqual(q.msg_ids, ["m1", "m2"]);
  assert.equal(q.original_question, "Sourdough baking?");
  assert.equal(OQ.questionForMessage("m1").id, "q-1");
  assert.ok(OQ.recordAnswered("q-1"));
  assert.equal(OQ.openQuestions().length, 0);
  assert.equal(OQ.recordAnswered("q-1"), null, "answering twice is a no-op");
});

test("re-ask schedule backs off: next day, then 2 days, then 4, then weekly", () => {
  reset();
  const now = Date.now();
  OQ.recordAsked({ id: "q-a", question: "a", lane: "ideas", at: iso(now - 19 * H) });
  OQ.recordAsked({ id: "q-b", question: "b", lane: "ideas", at: iso(now - 21 * H) });
  assert.deepEqual(OQ.dueForReask(now).map((q) => q.id), ["q-b"]);
  // q-b re-asked once: next one due 44h after that.
  OQ.recordAsked({ id: "q-b", question: "b again", lane: "ideas", at: iso(now - 40 * H) });
  assert.ok(!OQ.dueForReask(now).some((q) => q.id === "q-b"));
});

test("location questions lapse at the end of their day and are never re-asked", () => {
  reset();
  const tz = "Asia/Tokyo";
  const asked = "2023-10-20T01:00:00.000Z"; // 10:00 local
  const until = OQ.relevantUntilFor("location_context", asked, tz);
  assert.ok(until.startsWith("2023-10-20T14:59"), `end of Oct 20 local, got ${until}`);
  assert.equal(OQ.relevantUntilFor("dream_asks", asked, tz), null);
  OQ.recordAsked({ id: "q-loc", question: "Where were you at 3?", lane: "location_context", at: asked, relevant_until: until });
  const later = Date.parse("2023-10-21T03:00:00Z");
  assert.equal(OQ.openQuestions(later).length, 0);
  assert.equal(OQ.dueForReask(later).length, 0);
});

test("hum_asks and hum-improvement questions are kept but not re-asked from here", () => {
  reset();
  const now = Date.now();
  OQ.recordAsked({ id: "q-h", question: "h", lane: "hum_asks", at: iso(now - 50 * H) });
  OQ.recordAsked({ id: "q-i", question: "i", lane: "ideas", memory_hook: "hum_improvement:x", at: iso(now - 50 * H) });
  assert.equal(OQ.openQuestions(now).length, 2);
  assert.equal(OQ.dueForReask(now).length, 0);
});

test("retired questions close; the chat agent sees every open one and its route", () => {
  reset();
  const now = Date.now();
  OQ.recordAsked({ id: "q-x", question: "Old one?", lane: "ideas", msg_id: "mx", at: iso(now - 72 * H) });
  OQ.recordAsked({ id: "q-y", question: "Dropped one?", lane: "ideas", msg_id: "my", at: iso(now - 72 * H) });
  assert.ok(OQ.recordRetired("q-y", "event passed"));
  const block = humStateBlock(dir, now);
  assert.match(block, /q-x/);
  assert.doesNotMatch(block, /q-y/);
  const t = resolveHumTarget("mx", dir, now);
  assert.equal(t.kind, "question");
  assert.equal(t.route, 'hum-answer q-x "<their answer>"');
  const retired = resolveHumTarget("my", dir, now);
  assert.equal(retired.closed.status, "retired");
  assert.equal(retired.is_current_pending, false);
  assert.equal(retired.route, 'hum-answer q-y --late "<their answer>"');
  assert.deepEqual(OQ.dueForReask(now).map(q => q.id), ["q-x"]);
});

test("a direct late reply to a closed question leaves the newer pending slot and ledger alone", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oq-closed-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, "data");
  fs.mkdirSync(data);
  const env = { ...process.env, HOME: home, JORI_HOME: home, JORI_DATA_DIR: data, SUPABASE_SERVICE_ROLE_KEY: "" };
  const pending = path.join(data, "hum-pending-question.json");
  const ledger = path.join(data, "open-questions.jsonl");
  const other = JSON.stringify({ id: "new", question: "A different question?" });
  fs.writeFileSync(pending, other);
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname), "../bin/hum-answer");
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: "utf8" });
  for (const status of ["retired", "answered"]) {
    const events = [{ ev: "asked", id: status, at: iso(Date.now()), question: "Old question?", msg_id: "old" },
      { ev: status, id: status, at: iso(Date.now()) }].map(e => JSON.stringify(e)).join("\n") + "\n";
    fs.writeFileSync(ledger, events);
    fs.writeFileSync(pending, JSON.stringify({ id: status, question: "Stale pending copy" }));
    assert.equal(run(status, "No explicit route").status, 3);
    fs.writeFileSync(pending, other);
    assert.equal(run(status, "No explicit route").status, 3);
    const result = run(status, "--late", "Actual answer");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).open_question_closed, false);
    assert.equal(fs.readFileSync(pending, "utf8"), other);
    assert.equal(fs.readFileSync(ledger, "utf8"), events);
  }
  assert.equal(run("unknown", "--late", "Unrelated").status, 3);
  const captured = fs.readFileSync(path.join(data, "hum-learnings.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(captured.map(r => [r.id, r.late, r.answer]), [["retired", true, "Actual answer"], ["answered", true, "Actual answer"]]);
});

test("hum-answer files a late answer to an open question with no slot", () => {
  reset();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oq-home-"));
  const data = path.join(home, "Dev/jori/data");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "hum-pending-question.json"), "null\n");
  const env = { ...process.env, HOME: home, JORI_DATA_DIR: data, SUPABASE_SERVICE_ROLE_KEY: "" };
  fs.writeFileSync(path.join(data, "open-questions.jsonl"),
    JSON.stringify({ ev: "asked", id: "q-old", at: iso(Date.now() - 80 * H), question: "Learn to sail?", lane: "dream_asks", msg_id: "m9" }) + "\n");
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname), "../bin/hum-answer");
  const r = spawnSync(process.execPath, [bin, "q-old", "Maybe next summer"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(out.open_question_closed, true);
  const learn = JSON.parse(fs.readFileSync(path.join(data, "hum-learnings.jsonl"), "utf8").trim());
  assert.equal(learn.late, true);
  assert.equal(learn.question, "Learn to sail?");
  fs.rmSync(home, { recursive: true, force: true });
});

test("stampByQuestionId stamps every chat row carrying the question id, keeping the row's other metadata", async () => {
  const prev = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
  const calls = [];
  const rows = { "row-a": { question_id: "dsf:2023-12-10:1", choices: [1] }, "row-b": { question_id: "dsf:2023-12-10:1" } };
  const fake = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body });
    const u = new URL(url);
    if (u.searchParams.has("metadata->>question_id")) {
      assert.equal(u.searchParams.get("metadata->>question_id"), "eq.dsf:2023-12-10:1");
      return { ok: true, json: async () => Object.keys(rows).map((id) => ({ id })) };
    }
    const id = u.searchParams.get("id").replace("eq.", "");
    if (opts.method === "PATCH") { rows[id] = JSON.parse(opts.body).metadata; return { ok: true }; }
    return { ok: true, json: async () => [{ metadata: rows[id] }] };
  };
  try {
    assert.equal(await OQ.stampByQuestionId(["dsf:2023-12-10:1"], "answered", fake), 2);
    assert.equal(rows["row-a"].question_state, "answered");
    assert.deepEqual(rows["row-a"].choices, [1], "existing metadata survives");
    assert.equal(rows["row-b"].question_state, "answered");
    assert.equal(await OQ.stampByQuestionId([], "answered", fake), 0);
  } finally { if (prev === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = prev; }
});

// ── markAnswered: the one place a question's rows are marked answered (2023-12-11) ─────

function fakeChat(rows) {
  const calls = [];
  const fetchFn = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ method: opts.method || "GET", url });
    if (opts.method === "PATCH") { rows[u.searchParams.get("id").replace("eq.", "")].metadata = JSON.parse(opts.body).metadata; return { ok: true }; }
    if (u.searchParams.has("id")) { const r = rows[u.searchParams.get("id").replace("eq.", "")]; return { ok: true, json: async () => (r ? [{ metadata: r.metadata }] : []) }; }
    for (const field of ["question_id", "finding_key", "decision_ref"]) {
      const v = u.searchParams.get(`metadata->>${field}`);
      if (v !== null) return { ok: true, json: async () => Object.entries(rows).filter(([, r]) => r.metadata[field] === v.replace("eq.", "")).map(([id]) => ({ id })) };
    }
    return { ok: true, json: async () => [] };
  };
  return { fetchFn, calls };
}

test("markAnswered finds the rows by id, question id, finding key and decision ref, marks each once, and leaves a settled row alone", async () => {
  const prev = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
  try {
    const rows = {
      a: { metadata: { question_id: "q-1", choices: "{}" } },       // an earlier ask of the question
      b: { metadata: { question_id: "q-1" } },                      // its re-ask
      c: { metadata: { finding_key: "location_ask:v1" } },
      d: { metadata: { decision_ref: "improvement:7" } },
      e: { metadata: { question_id: "q-1", question_state: "dismissed" } },
      f: { metadata: { question_id: "q-other" } },
      g: { metadata: {} },                                          // named only by its id
    };
    const { fetchFn } = fakeChat(rows);
    const r = await OQ.markAnswered({ msgIds: ["g"], questionIds: ["q-1"], findingKeys: ["location_ask:v1"], decisionRefs: ["improvement:7"] }, { fetchFn });
    assert.deepEqual(r, { matched: 6, stamped: 5 });
    for (const id of ["a", "b", "c", "d", "g"]) assert.equal(rows[id].metadata.question_state, "answered", id);
    assert.equal(rows.a.metadata.choices, "{}", "a card's other metadata survives");
    assert.equal(rows.e.metadata.question_state, "dismissed", "a row already settled keeps its state");
    assert.equal(rows.f.metadata.question_state, undefined, "another question is untouched");
    const again = await OQ.markAnswered({ questionIds: ["q-1"] }, { fetchFn });
    assert.equal(again.stamped, 0, "idempotent");
    assert.deepEqual(await OQ.markAnswered({}, { fetchFn }), { matched: 0, stamped: 0 });
  } finally { if (prev === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = prev; }
});

test("markAnswered never throws, and a run with its own data dir never reaches the live rows", async () => {
  const prev = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
  try {
    const boom = async () => { throw new Error("network down"); };
    assert.deepEqual(await OQ.markAnswered({ questionIds: ["q-1"], msgIds: ["x"] }, { fetchFn: boom }), { matched: 1, stamped: 0 });
    // The real fetch inside this test's sandbox dir (JORI_DATA_DIR is a temp dir): nothing is sent.
    const r = await OQ.markAnswered({ questionIds: ["q-1"] });
    assert.equal(r.skipped, "sandbox");
    process.env.SUPABASE_SERVICE_ROLE_KEY = "";
    assert.equal((await OQ.markAnswered({ questionIds: ["q-1"] }, { fetchFn: boom })).skipped, "no key");
  } finally { if (prev === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = prev; }
});

test("backfillAnswered marks rows whose ledger or fixer record says answered in the window, and counts them", async () => {
  reset();
  const prev = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
  const dsDir = fs.mkdtempSync(path.join(dir, "ds-"));
  try {
    const now = Date.parse("2023-12-11T12:00:00Z");
    const days = (n) => new Date(now - n * 864e5).toISOString();
    OQ.recordAsked({ id: "q-new", question: "A?", lane: "dream_asks", msg_id: "m-new", at: days(3) });
    OQ.recordAsked({ id: "q-old", question: "B?", lane: "dream_asks", msg_id: "m-old", at: days(30) });
    OQ.recordAsked({ id: "q-open", question: "C?", lane: "dream_asks", msg_id: "m-open", at: days(2) });
    fs.appendFileSync(OQ.LEDGER(), JSON.stringify({ ev: "answered", id: "q-new", at: days(2), via: "hum-answer" }) + "\n");
    fs.appendFileSync(OQ.LEDGER(), JSON.stringify({ ev: "answered", id: "q-old", at: days(20), via: "hum-answer" }) + "\n");
    fs.writeFileSync(path.join(dsDir, "2023-12-10.json"), JSON.stringify({ questions: [{ n: 1, answered_at: days(1) }, { n: 2 }] }));
    fs.writeFileSync(path.join(dsDir, "2023-11-05.json"), JSON.stringify({ questions: [{ n: 1, answered_at: days(36) }] }));
    const rows = {
      "m-new": { metadata: { question_id: "q-new" } }, "m-old": { metadata: { question_id: "q-old" } }, "m-open": { metadata: { question_id: "q-open" } },
      r1: { metadata: { question_id: "dsf:2023-12-10:1" } }, r2: { metadata: { question_id: "dsf:2023-12-10:2" } },
      r3: { metadata: { question_id: "dsf:2023-11-05:1" } },
    };
    const { fetchFn } = fakeChat(rows);
    const dry = await OQ.backfillAnswered({ days: 14, dsDir, now, fetchFn, dryRun: true });
    assert.equal(dry.would_stamp, 2);
    assert.equal(rows["m-new"].metadata.question_state, undefined, "a dry run writes nothing");
    const r = await OQ.backfillAnswered({ days: 14, dsDir, now, fetchFn });
    assert.deepEqual({ ledger: r.ledger, dsf: r.dsf, stamped: r.stamped }, { ledger: 1, dsf: 1, stamped: 2 });
    assert.equal(rows["m-new"].metadata.question_state, "answered");
    assert.equal(rows.r1.metadata.question_state, "answered");
    for (const id of ["m-old", "m-open", "r2", "r3"]) assert.equal(rows[id].metadata.question_state, undefined, `${id} is outside the window or not answered`);
    assert.equal((await OQ.backfillAnswered({ days: 14, dsDir, now, fetchFn })).stamped, 0, "a second run changes nothing");
  } finally { fs.rmSync(dsDir, { recursive: true, force: true }); if (prev === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = prev; }
});
