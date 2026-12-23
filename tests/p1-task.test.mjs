// Guards the link between a P1 email and its Google Task (lib/p1-task.js).
//
// The rule these tests pin: a resolution closes the task the P1 spawned —
// by the marker `p1-task add` writes, and by nothing else.
// A wrong task closed silently is worse than a stale one the user can see.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { taskMarker, parseMarker, matchTasks, openTaskForThread } = require("../lib/p1-task.js");

const T = (id, title, notes = "", status = "needsAction") => ({ id, title, notes, status });

test("marker round-trips through task notes", () => {
  const m = taskMarker("thr123", "msg456");
  assert.equal(m, "[jori-p1 thread:thr123 msg:msg456]");
  assert.deepEqual(parseMarker(`Context from triage.\n\n${m}`), { threadId: "thr123", messageId: "msg456" });
  assert.equal(parseMarker("no marker here"), null);
  assert.equal(parseMarker(""), null);
});

test("marker match wins even when titles look nothing like the subject", () => {
  const tasks = [
    T("a", "Set up a managed house phone for Maple"),
    T("b", "Handy Sam — paint code for Maple Lodge wall patch", `notes\n\n${taskMarker("thrX", "msgX")}`),
  ];
  const r = matchTasks(tasks, { threadId: "thrX", messageId: "other", subject: "Unrelated subject entirely" });
  assert.deepEqual(r.map((t) => t.id), ["b"]);
});

test("marker match by messageId when the thread id differs", () => {
  const tasks = [T("b", "Anything", taskMarker("thrOld", "msg9"))];
  const r = matchTasks(tasks, { threadId: "thrNew", messageId: "msg9", subject: "x" });
  assert.deepEqual(r.map((t) => t.id), ["b"]);
});

test("completed tasks are never candidates", () => {
  const tasks = [T("b", "Anything", taskMarker("thrX", "msgX"), "completed")];
  const r = matchTasks(tasks, { threadId: "thrX", messageId: "msgX", subject: "Anything" });
  assert.equal(r.length, 0);
});

test("a task with no marker is never closed, however alike its words are", () => {
  const tasks = [
    T("a", "Confirm the Example lunch (Mon Mar 6)", "Mon Dec 11 closed, Wed Dec 13 morning"),
    T("b", "Morning Brief - Mon, Dec 25"),
  ];
  assert.deepEqual(matchTasks(tasks, { threadId: "t", messageId: "m", subject: "Morning Brief - Mon, Dec 25" }), []);
});

test("one P1 thread, one task: an open task on the thread is reused", () => {
  const open = [T("A", "Check new mail at the mailbox", taskMarker("thr1", "m1")), T("B", "Other", "x")];
  assert.equal(openTaskForThread(open, "thr1").id, "A");
  assert.equal(openTaskForThread(open, "another-thread"), null);
  assert.equal(openTaskForThread([T("A", "t", taskMarker("thr1", "m1"), "completed")], "thr1"), null, "a closed task is not reused");
  assert.equal(openTaskForThread(open, null), null);
});
