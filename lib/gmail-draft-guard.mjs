// gmail-draft-guard — Claude Code PreToolUse check for Jori's own sessions:
// a Gmail draft is written only through gmail-action (`draft`, `draft-reply`,
// `update-draft`), never by a route that skips its checks.
//
// gmail-action runs every draft, new or updated, through lib/gmail-draft.cjs
// vetDraft: the draft is the user's (From), it keeps the installation's writing
// rules, and every third-party address has an allowed source (Google Contacts,
// the user's own correspondence, or the user's own words; agent/CLAUDE.md
// § Contact Lookups). Two other routes write drafts with none of that: the
// Gmail connector's create_draft / update_draft tools, and `gog gmail drafts
// create|update`. This refuses those two at the caller boundary and points to
// gmail-action, so whichever way a draft is created or changed, the same checks
// run. Reading, listing and deleting drafts, and every send path, are untouched.
//
// Deterministic over the call's structure, no model: the tool name, or for Bash
// the simple commands (lib/rollback-guard.mjs splitCommands, through wrappers
// and into `bash -c` / `eval`) whose program is gog and whose subcommand words
// are `gmail|mail|email`, `drafts|draft` and a write verb (or alias). Every
// doubt passes: unparseable input, any error in this module. The ChatGPT
// stand-in runs it on its own shell commands too (lib/chatgpt-turn.mjs).
//
// Kill switch: the file data/.gmail-draft-guard-off under the install root.
// Refusals are logged to agent/logs/gmail-draft-guard.log. Wired in next to the
// other guards by lib/rollback-guard-settings.mjs.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { splitCommands } from "./rollback-guard.mjs";

const require = createRequire(import.meta.url);
const { installRoot } = require("./root.cjs");

/** The Gmail connector's draft-writing tools (any claude.ai Gmail server name). */
const CONNECTOR_WRITES = new Set(["create_draft", "update_draft"]);

/** gog's Gmail command and its aliases (`gog --help`), its drafts command, and the draft-writing verbs. */
const GOG_GMAIL = new Set(["gmail", "mail", "email"]);
const GOG_DRAFTS = new Set(["drafts", "draft"]);
const GOG_WRITE_VERBS = new Set(["create", "add", "new", "update", "edit", "set"]);

/** gog global flags that take a separate value (`-a <account>`). */
const GOG_VALUE_FLAGS = new Set(["-a", "--account", "--client", "--access-token", "--color", "--select", "--enable-commands"]);

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/; // lang-regex-ok: shell VAR=value assignment syntax
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const SHELL_C = /^-[a-z]*c[a-z]*$/; // lang-regex-ok: shell option flags like -c / -lc

/**
 * Drop the words in front of the real program: VAR=value assignments and the
 * wrappers that run a command (command, exec, nohup, time, builtin, caffeinate;
 * env with its flags and assignments; nice -n N; timeout / gtimeout with their
 * flags and duration; xargs with its flags).
 */
function unwrap(words) {
  const w = words.slice();
  for (let guard = 0; guard < 20 && w.length; guard++) {
    const p = path.basename(w[0]);
    if (ASSIGN.test(w[0])) { w.shift(); continue; }
    if (["command", "exec", "nohup", "time", "builtin", "caffeinate"].includes(p)) { w.shift(); while (w[0] && w[0].startsWith("-")) w.shift(); continue; }
    if (p === "env") {
      w.shift();
      while (w.length && (w[0].startsWith("-") || ASSIGN.test(w[0]))) { const f = w.shift(); if (f === "-u" || f === "-C" || f === "-S") w.shift(); }
      continue;
    }
    if (p === "nice") { w.shift(); if (w[0] === "-n") w.splice(0, 2); else while (w[0] && w[0].startsWith("-")) w.shift(); continue; }
    if (p === "timeout" || p === "gtimeout") {
      w.shift();
      while (w.length && w[0].startsWith("-")) { const f = w.shift(); if (f === "-s" || f === "-k" || f === "--signal" || f === "--kill-after") w.shift(); }
      w.shift(); // the duration
      continue;
    }
    if (p === "xargs") { w.shift(); while (w[0] && w[0].startsWith("-")) w.shift(); continue; }
    break;
  }
  return w;
}

/** The connector tool a call names, or "". mcp__<server>__<tool> with a Gmail server. */
export function connectorDraftWrite(toolName) {
  const parts = String(toolName || "").split("__");
  if (parts.length < 3 || parts[0] !== "mcp") return "";
  const server = parts.slice(1, -1).join("__").toLowerCase();
  const tool = parts[parts.length - 1];
  return server.includes("gmail") && CONNECTOR_WRITES.has(tool) ? tool : "";
}

/**
 * The first `gog … gmail|mail|email drafts|draft <write verb>` in a Bash
 * command, or "". Looks through wrappers (unwrap) and into `bash -c '…'`,
 * `sh -c`, `zsh -c` and `eval` (a few levels deep).
 */
export function gogDraftWrite(command, depth = 0) {
  if (depth > 3) return "";
  for (const raw of splitCommands(String(command || ""))) {
    const words = unwrap(raw);
    if (!words.length) continue;
    const p = path.basename(words[0]);
    if (SHELLS.has(p)) {
      const ci = words.findIndex((x, i) => i > 0 && SHELL_C.test(x));
      if (ci > 0 && words[ci + 1] != null) { const hit = gogDraftWrite(words[ci + 1], depth + 1); if (hit) return hit; }
      continue;
    }
    if (p === "eval") { const hit = gogDraftWrite(words.slice(1).join(" "), depth + 1); if (hit) return hit; continue; }
    if (p !== "gog") continue;
    const rest = [];
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (w.startsWith("-")) { if (GOG_VALUE_FLAGS.has(w)) i++; continue; }
      rest.push(w);
    }
    if (GOG_GMAIL.has(rest[0]) && GOG_DRAFTS.has(rest[1]) && GOG_WRITE_VERBS.has(rest[2])) {
      return `gog ${rest[0]} ${rest[1]} ${rest[2]}`;
    }
  }
  return "";
}

/** What this call would write a draft with, unchecked, or "". */
export function uncheckedDraftWrite(input) {
  const name = input && input.tool_name;
  const viaConnector = connectorDraftWrite(name);
  if (viaConnector) return `the Gmail connector's ${viaConnector}`;
  if (name === "Bash") return gogDraftWrite(input.tool_input && input.tool_input.command);
  return "";
}

export function refusalMessage(route) {
  return `gmail-draft-guard: blocked — ${route} writes a Gmail draft without the checks every draft must pass. `
    + "Write drafts with gmail-action, which checks that the draft is the user's, keeps the writing rules, and that every "
    + "third-party address comes from Google Contacts, the user's own correspondence or the user's own words: "
    + "`gmail-action draft <to> <subject> <body> [--cc …]`, `gmail-action draft-reply <messageId> <body> [--to …] [--cc …] [--reply-all]`, "
    + "`gmail-action update-draft <draftId> [--to …] [--cc …] [--subject …] [--body …]` (the gmail_draft_reply / gmail_draft_update tools run the same). "
    + "Check an address first with `gmail-action recipient-source <address>`. See agent/CLAUDE.md § Contact Lookups.";
}

function logLine(s, root = installRoot()) {
  try {
    const f = path.join(root, "agent/logs/gmail-draft-guard.log");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, `${new Date().toISOString()} ${s}\n`);
  } catch {}
}

// Returns { code, stderr? }. Never throws: any error allows the call.
export function runHook(inputText, { root = installRoot(), log = (s) => logLine(s, root) } = {}) {
  try {
    if (fs.existsSync(path.join(root, "data/.gmail-draft-guard-off"))) return { code: 0 };
    let input;
    try { input = JSON.parse(inputText || "{}"); } catch { return { code: 0 }; }
    const route = uncheckedDraftWrite(input);
    if (!route) return { code: 0 };
    try { log(`REFUSED ${input.tool_name} :: ${route}`); } catch {}
    return { code: 2, stderr: refusalMessage(route) };
  } catch { return { code: 0 }; }
}
