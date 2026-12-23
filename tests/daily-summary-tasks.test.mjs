// daily-summary-tasks.test.mjs — a task the user closed on a day must appear in
// that day's summary, at the local time the user closed it (when
// a task was done matters as much as that it was).
//
// Before this, completions were harvested by the AGENT (playbook Step 2.5) and
// had nowhere deterministic to land — no skeleton section, nothing in the stored
// day JSON — so they survived only if the narrator chose to mention them.
//
// Run: node --test tests/daily-summary-tasks.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { selectCompletedTasks } = require(path.join(ROOT, "lib/daily-summary-tasks.js"));
const { buildManifest, buildSkeleton, buildMarkdown } = require(path.join(ROOT, "lib/daily-summary-render.js"));

// Invented tasks in the shape of `gog tasks list --show-completed --json`.
const LISTS = [{
  title: "My Tasks",
  tasks: [
    { id: "a", title: "Check the new sign-up form", status: "completed",
      completed: "2023-08-27T12:30:03.170Z", due: "2023-08-26T00:00:00.000Z" },
    { id: "b", title: "Fix the morning alarm", status: "completed",
      completed: "2023-08-27T12:44:11.339Z", due: "2023-08-27T00:00:00.000Z" },
    // Closed at 00:33 UTC on the 24th — which is still the 23rd in home.
    { id: "c", title: "Set up the printer", status: "completed",
      completed: "2023-08-28T00:33:00.000Z", due: null },
    // Closed the NEXT local day: must not leak into this day's list.
    { id: "d", title: "Tomorrow's task", status: "completed",
      completed: "2023-08-28T16:00:00.000Z", due: null },
    // Still open: never listed.
    { id: "e", title: "Still open", status: "needsAction", due: "2023-08-27T00:00:00.000Z" },
  ],
}];

test("selects only tasks closed on the day, in the day's own timezone", () => {
  const picked = selectCompletedTasks(LISTS, "2023-08-27", "America/New_York");
  assert.deepEqual(picked.map(t => t.id), ["a", "b", "c"]);
  assert.deepEqual(picked.map(t => t.completed_at), ["08:30", "08:44", "20:33"]);
});

test("timezone is the DAY's, not ET — a Paris day splits differently", () => {
  // 12:30Z is 14:30 in Paris; 00:33Z on the 24th is 02:33 on the 24th in Paris,
  // so it belongs to the NEXT day there. Travel must not silently reassign
  // completions to the wrong day.
  const picked = selectCompletedTasks(LISTS, "2023-08-27", "Europe/Paris");
  assert.deepEqual(picked.map(t => t.id), ["a", "b"]);
  assert.equal(picked[0].completed_at, "14:30");
});

test("due date is carried so a late close is visible", () => {
  const picked = selectCompletedTasks(LISTS, "2023-08-27", "America/New_York");
  assert.equal(picked.find(t => t.id === "a").due, "2023-08-26");
});

function dayWith(extra) {
  return {
    date: "2023-08-27", tz: "America/New_York",
    stops: [], travel_legs: [], unmatched_calendar_events: [],
    unknown_stops: [], corrections: [],
    ...extra,
  };
}

// The email shows 12-hour times like every other line in it (2023-10-12).
const render12 = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")}${h >= 12 ? "pm" : "am"}`; };

test("every closed task ships in the HTML skeleton and the wiki markdown", () => {
  const tasks = selectCompletedTasks(LISTS, "2023-08-27", "America/New_York");
  const day = dayWith({ tasks_completed: tasks });
  const html = buildSkeleton(day);
  const md = buildMarkdown(day, {});
  for (const t of tasks) {
    assert.ok(html.includes(t.title), `HTML missing "${t.title}"`);
    assert.ok(md.includes(t.title), `markdown missing "${t.title}"`);
    assert.ok(html.includes(render12(t.completed_at)), `HTML missing time for "${t.title}"`);
  }
  assert.ok(html.includes("Tasks closed today"));
  assert.ok(md.includes("## Tasks closed today"));
  // Due-date gap is surfaced only when it differs from the closing day.
  assert.ok(html.includes("due 2023-08-26"));
  assert.ok(!html.includes("due 2023-08-27"));
});

test("no closed tasks -> no empty section", () => {
  const html = buildSkeleton(dayWith({ tasks_completed: [] }));
  assert.ok(!html.includes("Tasks closed today"));
});

test("a failed Google Tasks read says so instead of showing nothing", () => {
  const day = dayWith({ tasks_completed: [], tasks_completed_error: "token expired" });
  const html = buildSkeleton(day);
  assert.ok(html.includes("Tasks closed today"));
  assert.ok(html.includes("Couldn't read Google Tasks"));
  assert.ok(buildMarkdown(day, {}).includes("Couldn't read Google Tasks"));
});

test("the manifest exposes the closed tasks to the narrator", () => {
  const tasks = selectCompletedTasks(LISTS, "2023-08-27", "America/New_York");
  const m = buildManifest(dayWith({ tasks_completed: tasks }), {});
  assert.equal(m.tasks_completed.length, 3);
  assert.equal(m.tasks_completed_error, null);
});

// A task one of Jori's own jobs closed is ticked on the user's list by the next
// sync, and Google stamps that moment as `completed`: a 04:36 "closing" while the
// Watch had the user asleep. The list is what the user closed.
test("a completion Jori's own job made is left out; the user's own stay", () => {
  const lists = [{
    title: "My Tasks",
    tasks: [
      { id: "mine", title: "Ticked off by the user", status: "completed", completed: "2023-08-27T15:00:00.000Z" },
      { id: "jobs", title: "Closed overnight by a job", status: "completed", completed: "2023-08-27T09:36:57.000Z" },
    ],
  }];
  const byJori = (g) => g.id === "jobs";
  const picked = selectCompletedTasks(lists, "2023-08-27", "UTC", { byJori });
  assert.deepEqual(picked.map((t) => t.id), ["mine"]);
  // Without the test (no projects plugin, no ledger) nothing is hidden.
  assert.deepEqual(selectCompletedTasks(lists, "2023-08-27", "UTC").map((t) => t.id), ["jobs", "mine"]);
});

test("the ledger test: a job's closing is left out, the user's, chat's and an earlier tick are not", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { _internal } = require(path.join(ROOT, "lib/daily-summary-tasks.js"));
  const P = require(path.join(ROOT, "lib/plugins.cjs"));
  if (!P.isEnabled("projects")) return; // the plugin is optional
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dst-ledger-"));
  const file = path.join(dir, "tasks.json");
  const done = (id, by, closed_at, gid) => ({ id, status: "done", closed_by: by, closed_at, gtask: { id: gid } });
  fs.writeFileSync(file, JSON.stringify({ version: 1, meta: { reviewed: {} }, tasks: {
    "pt-job": done("pt-job", "dream:2023-08-26", "2023-08-27T09:36:39.000Z", "g-job"),
    "pt-user": done("pt-user", "user", "2023-08-27T09:36:39.000Z", "g-user"),
    "pt-chat": done("pt-chat", "chat", "2023-08-27T09:36:39.000Z", "g-chat"),
    "pt-early": done("pt-early", "projects", "2023-08-27T09:36:39.000Z", "g-early"),
  } }));
  const prev = process.env.PROJECTS_TASKS_FILE;
  process.env.PROJECTS_TASKS_FILE = file;
  try {
    const byJori = _internal.joriClosedTest();
    assert.equal(typeof byJori, "function");
    // Pushed to the list after the ledger closed it: Jori's. Matched by the marker...
    assert.equal(byJori({ id: "x", notes: "why\n\n[jori:pt-job]", completed: "2023-08-27T09:36:57.000Z" }), true);
    // ...or by the linked Google task id (an adopted task has no marker).
    assert.equal(byJori({ id: "g-job", notes: null, completed: "2023-08-27T09:36:57.000Z" }), true);
    assert.equal(byJori({ id: "g-user", notes: null, completed: "2023-08-27T09:36:57.000Z" }), false);
    assert.equal(byJori({ id: "g-chat", notes: null, completed: "2023-08-27T09:36:57.000Z" }), false);
    // The user ticked it before the job closed it in the ledger: theirs.
    assert.equal(byJori({ id: "g-early", notes: null, completed: "2023-08-27T08:00:00.000Z" }), false);
    // A task the ledger has never heard of: listed.
    assert.equal(byJori({ id: "other", notes: "[jori-p1 thread:abc msg:def]", completed: "2023-08-27T09:36:57.000Z" }), false);
    // A ledger that cannot be read hides nothing.
    fs.writeFileSync(file, "{ not json");
    assert.equal(_internal.joriClosedTest(), null);
  } finally {
    if (prev === undefined) delete process.env.PROJECTS_TASKS_FILE; else process.env.PROJECTS_TASKS_FILE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
