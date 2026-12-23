// lib/usage-stale.mjs: read-only usage report (skills, tools-mcp tools, bin CLIs).
// Run: node --test tests/usage-stale.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activeDaysSince, stateFor, clisInCommand, report, DEFAULTS } from "../lib/usage-stale.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "usage-stale-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const DAY = 86400e3;
const W = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };

test("away days do not count toward staleness", () => {
  const now = Date.parse("2023-04-05T00:00:00Z");
  const then = Date.parse("2023-03-05T00:00:00Z");
  const d = activeDaysSince(then, now, [["2023-03-07", "2023-03-29"]]);
  assert.ok(Math.abs(d - 8) < 0.01, String(d)); // 31 days minus the 23 away days
});

test("states", () => {
  const now = Date.now();
  const cfg = { ...DEFAULTS, away: [] };
  assert.equal(stateFor({ lastUsed: now - 10 * DAY }, cfg, now), "active");
  assert.equal(stateFor({ lastUsed: now - 90 * DAY }, cfg, now), "stale");
  assert.equal(stateFor({ lastUsed: now - 200 * DAY }, cfg, now), "candidate");
  assert.equal(stateFor({ lastUsed: now - 200 * DAY, referenced: true }, cfg, now), "stale");
  assert.equal(stateFor({ lastUsed: -Infinity, pinned: true }, cfg, now), "active");
});

test("clisInCommand finds bin/<name> and bare names at command positions", () => {
  const known = new Set(["wiki", "travel", "watch"]);
  assert.deepEqual([...clisInCommand("~/Dev/jori/bin/wiki search x && travel list | head", known)].sort(), ["travel", "wiki"]);
  assert.deepEqual([...clisInCommand("echo watch the wiki", known)], [], "words in arguments are not commands");
  assert.deepEqual([...clisInCommand("FOO=1 watch add --file x", known)], ["watch"]);
});

test("report: transcripts, cron runs, references, pinned", async () => {
  const home = path.join(TMP, "home"), tools = path.join(TMP, "tools");
  const now = Date.now();
  for (const n of ["wiki", "oldtool", "refd", "yearly"]) W(path.join(tools, "bin", n), "#!/bin/sh\n# bin/" + n + " names itself\n");
  W(path.join(tools, "agent", "scripts", "trigger-x.sh"), "~/Dev/jori/bin/refd --go\n");
  W(path.join(tools, "agent", "tools-mcp", "index.mjs"), 'const TOOLS = [\n  {\n    name: "wiki_search",\n  },\n  {\n    name: "never_used",\n  },\n];\n');
  W(path.join(home, ".claude", "skills", "trip-plan", "SKILL.md"), "x");
  const line = (name, input, ts) => JSON.stringify({ timestamp: new Date(ts).toISOString(), message: { content: [{ type: "tool_use", name, input }] } });
  W(path.join(home, ".claude", "projects", "p", "s.jsonl"), [
    line("Bash", { command: "~/Dev/jori/bin/wiki read x" }, now - 2 * DAY),
    line("mcp__tools__wiki_search", { q: "x" }, now - 3 * DAY),
    line("Skill", { skill: "trip-plan" }, now - 4 * DAY),
  ].join("\n") + "\n");
  W(path.join(tools, "data", "cron-runs.jsonl"), JSON.stringify({ label: "wiki", start: new Date(now - DAY).toISOString() }) + "\n");
  W(path.join(tools, "agent", "local", "config", "usage-stale.json"), JSON.stringify({ pinned: ["yearly"], away: [] }));
  const r = await report({ toolsDir: tools, home, now });
  const get = (k, n) => r.rows.find((x) => x.kind === k && x.name === n);
  assert.equal(get("cli", "wiki").state, "active");
  assert.equal(get("cli", "wiki").uses, 2);
  assert.equal(get("cli", "refd").state, "stale", "referenced by a trigger, never a candidate");
  assert.equal(get("cli", "oldtool").state, "candidate", "only names itself");
  assert.equal(get("cli", "yearly").state, "active", "pinned");
  assert.equal(get("tool", "wiki_search").state, "active");
  assert.equal(get("tool", "never_used").state, "stale", "served tools are never candidates");
  assert.equal(get("skill", "trip-plan").state, "active");
});
