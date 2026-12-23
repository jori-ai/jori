// jori pause — stop Jori starting new background model work, for a while.
//
//   jori pause [24h|90m|3d|until-morning|<ISO>] [reason…]   default 24h, at most 7 days
//   jori pause --status
//
// Design and what it covers: lib/global-pause.cjs. `jori resume` ends it;
// it also ends by itself at `until` (the watchdog runs `jori resume --if-expired`).

import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { isHelp } from "./_common.mjs";

const require = createRequire(import.meta.url);
const gp = require("../../lib/global-pause.cjs");

const USAGE = "Usage: jori pause [24h|90m|3d|until-morning|<ISO>] [reason…] | jori pause --status";

export default {
  summary: "pause Jori's background model work (forks, scripted jobs, hum) until a time",
  usage: "pause [duration] [reason]",
  async run(args, ctx) {
    const { c, TOOLS, die } = ctx;
    if (isHelp(args)) { console.log(USAGE); return; }
    if (args.includes("--status")) {
      const s = gp.current();
      console.log(s ? `${c.yellow("paused")} until ${new Date(s.until).toLocaleString()}${s.reason ? ` — ${s.reason}` : ""}` : c.dim("not paused"));
      return;
    }
    const words = args.filter((a) => !a.startsWith("--"));
    let until = words.length ? gp.parseUntil(words[0]) : gp.parseUntil(null);
    let reasonWords = words.slice(1);
    if (words.length && until == null) {
      // First word is not a duration: treat everything as the reason, default length.
      until = gp.parseUntil(null);
      reasonWords = words;
    }
    if (until == null) die(`pause: could not read the end time. ${USAGE}`);
    const by = process.env.JORI_JOB || process.env.JORI_AGENT_ID || "cli";
    const prev = gp.current();
    const lanes = prev?.lanes || {};
    const jori = path.join(TOOLS, "bin", "jori");
    const run = (...a) => spawnSync(jori, a, { encoding: "utf8", env: { ...process.env, JORI_PAUSE_EXEMPT: "1" } });

    // The hum has its own timed pause: set it to the same end (minutes, rounded up).
    const mins = Math.max(1, Math.ceil((until - Date.now()) / 60000));
    const h = run("hum", "pause", `${mins}m`, "jori pause");
    lanes.hum = h.status === 0;
    const state = {
      since: prev?.since || new Date().toISOString(),
      until: new Date(until).toISOString(),
      reason: reasonWords.join(" ") || prev?.reason || null,
      by,
      lanes,
    };
    gp.write(state);
    gp.log({ event: "pause", ...state });
    console.log(`${c.yellow("⏸ Jori paused")} until ${new Date(until).toLocaleString()}${state.reason ? ` — ${state.reason}` : ""}`);
    console.log(c.dim(`  hum: ${lanes.hum ? "paused" : "not changed"} · email triage keeps running (\`jori triage pause\` is separate)`));
    console.log(c.dim("  New forks and scripted jobs skip until then; running work finishes. `jori resume` ends it now."));
  },
};
