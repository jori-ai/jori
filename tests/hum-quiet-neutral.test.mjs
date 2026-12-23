// quiet_is_neutral: a ping with no reaction counts neither for nor against its
// lane (engagement weight, ideas scorecard, auto-pause).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { computeEngagementWeights } = await import("../lib/hum-engagement.mjs");
const { buildScorecard } = await import("../lib/hum-ideas-scorecard.mjs");
const { checkExpiredLaneDiagnosis } = await import("../lib/hum-lane-quiesce.mjs");

const NOW = Date.parse("2030-01-10T12:00:00Z");
const DAY_AGO = new Date(NOW - 86400_000).toISOString();

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), "hum-quiet-")); }

test("ignored pings down-weight a lane by default, not when quiet is neutral", () => {
  const file = path.join(tmpDir(), "feedback.jsonl");
  const row = JSON.stringify({ lane: "dining", sent_at: DAY_AGO, reaction: null });
  fs.writeFileSync(file, [row, row, row].join("\n") + "\n");
  assert.ok(computeEngagementWeights({ now: NOW, feedbackPath: file }).dining < 1);
  assert.equal(computeEngagementWeights({ now: NOW, feedbackPath: file, quietNeutral: true }).dining, 1);
  fs.appendFileSync(file, JSON.stringify({ lane: "dining", sent_at: DAY_AGO, reaction: "skip" }) + "\n");
  assert.ok(computeEngagementWeights({ now: NOW, feedbackPath: file, quietNeutral: true }).dining < 1);
});

test("scorecard: silence is neither a rejected pattern nor a lower score when neutral", () => {
  const ideas = new Map();
  const feedback = [];
  for (let i = 0; i < 6; i++) {
    ideas.set(`i${i}`, { id: `i${i}`, ping_id: `p${i}`, category: "art" });
    feedback.push({ ping_id: `p${i}`, sent_at: DAY_AGO, reaction: i === 0 ? "helpful" : null });
  }
  const before = buildScorecard(ideas, feedback, NOW);
  const after = buildScorecard(ideas, feedback, NOW, { quietNeutral: true });
  assert.equal(before.rejected_patterns.length, 1);
  assert.equal(after.rejected_patterns.length, 0);
  assert.equal(after.by_category.art.score, 0.3);
  assert.equal(after.by_category.art.silent, 5);
});

test("two unanswered diagnosis questions never pause a lane when quiet is neutral", () => {
  const dir = tmpDir();
  const paths = Object.fromEntries(
    ["pendingQuestion", "learnings", "feedback", "interests", "interventions", "quiesceState"]
      .map((k) => [k, path.join(dir, `${k}.json`)]));
  fs.writeFileSync(paths.interests, JSON.stringify({ topics: [{ name: "art", enabled: true }] }));
  for (const day of ["20300101", "20300102"]) {
    fs.writeFileSync(paths.pendingQuestion, JSON.stringify({
      id: `qual-art-${day}`, category: "lane_diagnosis", lane: "art", expires_at: DAY_AGO,
    }));
    checkExpiredLaneDiagnosis({ now: NOW, paths, quietNeutral: true });
  }
  assert.equal(JSON.parse(fs.readFileSync(paths.interests, "utf8")).topics[0].enabled, true);
});
