// card-stats: built / kept back / held by the gate / sent / answered per card kind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cardStats, kindOfIntent, formatStats } from "../lib/card-stats.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const since = "2026-12-01T00:00:00Z";
const until = "2026-12-09T00:00:00Z";

test("intents map to card kinds; other intents are not cards", () => {
  assert.equal(kindOfIntent("choice:location_stop"), "location_stop");
  assert.equal(kindOfIntent("decision:ask"), "decision");
  assert.equal(kindOfIntent("chat-reply"), null);
  assert.equal(kindOfIntent("hum:watch:question"), null);
});

test("counts each stage per kind, inside the window only", () => {
  const s = cardStats({
    since, until,
    eventRows: [
      { ts: "2026-12-06T19:00:00Z", kind: "location_stop", ref: "v1", outcome: "suppressed", by: "backoff" },
      { ts: "2026-12-06T19:30:00Z", kind: "location_stop", ref: "v1", outcome: "suppressed", by: "backoff" },
      { ts: "2026-12-06T19:30:00Z", kind: "location_stop", ref: "v2", outcome: "suppressed", by: "known-answer" },
      { ts: "2026-12-06T18:31:00Z", kind: "location_stop", ref: "v1", outcome: "held", by: "speak-gate", verdict: "resolve" },
      { ts: "2026-11-20T00:00:00Z", kind: "location_stop", ref: "v0", outcome: "suppressed", by: "backoff" },
    ],
    gateRows: [
      { ts: "2026-12-06T18:31:00Z", intent: "choice:location_stop", verdict: "resolve" },
      { ts: "2026-12-06T20:00:00Z", intent: "choice:location_stop", verdict: "send" },
      { ts: "2026-12-07T10:00:00Z", intent: "choice:project_task_change", verdict: "drop" },
      { ts: "2026-12-07T11:00:00Z", intent: "decision:ask", verdict: "rewrite" },
      { ts: "2026-12-07T11:00:00Z", intent: "chat-reply", verdict: "send" },
    ],
    cards: [
      { id: "m1", created_at: "2026-12-06T20:00:05Z", kind: "location_stop", labels: ["Home", "Cafe"] },
      { id: "m2", created_at: "2026-12-07T11:00:05Z", kind: "decision", labels: ["Yes"] },
      { id: "m3", created_at: "2026-11-01T11:00:05Z", kind: "decision", labels: ["Yes"] },
    ],
    replies: [
      { reply_to: "m1", role: "user", content: "Home" },
      { reply_to: "m1", role: "user", content: "and then the market" },
      { reply_to: "m2", role: "assistant", content: "noted" },
    ],
  });
  const loc = s.kinds.location_stop;
  assert.equal(loc.kept_back, 2, "one card per ref, however many cycles stopped it; held lines are the gate's");
  assert.deepEqual(loc.kept_back_by, { backoff: 1, "known-answer": 1 });
  assert.equal(loc.judged, 2);
  assert.equal(loc.gate_held, 1);
  assert.equal(loc.built, 4);
  assert.equal(loc.sent, 1);
  assert.equal(loc.answered, 1);
  assert.equal(loc.tapped, 1, "the first reply decides: a tap on one of the card's labels");
  assert.equal(s.kinds.project_task_change.gate_held, 1);
  assert.equal(s.kinds.decision.sent, 1, "a card from before the window is not counted");
  assert.equal(s.kinds.decision.answered, 0, "only the user's own reply answers a card");
  assert.equal(s.total.built, 4 + 1 + 1);
  assert.match(formatStats(s), /location_stop/);
});

test("the CLI reads the logs it is pointed at and runs with no chat", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "card-stats-"));
  const gate = path.join(dir, "gate.jsonl");
  const events = path.join(dir, "events.jsonl");
  const now = new Date().toISOString();
  fs.writeFileSync(gate, JSON.stringify({ ts: now, intent: "choice:location_stop", verdict: "resolve" }) + "\nnot json\n");
  fs.writeFileSync(events, JSON.stringify({ ts: now, kind: "location_stop", outcome: "suppressed", by: "backoff" }) + "\n");
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "card-stats"), "--json", "--no-chat", "--days", "2"], {
    encoding: "utf8", env: { ...process.env, JORI_CARD_STATS_GATE_LOG: gate, JORI_CARD_STATS_EVENTS: events },
  });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.equal(s.kinds.location_stop.built, 2);
  assert.equal(s.kinds.location_stop.kept_back, 1);
  assert.equal(s.kinds.location_stop.gate_held, 1);
});
