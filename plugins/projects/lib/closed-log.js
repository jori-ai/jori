// closed-log — the permanent record of closed project tasks and why (the user,
// 2026-12-22: closed tasks should be a useful reference for work done, or work
// that needs to be done). A project page lists closed tasks for 14 days only; these
// pages keep them all, one per month, done and dropped, with every reason on
// record. Written by code from the ledger (`projects task log`, run by
// projects-task-sync): no model, no network, and a page is saved only when its
// text changes. pin_locked, so no clean-up pass merges or retires one; its own
// scope, so no scoped viewer's grant reaches it by accident.

"use strict";

const pt = require("./project-tasks.js");

// Our own two strings from syncGoogle: they say how it closed, not why.
const NO_REASON = new Set(["ticked off on the task list", "deleted from the task list"]);
const BY_USER = new Set(["user", "chat"]);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const oneLine = (s) => String(s || "").split("\n").map((x) => x.trim()).filter(Boolean).join(" ");

// No account numbers on a page: task titles, notes and the user's own words can
// carry them. A run of 7 or more digits (spaces or hyphens between) keeps its
// last four; a date stays as written.
const DIGITS = /\d(?:[ -]?\d){6,}/g; // lang-regex-ok: number shape
const DATE = /\b(\d{4}-\d{2}-\d{2})\b/; // lang-regex-ok: date shape
const mask = (s) => String(s).split(DATE)
  .map((part, i) => (i % 2 ? part : part.replace(DIGITS, (n) => `••${n.replace(/\D/g, "").slice(-4)}`))).join(""); // lang-regex-ok: digits only

const pageId = (month) => `reference_closed_tasks_${month.replace("-", "_")}`;

/** Why, as far as anything records it: the closing note and every answer kept on the task. */
function reasonsFor(t) {
  const all = [t.close_note && !NO_REASON.has(t.close_note) ? t.close_note : null, ...(t.change_reasons || []).map((r) => r.text)];
  return [...new Set(all.map(oneLine).filter(Boolean))];
}

function entry(t) {
  const how = t.mistaken ? "Closed by mistake, not confirmed done" : t.status === "done" ? "Done" : "Dropped";
  const who = t.mistaken ? null : BY_USER.has(t.closed_by) ? "closed by you" : "closed by Jori";
  const why = reasonsFor(t);
  return [`- ${how}: ${mask(oneLine(t.page_title || t.title))}`, t.project ? `[[${t.project}]]` : null, who,
    why.length ? `why: ${why.map(mask).join("; ")}` : "no reason given", t.id].filter(Boolean).join(" · ");
}

/** month ("YYYY-MM") → the page's markdown. */
function renderPages(ledger) {
  const months = new Map();
  const closed = Object.values(ledger.tasks)
    .filter((t) => !pt.isLoose(t) && (t.status === "done" || t.status === "dropped") && t.closed_at)
    .sort((a, b) => b.closed_at.localeCompare(a.closed_at) || a.id.localeCompare(b.id));
  for (const t of closed) {
    const day = pt.today(Date.parse(t.closed_at));
    const month = day.slice(0, 7);
    if (!months.has(month)) months.set(month, new Map());
    const days = months.get(month);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(entry(t));
  }
  const out = new Map();
  for (const [month, days] of months) {
    const name = `Closed to-dos, ${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
    const body = [...days].map(([day, lines]) => `## ${day}\n${lines.join("\n")}`).join("\n\n");
    out.set(month, [
      "---",
      `name: ${JSON.stringify(name)}`,
      `description: ${JSON.stringify(`Every project to-do done or dropped in ${month}, with why.`)}`,
      "type: reference",
      "scope: [closed-tasks]",
      "pin_locked: true",
      "---",
      `# ${name}`,
      "",
      "Written by code from the project task list. Changes made here by hand are overwritten.",
      "",
      body,
      "",
    ].join("\n"));
  }
  return out;
}

/** Save the pages whose text changed. Returns their ids. */
function writeLog(ledger, store, { by = "projects-task-log" } = {}) {
  const written = [];
  for (const [month, raw] of renderPages(ledger)) {
    const id = pageId(month);
    if (store.getPage(id)?.raw_md === raw) continue;
    store.savePage(id, raw, { editedBy: by });
    written.push(id);
  }
  return written;
}

module.exports = { pageId, reasonsFor, renderPages, writeLog };
