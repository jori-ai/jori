// watches.test.mjs — the trigger → action engine (lib/watches.mjs).
//
// The fixtures mirror the first three kinds of watch: "remind me to
// check my passport two days before I leave on a trip" over a synthetic
// timeline (one flight), "remind me when the
// letter from the provider arrives in the mailbox" over a USPS
// Informed Delivery scan, and a match the model can't settle, which becomes a
// hum question. Models and senders are injected; nothing leaves the process.
// Run: node --test tests/watches.test.mjs

import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watches-test-"));
process.env.WATCH_DB = path.join(dir, "memory-index.db");
process.env.WATCH_DATA_DIR = dir;
process.env.WATCH_LOG = path.join(dir, "watch.log");
process.env.WATCH_RESPONSES = path.join(dir, "hum-responses.jsonl");
process.env.WATCH_TZ = "America/New_York";
const W = await import("../lib/watches.mjs");

// Shaped like bin/travel list --json.
const SEGMENTS = [
  { id: "aa000101", metro: "paris", place_label: "12 Rue de Rivoli, Paris", arrive_at: "2023-10-05T13:40:00+00:00", depart_at: "2023-11-04T17:20:00+00:00", source: "manual" },
  { id: "aa000102", metro: "transit", place_label: "CDG→BOS (Air France)", arrive_at: "2023-11-04T22:30:00+00:00", depart_at: "2023-11-05T10:15:00+00:00", source: "flights" },
  { id: "aa000103", metro: "boston", place_label: "Boston", arrive_at: "2023-11-05T10:15:00+00:00", depart_at: "2023-11-19T21:15:00+00:00", source: "flights" },
  { id: "aa000104", metro: "transit", place_label: "BOS→LIS (TAP)", arrive_at: "2023-11-19T21:15:00+00:00", depart_at: "2023-11-20T00:25:00+00:00", source: "flights" },
  { id: "aa000105", metro: "lisbon", place_label: "Lisbon", arrive_at: "2023-11-20T00:25:00+00:00", depart_at: null, source: "flights" },
  { id: "aa000106", metro: "lisbon|boston", place_label: "Boston/Lisbon (Schrodinger)", arrive_at: "2023-12-05T17:00:00+00:00", depart_at: "2024-02-05T17:00:00+00:00", source: "manual" },
];

function fakeDeps(over = {}) {
  const calls = { sent: [], tasks: [], judged: [], asked: [], logged: [], reviews: [] };
  const deps = {
    ...W.defaultDeps,
    fetchSegments: () => SEGMENTS,
    emailEvents: () => [],
    sendChat: (text, id) => { calls.sent.push({ text, id }); },
    addTask: (t) => { calls.tasks.push(t); },
    getTask: () => null,
    dispatchAgent: async () => "dispatched",
    appendPageLog: (rule, line) => calls.logged.push(line),
    judgeMatch: async (rule, item) => { calls.judged.push(item.subject_key); return { verdict: "no_match", used: "jev" }; },
    judgeAnswer: async () => "unclear",
    askQuestion: (q) => { calls.asked.push(q); return { code: 0 }; },
    pendingQuestionOpen: () => false,
    readResponses: () => [],
    // The clock fallback, so these tests do not read this host's sleep state.
    awakeNow: (ms, tz) => W.nextAwake(ms, tz) === ms,
    // Waiting on Y: the re-check model, the calendar and the page are injected too.
    reviewJudge: async (prompt) => { calls.reviews.push(prompt); return { decision: "keep", reason: "default fake" }; },
    fetchCalendar: async () => [],
    readPage: () => null,
    ...over,
  };
  return { deps, calls };
}

function reset() {
  W.db().exec("DELETE FROM watch_rules; DELETE FROM watch_matches;");
  for (const f of ["watch-state.json", "watch-spool.jsonl"]) fs.rmSync(path.join(dir, f), { force: true });
}

const LISBON = {
  id: "passport-check-before-lisbon",
  title: "Check the passport before the Lisbon trip",
  page_id: "watch_passport_check_before_lisbon",
  trigger: { kind: "anchor", condition: "the user leaves for Lisbon", anchor: { source: "travel", field: "leave", offset_min: -2880, local_time: "09:00" } },
  action: { notify: "Two days until Lisbon: time to check the passport.", task: { title: "Check the passport's expiry" } },
  recurrence: "once",
};

const BOFA = {
  id: "bank-letter-to-insurer",
  title: "Send the Acme Bank letter to the insurer",
  trigger: { kind: "event", listens: ["email.received", "mail.piece"], condition: "The Acme Bank account confirmation letter arrives" },
  action: { notify: "The Acme Bank letter is here: send it to the insurer." },
  recurrence: "each",
};

test("event-type globs are structural prefix matches", () => {
  assert.ok(W.typeMatches(["email.*"], "email.received"));
  assert.ok(W.typeMatches(["mail.piece"], "mail.piece"));
  assert.ok(!W.typeMatches(["email.*"], "mail.piece"));
  assert.ok(W.typeMatches(["*"], "travel.metro_change"));
});

test("a bad spec is refused before anything is written", () => {
  assert.throws(() => W.normalizeSpec({ id: "X", title: "t", trigger: { kind: "event" }, action: {} }), /invalid watch spec/);
  assert.throws(() => W.normalizeSpec({ ...BOFA, trigger: { ...BOFA.trigger, listens: [] } }), /listens/);
});

test("trips: the Lisbon leg leaves at the BOS→LIS takeoff; the undecided Dec stay is not a trip", () => {
  const trips = W.buildTrips(SEGMENTS);
  const lisbon = trips.find((t) => t.metro === "lisbon");
  assert.equal(new Date(lisbon.leave_ms).toISOString(), "2023-11-19T21:15:00.000Z");
  assert.equal(lisbon.via, "BOS→LIS (TAP)");
  assert.equal(lisbon.from_metro, "boston");
  assert.ok(!trips.some((t) => t.metro.includes("|")));
});

test("two days before leaving, at 09:00 local: Fri Nov 17 09:00 EST", () => {
  const rule = W.getRule(W.upsertRule(LISBON).id);
  const lisbon = W.buildTrips(SEGMENTS).find((t) => t.metro === "lisbon");
  assert.equal(new Date(W.anchorFireMs(rule, lisbon, "America/New_York")).toISOString(), "2023-11-17T14:00:00.000Z");
  reset();
});

test("anchor watch: decided once, waits for its day, fires once, then is done", async () => {
  reset();
  W.upsertRule(LISBON);
  const { deps, calls } = fakeDeps({
    judgeMatch: async (rule, item) => { calls.judged.push(item.subject_key); return { verdict: item.data.metro === "lisbon" ? "match" : "no_match", used: "jev" }; },
  });
  await W.tick({ nowMs: Date.parse("2023-10-27T15:00:00Z"), deps });
  assert.equal(calls.sent.length, 0);
  const judgedFirst = calls.judged.length;
  assert.equal(judgedFirst, 3, "Paris (still on), boston and lisbon judged; the Schrodinger stay is not a trip");

  await W.tick({ nowMs: Date.parse("2023-11-17T13:59:00Z"), deps });
  assert.equal(calls.sent.length, 0, "08:59 — not yet");
  assert.equal(calls.judged.length, judgedFirst, "verdicts are stored, never re-asked");

  await W.tick({ nowMs: Date.parse("2023-11-17T14:01:00Z"), deps });
  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0].text, /check the passport/);
  assert.equal(calls.tasks[0].title, "Check the passport's expiry");
  assert.equal(W.getRule(LISBON.id).status, "done");
  assert.equal(calls.logged.length, 1, "the firing is written back to the watch's memory page");

  await W.tick({ nowMs: Date.parse("2023-11-17T15:00:00Z"), deps });
  assert.equal(calls.sent.length, 1, "never twice");
});

test("event watch: a 3am match is held until 08:00, then fires", async () => {
  reset();
  W.upsertRule(BOFA);
  const { deps, calls } = fakeDeps({
    judgeMatch: async (rule, item) => { calls.judged.push(item.subject_key); return { verdict: item.type === "mail.piece" ? "match" : "no_match", used: "jev" }; },
  });
  W.spoolEvents([{ type: "mail.piece", subject_key: "mail:abc:mailer-1.jpg", summary: "Physical mail piece arriving today (USPS scan of the envelope reads: ACME BANK / PO BOX 10000)", data: {} }]);
  await W.tick({ nowMs: Date.parse("2023-10-31T07:00:00Z"), deps, anyTime: false }); // 03:00 EDT
  assert.equal(calls.sent.length, 0);
  await W.tick({ nowMs: Date.parse("2023-10-31T12:30:00Z"), deps, anyTime: false }); // 08:30 EDT
  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0].text, /ACME BANK/);
  assert.equal(calls.judged.length, 1);
  assert.equal(W.getRule(BOFA.id).status, "active", "recurrence each: stays armed for the next piece");
});

test("sleep signal, not the clock: asleep at 10:00 holds a match, awake at 03:00 fires it", async () => {
  reset();
  W.upsertRule(BOFA);
  let awake = false;
  const { deps, calls } = fakeDeps({
    judgeMatch: async (rule, item) => ({ verdict: item.type === "mail.piece" ? "match" : "no_match", used: "jev" }),
    awakeNow: () => awake,
  });
  W.spoolEvents([{ type: "mail.piece", subject_key: "mail:sig:1.jpg", summary: "Physical mail piece arriving today (ACME BANK)", data: {} }]);
  await W.tick({ nowMs: Date.parse("2023-10-31T14:00:00Z"), deps, anyTime: false }); // 10:00 EDT, asleep
  assert.equal(calls.sent.length, 0, "held while asleep, whatever the hour");
  awake = true;
  await W.tick({ nowMs: Date.parse("2023-11-01T07:00:00Z"), deps, anyTime: false }); // 03:00 EDT, awake
  assert.equal(calls.sent.length, 1, "fires at 03:00 when awake");
});

test("awakeNow: the sleep reading decides; the clock whenever there is no usable signal", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-sig-"));
  const file = path.join(tmp, "state.json");
  const prev = { s: process.env.JORI_SLEEP_STATE, g: process.env.JORI_SLEEP_SIGNAL };
  process.env.JORI_SLEEP_STATE = file;
  process.env.JORI_SLEEP_SIGNAL = "on";
  try {
    const at3 = Date.parse("2023-10-31T07:00:00Z"); // 03:00 EDT
    const write = (asleep, asOfMs) => fs.writeFileSync(file, JSON.stringify({ asleep_now: { asleep, reason: "test", as_of: new Date(asOfMs).toISOString() } }));
    write(false, at3);
    assert.equal(W.awakeNow(at3, "America/New_York"), true, "awake at 03:00 → may ping");
    write(true, Date.parse("2023-10-31T18:00:00Z"));
    assert.equal(W.awakeNow(Date.parse("2023-10-31T18:05:00Z"), "America/New_York"), false, "asleep at 14:00 → hold");
    assert.equal(W.awakeNow(Date.parse("2023-10-31T19:00:00Z"), "America/New_York"), true, "a stale reading at 15:00 is no signal: the 08-22 window says awake");
    write(false, Date.parse("2023-10-31T06:00:00Z"));
    assert.equal(W.awakeNow(Date.parse("2023-10-31T07:00:00Z"), "America/New_York"), false, "a stale reading at 03:00 is no signal: the 08-22 window holds");
    write(false, Date.parse("2023-10-31T03:00:00Z"));
    assert.equal(W.awakeNow(at3, "America/New_York"), false, "no reading for 4 h: sensing stopped, the 08-22 window stands in");
    fs.rmSync(file);
    process.env.JORI_SLEEP_SIGNAL = "off";
    assert.equal(W.awakeNow(at3, "America/New_York"), false, "sensing off: the old 08-22 window");
    assert.equal(W.awakeNow(Date.parse("2023-10-31T14:00:00Z"), "America/New_York"), true);
  } finally {
    if (prev.s === undefined) delete process.env.JORI_SLEEP_STATE; else process.env.JORI_SLEEP_STATE = prev.s;
    if (prev.g === undefined) delete process.env.JORI_SLEEP_SIGNAL; else process.env.JORI_SLEEP_SIGNAL = prev.g;
  }
});

test("unclear → one hum question; his yes fires it, through the answer judge", async () => {
  reset();
  W.upsertRule(BOFA);
  let responses = [];
  const { deps, calls } = fakeDeps({
    judgeMatch: async () => ({ verdict: "unclear", used: "legacy" }),
    readResponses: () => responses,
    judgeAnswer: async (q, reply) => (reply === "yes that's the one" ? "yes" : "unclear"),
  });
  W.spoolEvents([{ type: "email.received", subject_key: "email:x:1", summary: "Email from Acme Bank: Your document is ready", data: {} }]);
  await W.tick({ nowMs: Date.parse("2023-10-31T14:00:00Z"), deps });
  assert.equal(calls.asked.length, 1);
  assert.equal(calls.sent.length, 0);
  const qid = calls.asked[0].id;
  await W.tick({ nowMs: Date.parse("2023-10-31T14:05:00Z"), deps });
  assert.equal(calls.asked.length, 1, "asked once");
  responses = [{ ts: "2023-10-31T14:10:00Z", ping_id: qid, reply_text: "yes that's the one" }];
  await W.tick({ nowMs: Date.parse("2023-10-31T14:11:00Z"), deps });
  assert.equal(calls.sent.length, 1);
});

test("a failed delivery is retried next tick, not lost", async () => {
  reset();
  W.upsertRule({ ...BOFA, recurrence: "once" });
  let fail = true;
  const { deps, calls } = fakeDeps({
    judgeMatch: async () => ({ verdict: "match", used: "jev" }),
    sendChat: (text) => { if (fail) throw new Error("send failed"); calls.sent.push(text); },
  });
  W.spoolEvents([{ type: "mail.piece", subject_key: "mail:y:1", summary: "ACME BANK envelope", data: {} }]);
  const s = await W.tick({ nowMs: Date.parse("2023-10-31T14:00:00Z"), deps });
  assert.equal(s.errors.length, 1);
  fail = false;
  await W.tick({ nowMs: Date.parse("2023-10-31T14:02:00Z"), deps });
  assert.equal(calls.sent.length, 1);
});

test("mail pieces: each USPS mailer scan becomes one event carrying its OCR text", () => {
  const evs = W.mailPieceEvents("m1", {
    gogJson: () => ({ attachments: [{ filename: "mailer-1.jpg", attachmentId: "a1" }, { filename: "content-1.jpg", attachmentId: "a2" }] }),
    download: (m, id, f) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "x"); return { status: 0 }; },
    ocrImage: () => "ACME BANK / ALEX EXAMPLE",
  });
  assert.equal(evs.length, 1, "the ride-along ad (content-*) is not mail");
  assert.equal(evs[0].type, "mail.piece");
  assert.match(evs[0].summary, /ACME BANK/);
});

test("Anytime Mailbox: armed on first read, then each new envelope is one mail.piece", () => {
  const file = path.join(dir, "anytime-mail-state.json");
  const state = {};
  fs.writeFileSync(file, JSON.stringify({ seen: {
    old1: { sender: "Spectrum", ocr: ["SPECTRUM"], arrived: new Date(Date.now() - 10 * 86400e3).toISOString() },
    recent: { sender: "IRS", ocr: ["IRS"], arrived: new Date(Date.now() - 86400e3).toISOString() } } }));
  assert.deepEqual(W.anytimeMailEvents(state, Date.now(), { anytimeStateFile: file }).map((e) => e.subject_key), ["anytime:recent"],
    "cold start replays only the last 3 days");
  fs.writeFileSync(file, JSON.stringify({ seen: { old1: { sender: "Spectrum" }, recent: { sender: "IRS" }, m42: { sender: "Acme Bank", recipient: "the household", verdict: "important", ocr: ["ACME BANK", "ALEX EXAMPLE"] } } }));
  const evs = W.anytimeMailEvents(state, Date.now(), { anytimeStateFile: file });
  assert.equal(evs.length, 1);
  assert.equal(evs[0].subject_key, "anytime:m42");
  assert.match(evs[0].summary, /Acme Bank/);
  assert.equal(W.anytimeMailEvents(state, Date.now(), { anytimeStateFile: file }).length, 0, "never twice");
});

test("tracking: every step lands in watch_events and the scorecard reads it back", async () => {
  reset();
  W.db().exec("DELETE FROM watch_events;");
  W.upsertRule({ ...BOFA, action: { ...BOFA.action, task: { title: "Send the Acme Bank letter" } }, origin: "chat", request: "remind me to send the bank details letter to the insurer" });
  const { deps } = fakeDeps({
    judgeMatch: async (rule, item) => ({ verdict: item.subject_key === "mail:z:1" ? "match" : "no_match", used: item.subject_key === "mail:z:1" ? "jev" : "legacy" }),
    sendChat: () => ({ delivery: "suppressed", reason: "duplicate of an earlier message" }),
    addTask: () => ({ task_id: "t1" }),
  });
  W.spoolEvents([
    { type: "mail.piece", subject_key: "mail:z:1", summary: "ACME BANK envelope", data: {} },
    { type: "email.received", subject_key: "email:q:1", summary: "Email from a shop: offer", data: {} },
  ]);
  const nowMs = Date.parse("2023-10-31T14:00:00Z");
  await W.tick({ nowMs, deps });
  W.recordFeedback(BOFA.id, "that was a statement, not the letter", { subjectKey: "mail:z:1", nowMs });
  W.recordMiss("never reminded me about the dentist", { nowMs });
  const s = await W.stats({ days: 7, nowMs: nowMs + 60e3, outcomes: async () => ({ reactions: {}, tasks: { t1: "completed" } }) });
  assert.equal(s.watches.created_by.chat, 1);
  assert.deepEqual(s.decisions.by_verdict, { match: 1, no_match: 1 });
  assert.deepEqual(s.decisions.by_decider, { jev: 1, legacy: 1 });
  assert.equal(s.firings.total, 1);
  assert.equal(s.firings.delivery.suppressed, 1, "a reminder the precheck held back is counted, not hidden");
  assert.match(s.firings.suppressed[0].reason, /duplicate/);
  assert.deepEqual(s.firings.tasks, { completed: 1 });
  assert.equal(s.feedback.length, 1);
  assert.equal(s.misses.length, 1);
  assert.equal(s.firings.median_late_min, 0);
});

test("a watch that fires every time keeps one open task, and adds a new one once it is ticked off", async () => {
  reset();
  const spec = { ...BOFA, action: { ...BOFA.action, task: { title: "Answer the bank" } } };
  W.upsertRule(spec);
  const list = new Map();
  let offline = false;
  const { deps } = fakeDeps({
    judgeMatch: async () => ({ verdict: "match", used: "jev" }),
    addTask: ({ title }) => { const id = `t${list.size + 1}`; list.set(id, { id, title, status: "needsAction" }); return { task_id: id }; },
    getTask: (id) => { if (offline) throw new Error("offline"); return list.get(id) || null; },
  });
  let n = 0;
  let nowMs = Date.parse("2023-10-31T14:00:00Z");
  const mail = async (count = 1) => {
    W.spoolEvents(Array.from({ length: count }, () => ({ type: "email.received", subject_key: `email:dup:${++n}`, summary: "Email from the bank", data: {} })));
    await W.tick({ nowMs: (nowMs += 300e3), deps });
  };
  await mail(2);
  assert.equal(list.size, 1, "two emails in one tick are one to-do");
  await mail();
  assert.equal(list.size, 1, "a later email while it is open adds nothing");
  assert.equal(W.listMatches(spec.id).filter((m) => m.fired_at && m.task_id === "t1").length, 3, "every firing still fired, linked to the open task");
  list.get("t1").status = "completed";
  await mail();
  assert.equal(list.size, 2, "ticked off: the next email is a new to-do");
  list.get("t2").deleted = true;
  await mail();
  assert.equal(list.size, 3, "deleted: the next email is a new to-do");
  W.upsertRule({ ...spec, action: { ...spec.action, task: { title: "Call the bank" } } });
  await mail();
  assert.equal(list.size, 4, "the watch now asks for something else");
  offline = true;
  await mail();
  assert.equal(list.size, 5, "a failed lookup adds the task rather than lose it");
});

test("email action: the event summary becomes the subject; a failed email with nothing else sent is retried", async () => {
  reset();
  const spec = { id: "power-back", title: "Power back at the property", trigger: { kind: "event", listens: ["ups.*"], condition: "power came back" },
    action: { email: { subject_from: "event" }, notify: undefined }, recurrence: "each" };
  delete spec.action.notify;
  W.upsertRule(spec);
  const mails = [];
  let fail = true;
  const { deps } = fakeDeps({
    judgeMatch: async () => ({ verdict: "match", used: "jev" }),
    sendEmail: (m, id) => { if (fail) throw new Error("smtp down"); mails.push({ ...m, id }); return { delivery: "sent" }; },
  });
  W.spoolEvents([{ type: "ups.power_restored", subject_key: "ups:1", summary: "Power is back after about 12 min on battery.", data: {} }]);
  const nowMs = Date.parse("2023-10-31T14:00:00Z");
  await W.tick({ nowMs, deps });
  assert.equal(mails.length, 0);
  assert.equal(W.getMatch("power-back", "ups:1").fired_at, null, "not marked fired when the email failed");
  fail = false;
  await W.tick({ nowMs: nowMs + 60e3, deps });
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, "Power is back after about 12 min on battery.");
  assert.equal(mails[0].id, "power-back");
  assert.ok(W.getMatch("power-back", "ups:1").fired_at);
});

test("email action: spec validation", () => {
  assert.throws(() => W.upsertRule({ id: "bad-email", title: "x", trigger: { kind: "at", at: "2024-01-05T00:00:00Z" }, action: { email: "yes" } }), /action\.email/);
});

test("fire_any_time: only an explicit true lets firings out of the awake window", () => {
  assert.equal(W.fireAnyTime({ fire_any_time: true }), true);
  assert.equal(W.fireAnyTime({ fire_any_time: "yes" }), false);
  assert.equal(W.fireAnyTime({}), false);
  assert.equal(W.fireAnyTime(null), false);
});

test("no-sleep-sensing fallback: next awake moment is 08:00 local", () => {
  assert.equal(new Date(W.nextAwake(Date.parse("2023-10-31T07:00:00Z"), "America/New_York")).toISOString(), "2023-10-31T12:00:00.000Z");
  assert.equal(new Date(W.nextAwake(Date.parse("2023-11-01T03:30:00Z"), "America/New_York")).toISOString(), "2023-11-01T12:00:00.000Z");
});

test("watch show says why a watch stopped: a retired match reads 'never fired', not a missing FIRED", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const at = { id: "call-check-retired", title: "Check the 4:30 call", trigger: { kind: "at", at: "2023-11-06T21:30:00Z" }, action: { notify: "Time for the call check." }, recurrence: "once" };
  W.upsertRule(at);
  await W.tick({ nowMs: Date.parse("2023-11-03T21:10:00Z"), deps: fakeDeps().deps });
  W.setStatus(at.id, "done", Date.parse("2023-11-03T21:12:19Z"), { reason: "replaced by the noon check", by: "email" });
  const bin = fileURLToPath(new URL("../bin/watch", import.meta.url));
  const r = spawnSync(process.execPath, [bin, "show", at.id], { encoding: "utf8", env: process.env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /retired Fri, Nov 3, 5:12 PM by email: replaced by the noon check/);
  assert.match(r.stdout, /never fired \(done first\)/);
  assert.doesNotMatch(r.stdout, /FIRED/);
  const j = JSON.parse(spawnSync(process.execPath, [bin, "show", at.id, "--json"], { encoding: "utf8", env: process.env }).stdout);
  assert.equal(j.status_event.detail.reason, "replaced by the noon check");
});

test("mailbox poll: the inbox alone by default, plus the labels an installation files mail under", () => {
  assert.equal(W.mailboxQuery({}), "in:inbox newer_than:2d");
  assert.equal(W.mailboxQuery({ mailbox_labels: [] }), "in:inbox newer_than:2d");
  assert.equal(W.mailboxQuery({ mailbox_labels: ["show-alerts", " ", null] }), '{in:inbox label:"show-alerts"} newer_than:2d');
  assert.equal(W.mailboxQuery({ mailbox_labels: ["a b", "x/y"] }), '{in:inbox label:"a b" label:"x/y"} newer_than:2d');
});

test("mailbox poll: mail a filter labelled and kept out of the inbox still becomes an email.received event", () => {
  const queries = [];
  const messages = [{ id: "m1", threadId: "t1", from: "Ticket Site <alerts@tickets.example>", subject: "Presale: a comedian in your city", date: "2023-11-24 07:00", labels: ["show-alerts"] }];
  const deps = { watchConfig: { mailbox_labels: ["show-alerts"] }, gogJson: (args) => { queries.push(args); return { messages }; } };
  const state = {};
  assert.deepEqual(W.emailEvents(state, Date.parse("2023-11-24T12:00:00Z"), deps), []); // cold start: watermark only
  messages.unshift({ id: "m2", threadId: "t2", from: "Ticket Site <alerts@tickets.example>", subject: "On sale now", date: "2023-11-24 07:04", labels: ["show-alerts"] });
  const ev = W.emailEvents(state, Date.parse("2023-11-24T12:05:00Z"), deps);
  assert.deepEqual(queries[0].slice(0, 4), ["gmail", "messages", "search", '{in:inbox label:"show-alerts"} newer_than:2d']);
  assert.deepEqual(ev.map((e) => [e.type, e.data.message_id, e.data.thread_id]), [["email.received", "m2", "t2"]]);
  assert.deepEqual(ev[0].data.labels, ["show-alerts"]);
});

// Shaped like real `gog gmail messages search --json` output (2023-11-29): the
// owner emailed a contractor first; the contractor's reply is message 2 of the
// owner's thread. The old thread-level search reported that thread as
// "from: the owner, subject: <the owner's subject>, labels: [SENT]".
test("mailbox poll: a reply in a thread the owner started carries the replier's From and Subject; the owner's own messages are no candidates", () => {
  const owner = "Owner Name <owner@example.com>";
  const messages = [
    { id: "a1", threadId: "a1", from: owner, subject: "Quote for a garden fence", date: "2023-11-29 12:50", labels: ["SENT"] },
  ];
  const deps = { gogJson: () => ({ messages: [...messages], nextPageToken: "x" }) };
  const state = {};
  assert.deepEqual(W.emailEvents(state, Date.parse("2023-11-29T17:55:00Z"), deps), []); // armed
  messages.unshift(
    { id: "b2", threadId: "a1", from: "Pat Builder <pat@builder.example>", subject: "Re: Quote for a garden fence", date: "2023-11-29 13:17", labels: ["Personal", "IMPORTANT", "CATEGORY_PERSONAL", "INBOX"] },
    { id: "c3", threadId: "a1", from: owner, subject: "Re: Quote for a garden fence", date: "2023-11-29 13:20", labels: ["SENT", "INBOX"] }, // owner cc'd himself
  );
  const ev = W.emailEvents(state, Date.parse("2023-11-29T18:20:00Z"), deps);
  assert.deepEqual(ev.map((e) => e.subject_key), ["email:b2"]);
  assert.equal(ev[0].type, "email.received");
  assert.equal(ev[0].summary, "Email from Pat Builder <pat@builder.example>: Re: Quote for a garden fence");
  assert.deepEqual([ev[0].data.message_id, ev[0].data.thread_id, ev[0].data.from], ["b2", "a1", "Pat Builder <pat@builder.example>"]);
  // The same messages on the next poll are not new again.
  assert.deepEqual(W.emailEvents(state, Date.parse("2023-11-29T18:25:00Z"), deps), []);
});

test("mailbox poll: state from the old thread-keyed poll re-arms instead of replaying the inbox", () => {
  const messages = [
    { id: "m1", threadId: "t1", from: "A <a@x.example>", subject: "one", date: "2023-11-29 10:00", labels: ["INBOX"] },
    { id: "m2", threadId: "t2", from: "B <b@x.example>", subject: "two", date: "2023-11-29 11:00", labels: ["INBOX"] },
  ];
  const deps = { gogJson: () => ({ messages }) };
  const state = { email: { last_poll: "2023-11-29T17:00:00.000Z", seen: { "t1:1": "2023-11-29T15:00:00.000Z", "t2:3": "2023-11-29T16:00:00.000Z" } } };
  assert.deepEqual(W.emailEvents(state, Date.parse("2023-11-29T17:05:00Z"), deps), []);
  assert.equal(state.email.keys, "message");
  assert.deepEqual(Object.keys(state.email.seen).sort(), ["m1", "m2"]);
  messages.unshift({ id: "m3", threadId: "t1", from: "A <a@x.example>", subject: "Re: one", date: "2023-11-29 12:06", labels: ["INBOX"] });
  assert.deepEqual(W.emailEvents(state, Date.parse("2023-11-29T17:10:00Z"), deps).map((e) => e.subject_key), ["email:m3"]);
});

// ─── waiting on Y (system/watch.md § Waiting on Y) ─────────────────────────
//
// "Remind us to bring the item when we pack to fly home": the time was
// guessed before the flight was booked; the flight turned out to
// leave later in the day, and packing is the evening before. The engine must notice the
// plans moving and let a model re-time it, not fire the stale guess.

const reasonOf = (prompt) => Object.entries(W.REVIEW_REASONS).find(([, words]) => prompt.includes(`"why_now": "${words}"`))?.[0];
const has = (text, part) => assert.ok(String(text).includes(part), `expected "${part}" in: ${text}`);

const STAY_ONLY = [
  { id: "aa000001", metro: "lisbon", place_label: "Lisbon", arrive_at: "2023-11-20T00:25:00+00:00", depart_at: "2023-12-14T22:00:00+00:00", source: "manual" },
  { id: "aa000002", metro: "boston", place_label: "Boston", arrive_at: "2023-12-14T22:00:00+00:00", depart_at: null, source: "manual" },
];
const FLIGHT_BOOKED = [
  { id: "bb000001", metro: "lisbon", place_label: "Lisbon", arrive_at: "2023-11-20T00:25:00+00:00", depart_at: "2023-12-14T19:30:00+00:00", source: "manual" },
  { id: "bb000002", metro: "transit", place_label: "LIS→BOS (TAP)", arrive_at: "2023-12-14T19:30:00+00:00", depart_at: "2023-12-15T02:00:00+00:00", source: "flights" },
  { id: "bb000003", metro: "boston", place_label: "Boston", arrive_at: "2023-12-15T02:00:00+00:00", depart_at: null, source: "flights" },
];
const CAKE_TIN = {
  id: "cake-tin-when-packing",
  title: "Remind us to bring the cake tin when we pack to fly home",
  trigger: { kind: "at", at: "2023-12-14T16:30:00Z", when: "when we pack to fly home to Boston (the evening before the flight)" },
  action: { notify: "Packing for Boston: bring the cake tin." },
  recurrence: "once",
  request: "remind us to bring the cake tin when we pack to fly home",
};
const CAKE_KEY = "at:2023-12-14T16:30:00.000Z";

test("a spec says what it waits on: `when` on any kind, `expect_by` not on a fixed time", () => {
  assert.equal(W.normalizeSpec(CAKE_TIN).when_text, CAKE_TIN.trigger.when);
  assert.throws(() => W.normalizeSpec({ ...CAKE_TIN, trigger: { ...CAKE_TIN.trigger, expect_by: "2023-12-15" } }), /expect_by/);
  assert.throws(() => W.normalizeSpec({ ...BOFA, trigger: { ...BOFA.trigger, expect_by: "soon" } }), /expect_by/);
  assert.equal(W.normalizeSpec({ ...BOFA, trigger: { ...BOFA.trigger, expect_by: "2023-11-14T14:00:00Z" } }).expect_by, "2023-11-14T14:00:00.000Z");
});

test("a re-check answer is checked in code: times in the owner's zone, no past retime, ask and wait within limits", () => {
  const tz = "America/New_York", nowMs = Date.parse("2023-12-05T15:00:00Z");
  const j = { decision: "retime", fire_at: "2023-12-13T18:30", reason: "x" };
  assert.equal(W.validateReview(j, { nowMs, tz }), null);
  assert.equal(new Date(j.fire_ms).toISOString(), "2023-12-13T23:30:00.000Z");
  assert.ok(W.validateReview({ decision: "retime", fire_at: "2023-12-04T19:00" }, { nowMs, tz }).includes("past"));
  assert.ok(W.validateReview({ decision: "retime", fire_at: "tomorrow evening" }, { nowMs, tz }).includes("YYYY"));
  assert.ok(W.validateReview({ decision: "ask", question: "Is the flight still on Thursday?" }, { nowMs, tz, allowAsk: false }).includes("already asked"));
  assert.ok(W.validateReview({ decision: "wait" }, { nowMs, tz }).includes("recheck_at"));
  assert.ok(W.validateReview({ decision: "wait", recheck_at: "2023-12-05T10:10" }, { nowMs, tz }).includes("30 minutes"));
  assert.ok(W.validateReview({ decision: "wait", recheck_at: "2023-12-06T10:00" }, { nowMs, tz, allowWait: false }).includes("waited enough"));
  assert.ok(W.validateReview({ decision: "postpone" }, { nowMs, tz }).includes("decision"));
  assert.equal(W.parseLocalStamp("2023-12-13 18:30", tz), Date.parse("2023-12-13T23:30:00Z"));
});

test("stand-in time: the booked flight re-times it to the evening before; it fires then, once, with the latest note only", async () => {
  reset();
  W.upsertRule(CAKE_TIN, Date.parse("2023-11-18T16:00:00Z"));
  let segs = STAY_ONLY;
  const { deps, calls } = fakeDeps({
    fetchSegments: () => segs,
    reviewJudge: async (prompt) => {
      calls.reviews.push(prompt);
      if (reasonOf(prompt) === "situation_changed") return { decision: "retime", fire_at: "2023-12-13T18:30", note: "OLD NOTE", reason: "packing is the evening before the 14:20 flight" };
      return { decision: "keep", note: "Your flight leaves at 2:20 tomorrow afternoon.", reason: "still right" };
    },
  });
  await W.tick({ nowMs: Date.parse("2023-11-24T15:00:00Z"), deps });
  assert.equal(calls.reviews.length, 0, "the first look only records what the plans were when the time was set");

  segs = FLIGHT_BOOKED;
  await W.tick({ nowMs: Date.parse("2023-11-29T15:00:00Z"), deps });
  assert.equal(calls.reviews.length, 1);
  assert.equal(reasonOf(calls.reviews[0]), "situation_changed");
  has(calls.reviews[0], "remind us to bring the cake tin when we pack to fly home"); // the model reads the owner's words
  has(calls.reviews[0], "flight booked"); // and whether the flight is firm
  assert.equal(W.getMatch(CAKE_TIN.id, CAKE_KEY).fire_at, "2023-12-13T23:30:00.000Z");

  await W.tick({ nowMs: Date.parse("2023-11-29T15:20:00Z"), deps });
  assert.equal(calls.reviews.length, 1, "nothing moved since: no second look");

  await W.tick({ nowMs: Date.parse("2023-12-13T23:20:00Z"), deps });
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.reviews.length, 2, "moved two weeks ahead: still one look in the day before");
  assert.equal(reasonOf(calls.reviews[1]), "due_soon");
  await W.tick({ nowMs: Date.parse("2023-12-13T23:25:00Z"), deps });
  assert.equal(calls.reviews.length, 2);
  await W.tick({ nowMs: Date.parse("2023-12-13T23:31:00Z"), deps });
  assert.equal(calls.sent.length, 1);
  has(calls.sent[0].text, "bring the cake tin");
  has(calls.sent[0].text, "2:20 tomorrow afternoon");
  assert.ok(!calls.sent[0].text.includes("OLD NOTE"), "a note belongs to the decision that wrote it");
  await W.tick({ nowMs: Date.parse("2023-12-14T16:31:00Z"), deps });
  assert.equal(calls.sent.length, 1, "the stale guess never fires");
  assert.ok(calls.logged.some((l) => l.includes("re-checked") && l.includes("moved to")), "the page log says what changed");
  assert.deepEqual(W.listEvents({ ruleId: CAKE_TIN.id }).filter((e) => e.kind === "reconsidered").map((e) => e.detail.decision), ["retime", "keep"]);
});

test("stand-in time: one look in the day before it is due; keep fires it as planned", async () => {
  reset();
  W.upsertRule(CAKE_TIN, Date.parse("2023-11-18T16:00:00Z"));
  const { deps, calls } = fakeDeps({ fetchSegments: () => FLIGHT_BOOKED });
  await W.tick({ nowMs: Date.parse("2023-12-12T15:00:00Z"), deps });
  assert.equal(calls.reviews.length, 0);
  await W.tick({ nowMs: Date.parse("2023-12-13T17:00:00Z"), deps });
  assert.equal(calls.reviews.length, 1);
  assert.equal(reasonOf(calls.reviews[0]), "due_soon");
  await W.tick({ nowMs: Date.parse("2023-12-13T20:00:00Z"), deps });
  assert.equal(calls.reviews.length, 1, "once");
  await W.tick({ nowMs: Date.parse("2023-12-14T16:31:00Z"), deps });
  assert.equal(calls.sent.length, 1);
});

test("a failed re-check leaves the plan standing: it still fires on time", async () => {
  reset();
  W.upsertRule(CAKE_TIN, Date.parse("2023-11-18T16:00:00Z"));
  const { deps, calls } = fakeDeps({ fetchSegments: () => FLIGHT_BOOKED, reviewJudge: async () => { throw new Error("model down"); } });
  await W.tick({ nowMs: Date.parse("2023-12-14T16:31:00Z"), deps });
  assert.equal(calls.sent.length, 1);
  assert.ok(W.listEvents({ ruleId: CAKE_TIN.id }).some((e) => e.kind === "review_failed"));
});

test("ask: the action waits for the owner's answer, and the answer decides", async () => {
  reset();
  W.upsertRule(CAKE_TIN, Date.parse("2023-11-18T16:00:00Z"));
  const responses = [];
  const { deps, calls } = fakeDeps({
    fetchSegments: () => STAY_ONLY,
    readResponses: () => responses,
    reviewJudge: async (prompt) => {
      calls.reviews.push(prompt);
      if (reasonOf(prompt) === "owner_answered") {
        has(prompt, "packing right now"); // the model reads the answer
        return { decision: "act_now", reason: "they are packing now" };
      }
      return { decision: "ask", question: "When are you packing for Boston, so I can time the cake tin reminder?", reason: "no flight booked" };
    },
  });
  await W.tick({ nowMs: Date.parse("2023-12-14T15:00:00Z"), deps });
  assert.equal(calls.asked.length, 1);
  has(calls.asked[0].message, "packing for Boston");
  await W.tick({ nowMs: Date.parse("2023-12-14T16:35:00Z"), deps });
  assert.equal(calls.sent.length, 0, "held while the question is open, even past the planned time");
  responses.push({ ping_id: calls.asked[0].id, reply_text: "we're packing right now", ts: "2023-12-14T16:40:00.000Z" });
  await W.tick({ nowMs: Date.parse("2023-12-14T16:42:00Z"), deps });
  assert.equal(reasonOf(calls.reviews.at(-1)), "owner_answered");
  assert.equal(calls.sent.length, 1);
});

const FLIGHT_SEGS = [
  { id: "cc000001", metro: "boston", place_label: "Boston", arrive_at: "2023-11-05T10:15:00+00:00", depart_at: "2023-11-19T21:15:00+00:00", source: "flights" },
  { id: "cc000002", metro: "transit", place_label: "BOS→LIS (TAP)", arrive_at: "2023-11-19T21:15:00+00:00", depart_at: "2023-11-20T00:25:00+00:00", source: "flights" },
  { id: "cc000003", metro: "lisbon", place_label: "Lisbon", arrive_at: "2023-11-20T00:25:00+00:00", depart_at: "2023-12-05T00:00:00+00:00", source: "flights" },
];
const LOUNGE = {
  id: "lounge-before-lisbon", title: "List the lounges before the Lisbon flight",
  trigger: { kind: "anchor", condition: "the user flies to Lisbon", anchor: { source: "travel", field: "leave", offset_min: -120 } },
  action: { notify: "Lounges at BOS: …" }, recurrence: "once",
};
const onlyLisbon = async (rule, item) => ({ verdict: item.data.metro === "lisbon" ? "match" : "no_match", used: "jev" });

test("a trip that began before the watch fired gets a look: act late, or let it go", async () => {
  reset();
  W.upsertRule(LOUNGE, Date.parse("2023-10-27T15:00:00Z"));
  const judge = { decision: "act_now", note: "Sorry this is late.", reason: "still useful on board" };
  const { deps, calls } = fakeDeps({ fetchSegments: () => FLIGHT_SEGS, judgeMatch: onlyLisbon, reviewJudge: async (p) => { calls.reviews.push(p); return { ...judge }; } });
  await W.tick({ nowMs: Date.parse("2023-11-19T21:30:00Z"), deps }); // after the takeoff
  assert.equal(reasonOf(calls.reviews[0]), "trip_passed");
  assert.equal(calls.sent.length, 1);
  has(calls.sent[0].text, "Sorry this is late");

  reset();
  W.upsertRule(LOUNGE, Date.parse("2023-10-27T15:00:00Z"));
  judge.decision = "keep"; delete judge.note;
  await W.tick({ nowMs: Date.parse("2023-11-19T21:30:00Z"), deps });
  assert.equal(calls.sent.length, 1, "keep after the trip began: nothing sent");
  assert.equal(W.getMatch(LOUNGE.id, "trip:cc000003").verdict, "missed");
});

test("a late trip asked about: the owner's answer can still send it (not lost as missed meanwhile)", async () => {
  reset();
  W.upsertRule(LOUNGE, Date.parse("2023-10-27T15:00:00Z"));
  const responses = [];
  const { deps, calls } = fakeDeps({
    fetchSegments: () => FLIGHT_SEGS, judgeMatch: onlyLisbon, readResponses: () => responses,
    reviewJudge: async (p) => { calls.reviews.push(p); return reasonOf(p) === "owner_answered" ? { decision: "act_now", reason: "they want it" } : { decision: "ask", question: "The Lisbon flight left already: still want the lounge list?", reason: "unclear" }; },
  });
  await W.tick({ nowMs: Date.parse("2023-11-19T21:30:00Z"), deps });
  assert.equal(calls.asked.length, 1);
  await W.tick({ nowMs: Date.parse("2023-11-19T21:35:00Z"), deps });
  assert.equal(W.getMatch(LOUNGE.id, "trip:cc000003").verdict, "match", "not marked missed while the question is open");
  responses.push({ ping_id: calls.asked[0].id, reply_text: "yes please", ts: "2023-11-19T21:40:00.000Z" });
  await W.tick({ nowMs: Date.parse("2023-11-19T21:41:00Z"), deps });
  assert.equal(calls.sent.length, 1);
});

test("after-the-moment anchors: not dropped when the moment arrives; a stay already under way gets a look; a re-created record does not fire twice", async () => {
  reset();
  const AFTER = { id: "after-arrival", title: "The morning we land in Boston", trigger: { kind: "anchor", condition: "arriving in Boston", anchor: { source: "travel", field: "arrive", offset_min: 0, local_time: "09:00" } }, action: { notify: "Welcome back" }, recurrence: "each" };
  W.upsertRule(AFTER, Date.parse("2023-10-27T15:00:00Z"));
  let segs = [
    { id: "dd00000t", metro: "transit", place_label: "LIS→BOS (TAP)", arrive_at: "2023-11-05T06:00:00+00:00", depart_at: "2023-11-05T13:00:00+00:00", source: "flights" },
    { id: "dd000001", metro: "boston", place_label: "Boston", arrive_at: "2023-11-05T13:00:00+00:00", depart_at: "2023-11-24T00:00:00+00:00", source: "flights" },
  ];
  const { deps, calls } = fakeDeps({ fetchSegments: () => segs, judgeMatch: async () => ({ verdict: "match", used: "jev" }) });
  await W.tick({ nowMs: Date.parse("2023-11-03T13:30:00Z"), deps }); // matched ahead of time
  await W.tick({ nowMs: Date.parse("2023-11-05T13:30:00Z"), deps }); // 08:30 EST, landed
  assert.equal(W.getMatch(AFTER.id, "trip:dd000001").verdict, "match");
  await W.tick({ nowMs: Date.parse("2023-11-05T14:01:00Z"), deps });
  assert.equal(calls.sent.length, 1);
  segs = segs.map((x) => ({ ...x, id: x.id === "dd000001" ? "dd000002" : "dd00000u" })); // the timeline re-creates the records
  await W.tick({ nowMs: Date.parse("2023-11-06T14:01:00Z"), deps });
  assert.equal(calls.sent.length, 1, "the same stay under a new record id is not a second occurrence");
  assert.equal(W.getMatch(AFTER.id, "trip:dd000002").verdict, "gone");
  assert.equal(calls.reviews.length, 0);

  // A watch created while the stay is already under way: not fired blindly.
  W.upsertRule({ ...AFTER, id: "after-arrival-late" }, Date.parse("2023-11-07T15:00:00Z"));
  await W.tick({ nowMs: Date.parse("2023-11-07T15:00:00Z"), deps });
  assert.equal(calls.sent.length, 1);
  assert.equal(reasonOf(calls.reviews[0]), "trip_passed");
});

test("a vanished trip: re-written records are set aside silently; a one-time watch's truly gone trip gets a look after two reads", async () => {
  reset();
  W.upsertRule(LOUNGE, Date.parse("2023-10-27T15:00:00Z"));
  W.upsertRule({ ...LOUNGE, id: "lounge-each-flight", recurrence: "each" }, Date.parse("2023-10-27T15:00:00Z"));
  let segs = FLIGHT_SEGS;
  const { deps, calls } = fakeDeps({ fetchSegments: () => segs, judgeMatch: onlyLisbon, reviewJudge: async (p) => { calls.reviews.push(p); return { decision: "retire", reason: "the Lisbon trip was cancelled" }; } });
  await W.tick({ nowMs: Date.parse("2023-11-05T15:00:00Z"), deps });
  segs = [FLIGHT_SEGS[0]]; // the trip is gone, nothing like it left
  await W.tick({ nowMs: Date.parse("2023-11-05T15:20:00Z"), deps });
  assert.equal(calls.reviews.length, 0, "one read is not enough");
  assert.equal(W.getMatch("lounge-each-flight", "trip:cc000003").verdict, "gone", "a recurring watch just lets it go");
  await W.tick({ nowMs: Date.parse("2023-11-05T15:40:00Z"), deps });
  assert.equal(calls.reviews.length, 1);
  assert.equal(reasonOf(calls.reviews[0]), "trip_gone");
  assert.equal(W.getRule(LOUNGE.id).status, "done");
  segs = FLIGHT_SEGS; // the record comes back
  await W.tick({ nowMs: Date.parse("2023-11-05T16:00:00Z"), deps });
  assert.equal(W.getMatch("lounge-each-flight", "trip:cc000003").verdict, "match");

  // Re-sync: the same flight under a new record id is not a vanished trip.
  reset();
  W.upsertRule(LOUNGE, Date.parse("2023-10-27T15:00:00Z"));
  segs = FLIGHT_SEGS;
  calls.reviews.length = 0;
  await W.tick({ nowMs: Date.parse("2023-11-05T15:00:00Z"), deps });
  segs = FLIGHT_SEGS.map((x) => ({ ...x, id: x.id.replace("cc", "ee") }));
  await W.tick({ nowMs: Date.parse("2023-11-05T15:20:00Z"), deps });
  await W.tick({ nowMs: Date.parse("2023-11-05T15:40:00Z"), deps });
  assert.equal(calls.reviews.length, 0);
  assert.equal(W.getMatch(LOUNGE.id, "trip:cc000003").verdict, "gone");
  assert.equal(W.getRule(LOUNGE.id).status, "active");
});

test("a moment expected by a date that has not come: wait, look again, then act", async () => {
  reset();
  W.upsertRule({ ...BOFA, recurrence: "once", trigger: { ...BOFA.trigger, expect_by: "2023-11-14T14:00:00Z" } }, Date.parse("2023-10-27T15:00:00Z"));
  let n = 0;
  const { deps, calls } = fakeDeps({
    reviewJudge: async (p) => {
      calls.reviews.push(p); n++;
      return n === 1 ? { decision: "wait", recheck_at: "2023-11-17T09:00", reason: "mail can lag a few days" }
        : { decision: "act_now", note: "The letter has not shown up yet; worth asking the bank.", reason: "late enough to chase" };
    },
  });
  await W.tick({ nowMs: Date.parse("2023-11-15T15:00:00Z"), deps });
  assert.equal(reasonOf(calls.reviews[0]), "overdue");
  await W.tick({ nowMs: Date.parse("2023-11-16T15:00:00Z"), deps });
  assert.equal(calls.reviews.length, 1, "waiting");
  await W.tick({ nowMs: Date.parse("2023-11-17T14:01:00Z"), deps });
  assert.equal(reasonOf(calls.reviews[1]), "recheck");
  assert.equal(calls.sent.length, 1);
  has(calls.sent[0].text, "worth asking the bank");
  assert.ok(!calls.sent[0].text.includes("What set this off"), "no machine wording for an occurrence a re-check made");
  assert.equal(W.getRule(BOFA.id).status, "done");
});

test("a re-check on a held event match acts on that match: it fires once, not twice", async () => {
  reset();
  W.upsertRule(BOFA, Date.parse("2023-10-27T15:00:00Z"));
  W.spoolEvents([{ type: "email.received", subject_key: "email:msg-held", summary: "Acme Bank: your account confirmation letter" }]);
  const { deps, calls } = fakeDeps({ judgeMatch: async () => ({ verdict: "match", used: "jev" }), reviewJudge: async (p) => { calls.reviews.push(p); return { decision: "act_now", reason: "send it" }; } });
  await W.tick({ nowMs: Date.parse("2023-10-31T07:00:00Z"), deps, anyTime: false }); // 03:00 EDT, held
  assert.equal(calls.sent.length, 0);
  assert.equal(W.requestRecheck(BOFA.id), 1);
  await W.tick({ nowMs: Date.parse("2023-10-31T07:05:00Z"), deps, anyTime: false });
  assert.equal(reasonOf(calls.reviews[0]), "requested");
  await W.tick({ nowMs: Date.parse("2023-10-31T12:30:00Z"), deps, anyTime: false });
  await W.tick({ nowMs: Date.parse("2023-10-31T12:35:00Z"), deps, anyTime: false });
  assert.equal(calls.sent.length, 1);
});

test("re-checks are rationed per tick; the rest wait their turn, held", async () => {
  reset();
  for (const k of [1, 2, 3]) W.upsertRule({ ...CAKE_TIN, id: `stand-in-${k}` }, Date.parse("2023-11-18T16:00:00Z"));
  const { deps, calls } = fakeDeps({ fetchSegments: () => FLIGHT_BOOKED });
  for (const [i, t] of ["16:31", "16:33", "16:35"].entries()) {
    await W.tick({ nowMs: Date.parse(`2023-12-14T${t}:00Z`), deps });
    assert.equal(calls.reviews.length, (i + 1) * W.MAX_REVIEWS_PER_TICK);
    assert.equal(calls.sent.length, i + 1, "each fires after its own look");
  }
});

test("`watch recheck` asks for a look on the next tick; re-adding a watch starts its plan fresh", async () => {
  reset();
  W.upsertRule(CAKE_TIN, Date.parse("2023-11-18T16:00:00Z"));
  const { deps, calls } = fakeDeps({ fetchSegments: () => FLIGHT_BOOKED, reviewJudge: async (p) => { calls.reviews.push(p); return { decision: "retime", fire_at: "2023-12-13T18:30", reason: "evening before" }; } });
  await W.tick({ nowMs: Date.parse("2023-11-24T15:00:00Z"), deps });
  assert.equal(W.requestRecheck(CAKE_TIN.id), 1);
  await W.tick({ nowMs: Date.parse("2023-11-24T15:02:00Z"), deps });
  assert.equal(reasonOf(calls.reviews[0]), "requested");
  assert.equal(W.getMatch(CAKE_TIN.id, CAKE_KEY).fire_at, "2023-12-13T23:30:00.000Z");
  W.upsertRule(CAKE_TIN, Date.parse("2023-11-25T16:00:00Z"));
  assert.deepEqual(W.getRule(CAKE_TIN.id).review, {});
  assert.equal(W.getMatch(CAKE_TIN.id, CAKE_KEY).fire_at, "2023-12-14T16:30:00.000Z");
});

test("a held event match moved days out by a re-check still fires on its new day", async () => {
  reset();
  W.upsertRule(BOFA, Date.parse("2023-10-27T15:00:00Z"));
  W.spoolEvents([{ type: "email.received", subject_key: "email:msg-later", summary: "Acme Bank: your account confirmation letter" }]);
  const { deps, calls } = fakeDeps({ judgeMatch: async () => ({ verdict: "match", used: "jev" }), reviewJudge: async (p) => { calls.reviews.push(p); return { decision: "retime", fire_at: "2023-11-05T10:00", reason: "after the trip" }; } });
  await W.tick({ nowMs: Date.parse("2023-10-31T07:00:00Z"), deps, anyTime: false }); // held overnight
  W.requestRecheck(BOFA.id);
  await W.tick({ nowMs: Date.parse("2023-10-31T07:05:00Z"), deps, anyTime: false });
  for (const day of ["2023-11-01", "2023-11-02", "2023-11-03", "2023-11-04"]) await W.tick({ nowMs: Date.parse(`${day}T15:00:00Z`), deps, anyTime: false });
  assert.equal(calls.sent.length, 0);
  await W.tick({ nowMs: Date.parse("2023-11-05T15:01:00Z"), deps, anyTime: false });
  assert.equal(calls.sent.length, 1);
});

test("a record set aside because its occurrence already fired stays aside, quietly", async () => {
  reset();
  const AFTER = { id: "after-arrival-quiet", title: "The morning we land in Boston", trigger: { kind: "anchor", condition: "arriving in Boston", anchor: { source: "travel", field: "arrive", offset_min: 0, local_time: "09:00" } }, action: { notify: "Welcome back" }, recurrence: "each" };
  W.upsertRule(AFTER, Date.parse("2023-10-27T15:00:00Z"));
  let segs = [
    { id: "ff00000t", metro: "transit", place_label: "LIS→BOS (TAP)", arrive_at: "2023-11-05T06:00:00+00:00", depart_at: "2023-11-05T13:00:00+00:00", source: "flights" },
    { id: "ff000001", metro: "boston", place_label: "Boston", arrive_at: "2023-11-05T13:00:00+00:00", depart_at: "2023-11-24T00:00:00+00:00", source: "flights" },
  ];
  const { deps, calls } = fakeDeps({ fetchSegments: () => segs, judgeMatch: async () => ({ verdict: "match", used: "jev" }) });
  await W.tick({ nowMs: Date.parse("2023-11-03T13:30:00Z"), deps });
  await W.tick({ nowMs: Date.parse("2023-11-05T14:01:00Z"), deps });
  segs = segs.map((x) => ({ ...x, id: x.id.replace("ff", "fe") }));
  const before = W.listEvents({ ruleId: AFTER.id }).filter((e) => e.kind === "trip_gone").length;
  for (let i = 0; i < 5; i++) await W.tick({ nowMs: Date.parse("2023-11-06T14:01:00Z") + i * 11 * 60e3, deps });
  assert.equal(calls.sent.length, 1);
  assert.equal(W.listEvents({ ruleId: AFTER.id }).filter((e) => e.kind === "trip_gone").length - before, 1, "set aside once, not every tick");
});

const alertEvent = {type:"email.received",subject_key:"email:abc123",summary:"Google Alert digest",
  data:{message_id:"abc123",from:"Google Alerts <googlealerts-noreply@google.com>"}};
const alertTime = Date.parse("2023-10-31T14:00:00Z");
const listing = "The Acme Quartet live in Lisbon on June 5";
function digest(results) {
  return {headers:{from:alertEvent.data.from},message:{id:"abc123",payload:{headers:[
    {name:"Authentication-Results",value:"mx.google.com; dmarc=pass header.from=google.com"},
    {name:"From",value:alertEvent.data.from}
  ]}},body:"=== Daily Digest [Acme Quartet] ===\r\n\r\n"+results.map(s=>s+"\r\n<https://www.google.com/url?url=https%3A%2F%2Fexample.com%2Fexample>\r\n\r\n").join("")+
    "- - - - - - -\r\nAccount\r\n<https://www.google.com/alerts/remove?token=private>"};
}
function setupAlerts() {
  reset();
  W.upsertRule({id:"quartet",title:"Watch the Acme Quartet",recurrence:"each",
    trigger:{kind:"event",listens:["email.*"],condition:"Acme Quartet live in Lisbon"},action:{notify:"A concert!"}});
  W.spoolEvents([alertEvent]);
}

test("alerts exclude search headings, links, private account controls and unauthenticated mail",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["An unrelated headline",listing]);
  assert.deepEqual(snippets(mail,"abc123"),["An unrelated headline",listing]);
  assert.throws(()=>snippets(mail,"other"));
  mail.message.payload.headers[0].value="mx.google.com; dmarc=fail header.from=google.com";
  assert.throws(()=>snippets(mail,"abc123"));
});

test("mixed formats and unfinished results defer the whole digest",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Other",listing]);
  mail.body=mail.body.replace("<https://www.google.com/url?url=https%3A%2F%2Fexample.com%2Fexample>","<https://example.com/unknown>");
  assert.deepEqual(snippets(mail,"abc123"),[null]);
  const partial=digest(["Other"]);
  partial.body=partial.body.replace("- - - - - - -","Unfinished\r\n- - - - - - -");
  assert.deepEqual(snippets(partial,"abc123"),["Other",null]);
});

test("second opinion sees cancellations and ignores invented evidence", async()=>{
  setupAlerts();
  const cancelled="CANCELLED: "+listing;
  const {deps,calls}=fakeDeps({gogJson:()=>digest([cancelled]),
    alertJudge:async p=>{
      if(p.includes("Look for relevant"))return {decisions:["no_match"],quote:"invented evidence"};
      assert.ok(p.includes(cancelled));
      assert.ok(!p.includes("invented evidence"));
      return {decisions:["no_match"]};
    }});
  await W.tick({nowMs:alertTime,deps});
  assert.equal(calls.judged.length+calls.sent.length+calls.asked.length,0);
  assert.equal(W.getMatch("quartet",alertEvent.subject_key).verdict,"no_match");
});

test("malformed result selection retries, never caches a negative",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest([listing]),alertJudge:async()=>({decisions:[]})});
  await W.tick({nowMs:alertTime,deps});
  assert.ok(!W.getMatch("quartet",alertEvent.subject_key));
  deps.alertJudge=async()=>({decisions:["match"]});
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(calls.sent.length,1);
});

test("delivery blocks unchecked pre-upgrade matches even outside tick",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps();
  const {alertRevision}=await import("../lib/watch-alerts.mjs");
  const base={...alertEvent,alertRevision:alertRevision(W.getRule("quartet"))};
  const match={rule_id:"quartet",subject_key:alertEvent.subject_key,verdict:"match",detail:JSON.stringify(base)};
  const blocked = async m=>assert.rejects(W.fire(W.getRule("quartet"),m,alertEvent,{deps}),/requires verification/);
  await blocked(match);
  for (const verdict of ["no_match","unclear"]) {
    const detail=JSON.stringify({...base,alertVerdict:verdict});
    await blocked({...match,detail,verdict});
    await blocked({...match,detail});
  }
  const detail=JSON.stringify({...base,alertVerdict:"match"});
  await blocked({...match,detail,rule_id:"another-rule"});
  await blocked({...match,detail,subject_key:"email:elsewhere"});
  await blocked({...match,detail:JSON.stringify({...base,alertVerdict:"match",data:{...alertEvent.data,message_id:"other"}})});
  assert.equal(calls.sent.length,0);
});

test("read failure defers, late digest evidence can fire, no snippets in stored decisions", async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>{throw Error("offline")},alertJudge:async p=>{
    assert.ok(!p.includes("token=private"));
    return {decisions:p.includes(listing)?["match"]:Array(32).fill("no_match")};
  }});
  await W.tick({nowMs:alertTime,deps});
  assert.equal(calls.asked.length,0);
  assert.equal(calls.sent.length,0);
  deps.gogJson=()=>digest([...Array(32).fill("x ".repeat(1000)),listing]);
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(calls.sent.length,1);
  assert.ok(!W.getMatch("quartet",alertEvent.subject_key).detail.includes(listing));
  assert.ok(!fs.readFileSync(W.PATHS.state,"utf8").includes(listing));
});

test("an older digest question is re-evaluated before waking the user",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest(["An unrelated newsletter"]),alertJudge:async()=>({decisions:["no_match"]})});
  await W.tick({nowMs:alertTime,deps});
  W.db().prepare("UPDATE watch_matches SET verdict='unclear',detail=? WHERE rule_id='quartet'").run(JSON.stringify({type:alertEvent.type,data:alertEvent.data}));
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(calls.asked.length,0);
  assert.equal(W.getMatch("quartet",alertEvent.subject_key).verdict,"no_match");
});

test("a rejected first result cannot hide another verified listing in the same batch", async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest(["An unrelated headline",listing]),
    alertJudge:async p=>{
      assert.ok(p.includes(listing));
      return {decisions:["no_match","match"]};
    }});
  await W.tick({nowMs:alertTime,deps});
  assert.equal(calls.sent.length,1);
  assert.equal(calls.asked.length,0);
});

test("large alerts respect the tick call cap, resume and defer malformed verification", async()=>{
  setupAlerts();
  let count=0;
  const {deps,calls}=fakeDeps({gogJson:()=>digest([...Array(128).fill("Other listing"),listing]),
    alertJudge:async p=>{
      count++;
      if(!p.includes(listing)) return {decisions:Array(32).fill("no_match")};
      return {decisions:[count===10?"bad":"unclear"]};
    }});
  await W.tick({nowMs:alertTime,deps});
  assert.equal(count,4);
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(count,8);
  await W.tick({nowMs:alertTime+120000,deps});
  assert.equal(count,10);
  assert.equal(calls.asked.length,0);
  assert.equal(calls.sent.length,0);
  await W.tick({nowMs:alertTime+180000,deps});
  assert.equal(calls.asked.length,1);
  assert.equal(count,12);
});

test("a disagreement is retried without firing or caching a miss",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest([listing]),
    alertJudge:async p=>({decisions:[p.includes("Look for relevant")?"no_match":"match"]})});
  await W.tick({nowMs:alertTime,deps});
  assert.ok(!W.getMatch("quartet",alertEvent.subject_key));
  assert.equal(calls.asked.length+calls.sent.length,0);
  deps.alertJudge=async()=>({decisions:["match"]});
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(calls.sent.length,1);
});

test("multiple sections parse, imitated separators cannot silently remove a result",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Other"]);
  mail.body+="\n"+digest([listing]).body;
  assert.deepEqual(snippets(mail,"abc123"),["Other",listing]);
  for(const fake of ["=== Another heading ===","- - - - - -"]) {
    assert.deepEqual(snippets(digest(["Other",fake,listing]),"abc123"),fake.startsWith("===")?["Other",null,listing]:["Other",fake,listing]);
  }
});

test("conflicting early judgments cannot hide a later verified match",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest([...Array(32).fill("Other"),listing]),
    alertJudge:async p=>({decisions:p.includes(listing)?["match"]:
      Array(32).fill(p.includes("Look for relevant")?"no_match":"unclear")})});
  await W.tick({nowMs:alertTime,deps});
  assert.equal(calls.sent.length,1);
  assert.equal(calls.asked.length,0);
});

test("a returning message with a legacy negative can still match",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest([listing]),alertJudge:async()=>({decisions:["no_match"]})});
  await W.tick({nowMs:alertTime,deps});
  W.db().prepare("UPDATE watch_matches SET detail=? WHERE rule_id='quartet'").run(JSON.stringify(alertEvent));
  W.spoolEvents([alertEvent]);
  deps.alertJudge=async()=>({decisions:["match"]});
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(calls.sent.length,1);
});

test("a wrapped heading must terminate before a separate result block",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest([listing]);
  mail.body=mail.body.replace("] ===","]\n===");
  assert.deepEqual(snippets(mail,"abc123"),[listing]);
  mail.body=mail.body.replace("===\r\n\r\n","===\r\nHidden text\r\n\r\n");
  assert.deepEqual(snippets(mail,"abc123"),[null]);
});

test("a retried batch discards any later uncertainty before reconsideration",async()=>{
  setupAlerts();
  let count=0;
  const {deps,calls}=fakeDeps({gogJson:()=>digest(Array(33).fill("Other")),
    alertJudge:async()=>{
      count++;
      if(count===3||count===4)return {decisions:["unclear"]};
      return {decisions:Array(count>6?1:32).fill(count===1?"match":"no_match")};
    }});
  await W.tick({nowMs:alertTime,deps});
  assert.ok(!W.getMatch("quartet",alertEvent.subject_key));
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(count,8);
  assert.equal(calls.asked.length+calls.sent.length,0);
  assert.equal(W.getMatch("quartet",alertEvent.subject_key).verdict,"no_match");
});

test("ambiguous senders cannot use ordinary email matching or authenticate as an alert",async()=>{
  const {snippets,googleAlert}=await import("../lib/watch-alerts.mjs");
  const mail=digest([listing]);
  mail.headers.from="another@example.com, "+mail.headers.from;
  assert.ok(googleAlert({...alertEvent,data:{from:mail.headers.from}}));
  assert.throws(()=>snippets(mail,"abc123"));
  mail.headers.from=alertEvent.data.from;
  mail.message.payload.headers.push({name:"From",value:mail.headers.from});
  assert.throws(()=>snippets(mail,"abc123"));
});

test("editing a watch invalidates held decisions at delivery and on retry",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest([listing]),alertJudge:async()=>({decisions:["match"]})});
  await W.tick({nowMs:alertTime,deps,dryRun:true});
  const previous=W.getMatch("quartet",alertEvent.subject_key);
  assert.equal(previous.verdict,"match");
  const snapshot=W.getRule("quartet");
  const edited=W.upsertRule({id:"quartet",title:"A different city",recurrence:"each",
    trigger:{kind:"event",listens:["email.*"],condition:"Acme Quartet in Rome"},action:{notify:"Rome"}});
  await assert.rejects(W.fire(snapshot,previous,alertEvent,{deps}),/requires verification/);
  await assert.rejects(W.fire(edited,previous,alertEvent,{deps}),/requires verification/);
  deps.alertJudge=async()=>({decisions:["no_match"]});
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(W.getMatch("quartet",alertEvent.subject_key).verdict,"no_match");
  assert.equal(calls.sent.length,0);
});

test("adjacent sections without controls defer instead of dropping a possible cancellation",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Other"]);
  const start=mail.body.split("- - - - -")[0];
  mail.body=start+"=== "+listing+" ===\n\n";
  assert.deepEqual(snippets(mail,"abc123"),["Other",null]);
  mail.body+="News\n<https://www.google.com/url?url=https%3A%2F%2Fexample.com%2Ftest>";
  assert.deepEqual(snippets(mail,"abc123"),["Other",null]);
  mail.body=start+"=== CANCELLED ===\n\n"+listing+"\n<https://www.google.com/url?url=https%3A%2F%2Fexample.com%2Ftest>";
  assert.deepEqual(snippets(mail,"abc123"),["Other",null]);
  mail.body=start+"=== daily digest\n"+listing+" ===\n\nNews\n<https://www.google.com/url?url=https%3A%2F%2Fexample.com%2Ftest>";
  assert.deepEqual(snippets(mail,"abc123"),["Other",null]);
});

test("unfinished results or missing breaks cannot merge a query into evidence",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Other"]);
  const start=mail.body.split("- - - - -")[0];
  for (const header of ["unfinished\n=== "+listing+" ===\n\n","=== "+listing+" ===\n"]) {
    mail.body=start+header+"News\n<https://www.google.com/url?url=https%3A%2F%2Fexample.com%2Ftest>";
    assert.deepEqual(snippets(mail,"abc123"),["Other",null]);
  }
});

test("an ambiguous linked heading defers a miss but never hides a later match",async()=>{
  setupAlerts();
  const marker="=== "+listing+" ===";
  const {deps,calls}=fakeDeps({gogJson:()=>digest(["Other",marker]),
    alertJudge:async p=>{
      assert.ok(!p.includes(marker));
      return {decisions:p.includes(listing)?["no_match","match"]:["no_match"]};
    }});
  await W.tick({nowMs:alertTime,deps});
  assert.ok(!W.getMatch("quartet",alertEvent.subject_key));
  assert.equal(calls.asked.length+calls.sent.length,0);
  deps.gogJson=()=>digest(["Other",marker,listing]);
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(calls.sent.length,1);
});

test("unlinked artist or cancellation text quarantines the affected listing only",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Acme Quartet\n\nOther band live in Lisbon",listing]);
  assert.deepEqual(snippets(mail,"abc123"),[null,listing]);
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest(["Cancelled\n\n"+listing]),
    alertJudge:async()=>({decisions:["match"]})});
  await W.tick({nowMs:alertTime,deps});
  assert.ok(!W.getMatch("quartet",alertEvent.subject_key));
  assert.equal(calls.sent.length+calls.asked.length,0);
  const partial=digest([listing]);
  partial.body=partial.body.replace("- - - - - - -","unfinished\r\n- - - - - - -");
  deps.gogJson=()=>partial;
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(calls.sent.length,1);
});

test("consecutive links cannot detach a cancellation from the next listing",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Cancelled",listing,"Unrelated"]);
  mail.body=mail.body.replace("example>\r\n\r\n","example>\r\n");
  assert.deepEqual(snippets(mail,"abc123"),[null,"Unrelated"]);
});

test("inline or bare URLs cannot splice unrelated evidence",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  for(const url of ["https://example.com", "HTTP://example.com", "www.other.com"]) {
    const mail=digest(["Acme Quartet\n"+url+"\nOther show in Lisbon",listing]);
    assert.deepEqual(snippets(mail,"abc123"),[null,listing]);
  }
});

test("malformed headings preserve earlier listings and redirects must occupy a whole line",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest([listing]);
  mail.body+="\n=== Unfinished\n\n";
  assert.deepEqual(snippets(mail,"abc123"),[listing,null]);
  const extra=digest([listing,"Other"]);
  extra.body=extra.body.replace("example>","example> CANCELLED <https://example.com>");
  assert.deepEqual(snippets(extra,"abc123"),[null]);
});

test("malformed delimiters cannot detach cancellation text and a complete footer ends a listing",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Cancelled\n<http>\n\n"+listing,"Other"]);
  assert.deepEqual(snippets(mail,"abc123"),[null,"Other"]);
  const last=digest([listing]);
  last.body=last.body.replace("example>\r\n\r\n","example>\r\n");
  assert.deepEqual(snippets(last,"abc123"),[listing]);
});

test("non-Google links cannot clear a pending qualification",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Cancelled\n\n<https://example.com/unknown>\n\n"+listing,"Other"]);
  assert.deepEqual(snippets(mail,"abc123"),[null,"Other"]);
});

test("malformed redirects, bare domains and custom links cannot clear qualifications",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  for(const link of ["<https://www.google.com/url?broken>","<https://www.google.com/url?url=broken>",
      "example.net","ftp://example.com","mailto:person@example.com"]) {
    assert.deepEqual(snippets(digest(["Cancelled\n"+link+"\n\n"+listing,"Other"]),"abc123"),[null,"Other"]);
  }
});

test("only the actual destination hostname in the publisher position is redacted",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  assert.deepEqual(snippets(digest(["News\nexample.com\nTickets on sale","News\nother.com\nAnother"]),"abc123"),
    ["News\n[publisher]\nTickets on sale",null]);
});

test("venue shorthand and dotted performer names in the watch remain eligible",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const name="will.i.am";
  const mail=digest(["Acme Quartet @ Lisbon",name+" @ Lisbon",name+".example.net/show"]);
  assert.deepEqual(snippets(mail,"abc123",{condition:name+" concert"}),["Acme Quartet @ Lisbon",name+" @ Lisbon",null]);
  assert.deepEqual(snippets(mail,"abc123"),["Acme Quartet @ Lisbon","[redacted name] @ Lisbon",null]);
});

test("punctuated performer names survive even when shared with the publisher",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const rule={condition:"Watch for ‘will.i.am’ concerts"};
  const titles=["will.i.am: Live in Lisbon","[will.i.am] — tickets","will.i.am’s show","Tickets\nwill.i.am\nLive in Lisbon"];
  const mail=digest(titles);
  mail.body=mail.body.replaceAll("example.com","will.i.am");
  assert.deepEqual(snippets(mail,"abc123",rule),[...titles.slice(0,3),"Tickets\n[publisher or name, ambiguous: will.i.am]\nLive in Lisbon"]);
});

test("ordinary words and labels ending in URI-like text are not links",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const titles=["Grand Hotel: Acme Quartet live in Lisbon","Hotel:Tickets","Return: Show","Data: a performance"];
  assert.deepEqual(snippets(digest(titles),"abc123"),titles);
});

test("punctuation trimming preserves dotted names without admitting URL suffixes",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const rule={condition:"will.i.am concerts"};
  const titles=["Live: will.i.am...","Live: will.i.am…"];
  const links=["?token=private","/events","#token",":8080","?q=test&x=a"].map(s=>"will.i.am"+s);
  assert.deepEqual(snippets(digest([...titles,...links]),"abc123",rule),[...titles,...links.map(()=>null)]);
});

test("a dotted supporting artist does not suppress the requested band",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest([listing+" with will.i.am"]);
  assert.deepEqual(snippets(mail,"abc123",{condition:listing}),[listing+" with [redacted name]"]);
});

test("non-performance watches retain dotted dates and use their own criteria",async()=>{
  const {judgeAlert}=await import("../lib/watch-alerts.mjs");
  const rule={id:"opening",condition:"The library opens on 01.06.2027"};
  const ctx={getAlert:()=>digest(["Library opens 01.06.2027"]),alerts:new Map(),alertChecks:{},
    maxCalls:4,fallbacks:0,nowMs:alertTime,deps:{alertJudge:async p=>{
      assert.ok(p.includes("without any performer or event requirement"));
      assert.ok(p.includes("Library opens 01.06.2027"));
      return {decisions:["match"]};
    }}};
  assert.equal((await judgeAlert(rule,alertEvent,ctx)).verdict,"match");
});

test("a damaged fragment cannot block a separate verified question",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest(["other.net",listing]),
    alertJudge:async()=>({decisions:["unclear"]})});
  await W.tick({nowMs:alertTime,deps});
  assert.equal(calls.asked.length,1);
  assert.equal(calls.sent.length,0);
});

test("preserve publisher boundaries and keep IP links and queries out of model input",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Heading\nexample.com\nTickets","Heading\nAcme Quartet\nAnother band's concert",
    "192.0.2.1/show?token=private","[2001:db8::1]/show","localhost/path?token=secret"]);
  mail.body=mail.body.replaceAll("url=https%3A%2F%2Fexample.com","url=https%3A%2F%2Fwww.example.com");
  assert.deepEqual(snippets(mail,"abc123"),["Heading\n[publisher]\nTickets","Heading\nAcme Quartet\nAnother band's concert",null,null,null]);
});

test("bracketed artist names and dates are distinct from IPv6",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const titles=["[ABBA] tickets","Acme Quartet [2027]"];
  assert.deepEqual(snippets(digest([...titles,"[::1]/path"]),"abc123"),[...titles,null]);
});

test("venue mentions need no spaces and email addresses stay private",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const titles=["Quartet@Lisbon","Acme Quartet (@LisbonVenue)"];
  assert.deepEqual(snippets(digest([...titles,"Contact: name@example.com"]),"abc123"),[...titles,null]);
});

test("double slash separators remain evidence and contact URIs never reach the judge",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const title="Acme Quartet // Live in Lisbon // June 5";
  assert.deepEqual(snippets(digest([title,"sms:+15550100000","custom:+15550100000","//example.org"]),"abc123"),
    [title,null,null,null]);
});

test("wrapped parameters are withheld and a named dotted performer may precede a venue",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const mail=digest(["Tickets\n?token=private","&token=private","will.i.am@Lisbon","will.i.am@example.net"]);
  assert.deepEqual(snippets(mail,"abc123",{condition:"will.i.am in Lisbon"}),[null,null,"will.i.am@Lisbon",null]);
});

test("dotted venues differ from addresses and oversized entries never hide a later concert",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const venue="Acme Quartet @St.James Hall in Lisbon";
  assert.deepEqual(snippets(digest([venue,"name@St.James"]),"abc123"),[venue,null]);
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest(["x".repeat(90000),listing]),
    alertJudge:async p=>({decisions:p.includes(listing)&&p.length<8192?["match"]:[]})});
  await W.tick({nowMs:alertTime,deps});
  assert.equal(calls.sent.length,1);
});

test("a failed multi-result check splits into smaller batches on retry",async()=>{
  setupAlerts();
  const {deps,calls}=fakeDeps({gogJson:()=>digest(["Other",listing]),alertJudge:async p=>{
    const data=JSON.parse(p.split("\n").at(-1));
    if (data.results.length>1) throw Error("too large");
    return {decisions:[data.results[0]===listing?"match":"no_match"]};
  }});
  await W.tick({nowMs:alertTime,deps});
  assert.equal(calls.sent.length,0);
  await W.tick({nowMs:alertTime+60000,deps});
  assert.equal(calls.sent.length,1);
});

test("dash-separated names survive alongside oversized malformed text",async()=>{
  const {snippets}=await import("../lib/watch-alerts.mjs");
  const title="will.i.am—Live in Lisbon";
  const mail=digest(["[".repeat(100000),".".repeat(100000)+"a",title]);
  assert.deepEqual(snippets(mail,"abc123",{condition:"will.i.am in Lisbon"}),[null,null,title]);
  mail.body="x".repeat(4*1024*1024+1);
  assert.throws(()=>snippets(mail,"abc123"),/too large/);
});

// ─── Jori's own watches (§ Jori's own watches) ─────────────────────────────

const ownSpec = (over = {}) => ({
  id: "own-pt-0a1b2c", title: "Check that the cancelled plan stopped billing", origin: "dream",
  trigger: { kind: "at", at: "2024-01-12T14:00:00Z" },
  action: { agent: "Look for a charge after the cancellation; if there is one, tell the user and draft the dispute." },
  own: { why: "The cancellation was confirmed by phone only, so I will check the next bill.", task: "pt-0a1b2c" },
  ...over,
});

test("Jori's own watch does the work itself: no reminder to the user, no borrowed quote, and an end", () => {
  assert.doesNotThrow(() => W.normalizeSpec(ownSpec()));
  assert.throws(() => W.normalizeSpec(ownSpec({ action: { notify: "Check the bill" } })), /needs action\.agent.*no notify/s);
  assert.throws(() => W.normalizeSpec(ownSpec({ action: { agent: "x", task: { title: "Check the bill" } } })), /no notify \/ task \/ email/);
  assert.throws(() => W.normalizeSpec(ownSpec({ request: "remind me" })), /own or request, not both/);
  assert.throws(() => W.normalizeSpec(ownSpec({ own: { why: " " } })), /own\.why/);
  assert.throws(() => W.normalizeSpec(ownSpec({ own: { why: "x", task: "milk" } })), /own\.task/);
  const event = { kind: "event", listens: ["email.received"], condition: "the refund notice arrives" };
  assert.throws(() => W.normalizeSpec(ownSpec({ trigger: event })), /expires_at/);
  assert.doesNotThrow(() => W.normalizeSpec(ownSpec({ trigger: event, expires_at: "2024-02-19T00:00:00Z" })));
});

test("an own watch fires its agent with the why and the task, can be looked at again later, and ends after a cap", async () => {
  const r = W.upsertRule(ownSpec(), Date.parse("2023-12-24T15:00:00Z"));
  assert.equal(r.own_task, "pt-0a1b2c");
  const texts = [];
  const { deps, calls } = fakeDeps({ fetchSegments: () => [], dispatchAgent: async (rule, _m, item) => { texts.push(W.agentTaskText(rule, item)); return "dispatched"; } });
  const day = Date.parse("2024-01-12T14:05:00Z");
  await W.tick({ nowMs: day, deps });
  assert.equal(texts.length, 1);
  assert.match(texts[0], /Set by: Jori itself/);
  assert.match(texts[0], /Project task: pt-0a1b2c/);
  assert.equal(calls.sent.filter((x) => x.id === r.id).length, 0, "the user is not told to do it");
  assert.equal(W.getRule(r.id).status, "done");

  // Not settled yet: the agent looks again a week later, and that look fires too.
  assert.throws(() => W.rearmOwn(r.id, { at: "2024-01-19T14:00:00Z", nowMs: day }), /--reason/);
  assert.throws(() => W.rearmOwn(r.id, { at: "2024-01-12T14:10:00Z", reason: "x", nowMs: day }), /30 minutes/);
  W.rearmOwn(r.id, { at: "2024-01-19T14:00:00Z", reason: "the bill is not out yet", by: "watch-action", nowMs: day });
  assert.equal(W.getRule(r.id).status, "active");
  await W.tick({ nowMs: Date.parse("2024-01-19T13:00:00Z"), deps });
  assert.equal(texts.length, 1, "not before its new time");
  await W.tick({ nowMs: Date.parse("2024-01-19T14:05:00Z"), deps });
  assert.equal(texts.length, 2);

  for (let i = 1; i < W.MAX_OWN_REARMS; i++) W.rearmOwn(r.id, { at: new Date(day + (10 + i) * 864e5).toISOString(), reason: "still open", nowMs: day + 8 * 864e5 });
  assert.throws(() => W.rearmOwn(r.id, { at: "2024-03-04T14:00:00Z", reason: "still open", nowMs: day + 8 * 864e5 }), /already moved 12 times/);
  W.setStatus(r.id, "done");
});

test("an own watch moved before it fired does not also fire at its old time", async () => {
  W.upsertRule(ownSpec({ id: "own-moved-early", own: { why: "Look at the first statement." }, trigger: { kind: "at", at: "2024-03-04T15:00:00Z" } }), Date.parse("2024-02-24T15:00:00Z"));
  const fired = [];
  const { deps } = fakeDeps({ fetchSegments: () => [], dispatchAgent: async (rule) => { fired.push(rule.id); return "dispatched"; } });
  await W.tick({ nowMs: Date.parse("2024-03-03T15:00:00Z"), deps }); // the old time's match exists now
  W.rearmOwn("own-moved-early", { at: "2024-03-08T15:00:00Z", reason: "the statement comes later", nowMs: Date.parse("2024-03-03T15:30:00Z") });
  await W.tick({ nowMs: Date.parse("2024-03-04T15:05:00Z"), deps });
  assert.deepEqual(fired, []);
  await W.tick({ nowMs: Date.parse("2024-03-08T15:05:00Z"), deps });
  assert.deepEqual(fired, ["own-moved-early"]);
});

test("a watch the user asked for is never Jori's to move or take over; their words turn an own watch into theirs", () => {
  W.upsertRule({ id: "asked-by-user", title: "Call the dentist", trigger: { kind: "at", at: "2024-05-04T14:00:00Z" }, action: { notify: "Call the dentist" }, origin: "chat", request: "remind me on May 5" });
  assert.throws(() => W.rearmOwn("asked-by-user", { at: "2024-06-04T14:00:00Z", reason: "x" }), /the user asked for/);
  assert.throws(() => W.upsertRule(ownSpec({ id: "asked-by-user" })), /the user asked for; give Jori's own watch another id/);
  assert.throws(() => W.markTold("asked-by-user", { where: "chat" }), /not one of Jori's own/);

  W.upsertRule(ownSpec({ id: "own-then-asked" }));
  // A corrected spec without `own` stays Jori's own, under the same rules.
  const { own, ...bare } = ownSpec({ id: "own-then-asked", title: "Corrected" });
  assert.equal(W.upsertRule(bare).own_why, own.why);
  assert.throws(() => W.upsertRule({ ...bare, action: { notify: "Check the bill" } }), /needs action\.agent/);
  const theirs = W.upsertRule({ ...bare, action: { notify: "Check the bill" }, request: "yes, remind me too" });
  assert.equal(theirs.own_why, null);
  for (const id of ["asked-by-user", "own-then-asked"]) W.setStatus(id, "done");
});

test("the user is told about each own watch once, and the scorecard counts own watches apart", async () => {
  W.upsertRule(ownSpec({ id: "own-untold" }));
  assert.ok(W.ownWatches({ untold: true }).some((r) => r.id === "own-untold"));
  let s = await W.stats({ days: 7 });
  assert.ok(s.own.untold.includes("own-untold"));
  assert.ok(!s.watches.without_request_quote.includes("own-untold"), "an own watch is not a request missing its quote");
  assert.throws(() => W.markTold("own-untold", {}), /--in is required/);
  W.markTold("own-untold", { where: "chat" });
  assert.ok(!W.ownWatches({ untold: true }).some((r) => r.id === "own-untold"));
  W.upsertRule(ownSpec({ id: "own-untold", title: "Reworded" }));
  assert.equal(W.getRule("own-untold").told_in, "chat", "a reworded watch is not announced again");
  s = await W.stats({ days: 7 });
  assert.equal(s.own.active, 1);
  W.setStatus("own-untold", "done");
});

test("a delivery's new date arms Jori's own watch again after it fired, but never one that was retired", async () => {
  const at = (iso, id = "own-delivery") => ownSpec({ id, own: { why: "Check the package came." }, trigger: { kind: "at", at: iso, when: "the day after the package is due" } });
  W.upsertRule(at("2024-06-05T14:00:00Z"), Date.parse("2024-06-04T14:00:00Z"));
  let fires = 0;
  const { deps, calls } = fakeDeps({ dispatchAgent: async () => { fires++; return "dispatched"; } });
  await W.tick({ nowMs: Date.parse("2024-06-05T13:30:00Z"), deps });
  assert.equal(calls.reviews.length, 0, "its time is not second-guessed: the agent decides when it fires");
  await W.tick({ nowMs: Date.parse("2024-06-05T14:05:00Z"), deps });
  assert.equal(fires, 1);
  W.upsertRule(at("2024-06-08T14:00:00Z"), Date.parse("2024-06-05T15:00:00Z"));
  assert.equal(W.getRule("own-delivery").status, "active");
  W.setStatus("own-delivery", "done", undefined, { by: "email", reason: "delivered" });
  W.upsertRule(at("2024-06-12T14:00:00Z"), Date.parse("2024-06-06T15:00:00Z"));
  assert.equal(W.getRule("own-delivery").status, "done");
  assert.throws(() => W.rearmOwn("own-delivery", { at: "2024-06-12T14:00:00Z", reason: "x", nowMs: Date.parse("2024-06-06T15:00:00Z") }), /was retired/);
});
