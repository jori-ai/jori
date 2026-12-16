"use strict";
// Only a confirmed refusal can open this circuit. A forecast, a 401 or a
// transient API error must never cause a prompt to go to a different service.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writeJsonAtomic } = require("./atomic-write.js");
const { localConfig } = require("./instance.cjs");
const { toolsPath } = require("./root.cjs");

const directory = () => path.join(os.homedir(), ".local", "jori-codex");
const cli = () => path.join(directory(), "node_modules/.bin/codex");
const home = () => path.join(directory(), "home");
const stateFile = () => path.join(directory(), "quota.json");
const MAX_PROBE = 60 * 60_000;
function enabled() {
  if (process.env.JORI_CHATGPT_FALLBACK === "0") return false;
  let cfg;
  try { cfg = localConfig("chatgpt-fallback"); } catch { return false; }
  return cfg.enabled === true && cfg.host === os.hostname() && fs.existsSync(cli()) && fs.existsSync(home());
}
const claude = () => path.join(os.homedir(), ".local/bin/claude");
function modelBinary() {
  return enabled() ? toolsPath("bin/subscription-model") : claude();
}
function windowState(now = Date.now()) {
  if (!enabled()) return null;
  try {
    const q = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    if (q.status !== "rejected" || !(q.until <= now + MAX_PROBE)) return null;
    return q.resetsAt ? (q.resetsAt * 1000 > now ? q : null)
      : (q.until + MAX_PROBE > now ? q : null);
  } catch { return null; }
}
// Expiry of the probe timer means try Claude, not skip a scheduled job.
// Only a new refusal can send that probe to ChatGPT.
function active(now = Date.now()) {
  const q = windowState(now);
  return q?.until > now ? q : null;
}
function recovered(startedAt) {
  const q = windowState();
  if (!q || q.until > startedAt || q.observedAt > startedAt) return;
  try { fs.unlinkSync(stateFile()); } catch {}
}
function remember(info, now = Date.now()) {
  if (!enabled() || info?.status !== "rejected" || info.isUsingOverage || info.overageInUse) return null;
  const prior = windowState(now);
  // A banner from a one-shot contains less information than the stream.
  const inherited = !info.resetsAt && prior?.resetsAt && (!info.rateLimitType || prior.rateLimitType === info.rateLimitType);
  const reset = Number(inherited ? prior.resetsAt : info.resetsAt) * 1000;
  const until = reset > now ? Math.min(reset, now + MAX_PROBE) : now + 15 * 60_000;
  const q = { status: "rejected", until, observedAt: now, resetsAt: reset > now ? reset / 1000 : null, rateLimitType: info.rateLimitType || (inherited ? prior.rateLimitType : null) };
  try {
    writeJsonAtomic(stateFile(), q, { mode: 0o600 });
  } catch { console.error("[subscription] could not save Claude quota window"); }
  return q;
}

// Claude Code's short, fixed status banners. Never search prompt/tool text.
function limitBanner(text) {
  const s = String(text || "").trim().replaceAll("’", "'");
  return s.length <= 200 && !s.includes("\n") && [
    "Claude AI usage limit reached", "Claude usage limit reached", "5-hour limit reached",
    "Weekly limit reached", "You've hit your limit", "You've hit your weekly limit",
    "You've hit your session limit", "You've hit your 5-hour limit",
  ].some(prefix => s === prefix || s.startsWith(prefix + " "));
}

module.exports = { enabled, claude, modelBinary, active, windowState, recovered, remember, limitBanner, cli, home };
