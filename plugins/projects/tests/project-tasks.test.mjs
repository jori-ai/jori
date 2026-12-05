// project-tasks: the ledger, the Google Tasks sync rules, slips, the page section, Jori's work queue.
// Run: node --test plugins/projects/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pt = require(path.join(DIR, "lib", "project-tasks.js"));

const NOW = Date.parse("2026-11-10T15:00:00Z");
const DAY = 864e5;

function fresh() {
  return pt.emptyLedger();
}

// A Google Tasks list in memory, shaped like gog's JSON.
function fakeList(rows = []) {
  const items = new Map(rows.map((r) => [r.id, { status: "needsAction", ...r }]));
  let n = 0;
  const calls = [];
  return {
    items, calls,
    list: () => [...items.values()],
    add: (_l, { title, due, notes }) => { const id = `g${++n}`; const r = { id, title, due: due ? `${due}T00:00:00.000Z` : undefined, notes, status: "needsAction" }; items.set(id, r); calls.push(["add", title]); return r; },
    update: (_l, id, { title, due, notes }) => { const r = { ...items.get(id), title, due: `${due}T00:00:00.000Z`, ...(notes !== undefined ? { notes } : {}) }; items.set(id, r); calls.push(["update", id]); return r; },
    done: (_l, id) => { items.get(id).status = "completed"; calls.push(["done", id]); },
    undo: (_l, id) => { items.get(id).status = "needsAction"; calls.push(["undo", id]); return items.get(id); },
    delete: (_l, id) => { items.delete(id); calls.push(["delete", id]); },
  };
}

test("a task for the user needs a date; Jori's tasks need a work mode; duplicates are refused", () => {
  const l = fresh();
  assert.throws(() => pt.addTask(l, { project: "project_x", title: "Book the restaurant", owner: "user" }), /due/);
  const t = pt.addTask(l, { project: "project_x", title: "Book the restaurant for the anniversary", owner: "user", due: "2027-02-01", why: "(gap)" }, { now: NOW });
  assert.match(t.id, /^pt-[0-9a-f]{6}$/);
  assert.equal(t.jori.mode, "no");
  assert.throws(() => pt.addTask(l, { project: "project_x", title: "book the restaurant for the anniversary ", owner: "user", due: "2027-02-01" }), /already open/);
  const j = pt.addTask(l, { project: "project_x", title: "Draft the menu options", owner: "jori", size: "small", due: "2026-11-12" }, { now: NOW });
  assert.equal(j.jori.mode, "autonomous");
  assert.throws(() => pt.addTask(l, { project: "project_x", title: "Y", owner: "jori", jori: "no", due: "2026-11-12" }), /autonomous or needs_ok/);
  assert.throws(() => pt.addTask(l, { project: "project_x", title: "Undated", owner: "jori" }), /every task has a date/);
  assert.throws(() => pt.addTask(l, { project: "project_x", title: "Z", owner: "other", due: "2026-11-12" }), /who/);
});

test("sync puts a new user task on the list with its date and the marker; Jori's own tasks stay off it", () => {
  const l = fresh();
  const t = pt.addTask(l, { project: "project_x", title: "Get movie tickets for the family weekend", owner: "user", due: "2026-11-14", why: "Family chat" }, { now: NOW });
  pt.addTask(l, { project: "project_x", title: "Draft plan", owner: "jori", due: "2026-11-12" }, { now: NOW });
  const g = fakeList();
  const r = pt.syncGoogle(l, g, { projectNames: { project_x: "Family weekend" }, now: NOW });
  assert.deepEqual(r.created, [t.id]);
  const row = [...g.items.values()][0];
  assert.equal(row.title, "Get movie tickets for the family weekend");
  assert.equal(row.due.slice(0, 10), "2026-11-14");
  assert.ok(row.notes.includes(`[jori:${t.id}]`) && row.notes.includes("Project: Family weekend"));
  // A second run changes nothing.
  const again = pt.syncGoogle(l, g, { now: NOW });
  assert.equal(g.calls.length, 1);
  assert.equal(again.created.length + again.pushed.length, 0);
});

test("the user's side wins: ticking off closes, deleting drops, editing title or date is adopted", () => {
  const l = fresh();
  const a = pt.addTask(l, { project: "p", title: "A", owner: "user", due: "2026-11-12" }, { now: NOW });
  const b = pt.addTask(l, { project: "p", title: "B", owner: "user", due: "2026-11-12" }, { now: NOW });
  const c = pt.addTask(l, { project: "p", title: "C", owner: "user", due: "2026-11-05" }, { now: NOW });
  const g = fakeList();
  pt.syncGoogle(l, g, { now: NOW });
  g.items.get(a.gtask.id).status = "completed";
  g.items.delete(b.gtask.id);
  g.items.get(c.gtask.id).title = "C, but at the hotel";
  g.items.get(c.gtask.id).due = "2026-11-20T00:00:00.000Z";
  const r = pt.syncGoogle(l, g, { now: NOW });
  assert.deepEqual(r.closed_by_user.sort(), [a.id, b.id].sort());
  assert.equal(l.tasks[a.id].status, "done");
  assert.equal(l.tasks[a.id].closed_by, "user");
  assert.equal(l.tasks[b.id].status, "dropped");
  assert.deepEqual(r.adopted_edits, [c.id]);
  assert.equal(l.tasks[c.id].title, "C, but at the hotel");
  assert.equal(l.tasks[c.id].due, "2026-11-20");
  assert.equal(l.tasks[c.id].slips.length, 1, "moving an overdue date later counts as a slip");
  // Un-ticking it on the list reopens it.
  g.items.get(a.gtask.id).status = "needsAction";
  const r2 = pt.syncGoogle(l, g, { now: NOW });
  assert.deepEqual(r2.reopened_by_user, [a.id]);
  assert.equal(l.tasks[a.id].status, "open");
});

test("Jori's changes are pushed only while the user hasn't touched the task; a drop deletes only an untouched task", () => {
  const l = fresh();
  const a = pt.addTask(l, { project: "p", title: "A", owner: "user", due: "2026-11-12" }, { now: NOW });
  const b = pt.addTask(l, { project: "p", title: "B", owner: "user", due: "2026-11-12" }, { now: NOW });
  const c = pt.addTask(l, { project: "p", title: "C", owner: "user", due: "2026-11-12" }, { now: NOW });
  const d = pt.addTask(l, { project: "p", title: "D", owner: "user", due: "2026-11-12" }, { now: NOW });
  const g = fakeList();
  pt.syncGoogle(l, g, { now: NOW });
  pt.updateTask(l, a.id, { due: "2026-11-15" }, { now: NOW });
  pt.closeTask(l, b.id, { status: "done", note: "tickets in the inbox", by: "dream" });
  pt.closeTask(l, c.id, { status: "dropped", note: "not needed any more" });
  pt.closeTask(l, d.id, { status: "dropped", note: "not needed any more" });
  g.items.get(d.gtask.id).title = "D (mine now)";
  const r = pt.syncGoogle(l, g, { now: NOW });
  assert.deepEqual(r.pushed, [a.id]);
  assert.equal(g.items.get(a.gtask.id).due.slice(0, 10), "2026-11-15");
  assert.deepEqual(r.completed, [b.id]);
  assert.equal(g.items.get(b.gtask.id).status, "completed");
  assert.deepEqual(r.deleted, [c.id]);
  assert.ok(!g.items.has(c.gtask.id));
  assert.deepEqual(r.detached, [d.id]);
  assert.ok(g.items.has(d.gtask.id), "a task the user changed is never deleted");
  const r2 = pt.syncGoogle(l, g, { now: NOW });
  assert.equal(Object.values(r2).reduce((n, v) => n + v.length, 0), 0, "settled: nothing more to do");
});

test("a task the user ticked off and then asked to bring back is un-ticked on their list", () => {
  const l = fresh();
  const a = pt.addTask(l, { project: "p", title: "A", owner: "user", due: "2026-11-12" }, { now: NOW });
  const g = fakeList();
  pt.syncGoogle(l, g, { now: NOW });
  // They tick it off on the list; the sync closes it here.
  g.items.get(a.gtask.id).status = "completed";
  assert.deepEqual(pt.syncGoogle(l, g, { now: NOW }).closed_by_user, [a.id]);
  // Then they tell the chat to bring it back for a later date: the ledger reopens.
  pt.reopenTask(l, a.id, { by: "chat", due: "2026-11-26", now: NOW });
  const r = pt.syncGoogle(l, g, { now: NOW });
  assert.deepEqual(r.pushed, [a.id]);
  assert.equal(g.items.get(a.gtask.id).status, "needsAction", "the tick is taken off");
  assert.ok(g.calls.some((c) => c[0] === "undo" && c[1] === a.gtask.id));
  assert.equal(l.tasks[a.id].status, "open");
  assert.equal(l.tasks[a.id].gtask.synced.status, "needsAction");
  // The new date follows on the next run, and then nothing more moves.
  assert.deepEqual(pt.syncGoogle(l, g, { now: NOW }).pushed, [a.id]);
  assert.equal(g.items.get(a.gtask.id).due.slice(0, 10), "2026-11-26");
  const settled = pt.syncGoogle(l, g, { now: NOW });
  assert.equal(Object.values(settled).reduce((n, v) => n + v.length, 0), 0, "settled: nothing more to do");
  assert.equal(g.calls.filter((c) => c[0] === "undo").length, 1, "un-ticked once, not on every run");
  // Ticking it off again is theirs and closes it again.
  g.items.get(a.gtask.id).status = "completed";
  assert.deepEqual(pt.syncGoogle(l, g, { now: NOW }).closed_by_user, [a.id]);
  assert.equal(l.tasks[a.id].status, "done");
});

test("a dry run never un-ticks the task", () => {
  const l = fresh();
  const a = pt.addTask(l, { project: "p", title: "A", owner: "user", due: "2026-11-12" }, { now: NOW });
  const g = fakeList();
  pt.syncGoogle(l, g, { now: NOW });
  g.items.get(a.gtask.id).status = "completed";
  pt.syncGoogle(l, g, { now: NOW });
  pt.reopenTask(l, a.id, { by: "chat", due: "2026-11-26", now: NOW });
  const r = pt.syncGoogle(l, g, { now: NOW, dryRun: true });
  assert.deepEqual(r.pushed, [a.id]);
  assert.equal(g.items.get(a.gtask.id).status, "completed");
  assert.ok(!g.calls.some((c) => c[0] === "undo"));
});

test("a lost link is recovered from the marker in the task's notes", () => {
  const l = fresh();
  const a = pt.addTask(l, { project: "p", title: "A", owner: "user", due: "2026-11-12" }, { now: NOW });
  const g = fakeList([{ id: "g9", title: "A", due: "2026-11-12T00:00:00.000Z", notes: `x\n\n[jori:${a.id}]` }]);
  const r = pt.syncGoogle(l, g, { now: NOW });
  assert.deepEqual(r.relinked, [a.id]);
  assert.equal(r.created.length, 0);
  assert.equal(pt.markerIn(`Project: P\n\n[jori:${a.id}]`), a.id);
});

test("slipped lists the user's overdue tasks, once a week each", () => {
  const l = fresh();
  const late = pt.addTask(l, { project: "p", title: "Late", owner: "user", due: "2026-11-08" }, { now: NOW });
  pt.addTask(l, { project: "p", title: "Not yet", owner: "user", due: "2026-11-11" }, { now: NOW });
  pt.addTask(l, { project: "p", title: "Jori's", owner: "jori", due: "2026-11-01" }, { now: NOW });
  const s = pt.slipped(l, { now: NOW });
  assert.deepEqual(s.map((x) => x.id), [late.id]);
  assert.equal(s[0].days_late, 2);
  pt.markNudged(l, late.id, { now: NOW });
  assert.ok(!pt.slipped(l, { now: NOW + 3 * DAY }).some((x) => x.id === late.id), "followed up 3 days ago: not yet");
  assert.ok(pt.slipped(l, { now: NOW + 7 * DAY }).some((x) => x.id === late.id), "a week later: again");
});

test("the page's Tasks section is written by code and goes after What you might need", () => {
  const l = fresh();
  pt.addTask(l, { project: "p", title: "Book the restaurant for the anniversary", owner: "user", due: "2027-02-01" }, { now: NOW });
  const j = pt.addTask(l, { project: "p", title: "Shortlist restaurants", owner: "jori", size: "small", due: "2026-11-12" }, { now: NOW });
  pt.recordWork(l, j.id, { kind: "doc", link: "https://docs.example/1", summary: "Six places" }, { now: NOW });
  const md = pt.renderTasksSection(l, "p", { now: NOW });
  assert.match(md, /^## Tasks\n- \[ \] Shortlist restaurants · Jori · due 2026-11-12/);
  assert.match(md, /\n- \[ \] Book the restaurant for the anniversary · [^·\n]+ · due 2027-02-01 · pt-/);
  assert.ok(md.includes("Jori's doc is ready for review (https://docs.example/1)"));
  const section = "## Goal\nG\n\n## What you might need\n- x\n\n## Tasks\n- stale\n\n## Coming up\n- y";
  const out = pt.injectTasks(section, md);
  assert.equal(out.split("## Tasks").length, 2);
  assert.ok(!out.includes("- stale"));
  assert.ok(out.indexOf("## What you might need") < out.indexOf("## Tasks") && out.indexOf("## Tasks") < out.indexOf("## Coming up"));
  assert.equal(pt.injectTasks(out, md), out, "idempotent");
  assert.equal(pt.renderTasksSection(l, "other", { now: NOW }), null);
});

test("work queue: Jori's own tasks and approved ones, once a night, two attempts at most", () => {
  const l = fresh();
  const a = pt.addTask(l, { project: "p", title: "Draft A", owner: "jori", size: "small", due: "2026-11-12" }, { now: NOW });
  const b = pt.addTask(l, { project: "p", title: "Email the contractor", owner: "user", due: "2026-11-20", jori: "needs_ok" }, { now: NOW });
  assert.deepEqual(pt.workQueue(l, { now: NOW }).map((t) => t.id), [a.id]);
  assert.throws(() => pt.approveWork(l, b.id, {}), /quote/);
  pt.approveWork(l, b.id, { quote: "yes, draft it" }, { now: NOW });
  assert.deepEqual(pt.workQueue(l, { now: NOW }).map((t) => t.id), [b.id, a.id], "approved work first");
  pt.startWork(l, a.id, { now: NOW });
  assert.ok(!pt.workQueue(l, { now: NOW }).some((t) => t.id === a.id), "not while working");
  pt.recordWork(l, a.id, { failed: true, summary: "tests failed" }, { now: NOW });
  assert.ok(!pt.workQueue(l, { now: NOW }).some((t) => t.id === a.id), "not again the same night");
  assert.ok(pt.workQueue(l, { now: NOW + DAY }).some((t) => t.id === a.id), "tried again the next night");
  pt.startWork(l, a.id, { now: NOW + DAY });
  pt.recordWork(l, a.id, { failed: true, summary: "again" }, { now: NOW + DAY });
  assert.ok(!pt.workQueue(l, { now: NOW + 2 * DAY }).some((t) => t.id === a.id), "two attempts, then it waits for a person");
});

test("work budget sums the lane's fork costs over 7 days against the allowance", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-"));
  const f = path.join(dir, "job-costs.ndjson");
  const row = (ts, source, usd) => JSON.stringify({ ts: new Date(ts).toISOString(), source, total_cost_usd: usd });
  fs.writeFileSync(f, [row(NOW - DAY, "project-work", 28), row(NOW - 2 * DAY, "project-work", 14), row(NOW - 9 * DAY, "project-work", 500), row(NOW, "chat-build", 99)].join("\n"));
  const b = pt.workBudget({ now: NOW, cap: 0.1, ledgerFile: f });
  assert.equal(b.runs, 2);
  assert.equal(b.spent_usd, 42);
  assert.equal(b.over, false);
  assert.ok(b.share > 0 && b.share < 0.1);
});

test("the ledger file round-trips under the lock", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-"));
  const file = path.join(dir, "tasks.json");
  const t = pt.withLock((l) => pt.addTask(l, { project: "p", title: "A", owner: "user", due: "2026-11-12" }), file);
  assert.equal(pt.load(file).tasks[t.id].title, "A");
  assert.ok(!fs.existsSync(`${file}.lock`));
});

test("a page title keeps an amount off the page while the user's list keeps their words", () => {
  const l = pt.emptyLedger();
  const t = pt.addTask(l, { project: "p", title: "Move $2k into the safe", owner: "user", due: "2026-11-17", page_title: "Move cash into the safe" }, { now: NOW });
  const md = pt.renderTasksSection(l, "p", { now: NOW });
  assert.ok(md.includes("Move cash into the safe") && !md.includes("$2k"));
  assert.equal(l.tasks[t.id].title, "Move $2k into the safe");
  pt.updateTask(l, t.id, { page_title: "" }, { now: NOW });
  assert.ok(pt.renderTasksSection(l, "p", { now: NOW }).includes("$2k"));
});

test("a completion Jori's own job pushed to the list is told apart from the user's tick", () => {
  const l = fresh();
  const a = pt.addTask(l, { project: "project_x", title: "Book the car for the trip", owner: "user", due: "2026-11-20", why: "(gap)" }, { now: NOW });
  const b = pt.addTask(l, { project: "project_x", title: "Renew the parking permit", owner: "user", due: "2026-11-21", why: "(gap)" }, { now: NOW });
  const c = pt.addTask(l, { project: "project_x", title: "Pay the deposit for the venue", owner: "user", due: "2026-11-22", why: "(gap)" }, { now: NOW });
  const t0 = Date.parse("2026-11-12T09:43:39Z");
  pt.closeTask(l, a.id, { status: "done", note: "approved", by: "dream:2026-11-11", now: t0 });
  pt.closeTask(l, b.id, { status: "done", note: "they said so", by: "chat", now: t0 });
  pt.closeTask(l, c.id, { status: "done", note: "the nightly pass", by: "projects", now: t0 });
  l.tasks[c.id].gtask = { id: "g-c" };
  const test = pt.joriCompletionTest(l);
  const at = "2026-11-12T09:43:57.000Z";
  assert.equal(test({ id: "g1", notes: `why\n\n${pt.MARKER(a.id)}`, completed: at }), true);   // by the marker
  assert.equal(test({ id: "g-c", notes: null, completed: at }), true);                        // by the linked id
  assert.equal(test({ id: "g2", notes: pt.MARKER(b.id), completed: at }), false);             // chat is the user's word
  assert.equal(test({ id: "g3", notes: pt.MARKER(a.id), completed: "2026-11-12T08:00:00.000Z" }), false); // the user got there first
  assert.equal(test({ id: "g4", notes: "no marker", completed: at }), false);                 // not a project task
  assert.equal(test({ id: "g5", notes: pt.MARKER(a.id), completed: "not a date" }), false);   // unreadable: not hidden
  assert.equal(pt.joriCompletionTest({})({ id: "g6", notes: pt.MARKER(a.id), completed: at }), false); // empty ledger
});

// ── outside updates (a tracker the project keeps elsewhere) ──────────────────

test("an outside update is recorded once per ref and queues the project for a refresh", () => {
  const l = fresh();
  const a = pt.addUpdate(l, { project: "project_x", source: "Quotes board", subject: "Acme Builders", text: "Waiting on reply → Site visit, follow-up 2026-12-08", ref: "board:acme:1", at: "2026-12-03T14:00:00Z", by: "board:stage" }, { now: NOW });
  assert.equal(a.duplicate, false);
  assert.match(a.update.id, /^pu-[0-9a-f]{6}$/);
  const again = pt.addUpdate(l, { project: "project_x", text: "the same change, recorded again by a sweep", ref: "board:acme:1" }, { now: NOW + 1000 });
  assert.equal(again.duplicate, true);
  assert.equal(again.update.id, a.update.id);
  pt.addUpdate(l, { project: "project_x", text: "Quote in: 8 weeks", ref: "board:acme:2", at: "2026-12-04T10:00:00Z" }, { now: NOW + 2000 });
  assert.equal(l.updates.length, 2);
  assert.equal(l.meta.refresh.project_x.updates, 2);
  const q = pt.refreshQueue(l);
  assert.equal(q.length, 1);
  assert.equal(q[0].project, "project_x");
  assert.deepEqual(q[0].updates.map((u) => u.text), ["Waiting on reply → Site visit, follow-up 2026-12-08", "Quote in: 8 weeks"]);
  assert.throws(() => pt.addUpdate(l, { project: "project_x", text: "  " }), /--text/);
  assert.throws(() => pt.addUpdate(l, { text: "no project" }), /--project/);
});

test("pending updates render under ## Just in after ## Tasks, newest first; folding takes them off the page and the queue", () => {
  const l = fresh();
  pt.addTask(l, { project: "project_x", title: "Line up three contractors", owner: "user", due: "2026-12-05", why: "(gap)" }, { now: NOW });
  pt.addUpdate(l, { project: "project_x", source: "Quotes board", subject: "Acme Builders", text: "added at Site visit", ref: "r1", at: "2026-12-02T15:00:00Z" }, { now: NOW });
  pt.addUpdate(l, { project: "project_x", source: "Quotes board", subject: "Zeta Group", text: "Quote in → Passed", ref: "r2", at: "2026-12-03T15:00:00Z" }, { now: NOW });
  pt.addUpdate(l, { project: "project_y", text: "another project's change", ref: "r3" }, { now: NOW });
  const section = "## Goal\nCombine the units.\n\n## What you might need\n- A contractor (gap)\n\n## Just in\n- stale copy a model wrote\n\n## Coming up\n- 2026-12-08 · Walkthroughs";
  const out = pt.injectCode(section, l, "project_x", { now: NOW });
  const heads = out.split("\n").filter((x) => x.startsWith("## "));
  assert.deepEqual(heads, ["## Goal", "## What you might need", "## Tasks", "## Just in", "## Coming up"]);
  const just = out.split("## Just in\n")[1].split("\n\n")[0].split("\n");
  assert.equal(just.length, 2);
  assert.match(just[0], /Quotes board · Zeta Group: Quote in → Passed$/);
  assert.match(just[1], /Acme Builders: added at Site visit$/);
  assert.ok(!out.includes("stale copy"));
  assert.ok(!out.includes("another project"));

  assert.equal(pt.foldUpdates(l, "project_x", { now: NOW + DAY, by: "projects" }), 2);
  assert.equal(pt.pendingUpdates(l, "project_x").length, 0);
  assert.equal(l.meta.refresh.project_x, undefined);
  assert.equal(pt.refreshQueue(l).length, 1); // project_y still waits
  const after = pt.injectCode(out, l, "project_x", { now: NOW + DAY });
  assert.ok(!after.includes("## Just in"));
  assert.ok(after.includes("## Tasks"));
  // Folded updates are kept for a month, then pruned at the next fold.
  pt.foldUpdates(l, "project_y", { now: NOW + 40 * DAY });
  assert.equal(l.updates.length, 1);
  assert.equal(l.updates[0].project, "project_y");
});

test("## Just in caps the lines it shows and the bundle carries the refresh queue", () => {
  const l = fresh();
  for (let i = 0; i < 15; i++) pt.addUpdate(l, { project: "project_x", text: `change ${i}`, ref: `r${i}`, at: new Date(NOW + i * 60000).toISOString() }, { now: NOW });
  const md = pt.renderUpdatesSection(l, "project_x");
  const lines = md.split("\n");
  assert.equal(lines[0], "## Just in");
  assert.equal(lines.length, 1 + 12 + 1);
  assert.match(lines[1], /change 14$/);
  assert.equal(lines[13], "- … and 3 earlier");
  const view = pt.bundleView(l, [{ id: "project_x", name: "X", project_status: "active" }], { now: NOW });
  assert.equal(view.refresh.length, 1);
  assert.equal(view.refresh[0].updates.length, 15);
  // No pending updates: no section, and a section without one is unchanged.
  assert.equal(pt.renderUpdatesSection(fresh(), "project_x"), null);
  assert.equal(pt.injectUpdates("## Goal\nx\n\n## What you might need\n- y", null), "## Goal\nx\n\n## What you might need\n- y");
});

test("fold --through leaves an update recorded after the bundle pending and queued", () => {
  const l = fresh();
  pt.addUpdate(l, { project: "project_x", text: "seen tonight", ref: "a" }, { now: NOW });
  pt.addUpdate(l, { project: "project_x", text: "came in after the bundle", ref: "b" }, { now: NOW + 3600e3 });
  assert.equal(pt.foldUpdates(l, "project_x", { now: NOW + 7200e3, through: new Date(NOW + 60e3).toISOString() }), 1);
  assert.deepEqual(pt.pendingUpdates(l, "project_x").map((u) => u.text), ["came in after the bundle"]);
  assert.equal(l.meta.refresh.project_x.updates, 1);
});

test("promises, plan steps and waiting items need no project; no date means tomorrow", () => {
  const l = fresh();
  const p = pt.addTask(l, { type: "promise", title: "Check the fare again", source: { channel: "chat", message_id: "m1", quote: "I'll check the fare again tomorrow" } }, { now: NOW });
  assert.equal(p.type, "promise");
  assert.equal(p.project, null);
  assert.equal(p.owner, "jori");
  assert.equal(p.jori.mode, "autonomous");
  assert.equal(p.due, "2026-11-11");
  assert.deepEqual(p.source, { channel: "chat", message_id: "m1", quote: "I'll check the fare again tomorrow" });
  const w = pt.addTask(l, { type: "waiting", title: "Contractor's quote", who: "Dan", due: "2026-11-12" }, { now: NOW });
  assert.equal(w.owner, "other");
  const parent = pt.addTask(l, { project: "project_trip", title: "Plan the trip", owner: "user", due: "2026-11-20" }, { now: NOW });
  const s = pt.addTask(l, { type: "plan-step", parent: parent.id, title: "Shortlist hotels", owner: "jori" }, { now: NOW });
  assert.equal(s.parent, parent.id);
  assert.throws(() => pt.addTask(l, { type: "plan-step", parent: "pt-nope", title: "x" }, { now: NOW }), /no parent/);
  assert.throws(() => pt.addTask(l, { type: "task", title: "No project", owner: "user", due: "2026-11-12" }), /--project/);
  assert.throws(() => pt.addTask(l, { type: "idea", title: "x" }), /--type/);
  assert.throws(() => pt.addTask(l, { type: "promise", title: "Check the fare again" }, { now: NOW }), /already open/);
  // An old task without a type reads as a project task.
  assert.equal(pt.isLoose({ project: "p" }), false);
  assert.equal(pt.isLoose(p), true);
});

test("done checks are validated; a bad one is refused", () => {
  const l = fresh();
  const t = pt.addTask(l, { type: "promise", title: "Send the doc", done_check: '{"kind":"email-sent","to":"me"}' }, { now: NOW });
  assert.equal(t.done_check.kind, "email-sent");
  assert.throws(() => pt.addTask(l, { type: "promise", title: "Other", done_check: '{"kind":"vibes"}' }, { now: NOW }), /done-check/);
  assert.throws(() => pt.addTask(l, { type: "promise", title: "Third", done_check: "not json" }, { now: NOW }), /JSON/);
});

test("the nightly job, slip follow-ups and project-work leave loose items alone until switched on", () => {
  const l = fresh();
  const promise = pt.addTask(l, { type: "promise", title: "Look into the visa", due: "2026-11-09" }, { now: NOW - 3 * DAY });
  const step = pt.addTask(l, { type: "plan-step", title: "Call the clinic", owner: "user", due: "2026-11-01" }, { now: NOW - 20 * DAY });
  const real = pt.addTask(l, { project: "project_x", title: "Draft the brief", owner: "jori", due: "2026-11-12" }, { now: NOW });
  const queue = pt.workQueue(l, { now: NOW }).map((t) => t.id);
  assert.deepEqual(queue, [real.id]);
  assert.ok(pt.workQueue(l, { now: NOW, includeLoose: true }).some((t) => t.id === promise.id));
  assert.equal(pt.slipped(l, { now: NOW }).some((t) => t.id === step.id), false);
  const view = pt.bundleView(l, [], { now: NOW });
  assert.deepEqual(view.tasks.map((t) => t.id), [real.id]);
});

test("a user-owned plan step goes on their list without a Project line", () => {
  const l = fresh();
  const s = pt.addTask(l, { type: "plan-step", title: "Renew the passport", owner: "user", due: "2026-11-15" }, { now: NOW });
  const g = fakeList();
  pt.syncGoogle(l, g, { now: NOW });
  const row = [...g.items.values()][0];
  assert.ok(row.notes.includes(`[jori:${s.id}]`));
  assert.equal(/Project:/.test(row.notes), false);
});

test("moving a task to another project keeps the same item on the list and rewrites its notes once", () => {
  const l = fresh();
  const t = pt.addTask(l, { project: "project_a", title: "Use the hotel credit", owner: "user", due: "2026-12-20", why: "Expires Dec 31" }, { now: NOW });
  const g = fakeList();
  pt.syncGoogle(l, g, { projectNames: { project_a: "Money", project_b: "Card plan" }, now: NOW });
  const gid = t.gtask.id;
  pt.updateTask(l, t.id, { project: "project_b", by: "chat" }, { now: NOW });
  assert.equal(l.tasks[t.id].project, "project_b");
  assert.deepEqual(l.tasks[t.id].moves.map((m) => [m.from, m.to, m.by]), [["project_a", "project_b", "chat"]]);
  const r = pt.syncGoogle(l, g, { projectNames: { project_a: "Money", project_b: "Card plan" }, now: NOW });
  assert.deepEqual(r.pushed, [t.id]);
  assert.equal(g.items.size, 1, "no duplicate on the list");
  assert.equal(l.tasks[t.id].gtask.id, gid);
  const notes = g.items.get(gid).notes;
  assert.ok(notes.includes("Project: Card plan") && notes.includes(`[jori:${t.id}]`));
  assert.ok(!l.tasks[t.id].gtask.notes_stale);
  const again = pt.syncGoogle(l, g, { now: NOW });
  assert.equal(again.pushed.length, 0, "pushed once");
  // Moving to the project it is already in changes nothing.
  pt.updateTask(l, t.id, { project: "project_b" }, { now: NOW });
  assert.equal(l.tasks[t.id].moves.length, 1);
});
