// p1-task-one-per-thread.test.mjs — one P1 thread, one task (2023-10-21).
//
// Two "new mail" notices on one thread once became two identical Google
// Tasks, and the day's summary listed the same title twice. A later email on a thread with an open task reuses it, and the day's
// closed-task list shows one line per P1 thread and title.
//
// Run: node --test tests/p1-task-one-per-thread.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { openTaskForThread, taskMarker } = require("../lib/p1-task.js");
const { selectCompletedTasks } = require("../lib/daily-summary-tasks.js");

const THREAD = "thread-one";
const task = (id, title, msg, extra = {}) => ({ id, title, notes: taskMarker(THREAD, msg), status: "needsAction", ...extra });

test("a thread with an open task gets that task back, not a second one", () => {
  const open = [task("A", "Check new mail at Northgate mailbox 7", "m1"), { id: "B", title: "Other", notes: "x" }];
  assert.equal(openTaskForThread(open, THREAD).id, "A");
  assert.equal(openTaskForThread(open, "another-thread"), null);
  assert.equal(openTaskForThread([task("A", "t", "m1", { status: "completed" })], THREAD), null, "a closed task is not reused");
  assert.equal(openTaskForThread(open, null), null);
});

test("the day's closed tasks list one line per P1 thread and title", () => {
  const done = (id, msg, at) => task(id, "Check new mail at Northgate mailbox 7", msg, { status: "completed", completed: at });
  const lists = [{ title: "My Tasks", tasks: [
    done("TVBM", "msg-two", "2023-10-20T20:46:09.474Z"),
    done("YzFx", "msg-three", "2023-10-20T20:46:11.113Z"),
    { id: "solo", title: "Check new mail at Northgate mailbox 7", status: "completed", completed: "2023-10-20T18:00:00Z" },
  ] }];
  const out = selectCompletedTasks(lists, "2023-10-20", "Europe/Athens");
  assert.deepEqual(out.map(t => t.id), ["solo", "TVBM"], "a task without our marker is never merged");
  assert.deepEqual(out[1].also_ids, ["YzFx"]);
});

test("a later closing on the same thread keeps its own line", () => {
  const done = (id, at) => ({ id, title: "Check new mail at Northgate mailbox 7", status: "completed", completed: at,
                              notes: taskMarker(THREAD, id) });
  const out = selectCompletedTasks([{ title: "My Tasks", tasks: [
    done("morning", "2023-10-20T06:00:00Z"), done("evening", "2023-10-20T18:00:00Z")] }], "2023-10-20", "Europe/Athens");
  assert.deepEqual(out.map(t => t.id), ["morning", "evening"]);
});

test("a task created twice without our marker is listed once when both copies are closed together", () => {
  const copy = (id, at) => ({ id, title: "Send the letter to the bank", status: "completed", completed: at,
                              notes: "Both offices need the signed copy", due: "2023-10-18T00:00:00.000Z" });
  const out = selectCompletedTasks([{ title: "My Tasks", tasks: [
    copy("one", "2023-10-20T12:30:10Z"), copy("two", "2023-10-20T12:30:31Z")] }], "2023-10-20", "Europe/Athens");
  assert.deepEqual(out.map(t => t.id), ["one"]);
  assert.deepEqual(out[0].also_ids, ["two"]);
});

test("same title without our marker but different notes, or closed hours apart, keeps both lines", () => {
  const t = (id, at, notes) => ({ id, title: "Call the plumber", status: "completed", completed: at, notes });
  const differ = selectCompletedTasks([{ title: "My Tasks", tasks: [
    t("a", "2023-10-20T12:00:00Z", "about the boiler"), t("b", "2023-10-20T12:08:00Z", "about the sink")] }],
    "2023-10-20", "Europe/Athens");
  assert.deepEqual(differ.map(x => x.id), ["a", "b"]);
  const apart = selectCompletedTasks([{ title: "My Tasks", tasks: [
    t("a", "2023-10-20T06:00:00Z", "x"), t("b", "2023-10-20T15:00:00Z", "x")] }], "2023-10-20", "Europe/Athens");
  assert.deepEqual(apart.map(x => x.id), ["a", "b"]);
});

test("JORI_TASK_COPIES_MERGE=0 never merges a task without our marker", () => {
  process.env.JORI_TASK_COPIES_MERGE = "0";
  try {
    const copy = (id, at) => ({ id, title: "Send the letter to the bank", status: "completed", completed: at, notes: "n" });
    const out = selectCompletedTasks([{ title: "My Tasks", tasks: [
      copy("one", "2023-10-20T12:30:10Z"), copy("two", "2023-10-20T12:30:31Z")] }], "2023-10-20", "Europe/Athens");
    assert.deepEqual(out.map(t => t.id), ["one", "two"]);
  } finally { delete process.env.JORI_TASK_COPIES_MERGE; }
});

test("a burst of copies closed together folds into the earlier closing of the same to-do", () => {
  // One to-do made in several copies: one is ticked off in the morning, the rest are
  // cleared in the evening seconds apart. It is one to-do, listed once.
  const notes = "Book any walkthrough, send the plans";
  const copy = (id, at, due) => ({ id, title: "Answer the contractor", status: "completed", completed: at, notes, due });
  const out = selectCompletedTasks([{ title: "My Tasks", tasks: [
    copy("morning", "2023-10-20T15:14:43Z", "2023-10-20T00:00:00.000Z"),
    copy("e1", "2023-10-21T01:09:46Z"), copy("e2", "2023-10-21T01:09:47Z"), copy("e3", "2023-10-21T01:09:49Z")] }],
    "2023-10-20", "Pacific/Honolulu");
  assert.deepEqual(out.map(t => t.id), ["morning"]);
  assert.deepEqual(out[0].also_ids, ["e1", "e2", "e3"]);
});

test("a burst of copies with nothing earlier to fold into keeps its one line", () => {
  const copy = (id, at) => ({ id, title: "Answer the contractor", status: "completed", completed: at, notes: "n" });
  const out = selectCompletedTasks([{ title: "My Tasks", tasks: [
    copy("e1", "2023-10-21T01:09:46Z"), copy("e2", "2023-10-21T01:09:47Z")] }], "2023-10-20", "Pacific/Honolulu");
  assert.deepEqual(out.map(t => t.id), ["e1"]);
  assert.deepEqual(out[0].also_ids, ["e2"]);
});

test("a lone later closing of a to-do closed earlier, or one with different notes, keeps its own line", () => {
  const t = (id, at, notes) => ({ id, title: "Answer the contractor", status: "completed", completed: at, notes });
  const lone = selectCompletedTasks([{ title: "My Tasks", tasks: [
    t("a", "2023-10-20T06:00:00Z", "x"), t("b", "2023-10-20T15:00:00Z", "x")] }], "2023-10-20", "Europe/Athens");
  assert.deepEqual(lone.map(x => x.id), ["a", "b"]);
  assert.deepEqual(lone.map(x => x.title), ["Answer the contractor", "Answer the contractor (another copy)"],
    "an exact later copy says it is one");
  const differ = selectCompletedTasks([{ title: "My Tasks", tasks: [
    t("a", "2023-10-20T06:00:00Z", "x"), t("b1", "2023-10-20T15:00:00Z", "y"), t("b2", "2023-10-20T15:07:05Z", "y")] }],
    "2023-10-20", "Europe/Athens");
  assert.deepEqual(differ.map(x => x.id), ["a", "b1"], "different notes are a different to-do");
  assert.deepEqual(differ.map(x => x.title), ["Answer the contractor", "Answer the contractor"],
    "a different to-do is not called a copy");
});

test("a third and fourth exact copy are each marked once", () => {
  const t = (id, at) => ({ id, title: "Answer the contractor", status: "completed", completed: at, notes: "x" });
  const out = selectCompletedTasks([{ title: "My Tasks", tasks: [
    t("a", "2023-10-20T06:00:00Z"), t("b", "2023-10-20T09:00:00Z"), t("c", "2023-10-20T12:00:00Z")] }],
    "2023-10-20", "Europe/Athens");
  assert.deepEqual(out.map(x => x.title), ["Answer the contractor", "Answer the contractor (another copy)",
    "Answer the contractor (another copy)"]);
});
