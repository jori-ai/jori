// plugins/projects/lib/self-status.mjs — what the task ledger adds to self-status.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ledgerItems } from "../lib/self-status.mjs";
import { render, BUCKETS } from "../../../lib/self-status.mjs";

const NOW = Date.parse("2026-12-05T16:00:00Z");
const t = (id, f) => ({ id, status: "open", type: "task", owner: "user", due: "2026-12-10", title: id, created_at: "2026-12-01T00:00:00Z", jori: { state: "idle" }, ...f });

test("Jori's open items and waiting items are listed; the user's own tasks are only counted", () => {
  const ledger = { tasks: {
    a: t("a", { owner: "user", project: "p1" }),
    b: t("b", { owner: "jori", project: "p1", jori: { state: "running" } }),
    c: t("c", { type: "promise", owner: "jori", project: null, due: "2026-12-04", source: { quote: "I'll send it tomorrow" } }),
    d: t("d", { type: "waiting", owner: "other", who: "Example Bank", project: null, due: "2026-12-08" }),
    e: t("e", { type: "waiting", owner: "other", who: "Example Insurer", project: null, due: "2026-12-01" }),
    f: t("f", { owner: "jori", status: "done" }),
    g: t("g", { owner: "user", due: "2026-11-30" }),
  } };
  const { items, counts } = ledgerItems(ledger, NOW);
  assert.deepEqual(items.map((i) => i.id).sort(), ["b", "c", "d", "e"]);
  const by = Object.fromEntries(items.map((i) => [i.id, i]));
  assert.equal(by.b.bucket, "running");
  assert.equal(by.c.bucket, "stuck");
  assert.equal(by.c.detail.quote, "I'll send it tomorrow");
  assert.equal(by.c.detail.days_late, 1);
  assert.equal(by.d.bucket, "queued");
  assert.equal(by.d.owner, "Example Bank");
  assert.equal(by.e.bucket, "stuck");
  assert.equal(by.e.due, "2026-12-01");
  assert.deepEqual(counts, { open: 6, user: 2, jori: 2, other: 2, overdue: 3, review: 0 });
});

test("delivered work waiting for review is waiting on the user, never stuck or overdue", () => {
  const delivered = (at, extra = {}) => ({ mode: "autonomous", state: "review", attempts: 1, last_attempt_at: at,
    result: { kind: "doc", link: "https://docs.example.com/d/1", summary: "done", failed: false, at }, ...extra });
  const ledger = { tasks: {
    // Delivered three weeks ago, due date long past: waiting on the user.
    r1: t("r1", { owner: "jori", due: "2026-11-16", jori: delivered("2026-11-15T10:43:19Z") }),
    // Delivered, not yet due: also waiting.
    r2: t("r2", { owner: "jori", due: "2026-12-20", jori: delivered("2026-12-04T10:00:00Z") }),
    // The work failed: Jori's part is not done, so past its date it is stuck.
    r3: t("r3", { owner: "jori", due: "2026-12-01", jori: { mode: "autonomous", state: "failed", attempts: 2,
      result: { kind: null, link: null, summary: "needs a login", failed: true, at: "2026-12-02T10:00:00Z" } } }),
    // Needs the user's OK and is past its date: stuck (it waits on a decision).
    r4: t("r4", { owner: "jori", due: "2026-12-03", jori: { mode: "needs_ok", state: "idle", attempts: 0 } }),
    // Being worked on now: running.
    r5: t("r5", { owner: "jori", due: "2026-12-03", jori: { mode: "autonomous", state: "working", attempts: 1, last_attempt_at: "2026-12-05T15:00:00Z" } }),
    // Marked working since yesterday morning: that attempt never finished.
    r6: t("r6", { owner: "jori", due: "2026-12-10", jori: { mode: "autonomous", state: "working", attempts: 1, last_attempt_at: "2026-12-04T10:40:00Z" } }),
  } };
  const { items, counts } = ledgerItems(ledger, NOW);
  const by = Object.fromEntries(items.map((i) => [i.id, i]));
  assert.equal(by.r1.bucket, "waiting");
  assert.equal(by.r1.state, "task, delivered 2026-11-15, waiting for your review (due 2026-11-16)");
  assert.equal(by.r1.detail.days_late, null);
  assert.equal(by.r1.detail.link, "https://docs.example.com/d/1");
  assert.equal(by.r1.detail.delivered_at, "2026-11-15T10:43:19Z");
  // Detail stays flat (strings, numbers, null), like every other collector's.
  for (const it of items) for (const v of Object.values(it.detail)) assert.ok(v === null || typeof v !== "object", `${it.id}: nested detail ${JSON.stringify(v)}`);
  assert.equal(by.r3.detail.link, null);
  assert.equal(by.r1.at, "2026-11-15T10:43:19Z");
  assert.doesNotMatch(by.r1.state, /overdue/); // lang-regex-ok: asserting our own generated status text
  assert.equal(by.r2.bucket, "waiting");
  assert.equal(by.r3.bucket, "stuck");
  assert.match(by.r3.state, /overdue/); // lang-regex-ok: asserting our own generated status text
  assert.equal(by.r4.bucket, "stuck");
  assert.equal(by.r5.bucket, "running");
  assert.equal(by.r6.bucket, "stuck");
  assert.equal(by.r6.state, "task, started 2026-12-04 and not finished, due 2026-12-10");
  // Delivered items are not counted overdue; the two late, undelivered ones are (r3, r4) plus the working r5.
  assert.equal(counts.review, 2);
  assert.equal(counts.overdue, 3);
});

test("the text view (self_status, jori status --work) shows the delivered work's link and date, never an object", () => {
  const ledger = { tasks: {
    r1: t("r1", { owner: "jori", title: "Draft the ad copy", due: "2026-11-16", jori: { mode: "autonomous", state: "review", attempts: 1,
      result: { kind: "doc", link: "https://docs.example.com/d/1", summary: "done", failed: false, at: "2026-11-15T10:43:19Z" } } }),
    r4: t("r4", { owner: "jori", title: "Plan the install", due: "2026-12-03", jori: { mode: "needs_ok", state: "idle", attempts: 0 } }),
  } };
  const { items, counts: tasks } = ledgerItems(ledger, NOW);
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, items.filter((i) => i.bucket === b).length]));
  // The snapshot shape lib/self-status.mjs collect() hands to render() (plugin items pass through as-is).
  const text = render({ as_of: new Date(NOW).toISOString(), counts, items, unknown: [], tasks }, { tz: "UTC", footer: false });
  const waiting = text.slice(text.indexOf("Waiting on the user"), text.indexOf("Stuck or stopped"));
  assert.ok(waiting.includes("Draft the ad copy"), text);
  assert.ok(waiting.includes("delivered 2026-11-15, waiting for your review"), text);
  assert.ok(waiting.includes("link: https://docs.example.com/d/1"), text);
  assert.ok(waiting.includes("delivered_at: 2026-11-15T10:43:19Z"), text);
  assert.ok(text.slice(text.indexOf("Stuck or stopped")).includes("Plan the install"), text);
  assert.ok(!text.includes("[object Object]"), text);
  assert.ok(text.includes("1 waiting · 1 stuck"), text);
  assert.ok(text.includes("Task ledger: 2 open (0 yours, 2 Jori's, 0 others'), 1 overdue"), text);
});
