// open-questions — the ledger of every question Jori has asked the user in
// chat that the user has not answered yet, so none of them is lost.
//
// WHY. Questions deserve a response. Because they are floated via the hum they
// may arrive at a time the user can't answer and later be hidden by the flow of
// messages, so they are repeated until answered. No question goes unanswered
// unless it is no longer relevant (a "where were you today?" is not going to
// be relevant tomorrow).
//
// Before this, hum held ONE question in hum-pending-question.json with a
// 15-minute window; when the window closed the question was cleared and simply
// vanished. Now every question hum-ask sends is recorded here and stays OPEN
// until one of:
//   - answered  — hum-answer filed the user's answer (any time, any re-ask);
//   - retired   — no longer relevant: the hum ranker judged it so on a re-ask
//                 tick, or the resolve-first gate found the answer in the user's
//                 records before re-asking;
//   - lapsed    — a time-bound question (the location lanes) past its
//                 relevant_until, the end of the local day it was asked on.
// The `open_questions` hum lane (agent/scripts/hum-harvesters/open_questions.mjs)
// re-asks what is still open on a backing-off schedule, reusing the question's
// original id so a late answer to any copy files against the same question.
//
// Each sent copy's jori_messages row carries metadata.question_id (and
// question_until for time-bound ones); answering or retiring stamps
// metadata.question_state on every copy, so the app colours a question while it
// is open and stops once it is settled (apps/companion/Jori/ContentView.swift).
//
// Storage: append-only data/open-questions.jsonl, one event per line —
//   {ev:"asked", id, at, question, subject, lane, memory_hook, rationale, msg_id, relevant_until}
//   {ev:"answered", id, at, via}
//   {ev:"retired", id, at, why}
// Folded in code; nothing here reads what the user said (Rule #0b).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { installTools } from "./root.cjs";
// The installation's home time zone (agent/local/instance.json tz; the host zone when unset).
const instanceTz = () => createRequire(import.meta.url)("./instance.cjs").instance().tz;

const DATA = () => process.env.JORI_DATA_DIR || installTools("data");
export const LEDGER = () => path.join(DATA(), "open-questions.jsonl");
const ROOT = installTools();
const SUPABASE_URL = `https://${createRequire(import.meta.url)("./instance.cjs").instance().supabase_project}.supabase.co`;

// Lanes whose questions are about one moment of one day ("where were you at
// 3pm?"). They lapse at the end of the local day they were asked on and are
// never re-asked.
export const TIME_BOUND_LANES = new Set(["location_context", "location_context_edge"]);
// Lanes that already repeat their own questions until settled (hum_asks:
// REASK_AFTER_DAYS in lib/hum-ideas.mjs) — recorded for colour and late
// answers, but not re-asked from here, so the user is never asked twice.
// finance-review: the weekly review re-asks its own from the packet each Sunday,
// and its questions carry bank rows that never go through a hum (chat) ping.
export const SELF_REASKING_LANES = new Set(["hum_asks", "finance-review"]);
// Hours after the latest ask before the next re-ask: the next day, then two
// days, four, then weekly until it is settled.
export const REASK_AFTER_H = [20, 44, 92, 164];

function readEvents(file = LEDGER()) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

/** The ledger's events from a given data dir (tests, hum-reply-target's `dir`). */
export function readLedger(dir) {
  return readEvents(dir ? path.join(dir, "open-questions.jsonl") : LEDGER());
}

function append(ev, file = LEDGER()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(ev) + "\n");
}

/** End of the local day containing `iso`, in `tz`, as an ISO instant. */
export function endOfLocalDay(iso, tz) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const day = fmt.format(new Date(iso));
  // Walk forward by hours, then minutes, while still on the same local date (DST-safe).
  let t = Date.parse(iso);
  while (fmt.format(new Date(t + 3600e3)) === day) t += 3600e3;
  while (fmt.format(new Date(t + 60_000)) === day) t += 60_000;
  return new Date(t + 59_999).toISOString();
}

export function userTz() {
  try {
    const tz = JSON.parse(fs.readFileSync(path.join(DATA(), "user-timezone.json"), "utf8")).timezone;
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return tz;
  } catch { return instanceTz(); }
}

/** The relevant_until a question asked now on `lane` gets (null = until settled). */
export function relevantUntilFor(lane, atIso, tz = userTz()) {
  return TIME_BOUND_LANES.has(lane) ? endOfLocalDay(atIso, tz) : null;
}

/** Fold the event log into one record per question id. */
export function foldQuestions(events = readEvents()) {
  const byId = new Map();
  for (const e of events) {
    if (!e?.id) continue;
    let q = byId.get(e.id);
    if (e.ev === "asked") {
      if (!q) {
        q = { id: e.id, status: "open", first_asked_at: e.at, original_question: e.question, asks: 0, msg_ids: [],
          subject: e.subject ?? null, lane: e.lane ?? null, memory_hook: e.memory_hook ?? null, rationale: e.rationale ?? null,
          relevant_until: e.relevant_until ?? null };
        byId.set(e.id, q);
      }
      q.asks += 1;
      q.last_asked_at = e.at;
      q.question = e.question;
      if (e.msg_id) q.msg_ids.push(e.msg_id);
    } else if (q && q.status === "open" && (e.ev === "answered" || e.ev === "retired")) {
      q.status = e.ev;
      q.closed_at = e.at;
      if (e.why) q.why = e.why;
      if (e.via) q.via = e.via;
    }
  }
  return byId;
}

const lapsed = (q, now) => q.relevant_until && Date.parse(q.relevant_until) < now;

/** Open questions, oldest first. Time-bound ones past their day are excluded. */
export function openQuestions(now = Date.now(), events) {
  return [...foldQuestions(events).values()]
    .filter((q) => q.status === "open" && !lapsed(q, now))
    .sort((a, b) => String(a.first_asked_at).localeCompare(String(b.first_asked_at)));
}

export function getQuestion(id, events) {
  return foldQuestions(events).get(id) || null;
}

/** Find the question a chat message id was sent as (any copy). */
export function questionForMessage(msgId, events) {
  if (!msgId) return null;
  for (const q of foldQuestions(events).values()) if (q.msg_ids.includes(msgId)) return q;
  return null;
}

/** Open questions due for a re-ask now, oldest first. */
export function dueForReask(now = Date.now(), events) {
  return openQuestions(now, events).filter((q) => {
    if (TIME_BOUND_LANES.has(q.lane) || SELF_REASKING_LANES.has(q.lane)) return false;
    if (String(q.memory_hook || "").startsWith("hum_improvement:")) return false;
    const wait = REASK_AFTER_H[Math.min(q.asks - 1, REASK_AFTER_H.length - 1)];
    return now - Date.parse(q.last_asked_at) >= wait * 3600e3;
  });
}

export function recordAsked({ id, question, subject = null, lane = null, memory_hook = null, rationale = null, msg_id = null, relevant_until = null, finding_key = null, at = new Date().toISOString() }) {
  append({ ev: "asked", id, at, question, subject, lane, memory_hook, rationale, msg_id, relevant_until, ...(finding_key ? { finding_key } : {}) });
}

export function recordAnswered(id, via = "hum-answer") {
  const q = getQuestion(id);
  if (!q || q.status !== "open") return null;
  append({ ev: "answered", id, at: new Date().toISOString(), via });
  return q;
}

export function recordRetired(id, why) {
  const q = getQuestion(id);
  if (!q || q.status !== "open") return null;
  append({ ev: "retired", id, at: new Date().toISOString(), why: String(why || "no longer relevant").slice(0, 300) });
  return q;
}

function supabaseKey() {
  // An env var set but empty means "offline" (tests); only an unset one falls through to .env.
  if (process.env.SUPABASE_SERVICE_ROLE_KEY !== undefined) return process.env.SUPABASE_SERVICE_ROLE_KEY || null;
  try {
    for (const line of fs.readFileSync(path.join(ROOT, ".env"), "utf8").split("\n")) {
      if (line.startsWith("SUPABASE_SERVICE_ROLE_KEY=")) return line.slice("SUPABASE_SERVICE_ROLE_KEY=".length).trim();
    }
  } catch {}
  return null;
}

/**
 * Stamp metadata.question_state on every chat row a question was sent as, so
 * the app stops colouring it. Merges into the row's existing metadata (a choice
 * card's `choices` must survive). Best-effort: returns the count stamped.
 * `onlyUnset` leaves a row that already has a question_state alone.
 */
export async function stampRows(msgIds, state, fetchFn = fetch, { onlyUnset = false } = {}) {
  const key = supabaseKey();
  if (!key || !msgIds?.length) return 0;
  const h = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  let n = 0;
  for (const id of msgIds) {
    try {
      const r = await fetchFn(`${SUPABASE_URL}/rest/v1/jori_messages?id=eq.${encodeURIComponent(id)}&select=metadata`, { headers: h, signal: AbortSignal.timeout(8000) });
      const rows = r.ok ? await r.json() : [];
      if (!rows.length) continue;
      // onlyUnset: a row already settled some way (answered, dismissed, closed) keeps that.
      if (onlyUnset && rows[0].metadata?.question_state) continue;
      const metadata = { ...(rows[0].metadata || {}), question_state: state };
      const u = await fetchFn(`${SUPABASE_URL}/rest/v1/jori_messages?id=eq.${encodeURIComponent(id)}`, {
        method: "PATCH", headers: { ...h, Prefer: "return=minimal" }, body: JSON.stringify({ metadata }), signal: AbortSignal.timeout(8000),
      });
      if (u.ok) n += 1;
    } catch { /* best-effort */ }
  }
  return n;
}

/** Ids of the chat rows whose metadata.<field> equals one of `values` (best-effort; a failed lookup adds none). */
async function rowIdsByMeta(field, values, fetchFn, key, extra = "") {
  const h = { apikey: key, Authorization: `Bearer ${key}` };
  const ids = [];
  for (const v of values) {
    if (v === undefined || v === null || v === "") continue;
    try {
      const r = await fetchFn(`${SUPABASE_URL}/rest/v1/jori_messages?metadata-%3E%3E${field}=eq.${encodeURIComponent(v)}${extra}&select=id`, { headers: h, signal: AbortSignal.timeout(8000) });
      const rows = r.ok ? await r.json() : [];
      for (const row of rows) if (row?.id) ids.push(row.id);
    } catch { /* best-effort */ }
  }
  return ids;
}

/**
 * Stamp metadata.question_state on every chat row tagged with one of these
 * metadata.question_id values. For questions with no ledger entry that name
 * their rows only by the id they carry (daily-summary-fix's "dsf:<date>:<n>"),
 * so the app stops listing them as open once they are answered. Idempotent and
 * best-effort: returns the count of rows stamped.
 */
export async function stampByQuestionId(questionIds, state, fetchFn = fetch) {
  const key = supabaseKey();
  if (!key || !questionIds?.length) return 0;
  return stampRows(await rowIdsByMeta("question_id", questionIds, fetchFn, key), state, fetchFn);
}

/**
 * A run with its own data dir (a test, a scratch tree) must never write the live
 * chat rows: with the real fetch it stamps nothing. A caller that hands in its own
 * fetch (a test's fake) is never the live store, so it is not held back.
 */
function sandboxed(fetchFn) {
  if (fetchFn !== fetch || !process.env.JORI_DATA_DIR) return false;
  return path.resolve(process.env.JORI_DATA_DIR) !== path.resolve(installTools("data"));
}

/**
 * The ONE place a question's chat rows are marked answered, whichever flow or path
 * recorded the answer (2026-12-07, the user wants this to apply to all answered
 * questions, not only daily summary ones). A question reaches the app as one or
 * several copies (re-asks) and is named by whichever handle its sender kept:
 *   msgIds       the chat rows' own ids (the ledger's msg_id, a card's id)
 *   questionIds  metadata.question_id (hum questions, dsf:<date>:<n>, finance review)
 *   findingKeys  metadata.finding_key (a hum question's dedup key)
 *   decisionRefs metadata.decision_ref (a decision card's queue ref)
 * Every row any handle finds is stamped question_state="answered", so the app's
 * tray and bubble colour drop it even when the answer was typed plainly and not
 * threaded. Merges into the row's metadata (a card's `choices` survive), leaves a
 * row that already has a state (dismissed, closed, answered) alone, so it is
 * idempotent, and is best-effort: it never throws and never blocks the answer.
 * Returns { matched, stamped, skipped? }.
 */
export async function markAnswered({ msgIds = [], questionIds = [], findingKeys = [], decisionRefs = [] } = {}, { state = "answered", fetchFn = fetch } = {}) {
  const none = { matched: 0, stamped: 0 };
  try {
    const key = supabaseKey();
    if (!key) return { ...none, skipped: "no key" };
    if (sandboxed(fetchFn)) return { ...none, skipped: "sandbox" };
    const ids = new Set((msgIds || []).filter(Boolean).map(String));
    for (const id of await rowIdsByMeta("question_id", [...new Set(questionIds || [])], fetchFn, key)) ids.add(id);
    for (const id of await rowIdsByMeta("finding_key", [...new Set(findingKeys || [])], fetchFn, key)) ids.add(id);
    for (const id of await rowIdsByMeta("decision_ref", [...new Set(decisionRefs || [])], fetchFn, key)) ids.add(id);
    if (!ids.size) return none;
    return { matched: ids.size, stamped: await stampRows([...ids], state, fetchFn, { onlyUnset: true }) };
  } catch { return none; }
}

/**
 * Backfill for the rows the stamp missed: every question whose own record says it was
 * answered in the last `days` days (the ledger's `answered` events, and the daily
 * summary fixer's questions with answered_at) but whose chat row has no question_state.
 * `dsDir` is the fixer's per-day state dir. `dryRun` counts without writing.
 * Returns { ledger, dsf, matched, stamped } (counts of questions looked at / rows).
 */
export async function backfillAnswered({ days = 14, dryRun = false, dsDir = null, now = Date.now(), fetchFn = fetch, events } = {}) {
  const since = now - days * 864e5;
  const questionIds = new Set();
  const msgIds = new Set();
  let ledger = 0, dsf = 0;
  for (const q of foldQuestions(events).values()) {
    if (q.status !== "answered" || !(Date.parse(q.closed_at) >= since)) continue;
    ledger += 1;
    questionIds.add(q.id);
    for (const m of q.msg_ids || []) msgIds.add(m);
  }
  const dir = dsDir || process.env.DS_FIX_DIR || path.join(ROOT, "data", "daily-summary-fix");
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)); } catch { /* none */ } // lang-regex-ok: our own state file names
  for (const f of files) {
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { continue; }
    (s.questions || []).forEach((q, i) => {
      if (!q.answered_at || !(Date.parse(q.answered_at) >= since)) return;
      dsf += 1;
      questionIds.add(`dsf:${f.slice(0, 10)}:${q.n || i + 1}`);
    });
  }
  if (dryRun) {
    const key = supabaseKey();
    if (!key) return { ledger, dsf, matched: 0, stamped: 0, skipped: "no key" };
    const ids = new Set(msgIds);
    for (const id of await rowIdsByMeta("question_id", [...questionIds], fetchFn, key)) ids.add(id);
    // Count only the rows that would change: no state yet.
    let open = 0;
    for (const id of ids) {
      try {
        const r = await fetchFn(`${SUPABASE_URL}/rest/v1/jori_messages?id=eq.${encodeURIComponent(id)}&select=metadata`, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
        const rows = r.ok ? await r.json() : [];
        if (rows.length && !rows[0].metadata?.question_state) open += 1;
      } catch { /* best-effort */ }
    }
    return { ledger, dsf, matched: ids.size, stamped: 0, would_stamp: open };
  }
  const r = await markAnswered({ msgIds: [...msgIds], questionIds: [...questionIds] }, { fetchFn });
  return { ledger, dsf, ...r };
}
