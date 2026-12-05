import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { takeSnapshot, buildSnapshot, prune, slotName } from "../lib/anticipation-snapshot.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse("2026-12-05T16:00:00Z");
const iso = (hoursAgo) => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function dataDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "antic-"));
  fs.writeFileSync(path.join(d, "hum-ideation-context.json"), JSON.stringify({ generated_at: iso(0), calendar_14d: [] }));
  fs.writeFileSync(path.join(d, "hum-ideation-tasks.txt"), "task one\n");
  fs.writeFileSync(path.join(d, "hum-ideas-digest.json"), JSON.stringify({ live: 3 }));
  fs.writeFileSync(path.join(d, "hum-ideas.jsonl"), jsonl([{ id: "i1", ts: iso(5) }, { id: "i2", ts: iso(1) }]));
  fs.writeFileSync(path.join(d, "hum-feedback.jsonl"), jsonl([{ ts: iso(24 * 40), r: "old" }, { ts: iso(3), r: "new" }]));
  fs.writeFileSync(path.join(d, "hum-runs.jsonl"), jsonl([{ ts: iso(72) }, { ts: iso(2), sent: true }]));
  fs.writeFileSync(path.join(d, "email-sent.jsonl"), jsonl([{ ts: iso(24 * 5), subject: "old" }, { ts: iso(4), to: "a@example.test", subject: "s", text: "x".repeat(3000) }]));
  return d;
}

test("slotName: local date and hour", () => {
  assert.equal(slotName(NOW, "America/New_York"), "2026-12-05-11");
  assert.equal(slotName(NOW, "UTC"), "2026-12-05-16");
});

test("buildSnapshot: every input the job reads, in its windows", () => {
  const s = buildSnapshot({ dataDir: dataDir(), nowMs: NOW });
  assert.equal(s.context.calendar_14d.length, 0);
  assert.equal(s.tasks_text, "task one\n");
  assert.deepEqual(s.reservoir.map((r) => r.id), ["i1", "i2"]);
  assert.deepEqual(s.feedback_30d.map((r) => r.r), ["new"]);
  assert.equal(s.runs_48h.length, 1);
  assert.equal(s.sent_mail_3d.length, 1);
  assert.equal(s.sent_mail_3d[0].text.length, 1500);
  assert.equal(s.scorecard, null); // missing file → null, not an error
});

test("takeSnapshot: writes 0600, honours the off switch, prunes past 120 days", () => {
  const d = dataDir();
  const dir = path.join(d, "anticipation", "snapshots");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "2026-07-01-06.json"), "{}");
  fs.writeFileSync(path.join(dir, "2026-11-01-06.json"), "{}");
  const r = takeSnapshot({ dataDir: d, nowMs: NOW, tz: "UTC", gate: { reason: "t" } });
  assert.equal(r.file, path.join(dir, "2026-12-05-16.json"));
  assert.equal(r.pruned, 1);
  assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(r.file, "utf8")).gate.reason, "t");
  assert.ok(fs.existsSync(path.join(dir, "2026-11-01-06.json")));
  fs.writeFileSync(path.join(d, ".anticipation-snapshots-off"), "");
  assert.equal(takeSnapshot({ dataDir: d, nowMs: NOW }).skipped, "off");
  assert.equal(prune("/nonexistent"), 0);
  const notADir = path.join(d, "tasks-as-dir");
  fs.writeFileSync(notADir, "x");
  assert.ok(takeSnapshot({ dataDir: notADir }).error);
});

test("the ideation prefetch takes a snapshot on a run slot and still prints its decision", () => {
  const d = dataDir();
  const r = spawnSync(process.execPath, [path.join(HERE, "..", "bin", "hum-ideation-prefetch")], {
    env: { ...process.env, JORI_DATA_DIR: d, HUM_IDEATION_NO_FETCH: "1" }, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"decision":"run"/);
  const snaps = fs.readdirSync(path.join(d, "anticipation", "snapshots"));
  assert.equal(snaps.length, 1);
});
