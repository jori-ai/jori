// chat-turn-review — after every N of the user's chat turns, a fork of the
// live chat session looks back and proposes durable facts worth saving.
//
// Adapted from Hermes Agent's background review (NousResearch/hermes-agent,
// MIT, agent/background_review.py): the review runs as a FORK of the live
// conversation, with the same model, settings, MCP servers, rules and tool
// lists, so its request prefix matches the live session's and is read from the
// warm prompt cache instead of paying for the whole conversation again.
//
//   claude -p --resume <chat session> --fork-session --max-turns 1 (ClaudeSession.forkInvocation)
//
// Safety (the fork runs next to the live chat, so nothing in it may act):
//   - its tools stay listed (removing them would change the prefix) but a
//     PreToolUse hook denies every call, and --max-turns 1;
//   - its phone-channel runs with JORI_PHONE_FORK=1 and no JORI_DISPATCH_URL:
//     no Supabase subscription, no reply socket, every tool call refused;
//   - the fork's session transcript is removed after the run.
//
// SHADOW (2026-12-19): proposals are written to
// data/chat-turn-review/proposals.jsonl and nothing else. A proposal is kept
// only when its quote is verbatim in one of the user's recent messages
// (lib/quote-check.mjs). Going live (saving to the wiki) is a later decision.
//
// Config: agent/local/config/chat-turn-review.json {"every_n": 10, "timeout_s": 240}
// (no file = off). Off switch: data/.chat-turn-review-off (the review also
// writes it itself, with the reason, when three runs in a row read under 80%
// of their prompt from cache). Allowance: `allowance-brake check
// chat-turn-review` before each run; only a plain "go" runs (a cheaper model
// would miss the cache). Runs log to data/chat-turn-review/runs.jsonl and the
// fork cost ledger (bin/fork-cost-record), which gets the fork's OWN request
// only: a fork of a resumed session reports the whole inherited conversation
// in total_cost_usd and modelUsage (ownSpendEnvelope).

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { quoteIn } from "./quote-check.mjs";
import { createRequire } from "node:module";

const globalPause = createRequire(import.meta.url)("./global-pause.cjs");

export const MIN_CACHE_HIT = 0.8;
export const HIT_WINDOW = 3;
const RING = 30;

export const REVIEW_PROMPT = `[Review fork — not a message from the user. Nothing you write here is sent to anyone, and every tool call is refused: answer in text only.]

Look back over the user's own messages in this conversation since the last review (about the last {N} of their messages). List the durable facts worth keeping in memory, under these rules (system/memory-save-rules.md):
1. Grounded only: a fact the user actually stated. Never infer their traits, mood, role or tastes from the topic or tone.
2. A one-off request is not a standing preference unless they marked it general ("always", "from now on", "never again", "remember that") or stated a standing like or dislike.
3. Never "X is broken / doesn't work"; never a failed attempt as a method.
4. Skip requests to you, questions, logistics for today, and anything already settled earlier in this conversation.

Answer with ONLY this JSON, no prose:
{"facts":[{"quote":"<the user's exact words, copied verbatim, at least a few words>","fact":"<one line, about the user, third person>","kind":"preference|decision|person|place|correction|other","standing":true,"where":"<the wiki page or topic it belongs on, if you know it>"}]}
At most 5 facts. {"facts":[]} is a good answer when nothing qualifies.`;

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const appendJsonl = (f, rows) => {
  if (!rows.length) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
};

/** The user's own words from a dispatched turn: recall / live-message blocks removed. */
export function userText(content) {
  return String(content || "")
    .replace(/<recall>[\s\S]*?<\/recall>/g, " ")
    .replace(/<live-messages>[\s\S]*?<\/live-messages>/g, " ") // lang-regex-ok: strips a machine-inserted block by its tags, reads no meaning
    .replace(/\[Threaded reply\][\s\S]*?(?:\n\n|$)/, " ") // lang-regex-ok: strips the machine-inserted quote header by its marker, reads no meaning
    .trim();
}

/** Parse the fork's answer: the first {...} JSON object with a facts array, or null. */
export function parseFacts(text) {
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    const o = JSON.parse(s.slice(a, b + 1));
    return Array.isArray(o?.facts) ? o.facts : null;
  } catch { return null; }
}

/** Share of the prompt read from cache. */
export function cacheHit(usage) {
  const r = Number(usage?.cache_read_input_tokens) || 0;
  const c = Number(usage?.cache_creation_input_tokens) || 0;
  const i = Number(usage?.input_tokens) || 0;
  const t = r + c + i;
  return t ? r / t : 0;
}

// List prices, USD per Mtok: [input, output, cache write 5m, cache write 1h, cache read].
// Only the ids the chat session runs; an id without a row is recorded at 0, never at the session's cost.
const LIST_RATES = {
  "claude-sonnet-5-5": [2, 10, 2.5, 4, 0.1],
  "claude-sonnet-5-6": [2, 10, 2.5, 4, 0.1],
};

/** USD for one request's usage at list prices, or null when the model has no row. */
export function listCostUsd(model, usage) {
  const r = LIST_RATES[model];
  if (!r || !usage) return null;
  const cw = Number(usage.cache_creation_input_tokens) || 0;
  const w1h = Math.min(cw, Number(usage.cache_creation?.ephemeral_1h_input_tokens) || 0);
  const usd = ((Number(usage.input_tokens) || 0) * r[0] + (Number(usage.output_tokens) || 0) * r[1]
    + (cw - w1h) * r[2] + w1h * r[3] + (Number(usage.cache_read_input_tokens) || 0) * r[4]) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

/**
 * The review fork's OWN spend, as the result envelope fork-cost-record reads. A fork of a
 * resumed session reports the whole inherited conversation in modelUsage and total_cost_usd
 * (one run read 17.2M cache tokens and $15.35 for a 226-token answer); `usage` is its single
 * request. Returns env unchanged when it carries no usage.
 */
export function ownSpendEnvelope(env, model = null) {
  const u = env?.usage;
  if (!u || typeof u !== "object") return env;
  const id = model || Object.keys(env.modelUsage || {})[0] || null;
  const cost = listCostUsd(id, u) ?? 0;
  const out = { ...env, total_cost_usd: cost, inherited_total_cost_usd: env.total_cost_usd ?? null };
  if (id) {
    out.modelUsage = { [id]: {
      inputTokens: Number(u.input_tokens) || 0,
      outputTokens: Number(u.output_tokens) || 0,
      cacheReadInputTokens: Number(u.cache_read_input_tokens) || 0,
      cacheCreationInputTokens: Number(u.cache_creation_input_tokens) || 0,
      webSearchRequests: Number(u.server_tool_use?.web_search_requests) || 0,
      costUSD: cost,
    } };
  } else delete out.modelUsage;
  return out;
}

/** Fork MCP configs: the same files, with phone-channel's env set to the non-subscribing fork mode. */
export function forkMcpConfigs(paths, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  return paths.filter(Boolean).map((p, i) => {
    const cfg = readJson(p);
    if (!cfg?.mcpServers?.["phone-channel"]) return p;
    const copy = JSON.parse(JSON.stringify(cfg));
    copy.mcpServers["phone-channel"].env = { ...(copy.mcpServers["phone-channel"].env || {}), JORI_PHONE_FORK: "1", JORI_PHONE_PRIMARY: "0" };
    copy._comment = `Generated by lib/chat-turn-review.mjs from ${p}: phone-channel in fork mode (no subscriber, tools refused). Do not edit.`;
    const out = path.join(outDir, `${i}-${path.basename(p)}`);
    fs.writeFileSync(out, JSON.stringify(copy, null, 2) + "\n");
    return out;
  });
}

/** The live settings JSON with a PreToolUse hook that refuses every tool call. */
export function forkSettings(liveSettings, denyHookPath) {
  let s = {};
  try { s = liveSettings ? JSON.parse(liveSettings) : {}; } catch { s = {}; }
  const hooks = { ...(s.hooks || {}) };
  hooks.PreToolUse = [...(hooks.PreToolUse || []), { matcher: "*", hooks: [{ type: "command", command: denyHookPath }] }];
  return JSON.stringify({ ...s, hooks });
}

export class ChatTurnReview {
  /**
   * @param o.getSession  () => the live ClaudeSession (has .sessionId, .opts, .forkInvocation)
   * @param o.root        the installation (data/, agent/local/, bin/)
   * @param o.localMcpConfigs (opts) => extra MCP config paths the live session loads
   * @param o.log         (line) => void
   * @param o.eventLog    { append(obj) } (optional)
   */
  constructor({ getSession, root, localMcpConfigs = () => [], log = () => {}, eventLog = null, spawnFn = spawn }) {
    this.getSession = getSession;
    this.root = root;
    this.localMcpConfigs = localMcpConfigs;
    this.log = log;
    this.eventLog = eventLog;
    this.spawnFn = spawnFn;
    this.dir = path.join(root, "data", "chat-turn-review");
    this.recent = [];
    this.running = false;
    const st = readJson(path.join(this.dir, "state.json")) || {};
    this.sinceReview = st.since_review || 0;
    this.hits = Array.isArray(st.hits) ? st.hits : [];
  }

  config() {
    const c = readJson(path.join(this.root, "agent", "local", "config", "chat-turn-review.json"));
    if (!c) return null;
    return { every_n: Math.max(3, Number(c.every_n) || 10), timeout_s: Math.max(60, Number(c.timeout_s) || 240) };
  }
  offFile() { return path.join(this.root, "data", ".chat-turn-review-off"); }
  saveState() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, "state.json"), JSON.stringify({ since_review: this.sinceReview, hits: this.hits.slice(-HIT_WINDOW) }, null, 2) + "\n");
    } catch {}
  }

  /** Call on every completed chat turn. Never throws. */
  onTurnComplete(info) {
    try {
      const msg = info?.message;
      if (!msg || msg.source !== "jori") return; // the user's own app messages only
      const text = userText(msg.rawContent ?? msg.content);
      if (text) { this.recent.push(text); if (this.recent.length > RING) this.recent.shift(); }
      this.sinceReview++;
      this.saveState();
      const cfg = this.config();
      if (!cfg || this.running || this.sinceReview < cfg.every_n || fs.existsSync(this.offFile())) return;
      if (globalPause.isPaused()) return; // `jori pause`: background model work waits
      this.run(cfg).catch((e) => this.log(`[chat-turn-review] run failed: ${e?.message || e}`));
    } catch (e) {
      this.log(`[chat-turn-review] skipped: ${e?.message || e}`);
    }
  }

  async run(cfg) {
    const session = this.getSession();
    if (!session?.sessionId || typeof session.forkInvocation !== "function") return;
    // Allowance: run only on a plain go (exit 0); a cheaper model would miss the cache.
    const brake = spawnSync(path.join(this.root, "bin", "allowance-brake"), ["check", "chat-turn-review", "--no-ask"], { encoding: "utf8", timeout: 20000 });
    if (brake.status != null && brake.status !== 0) {
      this.record({ outcome: "held", brake_exit: brake.status });
      return;
    }
    this.running = true;
    const n = this.sinceReview;
    this.sinceReview = 0;
    this.saveState();
    const started = Date.now();
    try {
      const mcp = forkMcpConfigs([session.opts.mcpConfig, ...this.localMcpConfigs(session.opts)], path.join(this.dir, "mcp"));
      const settings = forkSettings(session.opts.settings, path.join(this.root, "bin", "deny-all-tools-hook"));
      const inv = session.forkInvocation({
        mcpConfigs: mcp, settings, maxTurns: 1,
        env: { JORI_PHONE_FORK: "1", JORI_JOB: "chat-turn-review" },
        dropEnv: ["JORI_DISPATCH_URL", "JORI_REPLY_SOCKET", "JORI_PHONE_PRIMARY"],
      });
      const out = await this.spawnCollect(inv, REVIEW_PROMPT.replace("{N}", String(n)), cfg.timeout_s * 1000);
      let env = null;
      try { env = JSON.parse(out.stdout); } catch {}
      if (env?.session_id) this.removeTranscript(env.session_id, inv.cwd);
      if (!env) { this.record({ outcome: "no_json", exit: out.code, ms: Date.now() - started, stderr: out.stderr.slice(0, 400) }); return; }
      const own = ownSpendEnvelope(env, session.opts?.model || null);
      this.ledger(out.stdout, own);
      const hit = cacheHit(env.usage);
      this.hits.push(hit);
      this.hits = this.hits.slice(-HIT_WINDOW);
      this.saveState();
      const facts = parseFacts(env.result) || [];
      const source = this.recent.join("\n\n");
      const kept = [], dropped = [];
      for (const f of facts.slice(0, 5)) {
        if (f && typeof f.fact === "string" && typeof f.quote === "string" && quoteIn(f.quote, source)) kept.push(f);
        else dropped.push(f);
      }
      const ts = new Date().toISOString();
      appendJsonl(path.join(this.dir, "proposals.jsonl"), kept.map((f) => ({ ts, session: session.sessionId, ...f })));
      this.record({ outcome: "ok", turns: n, ms: Date.now() - started, cache_hit: Number(hit.toFixed(3)), usage: env.usage, cost_usd: own.total_cost_usd, inherited_cost_usd: env.total_cost_usd, kept: kept.length, dropped: dropped.length });
      if (this.hits.length >= HIT_WINDOW && this.hits.every((h) => h < MIN_CACHE_HIT)) {
        const why = `last ${HIT_WINDOW} reviews read ${this.hits.map((h) => Math.round(h * 100) + "%").join(", ")} of the prompt from cache (under ${MIN_CACHE_HIT * 100}%): the fork is not sharing the live session's cache, so it costs too much. Remove this file to try again.`;
        fs.writeFileSync(this.offFile(), why + "\n");
        this.record({ outcome: "auto_off", reason: why });
      }
    } finally {
      this.running = false;
    }
  }

  spawnCollect(inv, prompt, timeoutMs) {
    return new Promise((resolve) => {
      let stdout = "", stderr = "", done = false;
      const child = this.spawnFn(inv.bin, inv.args, { cwd: inv.cwd, env: inv.env, stdio: ["pipe", "pipe", "pipe"] });
      const finish = (code) => { if (done) return; done = true; clearTimeout(t); resolve({ code, stdout, stderr }); };
      const t = setTimeout(() => { try { child.kill("SIGTERM"); } catch {} finish("timeout"); }, timeoutMs);
      t.unref?.();
      child.stdout?.on("data", (d) => { stdout += d; });
      child.stderr?.on("data", (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); });
      child.on("error", (e) => { stderr += String(e?.message || e); finish("spawn_error"); });
      child.on("exit", (code) => finish(code));
      try { child.stdin?.end(prompt); } catch {}
    });
  }

  removeTranscript(id, cwd) {
    if (!/^[0-9a-f-]{20,}$/i.test(id)) return;
    const projects = path.join(os.homedir(), ".claude", "projects");
    const slug = String(cwd || "").replace(/[^A-Za-z0-9]/g, "-");
    for (const f of [path.join(projects, slug, `${id}.jsonl`)]) {
      try { fs.unlinkSync(f); } catch {}
    }
  }

  ledger(stdout, own) {
    try {
      fs.writeFileSync(path.join(this.dir, "last-output.json"), stdout);
      // The ledger gets the fork's own request, never the inherited session totals in stdout.
      const f = path.join(this.dir, "last-ledger-input.json");
      fs.writeFileSync(f, JSON.stringify(own));
      spawnSync(path.join(this.root, "bin", "fork-cost-record"), ["chat-turn-review", f], { stdio: "ignore", timeout: 20000 });
    } catch {}
  }

  record(row) {
    const r = { ts: new Date().toISOString(), ...row };
    appendJsonl(path.join(this.dir, "runs.jsonl"), [r]);
    try { this.eventLog?.append({ kind: "chat_turn_review", ...row }); } catch {}
    this.log(`[chat-turn-review] ${row.outcome}${row.cache_hit != null ? ` cache_hit=${row.cache_hit}` : ""}${row.kept != null ? ` kept=${row.kept}` : ""}`);
  }
}
