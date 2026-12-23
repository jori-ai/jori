// lib/chat-turn-review.mjs + ClaudeSession.forkInvocation: the after-turn review
// fork of the chat session (shadow: proposals only).
// Run: node --test tests/chat-turn-review.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { ChatTurnReview, forkMcpConfigs, forkSettings, parseFacts, cacheHit, userText, listCostUsd, ownSpendEnvelope } from "../lib/chat-turn-review.mjs";
const { rowFromResult } = createRequire(import.meta.url)("../lib/fork-cost-ledger.cjs");
import { ClaudeSession } from "../agent/supervisor/claude-session.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "chat-turn-review-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const W = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); return f; };

test("forkInvocation keeps the prefix-shaping flags and drops the streaming ones", () => {
  const s = new ClaudeSession({
    sessionId: "11111111-2222-3333-4444-555555555555", model: "claude-sonnet-5-5", effort: "low",
    mcpConfig: "/x/chat-mcp-config.json", settings: '{"a":1}', appendSystemPromptFile: "/x/rules.md",
    allowedTools: "Bash mcp__tools__*", disallowedTools: "mcp__x__*", includePartialMessages: true,
    remoteControlPrefix: "chat-agent", addDirs: ["/repo"], cwd: "/repo/agent/chat-agent", claudeBin: "claude",
  });
  const inv = s.forkInvocation({ mcpConfigs: ["/f/0.json"], settings: '{"b":2}', dropEnv: ["JORI_DISPATCH_URL"], env: { JORI_PHONE_FORK: "1" } });
  const a = inv.args;
  const after = (flag) => a[a.indexOf(flag) + 1];
  assert.equal(a[0], "-p");
  assert.ok(a.includes("--fork-session"));
  assert.equal(after("--resume"), "11111111-2222-3333-4444-555555555555");
  assert.equal(after("--output-format"), "json");
  assert.equal(after("--max-turns"), "1");
  assert.equal(after("--model"), "claude-sonnet-5-5");
  assert.equal(after("--effort"), "low");
  assert.equal(after("--append-system-prompt-file"), "/x/rules.md");
  assert.equal(after("--mcp-config"), "/f/0.json");
  assert.ok(!a.includes("/x/chat-mcp-config.json"));
  assert.equal(after("--settings"), '{"b":2}');
  assert.equal(a.filter((x) => x === "--settings").length, 1);
  for (const gone of ["--input-format", "--verbose", "--include-partial-messages", "--replay-user-messages", "--remote-control-session-name-prefix", "chat-agent"]) assert.ok(!a.includes(gone), gone);
  assert.ok(a.includes("--disallowedTools") && a.includes("mcp__x__*"));
  assert.equal(inv.env.JORI_PHONE_FORK, "1");
  assert.equal(inv.env.JORI_DISPATCH_URL, undefined);
});

test("fork MCP config puts phone-channel in fork mode, keeps everything else", () => {
  const live = W(path.join(TMP, "cfg", "chat-mcp-config.json"), JSON.stringify({ mcpServers: { "phone-channel": { command: "node", env: { JORI_PHONE_PRIMARY: "1" } }, tools: { command: "node", env: { JORI_AGENT_ID: "chat" } } } }));
  const other = W(path.join(TMP, "cfg", "other.json"), JSON.stringify({ mcpServers: { x: { command: "y" } } }));
  const [a, b] = forkMcpConfigs([live, other], path.join(TMP, "fork-mcp"));
  const c = JSON.parse(fs.readFileSync(a, "utf8"));
  assert.deepEqual(Object.keys(c.mcpServers), ["phone-channel", "tools"], "same servers, same order");
  assert.equal(c.mcpServers["phone-channel"].env.JORI_PHONE_FORK, "1");
  assert.equal(c.mcpServers["phone-channel"].env.JORI_PHONE_PRIMARY, "0");
  assert.deepEqual(c.mcpServers.tools, { command: "node", env: { JORI_AGENT_ID: "chat" } });
  assert.equal(b, other, "a config without phone-channel is used as is");
});

test("fork settings add a deny-all hook and keep the live keys", () => {
  const s = JSON.parse(forkSettings('{"skillOverrides":{"a":"user-invocable-only"},"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[]}]}}', "/bin/deny"));
  assert.deepEqual(s.skillOverrides, { a: "user-invocable-only" });
  assert.equal(s.hooks.PreToolUse.length, 2);
  assert.equal(s.hooks.PreToolUse[1].matcher, "*");
  assert.equal(s.hooks.PreToolUse[1].hooks[0].command, "/bin/deny");
});

test("helpers", () => {
  assert.equal(userText("<recall>\nwiki stuff\n</recall>\n\nI always want aisle seats"), "I always want aisle seats");
  assert.deepEqual(parseFacts('Sure:\n{"facts":[{"quote":"q","fact":"f"}]}'), [{ quote: "q", fact: "f" }]);
  assert.equal(parseFacts("nothing"), null);
  assert.equal(cacheHit({ cache_read_input_tokens: 90, cache_creation_input_tokens: 5, input_tokens: 5 }), 0.9);
});

function fakeRoot({ everyN = 3 } = {}) {
  const root = fs.mkdtempSync(path.join(TMP, "root-"));
  W(path.join(root, "agent", "local", "config", "chat-turn-review.json"), JSON.stringify({ every_n: everyN }));
  W(path.join(root, "bin", "allowance-brake"), "#!/bin/sh\nexit 0\n"); fs.chmodSync(path.join(root, "bin", "allowance-brake"), 0o755);
  W(path.join(root, "bin", "fork-cost-record"), "#!/bin/sh\nexit 0\n"); fs.chmodSync(path.join(root, "bin", "fork-cost-record"), 0o755);
  return root;
}
function fakeSession(stdoutJson) {
  const script = W(path.join(TMP, `fork-${Math.random()}.mjs`), `process.stdin.resume();process.stdin.on("end",()=>{process.stdout.write(${JSON.stringify(JSON.stringify(stdoutJson))})});`);
  return {
    sessionId: "s1",
    opts: { mcpConfig: null, settings: "{}" },
    forkInvocation: (o) => ({ bin: process.execPath, args: [script], env: { ...process.env, ...o.env }, cwd: TMP, seen: o }),
  };
}
const turn = (content) => ({ message: { source: "jori", content } });
const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

test("every N user turns: runs the fork, keeps only verbatim-quoted facts", async () => {
  const root = fakeRoot({ everyN: 3 });
  const env = { result: JSON.stringify({ facts: [
    { quote: "from now on book aisle seats", fact: "Prefers aisle seats", kind: "preference", standing: true },
    { quote: "he loves opera", fact: "Loves opera (made up)", kind: "preference" },
  ] }), usage: { cache_read_input_tokens: 95, cache_creation_input_tokens: 3, input_tokens: 2 }, total_cost_usd: 15, session_id: "abc" };
  const r = new ChatTurnReview({ getSession: () => fakeSession(env), root });
  r.onTurnComplete(turn("what's the weather"));
  r.onTurnComplete({ message: { source: "cron", content: "x" } }); // not the user's
  r.onTurnComplete(turn("<recall>he loves opera</recall> From now on book aisle seats please"));
  assert.equal(fs.existsSync(path.join(root, "data", "chat-turn-review", "runs.jsonl")), false, "not yet");
  r.onTurnComplete(turn("thanks"));
  await until(() => fs.existsSync(path.join(root, "data", "chat-turn-review", "runs.jsonl")) && !r.running);
  const props = fs.readFileSync(path.join(root, "data", "chat-turn-review", "proposals.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(props.length, 1);
  assert.equal(props[0].fact, "Prefers aisle seats");
  const run = JSON.parse(fs.readFileSync(path.join(root, "data", "chat-turn-review", "runs.jsonl"), "utf8").trim());
  assert.equal(run.outcome, "ok");
  assert.equal(run.kept, 1);
  assert.equal(run.dropped, 1, "the quote from the recall block is not the user's words");
  assert.equal(run.cost_usd, 0, "no list price for this session's model: recorded at zero, not at the inherited 15");
  assert.equal(run.inherited_cost_usd, 15);
  const sent = JSON.parse(fs.readFileSync(path.join(root, "data", "chat-turn-review", "last-ledger-input.json"), "utf8"));
  assert.equal(sent.total_cost_usd, 0);
  assert.equal(sent.inherited_total_cost_usd, 15);
});

test("the ledger gets the fork's own request, not the inherited session cost", () => {
  // The 2023-12-25 13:05Z run: a 226-token answer whose envelope also carried the forked session's whole history.
  const env = {
    session_id: "f", num_turns: 1, duration_ms: 1786, total_cost_usd: 15.3539711,
    usage: { input_tokens: 2, output_tokens: 226, cache_read_input_tokens: 150735, cache_creation_input_tokens: 1705,
      cache_creation: { ephemeral_1h_input_tokens: 1705, ephemeral_5m_input_tokens: 0 } },
    modelUsage: { "claude-sonnet-5-5": { inputTokens: 29891, outputTokens: 77497, cacheReadInputTokens: 17244826, cacheCreationInputTokens: 3198249, costUSD: 15.3539711 } },
  };
  assert.ok(Math.abs(listCostUsd("claude-sonnet-5-5", env.usage) - 0.0241575) < 1e-6, "2 in, 226 out, 1,705 one-hour writes, 150,735 reads");
  const own = ownSpendEnvelope(env, "claude-sonnet-5-5");
  assert.ok(own.total_cost_usd < 0.03);
  assert.equal(own.inherited_total_cost_usd, 15.3539711);
  assert.deepEqual(Object.keys(own.modelUsage), ["claude-sonnet-5-5"]);
  const row = rowFromResult({ job: "chat-turn-review", result: own });
  assert.equal(row.cache_read_tokens, 150735);
  assert.equal(row.cache_creation_tokens, 1705);
  assert.equal(row.output_tokens, 226);
  assert.deepEqual(row.models, ["claude-sonnet-5-5"]);
  assert.ok(row.total_cost_usd < 0.03);
  // a model with no list price is recorded at zero, never at the session's cost; the model is still named
  const unknown = ownSpendEnvelope(env, "claude-unlisted-9");
  assert.equal(unknown.total_cost_usd, 0);
  assert.deepEqual(Object.keys(unknown.modelUsage), ["claude-unlisted-9"]);
  // no model at all: the row's tokens come from usage, the model list stays empty
  const bare = ownSpendEnvelope({ ...env, modelUsage: undefined }, null);
  assert.equal(bare.modelUsage, undefined);
  assert.equal(bare.total_cost_usd, 0);
  // an envelope with no usage is passed through untouched
  const noUsage = { session_id: "x", total_cost_usd: 1 };
  assert.equal(ownSpendEnvelope(noUsage, "claude-sonnet-5-5"), noUsage);
});

test("turns itself off after three cold-cache runs", async () => {
  const root = fakeRoot({ everyN: 3 });
  const env = { result: '{"facts":[]}', usage: { cache_read_input_tokens: 10, cache_creation_input_tokens: 90, input_tokens: 0 }, session_id: "abc" };
  const r = new ChatTurnReview({ getSession: () => fakeSession(env), root });
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < 3; i++) r.onTurnComplete(turn(`message ${k} ${i}`));
    await until(() => !r.running);
    await new Promise((res) => setTimeout(res, 50));
  }
  await until(() => fs.existsSync(path.join(root, "data", ".chat-turn-review-off")));
  assert.ok(fs.readFileSync(path.join(root, "data", ".chat-turn-review-off"), "utf8").includes("cache"));
});

test("no config file = off", () => {
  const root = fs.mkdtempSync(path.join(TMP, "off-"));
  let called = false;
  const r = new ChatTurnReview({ getSession: () => { called = true; return null; }, root });
  for (let i = 0; i < 20; i++) r.onTurnComplete(turn("hi there friend"));
  assert.equal(called, false);
});
