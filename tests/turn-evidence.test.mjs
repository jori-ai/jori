// What the sender's tools returned reaches the gate (lib/turn-evidence.mjs,
// system/speak-gate.md § What the sender read), the sender is told when its
// words were changed, and a ticket listing's status is not called availability.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evidenceFromRows, evidenceForSession, evidenceForReply } from "../lib/turn-evidence.mjs";
import { rewriteNotice } from "../lib/speak-gate-live.mjs";
import { rewriteCheckPrompt } from "../lib/speak-gate-agent.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(path.join(os.tmpdir(), "turn-ev-"));

const user = (text) => ({ type: "user", message: { content: text } });
const call = (id, name, input = {}) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id, content, extra = {}) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, ...extra }] } });
const PAGE = "Doors 8 PM. Tickets are sold out now. Check back soon.";

test("only this turn's results, with failures marked and private tools left out", () => {
  const ev = evidenceFromRows([
    user("earlier"), call("a", "Bash"), result("a", "old answer"),
    user("is it sold out?"),
    call("b", "WebFetch", { url: "https://example.com" }), result("b", "HTTP 401", { is_error: true }),
    call("c", "browser", {}), result("c", [{ type: "text", text: PAGE }, { type: "image", source: {} }]),
    call("d", "mcp__health__query"), result("d", "resting heart rate"),
    call("e", "ToolSearch"), result("e", "loaded"),
    call("f", "Bash", { command: "role-session reply" }), // still running: no result, so its draft is not evidence
  ]);
  assert.ok(ev.includes("Tickets are sold out now"));
  assert.ok(ev.includes("[WebFetch, FAILED]"));
  for (const no of ["old answer", "resting heart rate", "loaded", "role-session reply"]) assert.ok(!ev.includes(no), no);
});

test("a turn whose start is out of view gives nothing, and the size is capped", () => {
  assert.equal(evidenceFromRows([call("a", "Bash"), result("a", "x")]), "");
  const rows = [user("q")];
  for (let i = 0; i < 30; i++) rows.push(call(`c${i}`, "Bash"), result(`c${i}`, `R${i} ` + "x".repeat(9000)));
  const ev = evidenceFromRows(rows);
  assert.ok(ev.length < 15000);
  assert.ok(ev.includes("R29 ") && !ev.includes("R0 "), "the newest results are kept");
});

test("a reply is matched to the session that is sending it, and to no other", async () => {
  process.env.JORI_CLAUDE_PROJECTS_DIR = dir;
  const p = path.join(dir, "-work-chat");
  mkdirSync(p, { recursive: true });
  writeFileSync(path.join(p, "s1.jsonl"), [user("q"), call("c", "browser"), result("c", PAGE), call("r", "mcp__phone-channel__reply", { message: "It is sold out." })].map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.ok((await evidenceForReply({ cwd: "/work/chat", message: "It is sold out.", tries: 1 })).includes("sold out now"));
  assert.equal(await evidenceForReply({ cwd: "/work/chat", message: "Something else.", tries: 1 }), "");
  assert.ok(evidenceForSession("s1").includes("sold out now"));
  assert.equal(evidenceForSession("../s1"), "");
  assert.equal(evidenceForSession("missing"), "");
});

function judgePrompt(supporting_data) {
  const bin = path.join(dir, "claude"), seen = path.join(dir, "prompt.txt");
  writeFileSync(bin, `#!/bin/sh\ncat > ${JSON.stringify(seen)}\necho '{"verdict":"send","checks":{},"sources":[],"reason":"fine"}'\n`);
  chmodSync(bin, 0o755);
  spawnSync(process.execPath, [path.join(ROOT, "bin", "speak-gate.mjs")], {
    input: JSON.stringify({ message: "It is sold out.", kind: "reply", reply_to_text: "sold out?", as_of: "2026-11-01T12:00:00Z", supporting_data }),
    encoding: "utf8", timeout: 120000, env: { ...process.env, SPEAK_GATE_NO_LOG: "1", SPEAK_GATE_CLAUDE_BIN: bin },
  });
  return readFileSync(seen, "utf8");
}

test("the judge is shown the page and told it is a source; without it, neither", () => {
  const withIt = judgePrompt({ turn_evidence: PAGE });
  assert.ok(withIt.includes(PAGE) && withIt.includes("WHAT THE SENDER READ IS A SOURCE"));
  assert.ok(!judgePrompt(undefined).includes("WHAT THE SENDER"));
});

test("the rewrite check treats denying what the sender read as contradicted", () => {
  assert.ok(rewriteCheckPrompt({ original: "a", rewrite: "b", findings: {}, records: "" }).includes("was not confirmed, checked or opened"));
});

test("the sender is told its words were changed, and what went out", () => {
  const n = rewriteNotice("could not\nverify it", "The sent text.");
  assert.ok(n.startsWith("rewritten by speak-gate: could not verify it\n"));
  assert.ok(n.includes("The sent text."));
  for (const f of ["bin/role-session", "agent/phone-channel/index.mjs"]) assert.ok(readFileSync(path.join(ROOT, f), "utf8").includes("rewriteNotice("), f);
});

test("tickets prints the listing status as not availability", () => {
  assert.ok(readFileSync(path.join(ROOT, "bin/tickets"), "utf8").includes("listing status, not availability: ${e.status}"));
});
