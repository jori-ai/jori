// turn-evidence — what the sender's own tools returned this turn, read by code
// from the Claude Code session record, for the speak gate (system/speak-gate.md
// § What the sender read). The gate judges a reply without seeing the page or
// the command output the reply rests on; handed to it, a claim the sender just
// read is not softened for want of proof.
//
// Read by code, never typed by the sender: an agent cannot vouch for itself.
// Everything here fails to nothing (no evidence is how the gate always ran).
"use strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TAIL_BYTES = 4 * 1024 * 1024; // the end of a long session record
const PER_RESULT = 4000;
const TOTAL = 14000;
// Health data stays with the session that read it (agent/CLAUDE.md § Health).
const PRIVATE_TOOLS = ["mcp__health__"];
// Plumbing that returns no facts.
const SKIP_TOOLS = ["ToolSearch", "TodoWrite"];

const projectsDir = () => process.env.JORI_CLAUDE_PROJECTS_DIR || path.join(os.homedir(), ".claude", "projects");

/** The transcript file of one session id, or null. */
export function transcriptFor(sessionId) {
  if (!sessionId || path.basename(sessionId) !== sessionId) return null;
  try {
    for (const d of fs.readdirSync(projectsDir())) {
      const f = path.join(projectsDir(), d, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return null;
}

/** The newest transcripts of sessions started in `cwd`, newest first. */
export function transcriptsIn(cwd, n = 3) {
  try {
    const dir = path.join(projectsDir(), String(cwd).split("").map((c) => (/[A-Za-z0-9]/.test(c) ? c : "-")).join("")); // lang-regex-ok: path encoding
    return fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))
      .map((f) => path.join(dir, f))
      .map((f) => ({ f, t: fs.statSync(f).mtimeMs }))
      .sort((a, b) => b.t - a.t).slice(0, n).map((x) => x.f);
  } catch { return []; }
}

function readRows(file) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
  const lines = buf.toString("utf8").split("\n");
  if (start > 0) lines.shift(); // a partial line
  const rows = [];
  for (const l of lines) { if (l) { try { rows.push(JSON.parse(l)); } catch {} } }
  return rows;
}

const blocks = (row) => {
  const c = row && row.message && row.message.content;
  return typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? c : [];
};

// A message someone sent the agent starts a turn; a tool result does not.
const startsTurn = (row) => row.type === "user" && !row.isMeta && !row.isSidechain
  && blocks(row).some((b) => b.type === "text") && !blocks(row).some((b) => b.type === "tool_result");

const textOf = (content) => (typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((b) => b && b.type === "text").map((b) => b.text).join("\n") : "");

// A long result keeps its start and its end.
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, Math.floor(n * 0.65))}\n[… cut …]\n${s.slice(-Math.floor(n * 0.3))}`);

/** The tool results since the last message to the agent, newest first until the cap, printed oldest first. */
export function evidenceFromRows(rows) {
  let from = -1;
  for (let i = rows.length - 1; i >= 0; i--) if (startsTurn(rows[i])) { from = i; break; }
  if (from < 0) return ""; // the turn's start is not in view: say nothing rather than mix turns
  const calls = new Map();
  const items = [];
  for (const row of rows.slice(from + 1)) {
    if (row.isSidechain) continue;
    for (const b of blocks(row)) {
      if (row.type === "assistant" && b.type === "tool_use") calls.set(b.id, b);
      else if (row.type === "user" && b.type === "tool_result") {
        const call = calls.get(b.tool_use_id);
        if (!call || SKIP_TOOLS.includes(call.name) || PRIVATE_TOOLS.some((p) => call.name.startsWith(p))) continue;
        const text = textOf(b.content).trim();
        if (!text) continue;
        const at = row.timestamp ? ` at ${row.timestamp}` : "";
        items.push(`[${call.name}${at}${b.is_error ? ", FAILED" : ""}] ${JSON.stringify(call.input || {}).slice(0, 300)}\n→ ${clip(text, PER_RESULT)}`);
      }
    }
  }
  const kept = [];
  let left = TOTAL;
  for (const it of items.reverse()) {
    if (it.length > left) continue;
    kept.push(it);
    left -= it.length;
  }
  return kept.reverse().join("\n\n");
}

/** Evidence for a command the agent ran (Claude Code gives its shell the session id). */
export function evidenceForSession(sessionId = process.env.CLAUDE_CODE_SESSION_ID) {
  try {
    const f = transcriptFor(sessionId);
    return f ? evidenceFromRows(readRows(f)) : "";
  } catch { return ""; }
}

/**
 * Evidence for a reply sent through an MCP tool, whose server has no session id
 * to go by: the session started in `cwd` whose latest call is that very reply.
 * No exact match, no evidence (another session's results must never vouch).
 */
export async function evidenceForReply({ cwd = process.cwd(), message, tries = 3, waitMs = 250 }) {
  const want = String(message || "").trim();
  if (!want) return "";
  for (let i = 0; i < tries; i++) {
    for (const f of transcriptsIn(cwd)) {
      try {
        const rows = readRows(f);
        const done = new Set(rows.flatMap((r) => blocks(r)).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id));
        const sent = rows.slice(-30).some((r) => r.type === "assistant" && blocks(r).some((b) =>
          b.type === "tool_use" && !done.has(b.id) && b.name.endsWith("__reply") && String(b.input?.message || "").trim() === want));
        if (sent) return evidenceFromRows(rows);
      } catch {}
    }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, waitMs));
  }
  return "";
}
