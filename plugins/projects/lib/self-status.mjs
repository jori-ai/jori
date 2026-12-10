// self-status collector for the projects plugin (declared as `self_status` in
// plugin.json; lib/self-status.mjs loads it only while the plugin is on).
//
// What Jori owes from the task ledger (data/projects/tasks.json): every open
// item Jori owns (project tasks it works on, promises, plan steps) and every
// open `waiting` item (something another person owes the user). The user's
// own project tasks are their list, not Jori's work: they are only counted.
//
// Buckets, for a Jori item (its `jori.state`, plugins/projects/lib/project-tasks.js):
//   review, result not failed → waiting (on the user): the work is delivered and
//       the user has not looked at it yet. Never stuck or overdue, whatever its
//       date: Jori's part is done.
//   working (being done now) → running; if that attempt began more than
//       WORK_STALE_MS ago it never finished → stuck.
//   anything else (idle, failed, needs an OK) → stuck past its date, else queued.
// A waiting item (another person owes the user) past its date → stuck
// (overdue), else queued. Read-only.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const T = require("./project-tasks.js");

const DAY = 86400e3;
// An attempt still marked "working" this long after it began did not finish
// (the overnight run that started it ended without recording a result).
export const WORK_STALE_MS = 12 * 3600e3;

const dateOf = (iso) => (iso ? String(iso).slice(0, 10) : null);

export function ledgerItems(ledger, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const items = [];
  const counts = { open: 0, user: 0, jori: 0, other: 0, overdue: 0, review: 0 };
  for (const t of Object.values(ledger.tasks || {})) {
    if (t.status !== "open") continue;
    counts.open++;
    counts[t.owner] = (counts[t.owner] || 0) + 1;
    const type = t.type || "task";
    const j = t.owner === "jori" ? (t.jori || {}) : null;
    // Delivered work waiting for the user's review: not late, whatever its date.
    const delivered = !!j && j.state === "review" && !!j.result && !j.result.failed;
    const pastDue = !!t.due && t.due < today;
    const late = pastDue && !delivered;
    if (late) counts.overdue++;
    if (delivered) counts.review++;
    if (t.owner !== "jori" && type !== "waiting") continue;

    // "running" is the name older ledgers used for "working".
    const working = !!j && (j.state === "working" || j.state === "running");
    const startedMs = working && j.last_attempt_at ? Date.parse(j.last_attempt_at) : NaN;
    const workStale = working && Number.isFinite(startedMs) && now - startedMs > WORK_STALE_MS;

    let bucket, state, at;
    if (delivered) {
      bucket = "waiting";
      const on = dateOf(j.result.at);
      state = `${type}, delivered${on ? ` ${on}` : ""}, waiting for your review${t.due ? ` (due ${t.due})` : ""}`;
      at = j.result.at || t.created_at || null;
    } else if (working && !workStale) {
      bucket = "running";
      state = `${type}, being worked on${t.due ? `, due ${t.due}` : ""}`;
      at = j.last_attempt_at || t.created_at || null;
    } else if (workStale) {
      bucket = "stuck";
      state = `${type}, started ${dateOf(j.last_attempt_at)} and not finished${t.due ? `, due ${t.due}` : ""}`;
      at = j.last_attempt_at;
    } else {
      bucket = late ? "stuck" : "queued";
      state = `${type}${late ? ", overdue" : ""}, due ${t.due}`;
      at = t.created_at || null;
    }
    items.push({
      section: "tasks",
      bucket,
      id: t.id,
      what: t.page_title || t.title,
      state,
      at,
      age_s: at ? Math.max(0, Math.round((now - Date.parse(at)) / 1000)) : null,
      owner: t.owner === "other" ? (t.who || "other") : t.owner,
      due: t.due || null,
      detail: {
        project: t.project || null,
        who: t.owner === "other" ? t.who : null,
        quote: t.source && t.source.quote ? t.source.quote : null,
        days_late: late ? Math.round((Date.parse(today) - Date.parse(t.due)) / DAY) : null,
        // Flat, like every collector's detail: the text view prints each key as "key: value".
        link: delivered ? (j.result.link || null) : null,
        delivered_at: delivered ? (j.result.at || null) : null,
      },
    });
  }
  return { items, counts };
}

export async function collect(ctx = {}) {
  const now = ctx.now ?? Date.now();
  let ledger;
  try { ledger = T.load(); }
  catch (e) { return { items: [], unknown: [{ section: "tasks", why: `task ledger: ${e.message}` }] }; }
  const { items, counts } = ledgerItems(ledger, now);
  return { items, unknown: [], extra: { tasks: counts } };
}
