// Claude Code 2.1.299 added
// "idle compaction" (a long conversation is compacted after ~54 idle minutes);
// 2.1.302 made it switchable with `"idleCompaction": false`. Jori's
// long-running supervisor sessions (chat + every ops tier) turn it off through
// the per-session --settings JSON, so the operator's own Claude Code sessions keep the
// default. This guards both spawn paths.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeSession, deniedMcpSettings, autoMemoryEnv } from "../agent/supervisor/claude-session.mjs";

import { REPO_ROOT as ROOT } from "../lib/root.cjs";

function settingsLine(file) {
  const src = fs.readFileSync(path.join(ROOT, file), "utf8");
  const start = src.indexOf("async startSession(");
  assert.ok(start >= 0, `startSession() not found in ${file}`);
  const body = src.slice(start, src.indexOf("new ClaudeSession(sessionOpts)", start));
  const line = body.split("\n").find((l) => l.trim().startsWith("settings:"));
  assert.ok(line, `${file} startSession() passes no settings option`);
  return line;
}

for (const file of ["agent/supervisor/index.mjs", "agent/supervisor/chat-supervisor.mjs"]) {
  test(`${path.basename(file)} turns idle compaction off for its supervisor session`, () => {
    assert.match(settingsLine(file), /idleCompaction: false/);
  });
}

test("the idleCompaction setting reaches the claude argv as --settings JSON", () => {
  const settings = JSON.stringify({ sandbox: { enabled: false }, idleCompaction: false });
  const sess = new ClaudeSession({ sessionId: "00000000-0000-4000-8000-000000000000", model: "m", cwd: ROOT, settings });
  const args = sess._buildArgs({ resume: true });
  const v = JSON.parse(args[args.indexOf("--settings") + 1]);
  assert.equal(v.idleCompaction, false);
  assert.equal(v.sandbox.enabled, false);
});

test("deniedMcpSettings names each server for --settings, and is empty without a list", () => {
  assert.deepEqual(deniedMcpSettings(["claude.ai Bitly", "jori-tools"]), {
    deniedMcpServers: [{ serverName: "claude.ai Bitly" }, { serverName: "jori-tools" }],
  });
  assert.deepEqual(deniedMcpSettings(undefined), {});
  assert.deepEqual(deniedMcpSettings([]), {});
  assert.deepEqual(deniedMcpSettings(["", 5, null]), {});
  const settings = JSON.stringify({ idleCompaction: false, ...deniedMcpSettings(["claude.ai Bitly"]) });
  const sess = new ClaudeSession({ sessionId: "00000000-0000-4000-8000-000000000000", model: "m", cwd: ROOT, settings });
  const args = sess._buildArgs({ resume: true });
  assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]).deniedMcpServers, [{ serverName: "claude.ai Bitly" }]);
});

test("autoMemoryEnv switches the memory index off only for an agent configured autoMemory:false", () => {
  assert.deepEqual(autoMemoryEnv({ autoMemory: false }), { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  assert.deepEqual(autoMemoryEnv({}), {});
  assert.deepEqual(autoMemoryEnv({ autoMemory: true }), {});
  assert.deepEqual(autoMemoryEnv(undefined), {});
});

test("both supervisors pass the denied-server list; only chat switches the memory index by config", () => {
  for (const file of ["agent/supervisor/index.mjs", "agent/supervisor/chat-supervisor.mjs"]) {
    assert.match(settingsLine(file), /deniedMcpSettings\(cfg\.deniedMcpServers\)/);
    assert.match(fs.readFileSync(path.join(ROOT, file), "utf8"), /a\.deniedMcpServers = denied/);
  }
  assert.match(fs.readFileSync(path.join(ROOT, "agent/supervisor/chat-supervisor.mjs"), "utf8"), /autoMemoryEnv\(cfg\)/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "agent/supervisor/index.mjs"), "utf8"), /autoMemoryEnv/);
});
