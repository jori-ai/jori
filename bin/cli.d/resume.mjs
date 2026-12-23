// jori resume — end a `jori pause` now (or, with --if-expired, only once its time is up).
//
//   jori resume                 end the pause and switch back on what it switched off
//   jori resume --if-expired    the watchdog's call: act only when `until` has passed; silent otherwise
//
// Only the lanes the pause itself switched off are switched back on (lanes in
// data/.jori-paused).

import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { isHelp } from "./_common.mjs";

const require = createRequire(import.meta.url);
const gp = require("../../lib/global-pause.cjs");

export default {
  summary: "end a `jori pause` (switches the hum back on if the pause turned it off)",
  usage: "resume [--if-expired]",
  async run(args, ctx) {
    const { c, TOOLS } = ctx;
    if (isHelp(args)) { console.log("Usage: jori resume [--if-expired]"); return; }
    const ifExpired = args.includes("--if-expired");
    const s = gp.read();
    if (!s) { if (!ifExpired) console.log(c.dim("not paused")); return; }
    if (ifExpired && !(Date.parse(s.until) <= Date.now())) return; // still in force (or no readable end: read() gives a corrupt file one)
    const lanes = s.lanes || {};
    const jori = path.join(TOOLS, "bin", "jori");
    const run = (...a) => spawnSync(jori, a, { encoding: "utf8", env: { ...process.env, JORI_PAUSE_EXEMPT: "1" } });
    const done = [];
    if (lanes.hum) { const r = run("hum", "resume"); if (r.status === 0) done.push("hum"); }
    gp.clear();
    gp.log({ event: ifExpired ? "expired" : "resume", was: s, resumed: done });
    console.log(`${c.green("▶ Jori resumed")}${ifExpired ? " (pause time was up)" : ""}${done.length ? c.dim(` — back on: ${done.join(", ")}`) : ""}`);
  },
};
