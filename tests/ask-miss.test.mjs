import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as M from "../lib/ask-miss.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "ask-miss-replay");
const row = (id, role, at, content, extra = {}) => ({ id, role, created_at: at, content, channel: "chat", conversation_id: "c", sender: "jori", ...extra });

test("hasQuestionMark ignores links and code", () => {
  assert.equal(M.hasQuestionMark("See https://x.test/a?b=1 and `x?`"), false);
  assert.equal(M.hasQuestionMark("Did the bank confirm?"), true);
});

test("pick: replies marked, askers round-robin, capped", () => {
  const rows = [
    row("u1", "user", "2026-12-04T10:00:00Z", "status?"),
    row("a1", "assistant", "2026-12-04T10:01:00Z", "Did you upload the form?"),
    row("a2", "assistant", "2026-12-04T12:00:00Z", "Want me to book it?", { conversation_id: "q", channel: "questions" }),
    row("a3", "assistant", "2026-12-04T13:00:00Z", "Shall I file it?", { conversation_id: "q", channel: "questions" }),
    row("a4", "assistant", "2026-12-04T14:00:00Z", "Rent review: is the tenant renewing?", { conversation_id: "role:cfo", sender: "cfo" }),
    row("a5", "assistant", "2026-12-04T15:00:00Z", "No question here.", { conversation_id: "q", channel: "questions" }),
  ];
  const p = M.pick(rows, { n: 3 });
  assert.deepEqual(p.map((c) => c.asker).sort(), ["channel:questions", "chat-reply", "role:cfo"]);
  const reply = p.find((c) => c.asker === "chat-reply");
  assert.equal(reply.replyText, "status?");
  const inp = M.gateInput(reply);
  assert.equal(inp.kind, "proactive");
  assert.equal(inp.as_of, "2026-12-04T10:00:59.000Z");
});

test("stats: miss rate per asker, errors out of the denominator", () => {
  const s = M.stats([{ asker: "chat-reply", verdict: "resolve" }, { asker: "chat-reply", verdict: "send" }, { asker: "chat-reply", verdict: "error" }, { asker: "role:cfo", verdict: "send" }]);
  assert.equal(s.replayed, 3);
  assert.equal(s.misses, 1);
  assert.equal(s.by_asker["chat-reply"].miss_rate, 50);
  assert.equal(s.by_asker["chat-reply"].errors, 1);
});

test("run end to end with a stand-in gate: rows written, a miss becomes an eval case, a second run skips replayed ones", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-"));
  const data = path.join(dir, "data");
  fs.mkdirSync(data);
  const msgs = path.join(dir, "msgs.json");
  fs.writeFileSync(msgs, JSON.stringify([row("a1", "assistant", "2026-12-04T10:01:00Z", "Did you upload the bank form?")]));
  const gateBin = path.join(dir, "gate.mjs");
  fs.writeFileSync(gateBin, `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);console.log(JSON.stringify({verdict:i.as_of?"resolve":"send",research_plan:"sent mail Dec 1 says uploaded",sources:["sent mail"],ms:5}))});`);
  const env = { ...process.env, ASK_MISS_DATA_DIR: data, ASK_MISS_MESSAGES_FIXTURE: msgs, ASK_MISS_GATE_BIN: gateBin, ASK_MISS_NO_BRAKE: "1",
    ASK_MISS_NOW_MS: String(Date.parse("2026-12-05T03:00:00Z")), EVAL_CASES_ROOT: dir };
  let r = spawnSync(process.execPath, [BIN, "run"], { env, encoding: "utf8" });
  assert.deepEqual(JSON.parse(r.stdout), { candidates: 1, replayed: 1, misses: 1 });
  const cases = fs.readFileSync(path.join(dir, "data", "evals", "cases", "asked-question.jsonl"), "utf8");
  assert.match(cases, /ask-miss-replay/);
  r = spawnSync(process.execPath, [BIN, "run"], { env, encoding: "utf8" });
  assert.equal(JSON.parse(r.stdout).candidates, 0);
  r = spawnSync(process.execPath, [BIN, "stats", "--json"], { env, encoding: "utf8" });
  assert.equal(JSON.parse(r.stdout).miss_rate, 100);
});
