// p1-task — the link between a P1 email and the Google Task it spawned.
//
// Why this exists (a user requirement: replying to a P1 email closes its
// task): triage creates a Google Task for every P1, but nothing ever tied the
// task back to the email. Titles are freeform (the agent writes "Vendor —
// reference code for the quote", not the email's subject), so when the P1 is
// resolved — the user replies, unstars it, or says "that's handled" — the task
// lived on until it was closed by hand.
//
// Two halves:
//   1. `addTask` stamps a machine marker into the task's notes at creation:
//        [jori-p1 thread:<threadId> msg:<messageId>]
//      That is the exact link. Every P1 task created through `p1-task add`
//      carries it.
//   2. `closeTasksFor` finds the task for a resolved P1 by that marker and by
//      nothing else. A task with no marker stays open: it once fell back to
//      word overlap between the email's subject and a task's title and notes,
//      and words like a weekday or a month closed tasks that had nothing to do
//      with the email (2026-12-21). A wrong task closed silently is worse than
//      a stale one the user can see.
//
// "Remove" means mark completed, not delete: the daily summary lists the day's
// completed tasks, so a task closed by the user's reply shows up there as closed.

"use strict";

const { spawnSync } = require("node:child_process");
const { loadEnv } = require("./load-env.js");
const { instance } = require("./instance.cjs");

loadEnv();

const GOG = process.env.GOG_BIN || "/opt/homebrew/bin/gog";
const DEFAULT_ACCOUNT = process.env.JORI_CAL_ACCOUNT || instance().owner_email;
const DEFAULT_LIST = "@default";

const MARKER_PREFIX = "[jori-p1 ";

function taskMarker(threadId, messageId) {
  return `${MARKER_PREFIX}thread:${threadId} msg:${messageId}]`;
}

// Parse our own marker out of a task's notes. The marker is a string this
// library wrote; its shape is fixed, so a split is the right tool.
function parseMarker(notes) {
  if (!notes) return null;
  const start = notes.indexOf(MARKER_PREFIX);
  if (start < 0) return null;
  const end = notes.indexOf("]", start);
  if (end < 0) return null;
  const inner = notes.slice(start + MARKER_PREFIX.length, end);
  const out = {};
  for (const part of inner.split(/\s+/)) {
    const i = part.indexOf(":");
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out.thread || out.msg ? { threadId: out.thread || null, messageId: out.msg || null } : null;
}

// The open task(s) for a resolved P1: those whose marker names this thread (or
// this message).
function matchTasks(tasks, { threadId, messageId }) {
  return (tasks || []).filter((t) => {
    if (!t || t.status === "completed" || t.deleted) return false;
    const m = parseMarker(t.notes);
    if (!m) return false;
    return Boolean((threadId && m.threadId === threadId) || (messageId && m.messageId === messageId));
  });
}

// ---- gog ---------------------------------------------------------------------
function gogJson(args, timeout = 20000) {
  const r = spawnSync(GOG, [...args, "--json", "--no-input"], {
    encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) throw new Error(r.error.message);
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || `gog exited ${r.status}`).trim().slice(0, 300));
  try { return JSON.parse(r.stdout); }
  catch (e) { throw new Error(`gog returned non-JSON: ${e.message}`); }
}

function listOpenTasks({ account = DEFAULT_ACCOUNT, list = DEFAULT_LIST } = {}) {
  const out = [];
  let page = null;
  do {
    const res = gogJson([
      "tasks", "list", list, "-a", account, "--max", "100",
      ...(page ? ["--page", page] : []),
    ]);
    for (const t of res.tasks || []) if (t.status !== "completed") out.push(t);
    page = res.nextPageToken || null;
  } while (page);
  return out;
}

function completeTask(taskId, { account = DEFAULT_ACCOUNT, list = DEFAULT_LIST } = {}) {
  return gogJson(["tasks", "done", list, taskId, "-a", account]);
}

// One P1 thread, one task. Two "new mail" notices on one thread once became
// two identical tasks, listed twice in the day's summary. A later email on a thread that
// already has an open task is the same to-do: the open task is returned instead.
function openTaskForThread(tasks, threadId) {
  if (!threadId) return null;
  return (tasks || []).find((t) => t && t.status !== "completed"
    && (parseMarker(t.notes) || {}).threadId === threadId) || null;
}

function addTask({ title, due, notes, threadId, messageId, account = DEFAULT_ACCOUNT, list = DEFAULT_LIST }) {
  if (!title) throw new Error("addTask: title required");
  const marker = taskMarker(threadId, messageId);
  if (threadId && process.env.P1_TASK_THREAD_DEDUPE !== "0") {
    let open = null;
    try { open = openTaskForThread(listOpenTasks({ account, list }), threadId); }
    catch { open = null; }   // a failed lookup adds the task, as before
    if (open) return { id: open.id || null, title: open.title || title, marker, existing: true };
  }
  const fullNotes = notes ? `${notes}\n\n${marker}` : marker;
  const args = ["tasks", "add", list, "-a", account, "--title", title, "--notes", fullNotes];
  if (due) args.push("--due", due);
  const res = gogJson(args);
  const task = res.task || res;
  return { id: task.id || null, title: task.title || title, marker };
}

// Close the task(s) linked to a resolved P1. Never throws — returns
// { closed, error } so callers (p1-downgrade, the reply sweep) can record the
// outcome without letting a Tasks hiccup fail the Gmail side.
function closeTasksFor({ threadId, messageId, account = DEFAULT_ACCOUNT, list = DEFAULT_LIST, dryRun = false }) {
  let tasks;
  try { tasks = listOpenTasks({ account, list }); }
  catch (e) { return { closed: [], error: `list: ${e.message}` }; }
  const closed = [];
  const errors = [];
  for (const t of matchTasks(tasks, { threadId, messageId })) {
    if (dryRun) { closed.push({ id: t.id, title: t.title, via: "marker", dryRun: true }); continue; }
    try { completeTask(t.id, { account, list }); closed.push({ id: t.id, title: t.title, via: "marker" }); }
    catch (e) { errors.push(`${t.id}: ${e.message}`); }
  }
  return { closed, error: errors.length ? errors.join("; ") : null };
}

module.exports = {
  taskMarker, parseMarker, matchTasks,
  listOpenTasks, completeTask, addTask, closeTasksFor, openTaskForThread,
  DEFAULT_ACCOUNT, DEFAULT_LIST,
};
