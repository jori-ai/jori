// plugins/projects/lib/self-status.mjs — what the task ledger adds to self-status.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ledgerItems } from "../lib/self-status.mjs";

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
  assert.deepEqual(counts, { open: 6, user: 2, jori: 2, other: 2, overdue: 3 });
});
