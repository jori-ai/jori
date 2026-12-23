// project-tasks — the task ledger behind the project pages (plugins/projects,
// jobs/projects.md § Tasks, jobs/project-work.md).
//
// Every project page names what the user might need; this turns those needs into
// tasks with an id, an owner, a due date and a state, so they can be tracked,
// put on the user's own task list, followed up when they slip, and, where Jori
// can do the work itself, done by Jori.
//
//   The ledger      data/projects/tasks.json, one writer at a time (a lock file).
//                   Agent turns change it only through `projects task …`.
//   Google Tasks    syncGoogle(): the user's tasks (owner "user") go on their own
//                   task list with a due date; their edits win (a completed or
//                   deleted task closes the ledger task, a changed title or date
//                   is adopted). Code only, run from cron.
//   The page        renderTasksSection(): a `## Tasks` section inside the managed
//                   block, written by code from the ledger and never by a model.
//   Slips           slipped(): the user's open tasks past due, at most one
//                   follow-up a week each.
//   Jori's work     workQueue() and workBudget(): which tasks Jori may work on
//                   tonight, and how much of the week's allowance that lane spent.
//   Loose items    Task types with no project of their own (`type`, 2026-12-05):
//                   `promise` (something Jori said it would do later, in a chat or an
//                   email), `plan-step` (one step of a multi-step request made in
//                   chat, under a `parent` task) and `waiting` (something another
//                   person owes the user: owner "other", `who`). They live in the same ledger so
//                   "what does Jori owe the user" has one answer (`jori agenda`), but
//                   the nightly projects job, its slip follow-ups and project-work
//                   leave them alone (isLoose) until they are switched on.
//   Proposals      A task for the user that a job thought of (the nightly projects
//                   job, the dream, project-work, a chat follow-on) is PROPOSED, not
//                   added (the user wants each task asked about in chat, with the
//                   rationale explained in detail and a date proposed, and wants to
//                   decide). Status `proposed` never reaches their list; a card asks
//                   (`projects proposals send`), and their answer accepts it (status
//                   `open`, with their date) or declines it (status `declined`).
//                   What they said is kept on the task (`proposal`) and summed up by
//                   proposalFeedback() for the next proposals. A task the user asked
//                   for in their own words is added at once (`--asked`).
//   What belongs on the user's list: only what only they can
//                   do, what they asked for, and what they put there themselves.
//                   Anything Jori can do or check is Jori's task (owner "jori").
//                   A task moved from the user to Jori comes off their list on the
//                   next sync, unless it is theirs (they made it, asked for it, or
//                   edited it since): that needs their words (`task update --quote`).
//   Jori's watches  A Jori task that waits for a date or an event is linked to the
//                   watch that will act on it (`watches`, `projects task watch`,
//                   system/watch.md § Jori's own watches). workQueue() leaves it
//                   alone while that watch is armed, so the night lane never does
//                   "check on Jan 8" in December; if the watch is over and the task
//                   is still open, the lane picks it up.
//   Outside updates addUpdate() … foldUpdates(): a change in a tracker the project
//                   keeps elsewhere, recorded in `updates`, shown on the page under
//                   `## Just in` and queued (`meta.refresh`) for the nightly turn.
//
// Deciding what a task is, who owns it, and whether it is done is the model's
// (Rule #0b); this file only stores, syncs and renders.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const LIB = path.join(__dirname, "..", "..", "..", "lib");
const { installTools } = require(path.join(LIB, "root.cjs"));
const { instance, instanceValue, localConfig } = require(path.join(LIB, "instance.cjs"));

// A task the user ticked off, deleted, moved or closed in chat settles its
// subject for the hum's "already settled?" check: written through to the
// durable settled index (lib/hum-settled-index.mjs noteTask) the moment it is
// recorded, so the next check sees it without waiting for a sync. Best effort,
// never throws; the index also re-syncs from this ledger before every check.
function noteSettledTask(t) {
  // A ledger other than the installation's (a test's) has no index to write to.
  if (process.env.PROJECTS_TASKS_FILE && !process.env.JORI_DATA_DIR) return;
  try { require(path.join(LIB, "hum-settled-index.mjs")).noteTask(t); } catch { /* the index catches up on its next sync */ }
}

const OWNERS = ["user", "jori", "other"];
const JORI_MODES = ["no", "autonomous", "needs_ok"];
const SIZES = ["small", "medium", "large"];
const WORK_KINDS = ["code", "pr", "doc", "note", "research"];
// Task types. `task` is a project task (the default, every task before
// 2026-12-05). `promise` (Jori said it would), `plan-step` (a step of a chat
// request) and `waiting` (someone else owes the user something: owner "other",
// with --who) may have no project (isLoose).
const TYPES = ["task", "promise", "plan-step", "waiting"];
// What code can check before a task is called done (optional; never required).
const DONE_CHECKS = ["email-sent", "calendar-event", "pr-merged", "watch-fired", "file-exists"];
const MARKER = (id) => `[jori:${id}]`;
const DAY_MS = 864e5;

function ledgerPath() {
  return process.env.PROJECTS_TASKS_FILE || installTools("data", "projects", "tasks.json");
}

function today(now = Date.now()) {
  const tz = instanceValue("tz") || "UTC";
  return new Date(now).toLocaleDateString("en-CA", { timeZone: tz });
}

function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

function isDay(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)); // lang-regex-ok: date shape
}

function ownerFirstName() {
  const n = String(instance().owner_name || "").trim();
  return n && n !== "the user" ? n.split(" ")[0] : "The user";
}

function newId(existing) {
  for (;;) {
    const id = `pt-${crypto.randomBytes(3).toString("hex")}`;
    if (!existing[id]) return id;
  }
}

// ── the ledger file ──────────────────────────────────────────────────────────

function emptyLedger() {
  return { version: 1, tasks: {}, meta: { reviewed: {} } };
}

function load(file = ledgerPath()) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!j.tasks) j.tasks = {};
    if (!j.meta) j.meta = { reviewed: {} };
    if (!j.meta.reviewed) j.meta.reviewed = {};
    return j;
  } catch (e) {
    if (e.code === "ENOENT") return emptyLedger();
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
}

function save(ledger, file = ledgerPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 1) + "\n");
  fs.renameSync(tmp, file);
}

// One writer at a time: the half-hourly sync and an agent turn can overlap.
function withLock(fn, file = ledgerPath(), { waitMs = 30000 } = {}) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // A lock older than 10 minutes belongs to a process that died.
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 600000) { fs.rmSync(lock, { force: true }); continue; } } catch { continue; }
      if (Date.now() - start > waitMs) throw new Error("the task ledger is locked by another writer; try again");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  try {
    const ledger = load(file);
    const out = fn(ledger);
    save(ledger, file);
    return out;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

// ── task operations (pure: they change the ledger object they are given) ─────

// A promise or a plan step: not a project task. The nightly projects job, the
// slip follow-ups and project-work skip these until they are switched on.
function isLoose(t) {
  return !!t && (t.type || "task") !== "task";
}

function tomorrow(now = Date.now()) {
  return today(now + DAY_MS);
}

function cleanSource(s) {
  if (!s || typeof s !== "object") return null;
  const out = {
    channel: s.channel ? String(s.channel).slice(0, 40) : null,
    message_id: s.message_id ? String(s.message_id).slice(0, 120) : null,
    quote: s.quote ? String(s.quote).trim().slice(0, 500) : null,
  };
  return out.channel || out.message_id || out.quote ? out : null;
}

function cleanDoneCheck(c) {
  if (c == null || c === "") return null;
  let v = c;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { throw new Error("--done-check must be JSON: {\"kind\": \"…\", …}"); }
  }
  if (!v || typeof v !== "object" || !DONE_CHECKS.includes(v.kind)) throw new Error(`--done-check kind must be ${DONE_CHECKS.join("|")}`);
  return v;
}

function stamp(t, by, now) {
  t.updated_at = new Date(now).toISOString();
  t.updated_by = by || "projects";
}

function addTask(ledger, f, { now = Date.now() } = {}) {
  const type = f.type || "task";
  if (!TYPES.includes(type)) throw new Error(`--type must be ${TYPES.join("|")}`);
  // A promise is Jori's by nature; anything else defaults to the user's.
  const owner = f.owner || (type === "promise" ? "jori" : type === "waiting" ? "other" : "user");
  if (!OWNERS.includes(owner)) throw new Error(`owner must be ${OWNERS.join("|")}`);
  if (!f.project && type === "task") throw new Error("--project is required");
  if (!f.title || !String(f.title).trim()) throw new Error("--title is required");
  if (f.parent && !ledger.tasks[f.parent]) throw new Error(`no parent task ${f.parent}`);
  // Every task has a date (the user's rule): when the user does it, when Jori
  // delivers it, when the other person is expected to. A promise or plan step
  // said with no time gets the next day, so it can't sit undated.
  const due = f.due || (type !== "task" ? tomorrow(now) : undefined);
  if (!isDay(due)) throw new Error("--due YYYY-MM-DD is required: every task has a date");
  if (owner === "other" && !f.who) throw new Error("a task for someone else needs --who");
  const mode = f.jori || (owner === "jori" ? "autonomous" : "no");
  if (!JORI_MODES.includes(mode)) throw new Error(`--jori must be ${JORI_MODES.join("|")}`);
  if (f.size && !SIZES.includes(f.size)) throw new Error(`--size must be ${SIZES.join("|")}`);
  if (owner === "jori" && mode === "no") throw new Error("a task Jori owns needs --jori autonomous or needs_ok");
  // A proposal (see the header): only a project task for the user can be one.
  const propose = !!f.propose && type === "task" && owner === "user";
  if (propose && !(f.rationale && String(f.rationale).trim())) {
    throw new Error("a proposed task needs --rationale: why it matters, what it moves, why this date (the user reads it before deciding)");
  }
  // The same title open (or waiting for the user's answer) on the same project is the same task.
  const project = f.project || null;
  const sameTitle = (t) => (t.project || null) === project && (t.type || "task") === type
    && t.title.trim().toLowerCase() === String(f.title).trim().toLowerCase();
  const dupe = Object.values(ledger.tasks).find((t) => sameTitle(t) && (t.status === "open" || t.status === "proposed"));
  if (dupe) throw new Error(`already ${dupe.status} as ${dupe.id}; use task update`);
  // The user said no to this exact task lately: do not ask again.
  if (propose) {
    const no = Object.values(ledger.tasks).find((t) => sameTitle(t) && t.status === "declined" && t.closed_at
      && now - Date.parse(t.closed_at) < DECLINE_MEMORY_DAYS * DAY_MS);
    if (no) throw new Error(`the user declined this on ${no.closed_at.slice(0, 10)} as ${no.id}${no.close_note ? ` ("${no.close_note}")` : ""}; do not propose it again`);
  }
  const doneCheck = cleanDoneCheck(f.done_check);
  const id = newId(ledger.tasks);
  const iso = new Date(now).toISOString();
  ledger.tasks[id] = {
    id, type, project, title: String(f.title).trim(), owner,
    who: f.who || null, due, status: propose ? "proposed" : "open",
    // Where it came from (the message that made it), the parent of a plan
    // step, and the optional code check run before it is called done.
    source: cleanSource(f.source), parent: f.parent || null, done_check: doneCheck,
    why: f.why ? String(f.why).trim() : null,
    // How the task reads on the wiki page when its own title (the user's words on
    // their list) carries something a page must not: an amount, a health detail.
    page_title: f.page_title ? String(f.page_title).trim() : null,
    created_at: iso, created_by: f.by || "projects", updated_at: iso, updated_by: f.by || "projects",
    closed_at: null, closed_by: null, close_note: null,
    jori: {
      mode, size: f.size || null, plan: f.plan || null,
      approved_at: null, approved_quote: null,
      state: "idle", attempts: 0, last_attempt_at: null, result: null,
    },
    gtask: null,
    // The user asked for this task in their own words, so it stays on their list.
    ...(f.asked ? { asked: true } : {}),
    slips: [], last_nudged_at: null,
    ...(propose ? { proposal: {
      rationale: String(f.rationale).trim().slice(0, 1500),
      due_why: f.due_why ? String(f.due_why).trim().slice(0, 400) : null,
      proposed_due: due, proposed_at: iso, proposed_by: f.by || "projects",
      asked_at: null, message_id: null, held: null,
      answer: null, answer_note: null, answered_at: null, answered_by: null,
    } } : {}),
  };
  return ledger.tasks[id];
}

// ── proposals: the user decides what goes on their list ──────────────────────

/** How long a declined task keeps the same proposal from being made again. */
const DECLINE_MEMORY_DAYS = 120;

function proposalOf(t) {
  if (!t.proposal) throw new Error(`${t.id} is not a proposed task`);
  return t.proposal;
}

/** The user said yes: the task goes on their list, with their date and words when they gave them. */
function acceptProposal(ledger, id, { due, title, note, by, now = Date.now() } = {}) {
  const t = getTask(ledger, id);
  const p = proposalOf(t);
  if (t.status !== "proposed" && t.status !== "declined") throw new Error(`${id} is already ${t.status}`);
  if (due != null) { if (!isDay(due)) throw new Error("--due must be YYYY-MM-DD"); t.due = due; }
  if (title) t.title = String(title).trim();
  t.status = "open";
  t.closed_at = null; t.closed_by = null; t.close_note = null;
  Object.assign(p, { answer: "added", answer_note: note ? String(note).trim().slice(0, 1000) : null,
    answered_at: new Date(now).toISOString(), answered_by: by || "chat", final_due: t.due });
  stamp(t, by || "chat", now);
  return t;
}

/** The user said no: it stays off their list, with their reason when they gave one. */
function declineProposal(ledger, id, { note, by, now = Date.now() } = {}) {
  const t = getTask(ledger, id);
  const p = proposalOf(t);
  if (t.status !== "proposed") throw new Error(`${id} is ${t.status}, not waiting for an answer`);
  const iso = new Date(now).toISOString();
  t.status = "declined";
  t.closed_at = iso; t.closed_by = by || "chat"; t.close_note = note ? String(note).trim().slice(0, 500) : "the user said not to add it";
  Object.assign(p, { answer: "declined", answer_note: note ? String(note).trim().slice(0, 1000) : null, answered_at: iso, answered_by: by || "chat" });
  stamp(t, by || "chat", now);
  return t;
}

/** Proposals not yet put to the user, oldest first. */
function proposalsToAsk(ledger) {
  return Object.values(ledger.tasks).filter((t) => t.status === "proposed" && t.proposal && !t.proposal.asked_at && !t.proposal.held)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** A lasting lesson about what the user wants on their list (from an answer, or the nightly turn). */
function addProposalLesson(ledger, text, { by, now = Date.now() } = {}) {
  const s = String(text || "").trim();
  if (!s) throw new Error("--text is required");
  const lessons = (ledger.meta.proposal_lessons = ledger.meta.proposal_lessons || []);
  if (lessons.some((x) => x.text.toLowerCase() === s.toLowerCase())) return lessons;
  lessons.push({ text: s.slice(0, 500), at: new Date(now).toISOString(), by: by || "projects" });
  if (lessons.length > 40) lessons.splice(0, lessons.length - 40);
  return lessons;
}

/**
 * What the user's answers so far say, for whoever proposes next: counts, how
 * often they moved the date and by how much, every recent answer with their
 * words, and the lessons recorded. Facts only; reading them is the model's.
 */
function proposalFeedback(ledger, { now = Date.now(), days = 90, recent = 30 } = {}) {
  const answered = Object.values(ledger.tasks).filter((t) => t.proposal && t.proposal.answered_at
    && now - Date.parse(t.proposal.answered_at) < days * DAY_MS)
    .sort((a, b) => b.proposal.answered_at.localeCompare(a.proposal.answered_at));
  const added = answered.filter((t) => t.proposal.answer === "added");
  const moved = added.filter((t) => t.proposal.final_due && t.proposal.final_due !== t.proposal.proposed_due);
  const waiting = Object.values(ledger.tasks).filter((t) => t.status === "proposed").length;
  return {
    days, added: added.length, declined: answered.length - added.length, waiting,
    date_changed: moved.length,
    date_shift_days: moved.map((t) => daysBetween(t.proposal.proposed_due, t.proposal.final_due)),
    answers: answered.slice(0, recent).map((t) => ({
      id: t.id, project: t.project, title: t.title, answer: t.proposal.answer, their_words: t.proposal.answer_note,
      proposed_due: t.proposal.proposed_due, final_due: t.proposal.final_due || null, proposed_by: t.proposal.proposed_by,
      rationale: t.proposal.rationale.slice(0, 300),
    })),
    lessons: (ledger.meta.proposal_lessons || []).map((x) => x.text),
  };
}

function getTask(ledger, id) {
  const t = ledger.tasks[id];
  if (!t) throw new Error(`no task ${id}`);
  return t;
}

function updateTask(ledger, id, f, { now = Date.now() } = {}) {
  const t = getTask(ledger, id);
  if (f.title != null) t.title = String(f.title).trim();
  if (f.due !== undefined) {
    if (f.due !== null && !isDay(f.due)) throw new Error("--due must be YYYY-MM-DD");
    if (t.due && f.due && f.due > t.due && t.due < today(now)) t.slips.push({ due: t.due, moved_to: f.due, at: today(now) });
    t.due = f.due;
  }
  if (f.owner != null) {
    if (!OWNERS.includes(f.owner)) throw new Error(`owner must be ${OWNERS.join("|")}`);
    if (t.owner === "user" && f.owner !== "user" && t.status === "open") {
      // Taking a task off the user's list: one of theirs goes only on their word.
      if (isTheirs(t) && !f.quote) throw new Error(`${id} is the user's own task (they ${t.asked ? "asked for" : t.gtask && t.gtask.adopted ? "made" : "said yes to"} it): it stays on their list. Help with it (a watch, a task of Jori's own), or pass --quote with their words handing it over`);
      (t.handovers = t.handovers || []).push({ from: "user", to: f.owner, at: new Date(now).toISOString(), by: f.by || "projects", quote: f.quote ? String(f.quote).slice(0, 500) : null });
    }
    t.owner = f.owner;
    // A task Jori owns is one it may work on.
    if (f.owner === "jori" && t.jori.mode === "no" && f.jori == null) t.jori.mode = "autonomous";
  }
  // Added before this was recorded, or learned later: the user asked for it themselves.
  if (f.asked) t.asked = true;
  if (t.status === "open" && !isDay(t.due)) throw new Error("every task needs a due date");
  if (f.who != null) t.who = f.who;
  if (f.why != null && f.why !== t.why) { t.why = f.why; if (t.gtask) t.gtask.notes_stale = true; }
  if (f.project != null && f.project !== t.project) {
    // Moved to another project: the user's list keeps the same item; only its
    // notes (which name the project) are rewritten on the next push.
    (t.moves = t.moves || []).push({ from: t.project || null, to: f.project, at: new Date(now).toISOString(), by: f.by || "projects" });
    t.project = f.project;
    if (t.gtask) t.gtask.notes_stale = true;
  }
  if (f.page_title != null) t.page_title = f.page_title || null;
  if (f.jori != null) {
    if (!JORI_MODES.includes(f.jori)) throw new Error(`--jori must be ${JORI_MODES.join("|")}`);
    t.jori.mode = f.jori;
  }
  if (f.size != null) {
    if (!SIZES.includes(f.size)) throw new Error(`--size must be ${SIZES.join("|")}`);
    t.jori.size = f.size;
  }
  if (f.plan != null) t.jori.plan = f.plan;
  if (f.done_check !== undefined) t.done_check = cleanDoneCheck(f.done_check);
  stamp(t, f.by, now);
  return t;
}

/** The user's own task: they put it on their list, asked for it, or said yes to it on its card. */
function isTheirs(t) {
  return !!(t.asked || (t.gtask && t.gtask.adopted) || (t.owner === "user" && t.proposal && t.proposal.answer === "added"));
}

/** The watch that will act on this task (system/watch.md § Jori's own watches). */
function linkWatch(ledger, id, watchId, { by, now = Date.now() } = {}) {
  const t = getTask(ledger, id);
  if (!watchId) throw new Error("a watch id is required");
  if (t.status !== "open") throw new Error(`${id} is ${t.status}: nothing to watch for`);
  t.watches = [...new Set([...(t.watches || []), String(watchId)])];
  // Its time has not come: put down work just started, and count attempts from then.
  if (t.jori.state === "working" || t.jori.state === "failed") t.jori.state = "idle";
  t.jori.attempts = 0;
  stamp(t, by, now);
  return t;
}

/**
 * Is this task waiting for its watch? `armed` is the set of watch ids still
 * armed; null when they could not be read, and then a linked task waits: doing
 * date-bound work early is the mistake this prevents.
 */
function heldByWatch(t, armed) {
  const w = t.watches || [];
  return w.length > 0 && (armed == null || w.some((x) => armed.has(x)));
}

function closeTask(ledger, id, { status, note, by, now = Date.now() }) {
  const t = getTask(ledger, id);
  if (!["done", "dropped"].includes(status)) throw new Error("status must be done|dropped");
  if (!note) throw new Error("--note is required: say what shows it is done, or why it is dropped");
  // Closing a task that is already closed only adds what is now known about it:
  // when it was closed, and by whom, stay as they were.
  const already = t.status !== "open" && t.closed_at;
  t.status = status;
  if (!already) {
    t.closed_at = new Date(now).toISOString();
    t.closed_by = by || "projects";
  }
  t.close_note = String(note).trim();
  stamp(t, by, now);
  if (t.closed_by === "user" || t.closed_by === "chat") noteSettledTask(t);
  return t;
}

/**
 * Keep why the user changed a task (their answer to a task-change question).
 * The same words are kept once: the card's reply is recorded by code as it
 * arrives, and the chat agent may record it again. Returns the task.
 */
function addReason(ledger, id, { text, kind, now = Date.now() }) {
  const t = getTask(ledger, id);
  const s = String(text || "").trim().slice(0, 1000);
  if (!s) throw new Error("--text is required");
  const list = (t.change_reasons = t.change_reasons || []);
  if (!list.some((r) => r.text === s && now - Date.parse(r.at) < DAY_MS)) list.push({ at: new Date(now).toISOString(), kind: kind || null, text: s });
  return t;
}

/**
 * A task recorded as closed that nobody closed (a bug did). It stays closed, but
 * no longer reads as the user's doing or as done.
 */
function markMistaken(ledger, id, { note, by, now = Date.now() }) {
  const t = getTask(ledger, id);
  if (t.status !== "done" && t.status !== "dropped") throw new Error(`${id} is ${t.status}, not closed`);
  if (!note) throw new Error("--note is required: what closed it");
  if (t.mistaken) return t;
  t.mistaken = { at: new Date(now).toISOString(), closed_by: t.closed_by, close_note: t.close_note };
  t.closed_by = "mistake";
  t.close_note = `closed by mistake, not confirmed done: ${String(note).trim()}`;
  stamp(t, by, now);
  return t;
}

function reopenTask(ledger, id, { by, due, now = Date.now() } = {}) {
  const t = getTask(ledger, id);
  t.status = "open";
  t.closed_at = null; t.closed_by = null; t.close_note = null;
  delete t.mistaken;
  if (due) t.due = due;
  if (!isDay(t.due)) throw new Error("every task needs --due");
  if (t.gtask) t.gtask.detached = false;
  stamp(t, by, now);
  return t;
}

// ── follow-up ────────────────────────────────────────────────────────────────

// The user's open tasks past their date, not followed up in the last
// `nudge_every_days` (one follow-up a week per task, the user's choice).
function slipped(ledger, { now = Date.now(), nudgeEveryDays = 7 } = {}) {
  const d = today(now);
  return Object.values(ledger.tasks).filter((t) => t.status === "open" && t.owner === "user" && t.due && t.due < d
    && !isLoose(t)
    && (!t.last_nudged_at || daysBetween(t.last_nudged_at.slice(0, 10), d) >= nudgeEveryDays))
    .map((t) => ({ id: t.id, project: t.project, title: t.title, due: t.due, days_late: daysBetween(t.due, d),
      times_slipped: t.slips.length + 1, last_nudged_at: t.last_nudged_at, why: t.why }));
}

function markNudged(ledger, id, { now = Date.now() } = {}) {
  const t = getTask(ledger, id);
  t.last_nudged_at = new Date(now).toISOString();
  return t;
}

// Projects due for tonight's deep "how do we move this forward" pass: the ones
// reviewed longest ago (never reviewed first).
function deepReviewList(projects, ledger, { n = 5, now = Date.now() } = {}) {
  const live = projects.filter((p) => ["active", "upcoming"].includes(p.project_status));
  const seen = ledger.meta.reviewed || {};
  return live.map((p) => ({ id: p.id, name: p.name, last_reviewed: seen[p.id] || null }))
    .sort((a, b) => String(a.last_reviewed || "").localeCompare(String(b.last_reviewed || "")) || a.id.localeCompare(b.id))
    .slice(0, n)
    .map((p) => ({ ...p, days_since: p.last_reviewed ? daysBetween(p.last_reviewed, today(now)) : null }));
}

// ── Jori's work ──────────────────────────────────────────────────────────────

// Tasks Jori may work on now: open, Jori's to do (or the user said yes), not
// already handed over for review, not tried twice without success, and not
// waiting for a watch that will act on it when its date or event comes.
function workQueue(ledger, { now = Date.now(), maxAttempts = 2, includeLoose = false, armed = null } = {}) {
  const d = today(now);
  return Object.values(ledger.tasks).filter((t) => t.status === "open"
    && (includeLoose || !isLoose(t))
    && !heldByWatch(t, armed)
    && (t.jori.mode === "autonomous" || (t.jori.mode === "needs_ok" && t.jori.approved_at))
    && !["review", "working"].includes(t.jori.state)
    && t.jori.attempts < maxAttempts
    && (!t.jori.last_attempt_at || t.jori.last_attempt_at.slice(0, 10) < d))
    .sort((a, b) => (a.jori.approved_at ? 0 : 1) - (b.jori.approved_at ? 0 : 1)
      || String(a.due || "9999").localeCompare(String(b.due || "9999"))
      || a.created_at.localeCompare(b.created_at));
}

function approveWork(ledger, id, { quote, by, now = Date.now() }) {
  const t = getTask(ledger, id);
  if (!quote) throw new Error("--quote is required: the user's own words saying yes");
  if (t.jori.mode === "no") t.jori.mode = "needs_ok";
  t.jori.approved_at = new Date(now).toISOString();
  t.jori.approved_quote = String(quote).slice(0, 500);
  stamp(t, by || "chat", now);
  return t;
}

function startWork(ledger, id, { now = Date.now() } = {}) {
  const t = getTask(ledger, id);
  t.jori.state = "working";
  t.jori.attempts += 1;
  t.jori.last_attempt_at = new Date(now).toISOString();
  return t;
}

function recordWork(ledger, id, { kind, link, summary, failed, by, now = Date.now() }) {
  const t = getTask(ledger, id);
  if (!failed && !WORK_KINDS.includes(kind)) throw new Error(`--kind must be ${WORK_KINDS.join("|")}`);
  if (!summary) throw new Error("--summary is required");
  t.jori.state = failed ? "failed" : "review";
  t.jori.result = { kind: kind || null, link: link || null, summary: String(summary).slice(0, 1200), failed: !!failed, at: new Date(now).toISOString() };
  stamp(t, by || "project-work", now);
  return t;
}

// Share of the weekly allowance the project-work lane spent in the last 7 days,
// from the ephemeral-fork cost ledger (list-rate dollars ÷ the dollars one whole
// allowance is worth, the same unit allowance-brake uses).
function workBudget({ now = Date.now(), cap = 0.05, ledgerFile = null, job = "project-work" } = {}) {
  const file = ledgerFile || installTools("agent", "logs", "ephemeral-forks", "job-costs.ndjson");
  const brake = localConfig("allowance-brake", {});
  const usdPerAllowance = Number(brake.usd_per_allowance) > 0 ? Number(brake.usd_per_allowance) : 1400;
  let spent = 0;
  let runs = 0;
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.includes(job)) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (r.source !== job || now - Date.parse(r.ts) > 7 * DAY_MS) continue;
      spent += Number(r.total_cost_usd) || 0;
      runs += 1;
    }
  } catch { /* no ledger yet: nothing spent */ }
  const share = spent / usdPerAllowance;
  return { runs, spent_usd: Math.round(spent * 100) / 100, share: Math.round(share * 10000) / 10000, cap, room: Math.max(0, cap - share), over: share >= cap, usd_per_allowance: usdPerAllowance };
}

// ── the page's `## Tasks` section ────────────────────────────────────────────

function ownerLabel(t) {
  if (t.owner === "jori") return "Jori";
  if (t.owner === "other") return t.who || "someone else";
  return ownerFirstName();
}

function joriNote(t) {
  if (t.status !== "open") return "";
  const j = t.jori;
  if (j.state === "review" && j.result) return ` · Jori's ${j.result.kind || "work"} is ready for review${j.result.link ? ` (${j.result.link})` : ""}`;
  if (j.state === "working") return " · Jori is on it";
  if (t.owner === "jori" && (t.watches || []).length) return " · Jori has a watch set for this";
  if (j.mode === "autonomous") return " · Jori can do this";
  if (j.mode === "needs_ok") return j.approved_at ? " · Jori will do this (approved)" : " · Jori can do this with an OK";
  return "";
}

function renderTasksSection(ledger, projectId, { now = Date.now(), closedDays = 14 } = {}) {
  const d = today(now);
  // A proposal the user has not said yes to is not a task of the project's yet.
  const mine = Object.values(ledger.tasks).filter((t) => t.project === projectId && !["proposed", "declined"].includes(t.status));
  const open = mine.filter((t) => t.status === "open")
    .sort((a, b) => String(a.due || "9999").localeCompare(String(b.due || "9999")) || a.created_at.localeCompare(b.created_at));
  const closed = mine.filter((t) => t.status !== "open" && t.closed_at && daysBetween(t.closed_at.slice(0, 10), d) <= closedDays)
    .sort((a, b) => b.closed_at.localeCompare(a.closed_at));
  if (!open.length && !closed.length) return null;
  const lines = ["## Tasks"];
  for (const t of open) {
    const late = t.due && t.due < d ? " (overdue)" : "";
    lines.push(`- [ ] ${t.page_title || t.title} · ${ownerLabel(t)}${t.due ? ` · due ${t.due}${late}` : ""}${joriNote(t)} · ${t.id}`);
  }
  for (const t of closed) {
    lines.push(`- [${t.status === "done" && !t.mistaken ? "x" : "-"}] ${t.page_title || t.title} · ${t.mistaken ? "closed" : t.status} ${t.closed_at.slice(0, 10)}${t.close_note ? ` (${t.close_note})` : ""} · ${t.id}`);
  }
  return lines.join("\n");
}

// Put the code-written `## Tasks` section into a block's sections: any `## Tasks`
// already there (an older render, or one a model copied) is replaced, and the
// fresh one goes right after `## What you might need`. Markdown structure only.
function injectTasks(section, tasksMd) {
  const chunks = [];
  for (const line of String(section || "").split("\n")) {
    if (line.startsWith("## ") || !chunks.length) chunks.push([line]);
    else chunks[chunks.length - 1].push(line);
  }
  const kept = chunks.filter((c) => c[0].trim() !== "## Tasks");
  if (tasksMd) {
    const i = kept.findIndex((c) => c[0].trim() === "## What you might need");
    const at = i === -1 ? kept.length : i + 1;
    kept.splice(at, 0, [...tasksMd.split("\n"), ""]);
  }
  return kept.map((c) => c.join("\n").replace(/\n+$/, "")).join("\n\n").trim(); // lang-regex-ok: trailing newlines of a markdown chunk
}

// ── outside updates: progress recorded in another tracker ─────────────────────
//
// A project can have a tracker of its own outside Jori (a quotes board, an
// issue tracker). When that tracker changes, its tool records the change here
// (`projects update add`) so the project's record and its page keep up with
// it: the update goes into the ledger, the project joins the refresh queue,
// and the page's code-written `## Just in` section shows it at once. The
// nightly projects turn reads the queue in its bundle, folds each update into
// the page's own sections (and the tasks it settles), then marks it folded
// (`projects update fold`), which takes it off `## Just in`. Code only stores
// and renders; what an update means for the project is the turn's to decide.

const UPDATES_HEADING = "## Just in";
const UPDATE_KEEP_DAYS = 30;
const UPDATES_ON_PAGE = 12;

function newUpdateId(updates) {
  const taken = new Set(updates.map((u) => u.id));
  for (;;) {
    const id = `pu-${crypto.randomBytes(3).toString("hex")}`;
    if (!taken.has(id)) return id;
  }
}

function clipText(s, n) {
  const t = String(s == null ? "" : s).split("\n").map((l) => l.trim()).filter(Boolean).join(" ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/**
 * Record one change from an outside tracker and queue the project's page for
 * the nightly refresh. Idempotent on `ref`: the same change recorded twice
 * (the tool's own write, then a later sweep of the tracker) is kept once.
 */
function addUpdate(ledger, f, { now = Date.now() } = {}) {
  if (!f || !f.project) throw new Error("--project is required");
  const text = clipText(f.text, 400);
  if (!text) throw new Error("--text is required (what changed)");
  if (!Array.isArray(ledger.updates)) ledger.updates = [];
  if (!ledger.meta.refresh) ledger.meta.refresh = {};
  const ref = f.ref ? String(f.ref) : null;
  if (ref) {
    const dup = ledger.updates.find((u) => u.project === f.project && u.ref === ref);
    if (dup) return { update: dup, duplicate: true };
  }
  const recorded = new Date(now).toISOString();
  const at = f.at && !Number.isNaN(Date.parse(f.at)) ? new Date(f.at).toISOString() : recorded;
  const u = {
    id: newUpdateId(ledger.updates), project: f.project, at,
    source: clipText(f.source || "outside", 60), subject: f.subject ? clipText(f.subject, 120) : null,
    text, ref, by: f.by || null, recorded_at: recorded, folded_at: null,
  };
  ledger.updates.push(u);
  const q = ledger.meta.refresh[f.project] || { queued_at: recorded, updates: 0 };
  q.updates += 1;
  q.last_at = recorded;
  ledger.meta.refresh[f.project] = q;
  return { update: u, duplicate: false };
}

/** A project's updates the nightly turn has not folded into the page yet, oldest first. */
function pendingUpdates(ledger, projectId) {
  return (ledger.updates || []).filter((u) => u.project === projectId && !u.folded_at)
    .sort((a, b) => a.at.localeCompare(b.at) || a.recorded_at.localeCompare(b.recorded_at));
}

/** The projects waiting for a refresh, with their pending updates (longest waiting first). */
function refreshQueue(ledger) {
  const q = (ledger.meta && ledger.meta.refresh) || {};
  return Object.entries(q)
    .map(([project, v]) => ({
      project, queued_at: v.queued_at, last_at: v.last_at || v.queued_at,
      updates: pendingUpdates(ledger, project).map((u) => ({ id: u.id, at: u.at, source: u.source, subject: u.subject, text: u.text })),
    }))
    .sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at)) || a.project.localeCompare(b.project));
}

/**
 * The page has caught up with a project's updates: mark them folded and take
 * the project off the refresh queue. Folded updates older than a month are
 * pruned. Returns how many were folded.
 */
function foldUpdates(ledger, projectId, { now = Date.now(), by = null, through = null } = {}) {
  const stampAt = new Date(now).toISOString();
  // `through`: only the updates recorded by then (the bundle the turn read); a
  // later one stays pending, on the page and in the queue.
  const until = through && !Number.isNaN(Date.parse(through)) ? Date.parse(through) : Infinity;
  let n = 0;
  for (const u of ledger.updates || []) {
    if (u.project === projectId && !u.folded_at && Date.parse(u.recorded_at) <= until) { u.folded_at = stampAt; u.folded_by = by || "projects"; n += 1; }
  }
  if (ledger.meta && ledger.meta.refresh) {
    const left = pendingUpdates(ledger, projectId);
    if (!left.length) delete ledger.meta.refresh[projectId];
    else ledger.meta.refresh[projectId] = { queued_at: left[0].recorded_at, last_at: left[left.length - 1].recorded_at, updates: left.length };
  }
  const cutoff = now - UPDATE_KEEP_DAYS * DAY_MS;
  if (Array.isArray(ledger.updates)) ledger.updates = ledger.updates.filter((u) => !u.folded_at || Date.parse(u.folded_at) >= cutoff);
  return n;
}

/** `## Just in`: the project's pending outside updates, newest first, or null when there are none. */
function renderUpdatesSection(ledger, projectId, { max = UPDATES_ON_PAGE } = {}) {
  const pending = pendingUpdates(ledger, projectId).slice().reverse();
  if (!pending.length) return null;
  const tz = instanceValue("tz") || "UTC";
  const day = (iso) => { try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: tz }); } catch { return String(iso).slice(0, 10); } };
  const lines = [UPDATES_HEADING];
  for (const u of pending.slice(0, max)) {
    lines.push(`- ${day(u.at)} · ${u.source}${u.subject ? ` · ${u.subject}` : ""}: ${u.text}`);
  }
  if (pending.length > max) lines.push(`- … and ${pending.length - max} earlier`);
  return lines.join("\n");
}

// Put the code-written `## Just in` section into a block's sections, right
// after `## Tasks` (else after `## What you might need`); an older copy is
// replaced, and with no pending updates it is removed. Markdown structure only.
function injectUpdates(section, updatesMd) {
  const chunks = [];
  for (const line of String(section || "").split("\n")) {
    if (line.startsWith("## ") || !chunks.length) chunks.push([line]);
    else chunks[chunks.length - 1].push(line);
  }
  const kept = chunks.filter((c) => c[0].trim() !== UPDATES_HEADING);
  if (updatesMd) {
    let i = kept.findIndex((c) => c[0].trim() === "## Tasks");
    if (i === -1) i = kept.findIndex((c) => c[0].trim() === "## What you might need");
    const at = i === -1 ? kept.length : i + 1;
    kept.splice(at, 0, [...updatesMd.split("\n"), ""]);
  }
  return kept.map((c) => c.join("\n").replace(/\n+$/, "")).join("\n\n").trim(); // lang-regex-ok: trailing newlines of a markdown chunk
}

/** Every code-written section of a project's block (`## Tasks`, `## Just in`), rendered from the ledger. */
function injectCode(section, ledger, projectId, { now = Date.now() } = {}) {
  const withTasks = injectTasks(section, renderTasksSection(ledger, projectId, { now }));
  return injectUpdates(withTasks, renderUpdatesSection(ledger, projectId));
}

// ── Google Tasks sync ────────────────────────────────────────────────────────

function gtaskNotes(t, projectName) {
  const parts = [];
  if (t.why) parts.push(t.why);
  if (projectName || t.project) parts.push(`Project: ${projectName || t.project}`);
  parts.push(MARKER(t.id));
  return parts.join("\n\n");
}

function remoteDue(r) {
  return r && r.due ? String(r.due).slice(0, 10) : null;
}

function markerIn(notes) {
  const s = String(notes || "");
  const a = s.indexOf("[jori:pt-");
  if (a === -1) return null;
  const b = s.indexOf("]", a);
  return b === -1 ? null : s.slice(a + 6, b);
}

// Which Google Tasks completions are Jori's own jobs ticking the list, not the
// user. A ledger task Jori closes (the dream, the projects job) is completed on
// the user's list by the next sync, and Google stamps that moment as the task's
// `completed` time: a closing in the small hours the user never made. `closed_by` names the
// job ("dream:2026-11-11" → "dream"); "user" and "chat" (the user's own word,
// relayed) are the user's, and so is any name not listed here, so an unknown
// closer is listed rather than hidden. Jori ticks the list only after closing
// the task here, so a completion that predates `closed_at` was the user's own
// (they got there first). Matches by the marker in the notes, else by the
// linked Google task id (an adopted task has no marker).
const JOB_CLOSERS = new Set(["projects", "project-work", "dream", "dream-deep"]);

function closedByJob(t) {
  const by = String((t && t.closed_by) || "").split(":")[0];
  return JOB_CLOSERS.has(by);
}

function joriCompletionTest(ledger) {
  const tasks = (ledger && ledger.tasks) || {};
  const byGoogleId = new Map();
  for (const t of Object.values(tasks)) if (t && t.gtask && t.gtask.id) byGoogleId.set(t.gtask.id, t);
  return (g) => {
    if (!g) return false;
    const t = tasks[markerIn(g.notes)] || byGoogleId.get(g.id);
    if (!t || t.status !== "done" || !closedByJob(t)) return false;
    const done = Date.parse(g.completed);
    const closed = Date.parse(t.closed_at);
    return Number.isFinite(done) && Number.isFinite(closed) && done >= closed;
  };
}

// Make the user's task list and the ledger agree. The user's side wins every
// disagreement it can express: completing or deleting a task closes it here,
// a new title or date is adopted. Jori's side is pushed only where the user has
// not touched the task since the last sync. Never deletes a task the user
// changed. `gt` is an adapter over gog (list/add/update/done/undo/delete).
function syncGoogle(ledger, gt, { list = "@default", projectNames = {}, now = Date.now(), dryRun = false } = {}) {
  const report = { created: [], closed_by_user: [], reopened_by_user: [], adopted_edits: [], pushed: [], completed: [], deleted: [], detached: [], relinked: [], errors: [], changes: [] };
  // What the USER changed on their list, with before and after, so the chief
  // of staff can act on it (jobs/project-task-change.md).
  const change = (t, kind, extra = {}) => report.changes.push({ id: t.id, project: t.project, title: t.title, kind, ...extra });
  const remote = new Map();
  for (const r of gt.list(list)) if (r && r.id && !r.deleted) remote.set(r.id, r);
  const byMarker = new Map();
  for (const r of remote.values()) { const m = markerIn(r.notes); if (m) byMarker.set(m, r); }
  const iso = new Date(now).toISOString();
  const snap = (t, r) => {
    const stale = !!(t.gtask && t.gtask.notes_stale); // a move or a new why still to push
    const adopted = !!(t.gtask && t.gtask.adopted); // whose task it is survives every sync
    t.gtask = { id: r.id, list, synced: { title: r.title, due: remoteDue(r), status: r.status }, synced_at: iso, detached: false, ...(adopted ? { adopted: true } : {}), ...(stale ? { notes_stale: true } : {}) };
  };
  // A task that is no longer the user's to do (moved to Jori or to someone else) comes
  // off their list. Their side still wins: a tick counts, and an item they made or
  // edited is left where it is, unless they handed it over in words.
  const release = (t) => {
    const g = t.gtask;
    if (!g || g.detached) return;
    const r = remote.get(g.id);
    const s = g.synced || {};
    if (r && r.status === "completed" && s.status !== "completed" && t.status === "open") {
      t.status = "done"; t.closed_at = r.completed || iso; t.closed_by = "user"; t.close_note = "ticked off on the task list";
      snap(t, r); report.closed_by_user.push(t.id);
      if (!dryRun) noteSettledTask(t);
      return;
    }
    const handed = !!((t.handovers || []).at(-1) || {}).quote;
    if (r && !handed && (g.adopted || r.title !== s.title || remoteDue(r) !== s.due)) { g.detached = true; report.detached.push(t.id); return; }
    if (r && r.status !== "completed") {
      report.deleted.push(t.id);
      if (dryRun) return;
      gt.delete(list, r.id);
    }
    // Unlinked, so a task handed back to the user goes on their list again.
    // What the item said is kept, so it can be put back word for word.
    t.released = { gtask: g.id, at: iso, title: r ? r.title : s.title, due: r ? remoteDue(r) : s.due, notes: r && r.notes ? String(r.notes).slice(0, 2000) : null };
    t.gtask = null;
  };

  for (const t of Object.values(ledger.tasks)) {
    try {
      // An item on their list without Jori's marker is one the user made: Jori writes the
      // marker on every item it adds. (The flag was lost on each sync until 2026-12-20.)
      const own = t.gtask && !t.gtask.detached && !t.gtask.adopted && remote.get(t.gtask.id);
      if (own && !markerIn(own.notes)) t.gtask.adopted = true;
      if (t.owner !== "user") { release(t); continue; }
      // Relink a task whose id we lost but whose marker is on the list.
      if (!t.gtask && byMarker.has(t.id)) { snap(t, byMarker.get(t.id)); report.relinked.push(t.id); }
      if (t.gtask && t.gtask.detached) continue;

      if (!t.gtask) {
        if (t.status !== "open") continue;
        if (dryRun) { report.created.push(t.id); continue; }
        const r = gt.add(list, { title: t.title, due: t.due, notes: gtaskNotes(t, projectNames[t.project]) });
        snap(t, r);
        report.created.push(t.id);
        continue;
      }

      const r = remote.get(t.gtask.id);
      const s = t.gtask.synced || {};
      if (!r) {
        // Gone from the list: the user deleted it (or Jori did, after a drop).
        if (t.status === "open") {
          t.status = "dropped"; t.closed_at = iso; t.closed_by = "user"; t.close_note = "deleted from the task list";
          report.closed_by_user.push(t.id); change(t, "deleted", { due: t.due });
          if (!dryRun) noteSettledTask(t);
        }
        t.gtask.detached = true;
        continue;
      }
      const touched = r.title !== s.title || remoteDue(r) !== s.due || r.status !== s.status;

      if (r.status === "completed" && s.status !== "completed" && t.status === "open") {
        t.status = "done"; t.closed_at = r.completed || iso; t.closed_by = "user"; t.close_note = "ticked off on the task list";
        snap(t, r); report.closed_by_user.push(t.id); change(t, "completed", { due: t.due });
        if (!dryRun) noteSettledTask(t);
        continue;
      }
      if (r.status !== "completed" && s.status === "completed" && t.status !== "open") {
        t.status = "open"; t.closed_at = null; t.closed_by = null; t.close_note = null;
        if (remoteDue(r)) t.due = remoteDue(r);
        snap(t, r); report.reopened_by_user.push(t.id); change(t, "reopened", { due: t.due });
        continue;
      }

      if (t.status === "open") {
        // Reopened here (the user asked for the task back and it was reopened) while their
        // list still shows it ticked off. Their tick was already taken in (the snapshot says
        // completed), so nothing of theirs is overwritten: the list is behind, so un-tick it.
        // Before 2026-11-20 only the title and date were pushed onto the ticked task; it stayed
        // ticked, the next job to read the list took that for "done" and closed it again.
        if (r.status === "completed" && s.status === "completed") {
          if (!dryRun) {
            const u = gt.undo(list, r.id);
            snap(t, { ...r, ...(u && typeof u === "object" ? u : {}), status: "needsAction" });
          }
          report.pushed.push(t.id);
          continue;
        }
        if (touched && r.status !== "completed") {
          // The user edited it on their list: their title and date win.
          const before = { title: t.title, due: t.due };
          if (r.title && r.title !== t.title) t.title = r.title;
          const due = remoteDue(r);
          if (due && due !== t.due) {
            const slipped = t.due && t.due < today(now) && due > t.due;
            if (slipped) t.slips.push({ due: t.due, moved_to: due, at: today(now), by: "user" });
            t.due = due;
            if (slipped && !dryRun) noteSettledTask(t);
          }
          snap(t, r); report.adopted_edits.push(t.id);
          if (before.due !== t.due) change(t, "rescheduled", { from: before.due, to: t.due });
          if (before.title !== t.title) change(t, "retitled", { from: before.title, to: t.title });
          continue;
        }
        if (t.title !== s.title || t.due !== s.due || t.gtask.notes_stale) {
          if (!dryRun) {
            const notes = t.gtask.notes_stale ? gtaskNotes(t, projectNames[t.project]) : undefined;
            const u = gt.update(list, r.id, { title: t.title, due: t.due, notes });
            snap(t, u || { ...r, title: t.title, due: t.due });
            delete t.gtask.notes_stale;
          }
          report.pushed.push(t.id);
        }
        continue;
      }

      // Closed in the ledger and ticked off on the list too: just remember that.
      if (r.status === "completed") { if (s.status !== "completed") snap(t, r); continue; }
      // Closed in the ledger, still open on the list.
      {
        if (touched) {
          // The user changed it since Jori last wrote it: it is theirs now.
          t.gtask.detached = true; report.detached.push(t.id);
        } else if (t.status === "done") {
          if (!dryRun) { gt.done(list, r.id); snap(t, { ...r, status: "completed" }); }
          report.completed.push(t.id);
        } else {
          if (!dryRun) { gt.delete(list, r.id); t.gtask.detached = true; }
          report.deleted.push(t.id);
        }
      }
    } catch (e) {
      report.errors.push({ id: t.id, error: String(e.message || e).slice(0, 200) });
    }
  }
  return report;
}

// The gog adapter syncGoogle uses. Network + keychain: un-sandboxed only.
function gogTasksAdapter(gogJson) {
  const rows = (j) => (Array.isArray(j) ? j : (j && (j.tasks || j.items)) || []);
  const one = (j) => (Array.isArray(j) ? j[0] : (j && (j.task || j)) || null);
  return {
    list: (list) => rows(gogJson(["tasks", "list", list, "--show-completed", "--show-hidden", "--max", "100", "--all"])),
    add: (list, { title, due, notes }) => one(gogJson(["tasks", "add", list, "--title", title, ...(due ? ["--due", due] : []), ...(notes ? ["--notes", notes] : [])])),
    update: (list, id, { title, due, notes }) => one(gogJson(["tasks", "update", list, id, "--title", title, "--due", due || "", ...(notes !== undefined ? ["--notes", notes] : [])])),
    done: (list, id) => one(gogJson(["tasks", "done", list, id])),
    undo: (list, id) => one(gogJson(["tasks", "undo", list, id])),
    delete: (list, id) => gogJson(["tasks", "delete", list, id, "--force"]),
  };
}

// What the nightly bundle carries about the ledger.
function bundleView(ledger, projects, { now = Date.now(), cfg = {} } = {}) {
  const d = today(now);
  // Promises and plan steps are not the nightly projects job's (isLoose).
  // Proposals waiting for the user's answer are listed (status "proposed") so a
  // night never proposes the same thing twice; declined ones stay listed longer.
  const tasks = Object.values(ledger.tasks).filter((t) => !isLoose(t) && (t.status === "open" || t.status === "proposed"
    || (t.closed_at && daysBetween(t.closed_at.slice(0, 10), d) <= (t.status === "declined" ? DECLINE_MEMORY_DAYS : 14))))
    .map((t) => ({ id: t.id, project: t.project, title: t.title, page_title: t.page_title || null, owner: t.owner, who: t.who, due: t.due, status: t.status,
      why: t.why, closed_at: t.closed_at, closed_by: t.closed_by, close_note: t.close_note, slips: t.slips.length,
      jori: { mode: t.jori.mode, size: t.jori.size, state: t.jori.state, approved: !!t.jori.approved_at, attempts: t.jori.attempts, result: t.jori.result },
      on_task_list: !!(t.gtask && !t.gtask.detached),
      // Theirs (they made it or asked for it), and the watches that will act on it.
      theirs: isTheirs(t), ...((t.watches || []).length ? { watches: t.watches } : {}),
      ...(t.proposal ? { proposal: { answer: t.proposal.answer, their_words: t.proposal.answer_note, proposed_due: t.proposal.proposed_due, asked: !!t.proposal.asked_at } } : {}) }));
  return {
    tasks,
    slipped: slipped(ledger, { now, nudgeEveryDays: cfg.nudge_every_days || 7 }),
    deep_review: deepReviewList(projects, ledger, { n: cfg.deep_reviews_per_night || 5, now }),
    refresh: refreshQueue(ledger),
    work_budget: workBudget({ now, cap: cfg.work_weekly_share ?? 0.05 }),
    proposal_feedback: proposalFeedback(ledger, { now }),
  };
}

module.exports = {
  OWNERS, JORI_MODES, SIZES, WORK_KINDS, TYPES, DONE_CHECKS, MARKER, isLoose,
  ledgerPath, load, save, withLock, emptyLedger, today, isDay,
  addTask, updateTask, closeTask, reopenTask, getTask, addReason, markMistaken,
  acceptProposal, declineProposal, proposalsToAsk, addProposalLesson, proposalFeedback, DECLINE_MEMORY_DAYS,
  slipped, markNudged, deepReviewList,
  isTheirs, linkWatch, heldByWatch,
  workQueue, approveWork, startWork, recordWork, workBudget,
  renderTasksSection, injectTasks,
  UPDATES_HEADING, addUpdate, pendingUpdates, refreshQueue, foldUpdates, renderUpdatesSection, injectUpdates, injectCode,
  syncGoogle, gogTasksAdapter, markerIn, gtaskNotes, bundleView,
  joriCompletionTest,
};
