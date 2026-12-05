// lib/self-status.mjs — the work snapshot every agent reads before talking
// about its own state. Fixture install in a temp dir; no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collect, render, watchList, ownerMatches, dueMatches, parseDispatchLog, cronFailures, codeReloadHolds, purchaseQueueItems, purchaseApprovalItems, saidEntries } from "../lib/self-status.mjs";

const NOW = Date.parse("2026-03-10T15:00:00Z");
const iso = (minAgo) => new Date(NOW - minAgo * 60e3).toISOString();

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "self-status-"));
  const w = (rel, body) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body)); return f; };
  w("agent/logs/ops-supervisor.log", [
    `${iso(300)} [supervisor] disp aaaaaa → nightly-report: NIGHTLY REPORT — follow jobs/nightly-report.md...`,
    `${iso(298)} [supervisor] disp aaaaaa done nightly-report 120000ms $0.4100 turns=7`,
    `${iso(200)} [supervisor] disp bbbbbb → purchase: PURCHASE — buy the thing...`,
    `${iso(120)} [supervisor] disp cccccc → webhook: something...`,
    `${iso(119)} [supervisor] disp cccccc error webhook: session exited`,
    `${iso(3)} [supervisor] disp dddddd → purchase: PURCHASE — second try...`,
  ].join("\n") + "\n");
  w("data/dispatcher-queue.json", { queue: [{ id: "eeeeee11", source: "hum", enqueuedAt: NOW - 60e3 }], inFlight: null });
  w("data/purchases/queue.json", [
    { id: "pq_old", asked: "a cable", site: "example-store.com", status: "placed", queued_at: iso(5000), done_at: iso(4990) },
    { id: "pq_1", asked: "book the compact car", site: "example-rentals.com", status: "needs_card", queued_at: iso(90), claimed_at: iso(89), done_at: iso(80) },
    { id: "pq_2", asked: "book the compact car again", site: "example-rentals.com", status: "in_progress", queued_at: iso(4), claimed_at: iso(3) },
  ]);
  w("data/build-queue/held/20260310-140000-1.json", { id: "20260310-140000-1", spec: "Fix the card step", size: "large", requested_at: iso(60) });
  w("data/build-queue/pending/20260310-145500-2.json", { id: "20260310-145500-2", spec: "Add a setting", size: "small", requested_at: iso(5) });
  w("data/build-queue/done/20260310-100000-3.json", { id: "20260310-100000-3", spec: "Old build" });
  w("data/build-queue/results/20260310-100000-3.md", "# Result\n\nShipped the setting in commit abc123.\n");
  w("agent/logs/chat-build.log", "2026-03-10 10:00:00 20260310-140000-1: held by the allowance governor: week on pace to run out\n");
  w("data/jobs/j1.json", { id: "j1", name: "daily-report", status: "running", started_at: iso(10) });
  w("data/jobs/j2.json", { id: "j2", name: "backfill", status: "lost", started_at: iso(200), finished_at: iso(100) });
  w("data/cron-runs.jsonl", [
    { label: "good-job", start: iso(30), end: iso(29), exit: 0 },
    { label: "bad-job", start: iso(20), end: iso(19), exit: 1 },
    { label: "bad-job", start: iso(10), end: iso(9), exit: 2 },
    { label: "recovered", start: iso(20), end: iso(19), exit: 1 },
    { label: "recovered", start: iso(10), end: iso(9), exit: 0 },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  // watchdog.log: host-local time, no zone.
  const local = (d) => { const p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
  w("agent/logs/watchdog.log", `${local(new Date(NOW - 5 * 60e3))} [supervisor-code-reload] ops-light: stale, holding (active 8 min ago)\n${local(new Date(NOW - 4 * 60e3))} [supervisor-code-reload] ops: fresh\n`);
  w("data/role-queue/pending/x.json", { message_id: "m1", conversation_id: "role:cfo", roles: ["cfo"], created_at: iso(2) });
  return root;
}

const health = (inflight) => async (url) => {
  if (url.includes(":9093/")) return { childAlive: true, model: "m", queueDepth: 1, inFlight: inflight, lastEventAgeMs: 1000 };
  if (url.includes(":9083/")) return null; // ops-light unreachable
  return { childAlive: true, model: "m", queueDepth: 0, inFlight: null };
};
const ports = { chat_health: 9094, ops_health: 9093, ops_light_health: 9083, ops_haiku_health: 9073 };

async function snap(extra = {}) {
  return collect({
    root: fixture(), now: NOW, port: (n) => ports[n], pluginOn: () => true,
    fetchJson: health({ id: "dddddd99", source: "purchase", enqueuedAt: NOW - 4 * 60e3 }),
    supabase: async (q) => q.startsWith("purchase_approvals")
      ? [{ id: "pur_1", status: "stale", item_json: { items: [{ title: "Compact car" }], total_cents: 36163, currency: "USD" }, created_at: iso(85), executed_at: iso(82), result: { reason: "page changed", missing: ["card ending 0000"] } }]
      : q.startsWith("action_approvals") ? [] : [{ id: "si1", summary: "Better card step", status: "pending", created_at: iso(30) }],
    openQuestions: async () => [{ id: "q1", question: "Which hotel do you prefer?", asks: 2, first_asked_at: iso(600) }],
    watchCounts: async () => ({ active: 3, paused: 1 }),
    pluginCollectors: async () => [],
    procAlive: () => true,
    ...extra,
  });
}

const find = (s, section, id) => s.items.find((i) => i.section === section && i.id === id);

test("dispatches: in flight from /health with its log task, done, error, interrupted, queued, unreachable supervisor", async () => {
  const s = await snap();
  const live = find(s, "dispatches", "dddddd");
  assert.equal(live.bucket, "running");
  assert.match(live.what, /second try/);
  assert.equal(live.age_s, 180);
  assert.equal(find(s, "dispatches", "aaaaaa").bucket, "done");
  assert.equal(find(s, "dispatches", "cccccc").bucket, "failed");
  const lost = find(s, "dispatches", "bbbbbb");
  assert.equal(lost.bucket, "stuck");
  assert.match(lost.state, /interrupted/);
  assert.equal(find(s, "dispatches", "eeeeee").bucket, "queued");
  assert.equal(find(s, "dispatches", "ops-light").state, "unreachable");
  assert.ok(s.unknown.some((u) => u.why.includes("ops-light")));
});

test("purchases: raw queue status with its bucket; the approval keeps the poller's result", async () => {
  const s = await snap();
  const p1 = find(s, "purchases", "pq_1");
  assert.match(p1.state, /^needs_card \(a later request followed: pq_2\)/);
  assert.equal(p1.bucket, "failed");
  assert.equal(find(s, "purchases", "pq_2").bucket, "running");
  assert.equal(find(s, "purchases", "pq_old"), undefined, "older than 48h is dropped");
  const a = find(s, "purchases", "pur_1");
  assert.equal(a.bucket, "failed");
  assert.equal(a.detail.missing, "card ending 0000");
  assert.match(a.what, /361\.63 USD/);
});

test("placed says which evidence it rests on; a legacy same-URL placed is a button that left the page", () => {
  const [legacy, recorded, clicked] = purchaseApprovalItems([
    { id: "p", status: "placed", created_at: iso(5), result: { clicked: "Book now", before_url: "https://x/checkout/1", after_url: "https://x/checkout/1", after_title: "Checkout" } },
    { id: "q", status: "placed", created_at: iso(6), result: { clicked: "Place order", signal: "url_changed", before_url: "https://x/c", after_url: "https://x/thanks" } },
    { id: "r", status: "clicked", created_at: iso(7), result: { clicked: "Place order", signal: null, before_url: "https://x/c", after_url: "https://x/c" } },
  ], NOW);
  assert.equal(legacy.state, "placed");
  assert.match(legacy.detail.after_click, /Place Order button left the page/);
  assert.equal(legacy.detail.after_title, "Checkout");
  assert.match(recorded.detail.after_click, /new URL/);
  assert.match(clicked.detail.after_click, /not confirmed/);
});

test("a pending approval past its expiry is not waiting on the user", () => {
  const [a, b] = purchaseApprovalItems([
    { id: "x", status: "pending", created_at: iso(30), expires_at_ms: NOW - 1000 },
    { id: "y", status: "pending", created_at: iso(1), expires_at_ms: NOW + 600e3 },
  ], NOW);
  assert.equal(a.bucket, "done");
  assert.equal(b.bucket, "waiting");
});

test("a stopped purchase with a later request after it is history, the newest stays stuck", () => {
  const its = purchaseQueueItems([
    { id: "a", asked: "x", status: "needs_code_fix", queued_at: iso(60), done_at: iso(55) },
    { id: "b", asked: "x", status: "needs_card", queued_at: iso(30), done_at: iso(25) },
  ], NOW);
  const by = Object.fromEntries(its.map((i) => [i.id, i]));
  assert.equal(by.b.bucket, "stuck");
  assert.equal(by.a.bucket, "failed");
  assert.match(by.a.state, /later request followed: b/);
});

test("stale in_progress purchase claim is stuck", () => {
  const [it] = purchaseQueueItems([{ id: "q", asked: "x", status: "in_progress", queued_at: iso(60), claimed_at: iso(59) }], NOW);
  assert.equal(it.bucket, "stuck");
});

test("builds: held carries the governor's reason; done carries the result's first line", async () => {
  const s = await snap();
  const held = find(s, "builds", "20260310-140000-1");
  assert.equal(held.bucket, "stuck");
  assert.equal(held.detail.held_because, "week on pace to run out");
  assert.equal(find(s, "builds", "20260310-145500-2").bucket, "queued");
  assert.equal(find(s, "builds", "20260310-100000-3").detail.result, "Shipped the setting in commit abc123.");
});

test("jobs, cron, code-reload holds, questions, approvals, roles, watches", async () => {
  const s = await snap();
  assert.equal(find(s, "jobs", "j1").bucket, "running");
  assert.equal(find(s, "jobs", "j2").bucket, "failed");
  const bad = find(s, "cron", "bad-job");
  assert.match(bad.state, /last 2 run\(s\) failed/);
  assert.equal(find(s, "cron", "recovered"), undefined);
  assert.equal(find(s, "cron", "ops-light").bucket, "stuck");
  assert.equal(find(s, "cron", "ops"), undefined);
  assert.equal(find(s, "questions", "q1").bucket, "waiting");
  assert.equal(find(s, "approvals", "si1").bucket, "waiting");
  assert.equal(find(s, "roles", "x").bucket, "queued");
  assert.deepEqual(s.watches, { active: 3, paused: 1 });
});

test("unreadable sources are unknown, never empty", async () => {
  const s = await snap({ supabase: async () => null, openQuestions: async () => { throw new Error("ledger locked"); } });
  const why = s.unknown.map((u) => `${u.section}: ${u.why}`).join("\n");
  assert.match(why, /purchases: purchase_approvals unreachable/);
  assert.match(why, /approvals: action_approvals unreachable/);
  assert.match(why, /questions: ledger locked/);
  assert.match(render(s), /Could not read \(so unknown, not empty\)/);
});

test("match keeps items containing the text; sections narrow the read", async () => {
  const s = await snap({ match: "COMPACT CAR", sections: ["purchases", "builds"] });
  assert.deepEqual([...new Set(s.items.map((i) => i.section))], ["purchases"]);
  assert.ok(s.items.every((i) => JSON.stringify(i).toLowerCase().includes("compact car")));
});

test("render groups by bucket with ages", async () => {
  const text = render(await snap(), { tz: "UTC" });
  assert.match(text, /Running now \(\d+\)/);
  assert.match(text, /Stuck or stopped/);
  assert.match(text, /needs_card \(a later request followed: pq_2\), 80m ago \(pq_1\)/);
  assert.match(text, /Waiting on the user/);
  assert.ok(text.includes("Supervisors: chat up, idle | ops up, busy (purchase), 1 queued"));
});

test("a build left in running/ is stuck when its process is gone or it is past the timeout", async () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, "data/build-queue/running"), { recursive: true });
  fs.writeFileSync(path.join(root, "data/build-queue/running/r1.json"), JSON.stringify({ spec: "x", requested_at: iso(20) }));
  fs.writeFileSync(path.join(root, "data/build-queue/running/r2.json"), JSON.stringify({ spec: "y", requested_at: iso(200) }));
  const run = (alive) => collect({ root, now: NOW, sections: ["builds"], procAlive: () => alive, remote: false });
  let s = await run(true);
  assert.equal(find(s, "builds", "r1").bucket, "running");
  assert.match(find(s, "builds", "r2").state, /past the build timeout/);
  s = await run(false);
  assert.match(find(s, "builds", "r1").state, /no build process alive/);
  s = await run(null); // pgrep could not tell: nothing inferred
  assert.equal(find(s, "builds", "r1").bucket, "running");
});

test("purchase approvals not read is said, not hidden", async () => {
  const s = await snap({ supabase: null, sections: ["purchases"] });
  assert.ok(s.unknown.some((u) => u.section === "purchases" && /not read/.test(u.why)));
});

test("said: what Jori last told the user, with the speaking role; match narrows it server-side", async () => {
  const queries = [];
  const rows = [{ id: "m1", sender: "travel-manager", channel: "chat", conversation_id: "role:travel-manager", content: "Still pricing the   car.", created_at: iso(30) }];
  const supabase = async (q) => { queries.push(q); return q.startsWith("jori_messages") ? rows : []; };
  const team = () => [{ id: "travel-manager", name: "Eve", title: "Travel" }];
  let s = await snap({ sections: ["said"], supabase, team });
  assert.equal(s.said.length, 1);
  assert.deepEqual([s.said[0].who, s.said[0].channel, s.said[0].text, s.said[0].age_s], ["Eve (Travel)", "chat", "Still pricing the car.", 1800]);
  assert.match(queries[0], /role=eq\.assistant/);
  assert.doesNotMatch(queries[0], /ilike/);
  const text = render(s);
  assert.ok(text.includes("What Jori said to the user (last 24h"));
  assert.ok(text.includes("- 30m ago, Eve (Travel) in chat: Still pricing the car."));
  queries.length = 0;
  s = await snap({ sections: ["said"], supabase, team, match: "car*,x" });
  assert.ok(queries[0].includes("content=ilike.*car%20%20x*"));
  assert.match(s.said_window, /7 days/);
});

test("said unreadable is unknown; an unknown sender keeps its id", async () => {
  const s = await snap({ sections: ["said"], supabase: async () => null });
  assert.ok(s.unknown.some((u) => u.section === "said"));
  assert.equal(saidEntries([{ id: "x", sender: "ghost", content: "hi", created_at: iso(1) }], NOW, [])[0].who, "ghost");
});

test("parsers", () => {
  const d = parseDispatchLog("2026-03-10T10:00:00Z [supervisor] disp abc123 → gmail:1: New email...\n2026-03-10T10:00:05Z [supervisor] disp abc123 done gmail:1 5000ms $0.10 turns=2\n");
  assert.deepEqual(d.map((x) => [x.id, x.status, x.ms, x.turns]), [["abc123", "done", 5000, 2]]);
  assert.deepEqual(cronFailures('{"label":"a","end":"' + iso(1) + '","exit":0,"signal":"SIGTERM"}\n', NOW).map((f) => f.label), ["a"]);
  assert.deepEqual(codeReloadHolds("garbage\n", NOW), []);
});

test("plugins: a declared collector's items join the snapshot; a failing one is unknown, not empty", async () => {
  const good = { name: "projects", module: { collect: async ({ now }) => ({
    items: [
      { section: "tasks", bucket: "stuck", id: "pt-1", what: "Insurer payout", state: "waiting, overdue, due 2026-03-09", at: iso(600), age_s: 36000, owner: "Acme Insurance", due: "2026-03-09", detail: {} },
      { section: "tasks", bucket: "queued", id: "pt-2", what: "Draft the comparison", state: "promise, due 2026-03-12", at: iso(60), age_s: 3600, owner: "jori", due: "2026-03-12", detail: {} },
    ],
    unknown: [], extra: { tasks: { open: 5, user: 3, jori: 1, other: 1, overdue: 1 } },
  }) } };
  const bad = { name: "broken", module: { collect: async () => { throw new Error("boom"); } } };
  const s = await snap({ sections: ["plugins"], pluginCollectors: async () => [good, bad] });
  assert.equal(find(s, "tasks", "pt-1").bucket, "stuck");
  assert.deepEqual(s.tasks, { open: 5, user: 3, jori: 1, other: 1, overdue: 1 });
  assert.ok(s.unknown.some((u) => u.section === "broken" && /boom/.test(u.why)));
  const text = render(s);
  assert.match(text, /\[tasks\] \[Acme Insurance\] Insurer payout/);
  assert.match(text, /Task ledger: 5 open \(3 yours, 1 Jori's, 1 others'\), 1 overdue/);
});

test("owner and due filters", async () => {
  const mk = (owner, due) => ({ owner, due });
  assert.ok(ownerMatches(mk("user"), "me"));
  assert.ok(!ownerMatches(mk("jori"), "me"));
  assert.ok(ownerMatches(mk(undefined), "jori"), "no owner = Jori's own work");
  assert.ok(ownerMatches(mk("Acme Insurance"), "others"));
  assert.ok(ownerMatches(mk("Acme Insurance"), "acme"));
  assert.ok(dueMatches(mk("x", "2026-03-09"), "overdue", NOW));
  assert.ok(!dueMatches(mk("x", "2026-03-10"), "overdue", NOW));
  assert.ok(dueMatches(mk("x", "2026-03-10"), "today", NOW));
  assert.ok(dueMatches(mk("x", "2026-03-16"), "week", NOW));
  assert.ok(!dueMatches(mk("x", "2026-03-18"), "week", NOW));
  assert.ok(!dueMatches(mk("x", null), "week", NOW));
  const items = [{ section: "tasks", bucket: "queued", id: "a", what: "a", state: "s", owner: "user", due: "2026-03-09", detail: {} }];
  const s = await snap({ sections: ["plugins"], owner: "me", due: "overdue", pluginCollectors: async () => [{ name: "p", module: { collect: async () => ({ items, unknown: [] }) } }] });
  assert.equal(s.items.length, 1);
  const none = await snap({ sections: ["plugins"], owner: "jori", pluginCollectors: async () => [{ name: "p", module: { collect: async () => ({ items, unknown: [] }) } }] });
  assert.equal(none.items.length, 0);
});

test("watches: each active one listed, with when it fires or what it waits for", async () => {
  const rules = [
    { id: "w-at", title: "Remind about the film", status: "active", trigger_kind: "at", fire_at: "2026-03-13T14:00:00Z", fire_count: 0 },
    { id: "w-ev", title: "Reply from the bank", status: "active", trigger_kind: "event", condition: "a reply from the bank about the account", fire_count: 0 },
    { id: "w-old", title: "Old", status: "done", trigger_kind: "at", fire_at: "2026-01-01T00:00:00Z" },
  ];
  assert.deepEqual(watchList(rules).map((w) => w.id), ["w-at", "w-ev"]);
  const s = await snap({ sections: ["watches"], watchCounts: undefined, watchRules: async () => rules });
  assert.deepEqual(s.watches, { active: 2, done: 1 });
  const text = render(s);
  assert.match(text, /Reply from the bank \(w-ev\): event, waits for: a reply from the bank/);
  assert.match(text, /Remind about the film \(w-at\): at, fires 2026-03-13T14:00:00Z/);
});
