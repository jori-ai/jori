// gmail-draft-guard.test — lib/gmail-draft-guard.mjs: the PreToolUse guard that
// keeps every Gmail draft on gmail-action's checked path. It refuses the Gmail
// connector's create_draft / update_draft and `gog gmail drafts create|update`
// (any alias, any account flag), and lets everything else through: reading,
// listing and deleting drafts, sends, gmail-action itself, other tools. Every
// doubt passes. Run: node --test tests/gmail-draft-guard.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runHook, gogDraftWrite, connectorDraftWrite } from "../lib/gmail-draft-guard.mjs";
import { gitGuardHooks } from "../lib/rollback-guard-settings.mjs";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "gmail-draft-guard-"));
const opts = { root: ROOT, log: () => {} };
const call = (tool_name, tool_input = {}) => runHook(JSON.stringify({ tool_name, tool_input }), opts);

test("the connector's draft writes are refused, pointing to gmail-action", () => {
  for (const t of ["mcp__claude_ai_Gmail__create_draft", "mcp__claude_ai_Gmail__update_draft", "mcp__gmail__update_draft"]) {
    const r = call(t, { to: ["x@y.example"] });
    assert.equal(r.code, 2, t);
    assert.match(r.stderr, /gmail-action update-draft/);
    assert.match(r.stderr, /Contact Lookups/);
  }
});

test("the connector's reads, deletes and every other tool pass", () => {
  for (const t of ["mcp__claude_ai_Gmail__list_drafts", "mcp__claude_ai_Gmail__get_draft", "mcp__claude_ai_Gmail__delete_draft",
    "mcp__claude_ai_Gmail__search_threads", "mcp__tools__gmail_draft_reply", "mcp__claude_ai_Google_Docs__create_draft", "Read"]) {
    assert.equal(call(t).code, 0, t);
  }
  assert.equal(connectorDraftWrite("mcp__claude_ai_Google_Docs__create_draft"), "");
});

test("gog draft writes are refused in any spelling; reads, sends and gmail-action pass", () => {
  const refused = [
    "gog gmail drafts create --to a@b.example --subject s --body b",
    "gog -a someone@x.example gmail drafts update r123 --to a@b.example",
    "/opt/homebrew/bin/gog gmail draft add --to a@b.example",
    "cd /tmp && GOG_X=1 gog --account=me@x.example gmail drafts edit r1",
    "echo hi; gog gmail drafts set r1 --subject x",
  ];
  for (const c of refused) {
    assert.ok(gogDraftWrite(c), c);
    assert.equal(call("Bash", { command: c }).code, 2, c);
  }
  const allowed = [
    "gog gmail drafts list -j",
    "gog gmail drafts get r1",
    "gog gmail drafts delete r1",
    "gog gmail search 'in:drafts'",
    "gog contacts create --given Ann",
    "bin/gmail-action update-draft r1 --to a@b.example",
    "echo 'gog gmail drafts create' > notes.txt",
    "git log --grep 'gog gmail drafts update'",
  ];
  for (const c of allowed) assert.equal(call("Bash", { command: c }).code, 0, c);
});

test("every doubt passes: bad JSON, empty input; the kill switch turns it off", () => {
  assert.equal(runHook("not json", opts).code, 0);
  assert.equal(runHook("", opts).code, 0);
  fs.mkdirSync(path.join(ROOT, "data"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "data/.gmail-draft-guard-off"), "");
  assert.equal(call("mcp__claude_ai_Gmail__update_draft").code, 0);
  fs.rmSync(path.join(ROOT, "data/.gmail-draft-guard-off"));
});

test("the session settings carry the draft guard after the other three, matching Bash and the connector's writes", () => {
  const h = gitGuardHooks({ node: "/n", root: "/r" }).PreToolUse;
  assert.match(h[0].hooks[0].command, /rollback-guard/);
  assert.match(h[1].hooks[0].command, /secrets-guard/);
  assert.match(h[2].hooks[0].command, /help-guard/);
  const g = h.filter((x) => x.hooks.some((k) => /gmail-draft-guard/.test(k.command)));
  assert.equal(g.length, 1);
  assert.equal(h.indexOf(g[0]), 3);
  const rx = new RegExp(`^(?:${g[0].matcher})$`);
  for (const t of ["Bash", "mcp__claude_ai_Gmail__create_draft", "mcp__claude_ai_Gmail__update_draft"]) assert.ok(rx.test(t), t);
  for (const t of ["Read", "mcp__claude_ai_Gmail__list_drafts", "mcp__claude_ai_Gmail__delete_draft"]) assert.ok(!rx.test(t), t);
  assert.equal(g[0].hooks[0].command, `'/n' '${path.join("/r", "bin/gmail-draft-guard")}'`);
});

test("cleanup", () => { fs.rmSync(ROOT, { recursive: true, force: true }); });
