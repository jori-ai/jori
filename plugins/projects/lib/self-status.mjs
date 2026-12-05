// self-status collector for the projects plugin (declared as `self_status` in
// plugin.json; lib/self-status.mjs loads it only while the plugin is on).
//
// What Jori owes from the task ledger (data/projects/tasks.json): every open
// item Jori owns (project tasks it works on, promises, plan steps) and every
// open `waiting` item (something another person owes the user). The user's
// own project tasks are their list, not Jori's work: they are only counted.
//
// Buckets: a Jori item whose work is running → running; past its date →
// stuck; otherwise queued. A waiting item past its date → stuck (overdue),
// else queued. Read-only.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const T = require("./project-tasks.js");

const DAY = 86400e3;

export function ledgerItems(ledger, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const items = [];
  const counts = { open: 0, user: 0, jori: 0, other: 0, overdue: 0 };
  for (const t of Object.values(ledger.tasks || {})) {
    if (t.status !== "open") continue;
    counts.open++;
    counts[t.owner] = (counts[t.owner] || 0) + 1;
    const late = !!t.due && t.due < today;
    if (late) counts.overdue++;
    const type = t.type || "task";
    if (t.owner !== "jori" && type !== "waiting") continue;
    const running = t.owner === "jori" && t.jori && t.jori.state === "running";
    const bucket = running ? "running" : late ? "stuck" : "queued";
    const at = t.created_at || null;
    items.push({
      section: "tasks",
      bucket,
      id: t.id,
      what: t.page_title || t.title,
      state: `${type}${late ? ", overdue" : ""}, due ${t.due}`,
      at,
      age_s: at ? Math.max(0, Math.round((now - Date.parse(at)) / 1000)) : null,
      owner: t.owner === "other" ? (t.who || "other") : t.owner,
      due: t.due || null,
      detail: {
        project: t.project || null,
        who: t.owner === "other" ? t.who : null,
        quote: t.source && t.source.quote ? t.source.quote : null,
        days_late: late ? Math.round((Date.parse(today) - Date.parse(t.due)) / DAY) : null,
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
