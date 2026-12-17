// Per-session interception before the dispatchers see a refusal. Let Claude
// own startup, /compact, normal traffic and the original failure/hold path.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import router from "../../lib/subscription-router.cjs";
import { chatgptTurn } from "../../lib/chatgpt-turn.mjs";
import { deliverReply } from "../../lib/fallback-reply.mjs";
import { authFailureText } from "./auth-result.mjs";
import { isPhantomResult } from "../lib/phantom-result.mjs";

export class QuotaFallback {
  constructor(opts, env, configs, publish, execute = chatgptTurn) {
    this.opts = opts;
    this.env = env;
    this.publish = publish;
    this.execute = execute;
    this.configs = configs.filter(Boolean);
    const project = path.join(opts.cwd, ".mcp.json");
    if (fs.existsSync(project)) this.configs.unshift(project);
    this.controller = new AbortController();
    if (opts.isChatReply) {
      // Short, private path (macOS limits Unix socket paths to 104 bytes).
      this.dir = fs.mkdtempSync("/tmp/jori-reply-");
      env.JORI_REPLY_SOCKET = path.join(this.dir, "reply");
    }
  }

  stop() {
    this.controller.abort();
    if (this.dir) {
      try { fs.unlinkSync(this.env.JORI_REPLY_SOCKET); } catch {}
      try { fs.rmdirSync(this.dir); } catch {}
    }
  }

  send(content, ready) {
    this.pending = null;
    if (typeof content === "string" && content.startsWith("/compact")) return false;
    const turn = this.pending = { content, startedAt: Date.now(), buffered: [], worked: false,
      chat: !!this.opts.isChatReply?.(), init: !!this.opts.isChatInit?.() };
    const active = router.active();
    if (!active || (!ready && this.opts.isChatReply)) return false;
    turn.info = active;
    this.run(turn);
    return true;
  }

  // Returns true only for events withheld pending a fallback attempt.
  consume(ev) {
    const t = this.pending;
    if (!t || t.running) return false;
    if (ev.type === "rate_limit_event" && ev.rate_limit_info?.status === "rejected" &&
        !ev.rate_limit_info.isUsingOverage && !ev.rate_limit_info.overageInUse) {
      t.info = ev.rate_limit_info;
      t.buffered.push(ev);
      return true;
    }
    if (ev.type === "assistant") {
      if (ev.error === "rate_limit") {
        t.info ||= { status: "rejected" };
        t.buffered.push(ev);
        return true;
      }
      if (ev.message?.content?.some(b => b.type === "tool_use" || b.type === "text" && b.text?.trim())) t.worked = true;
    }
    if (ev.type !== "result" || isPhantomResult(ev)) return false;
    this.pending = null;
    if (authFailureText(ev)) return false;
    if (!t.info && (ev.terminal_reason === "blocking_limit" || ((ev.is_error || ev.terminal_reason === "api_error") && router.limitBanner(ev.result)))) {
      t.info = { status: "rejected" };
    }
    if (!t.info) {
      if (!ev.is_error && ev.usage?.output_tokens > 0) router.recovered(t.startedAt);
      return false;
    }
    const window = router.remember(t.info);
    if (window && (t.worked || ev.num_turns > 1)) {
      // The refused turn cannot be safely repeated. Do not freeze the other
      // jobs behind it until the next hourly quota probe.
      console.error("[subscription] partial Claude turn stopped, will not replay");
      this.publish({ ...ev, is_error: true, num_turns: Math.max(2, ev.num_turns || 0), terminal_reason: "blocking_limit" });
      return true;
    }
    if (!window || !(ev.num_turns <= 1)) {
      for (const event of t.buffered) this.publish(event);
      return false;
    }
    this.run(t, ev);
    return true;
  }

  async run(t, original) {
    t.running = true;
    const { opts, env } = this;
    const signal = this.controller.signal;
    const session_id = opts.sessionId;
    // Chat's init only starts the primary phone MCP listener. Claude has
    // already done that before rejecting its first inference. There is no
    // user work to retry, and a silent answer must not hold the chat queue.
    if (t.init) {
      await Promise.resolve();
      if (!signal.aborted) this.publish({ type: "result", session_id, subtype: "success",
        provider: "listener", result: "", num_turns: 1, total_cost_usd: 0, duration_ms: original?.duration_ms || 0 });
      return;
    }
    let acted = false, clearCheckpoint;
    console.error("[subscription] Claude quota refused, trying ChatGPT for", opts.agentEnvId);
    try {
      clearCheckpoint = opts.beginFallback?.();
      const result = await this.execute({
        source: opts.fallbackSource?.(), onProgress: opts.fallbackProgress,
        cwd: opts.cwd, content: t.content, chat: t.chat, agent: true,
        shell: opts.permissionMode === "bypassPermissions", web: true,
        configs: this.configs, allowedTools: opts.allowedTools, deny: (opts.disallowedTools || "").split(/\s+/).filter(Boolean),
        system: opts.appendSystemPromptFile ? fs.readFileSync(opts.appendSystemPromptFile, "utf8") : "",
        effort: opts.effort, env, signal,
        onTool: () => { acted = true; },
      });
      if (signal.aborted) return;
      if (t.chat) {
        if (!result.result) throw Error("No chat answer");
        acted = true; // Delivery may succeed even if the acknowledgement is lost.
        await deliverReply(env.JORI_REPLY_SOCKET, result.result, signal);
      }
      if (signal.aborted) return;
      const content = t.chat
        ? [{ type: "tool_use", id: randomUUID(), name: "mcp__phone-channel__reply", input: { message: result.result } }]
        : [{ type: "text", text: result.result }];
      this.publish({ type: "assistant", session_id, message: { role: "assistant", model: "chatgpt", content } });
      this.publish({ ...result, session_id });
    } catch (err) {
      if (signal.aborted) return;
      const partial = acted || err.acted;
      if (!partial) clearCheckpoint?.();
      console.error("[subscription] ChatGPT failed", partial ? "after tool use" : "before work", err.code || err.name);
      // The original refusal stays authoritative. Mark partial work explicitly
      // so neither dispatcher re-executes an action that may already have landed.
      if (partial) {
        this.publish({ type: "result", session_id, is_error: true, num_turns: 2, result: "",
          provider: "chatgpt", fallbackFailed: true, outcome: "interrupted" });
        return;
      }
      this.publish({ type: "rate_limit_event", rate_limit_info: t.info });
      this.publish({ ...original, type: "result", session_id, fallbackFailed: true, is_error: true, num_turns: 1, result: "" });
    }
  }
}

// The system page for a background job ChatGPT could not finish. It names the
// job, how the turn ended and the task id, once per job while ChatGPT stands
// in: a job that re-runs every few minutes would otherwise page on each miss.
// Every miss still lands in the event log (fallback.incomplete). A Claude turn
// that completes means the allowance is back, which re-arms every job.
export class IncompletePages {
  constructor() { this.paged = new Set(); }

  // Returns the page text, or null when nothing should be sent.
  page(result, source, id) {
    if (!result) return null;
    if (result.provider !== "chatgpt") {
      if (!result.provider && !result.is_error) this.paged.clear();
      return null;
    }
    if (!result.is_error || this.paged.has(source)) return null;
    this.paged.add(source);
    return `⚠️ ChatGPT could not finish background task ${source} (${result.outcome || "unverified"}, ${id}). Check its result before retrying. Further ${source} misses are logged, not paged, until Claude is back.`;
  }
}
