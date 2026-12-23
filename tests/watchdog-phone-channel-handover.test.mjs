// watchdog-phone-channel-handover.test.mjs — pins the discriminator that keeps
// the duplicate-phone-channel probe in agent/scripts/watchdog.sh from
// false-paging on a chat-supervisor session handover.
//
// History: the legit phone-channel is an MCP stdio child of the chat
// supervisor's `claude -p` session, so every session kill+restart briefly
// overlaps a dying copy with its replacement and `pgrep` counts 2. An earlier
// fix debounced on ">= 2 consecutive ticks", which measures how LONG the
// overlap lasts — and that varies with how fast the old child releases its
// Supabase subscription: 74s, 101s and 140s were measured. The 140s handover walked
// straight through the 2-tick gate and paged. The discriminator is now the
// AGE of the YOUNGEST duplicate: a handover always has one brand-new process,
// a real rogue duplicate is two independently long-lived ones.
//
// Run: node --test tests/watchdog-phone-channel-handover.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { REPO_ROOT } from "../lib/root.cjs";
// WATCHDOG_SH overrides the script under test, so a proposed watchdog.sh can be
// checked from a scratch copy before it lands (cron runs the working-tree file
// directly, so it must never be edited in place to try a change).
const WATCHDOG =
  process.env.WATCHDOG_SH ||
  path.join(REPO_ROOT, "agent/scripts/watchdog.sh");
const SRC = fs.readFileSync(WATCHDOG, "utf8");

/** Extract just the _etime_secs function so it can be sourced without running
 *  the whole watchdog (which would fire real probes). */
function etimeFn() {
  const start = SRC.indexOf("_etime_secs() {");
  assert.notEqual(start, -1, "_etime_secs must be defined in watchdog.sh");
  const end = SRC.indexOf("\n}\n", start);
  assert.notEqual(end, -1, "_etime_secs must be a closed function body");
  return SRC.slice(start, end + 3);
}

/** Run _etime_secs in real bash. Returns {rc, out}. */
function etime(value) {
  const script = `${etimeFn()}\nif out=$(_etime_secs "$1"); then printf '%s' "$out"; exit 0; else exit 1; fi\n`;
  try {
    const out = execFileSync("bash", ["-c", script, "bash", value], {
      encoding: "utf8",
    });
    return { rc: 0, out };
  } catch (err) {
    return { rc: err.status ?? 1, out: (err.stdout || "").toString() };
  }
}

test("_etime_secs parses all four Darwin ps widths", () => {
  // macOS ps has no `etimes` keyword, so etime's [[dd-]hh:]mm:ss must be
  // parsed by hand. Leading zeros must not be read as octal.
  assert.deepEqual(etime("12"), { rc: 0, out: "12" });
  assert.deepEqual(etime("04:02"), { rc: 0, out: "242" });
  assert.deepEqual(etime("1:04:02"), { rc: 0, out: "3842" });
  assert.deepEqual(etime("2-01:04:02"), { rc: 0, out: "176642" });
});

test("_etime_secs tolerates the whitespace ps pads with", () => {
  assert.equal(etime("  00:02:20 ").out, "140");
});

test("_etime_secs refuses unparseable input instead of guessing", () => {
  for (const bad of ["", "abc", "1:2:3:4", "0a:12"]) {
    const r = etime(bad);
    assert.equal(r.rc, 1, `expected non-zero rc for ${JSON.stringify(bad)}`);
    assert.equal(r.out, "", "must print nothing when it cannot parse");
  }
});

test("the grace window covers every handover observed so far", () => {
  const m = SRC.match(/PC_HANDOVER_GRACE_S=(\d+)/);
  assert.ok(m, "PC_HANDOVER_GRACE_S must be defined");
  const grace = Number(m[1]);
  // 140s is the longest handover measured. Keep real headroom;
  // a grace window that only just clears it will fail on the next slow one.
  assert.ok(grace >= 200, `grace ${grace}s leaves no headroom over the 140s handover`);
  for (const observed of [74, 101, 140]) {
    assert.ok(
      observed < grace,
      `handover of ${observed}s must fall inside the ${grace}s grace window`,
    );
  }
});

test("the duplicate page is gated behind the age check, not tick count alone", () => {
  const block = SRC.slice(
    SRC.indexOf('PC_PIDS=$(pgrep -f "phone-channel/index.mjs"'),
    SRC.indexOf('incident_clear "phone-channel-duplicate"'),
  );
  assert.ok(block.length > 0, "duplicate-phone-channel block must exist");
  assert.ok(
    /\[ "\$PC_MIN_AGE_S" -lt "\$PC_HANDOVER_GRACE_S" \]/.test(block),
    "must compare the youngest duplicate's age against the grace window",
  );
  const graceIdx = block.indexOf("PC_MIN_AGE_S\" -lt \"$PC_HANDOVER_GRACE_S");
  const notifyIdx = block.indexOf("notify ");
  assert.ok(
    graceIdx !== -1 && notifyIdx > graceIdx,
    "the notify must sit in the elif AFTER the handover branch, so a young duplicate cannot page",
  );
});

test("an unreadable ps fails OPEN to the old tick-only behaviour", () => {
  const block = SRC.slice(
    SRC.indexOf('PC_PIDS=$(pgrep -f "phone-channel/index.mjs"'),
    SRC.indexOf('incident_clear "phone-channel-duplicate"'),
  );
  assert.ok(
    /-n "\$PC_MIN_AGE_S"/.test(block),
    "the suppress branch must require a parsed age, so no age means no suppression",
  );
  assert.ok(
    /\$ATTEMPT" -ge 2/.test(block),
    "the >=2 consecutive-tick debounce stays as the fallback gate",
  );
});

test("the ps age lookup cannot be silenced by a stale pid", () => {
  // `|| continue` on the assignment means a pid that vanished between pgrep
  // and ps is skipped, not recorded as age 0 (which would suppress the page).
  const block = SRC.slice(
    SRC.indexOf("for _pc_pid in $PC_PIDS"),
    SRC.indexOf("done", SRC.indexOf("for _pc_pid in $PC_PIDS")),
  );
  assert.ok(/\|\| continue/.test(block), "a failed ps lookup must be skipped, not counted as 0");
});

// ── Per-copy diagnostics: who are the duplicate phone-channel copies? ───────
// Diagnostics only. Every tick with a duplicate logs one line per copy, and the page carries a
// compact table; when ps can't read a copy, the log and the page are exactly what they were.
// The probe block runs in bash with ps/pgrep/kill stubbed (nothing real is read or signalled).
const fnBody = (name) => {
  const start = SRC.indexOf(`${name}() {`);
  assert.notEqual(start, -1, `${name} must be defined in watchdog.sh`);
  return SRC.slice(start, SRC.indexOf("\n}\n", start) + 3);
};
const probeBlock = () => {
  const start = SRC.indexOf("_etime_secs() {");
  const tail = 'incident_clear "phone-channel-duplicate"\nfi\n';
  return SRC.slice(start, SRC.indexOf(tail, start) + tail.length);
};
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const OLD = "1:00:00"; // 3600s, past the 300s grace
const PC = "node /x/agent/phone-channel/index.mjs";
const CHAT = "claude -p --model sonnet --mcp-config /x/chat-mcp-config.json";
const DESK = "/Applications/Some Desktop.app/Contents/MacOS/Some Desktop";
const proc = (pid, ppid, etime = OLD, cmd = PC) => ({ pid, ppid: String(ppid), etime, cmd });
const LIVE = [proc(5001, 4242), proc(7001, 6100)];
const PARENTS = { 4242: CHAT, 6100: DESK };
const pick = (lines, prefix) => lines.filter((l) => l.startsWith(prefix));
const copyLogs = (lines) => pick(lines, "LOG phone-channel copy ");
/** The page exactly as it read before the table existed. */
const baseline = (count, attempt, age) =>
  `NOTIFY ⚠️ ${count} phone-channel processes running (expected 1) for ${attempt} consecutive ticks, and the youngest has been up ${age}s — too long to be a session handover. Likely a rogue duplicate double-processing the channel + Supabase. Kill the non-supervisor one (check for a stray launch / a Claude Desktop MCP entry).`;

/** One tick. mode: ok | fail (ps exits 1) | empty (ps prints nothing) | no-cmd (ppid/etime only, no command lines). */
function tick(dir, procs, parents = {}, mode = "ok") {
  const rec = path.join(dir, "rec.log");
  fs.writeFileSync(rec, "");
  const say = (k, pid, v) => `    ${shq(`${k}=:${pid}`)}) printf '%s\\n' ${shq(v)} ;;`;
  const cases = [];
  if (mode === "ok" || mode === "no-cmd") {
    for (const p of procs) cases.push(say("ppid", p.pid, p.ppid), say("etime", p.pid, p.etime));
    if (mode === "ok") {
      for (const p of procs) cases.push(say("command", p.pid, p.cmd));
      for (const [pid, cmd] of Object.entries(parents)) cases.push(say("command", pid, cmd));
    }
  }
  const ps = mode === "fail" ? "return 1" : mode === "empty" ? "return 0" : `case "$2:$4" in\n${cases.join("\n")}\n*) return 1 ;; esac`;
  const rl = (name, tag) => `${name}() { printf '${tag} %s\\n' "$*" >> "$REC"; ${name === "incident_should_alert" ? "return 0;" : ""} }`;
  const script = `REC=${shq(rec)}; INCIDENT_DIR=${shq(dir)}; ISSUES=""
log() { printf 'LOG %s\\n' "$1" >> "$REC"; }
notify() { printf 'NOTIFY %s\\n' "$1" >> "$REC"; }
${rl("incident_should_alert", "SHOULD_ALERT")}
${rl("incident_clear", "CLEAR")}
${rl("kill", "SIGNAL")}
pgrep() { printf '%s\\n' ${procs.map((p) => p.pid).join(" ")}; }
ps() { ${ps}; }
${fnBody("incident_seen")}
${probeBlock()}`;
  execFileSync("bash", ["-c", script], { encoding: "utf8" });
  return fs.readFileSync(rec, "utf8").split("\n").filter(Boolean);
}

/** Two consecutive ticks in a scratch incident dir. */
function twoTicks(procs, parents, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-pc-diag-"));
  try {
    return [tick(dir, procs, parents, mode), tick(dir, procs, parents, mode)];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the page names each copy's pid, ppid, command and parent command when ps works", () => {
  const [t1, t2] = twoTicks(LIVE, PARENTS);
  assert.deepEqual(pick(t1, "NOTIFY "), [], "first tick still debounced");
  assert.equal(pick(t2, "NOTIFY ").length, 1, "the paging decision is unchanged");
  assert.deepEqual(pick(t2, "SIGNAL "), [], "diagnostics never signal anything");
  const page = pick(t2, "NOTIFY ")[0];
  assert.ok(page.startsWith(baseline(2, 2, 3600)), "the original text leads the page, unchanged");
  assert.match(page, / Copies: /);
  assert.match(page, /pid 5001 ppid 4242 up 1:00:00 /);
  assert.match(page, /pid 7001 ppid 6100 up 1:00:00 /);
  for (const c of [PC, CHAT, DESK]) assert.ok(page.includes(`"${c.slice(0, 60)}"`), `page names ${c} (trimmed to 60)`);
  assert.ok([...page].length < 700, `page is ${[...page].length} chars`);
});

test("when ps can't name the parents the page is byte-identical to the old one", () => {
  // The copies themselves read fine (so they count); only their parents don't.
  const [t1, t2] = twoTicks(LIVE, {});
  assert.deepEqual([...pick(t1, "NOTIFY "), ...copyLogs(t1), ...pick(t2, "SIGNAL ")], [], "no page, copy lines or signals on tick 1");
  assert.deepEqual(pick(t2, "NOTIFY "), [baseline(2, 2, 3600)], "exactly the old page, paging decision unchanged");
});

test("when ps can't read the copies' command lines at all, they are not counted: no page, no signal", () => {
  for (const mode of ["fail", "empty", "no-cmd"]) {
    const [t1, t2] = twoTicks(LIVE, PARENTS, mode);
    assert.deepEqual([...pick(t1, "NOTIFY "), ...pick(t2, "NOTIFY "), ...pick(t1, "SIGNAL "), ...pick(t2, "SIGNAL ")], [], `${mode}: nothing to page about`);
    assert.ok(t2.includes("LOG skipped 2 phone-channel candidate(s) whose command line could not be read (not counted)"), `${mode}: the skip is logged`);
    assert.deepEqual(pick(t2, "CLEAR "), ["CLEAR phone-channel-duplicate"], `${mode}: no copy counted, so no duplicate`);
  }
});

test("a young duplicate is not paged but logs one sanitized line per copy, cut to 120 chars", () => {
  const nasty = `node\t/x/phone-channel/index.mjs\n--flag\x01=${"a".repeat(300)}`;
  const young = [proc(5001, 4242, "04:10", nasty), proc(7001, 6100, "00:40")];
  const [t1] = twoTicks(young, { 4242: `pppppppppp\r\n${"q".repeat(300)}`, 6100: CHAT });
  assert.deepEqual(pick(t1, "NOTIFY "), [], "inside the grace window nothing is paged");
  assert.ok(t1.some((l) => /youngest process is 40s old .* not paging/.test(l)));
  const lines = copyLogs(t1);
  assert.equal(lines.length, 2, "one line per copy, even a multi-line command");
  assert.equal(lines[1], `LOG phone-channel copy pid=7001 ppid=6100 etime=00:40 cmd="${PC}" parent="${CHAT}"`);
  const m = lines[0].match(/etime=04:10 cmd="([^"]*)" parent="([^"]*)"$/);
  assert.ok(m, `unexpected line shape: ${lines[0]}`);
  assert.ok(m[1].startsWith("node /x/phone-channel/index.mjs --flag") && m[2].startsWith("pppppppppp qqq"), "controls become spaces");
  assert.ok(m[1].length <= 120 && m[2].length <= 120, "each slice is at most 120 chars");
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(lines[0]), "no control characters survive");
  for (const l of t1) assert.match(l, /^(LOG|NOTIFY|SIGNAL|SHOULD_ALERT|CLEAR) /, "no recorded line was split");
});

test("the page lists at most 4 copies, trims commands, and stays under ~700 characters", () => {
  const procs = [1, 2, 3, 4, 5, 6].map((i) => proc(8000 + i, 9000 + i, OLD, `${PC} ${"x".repeat(250)}`));
  const parents = Object.fromEntries(procs.map((p) => [p.ppid, `some-launcher ${"y".repeat(250)}`]));
  const [, t2] = twoTicks(procs, parents);
  assert.equal(pick(t2, "NOTIFY ").length, 1);
  const page = pick(t2, "NOTIFY ")[0];
  assert.ok([...page].length <= 700 + "NOTIFY ".length, `page is ${[...page].length} chars`);
  assert.equal((page.match(/\bpid \d{4}\b/g) || []).length, 4, "at most 4 copies listed");
  assert.match(page, /\(\+2 more/);
  assert.equal(copyLogs(t2).length, 6, "the log still carries every copy");
});

test("a copy whose parent can't be read is left out; the readable ones are still named", () => {
  const [, t2] = twoTicks(LIVE, { 4242: CHAT }); // 6100's command line is unreadable
  const page = pick(t2, "NOTIFY ")[0];
  assert.match(page, /pid 5001 ppid 4242/);
  assert.ok(!/pid 7001/.test(page), "a copy that can't be fully read is omitted, not guessed");
  assert.equal(copyLogs(t2).length, 1);
});

test("the diagnostics change no threshold and signal nothing", () => {
  const block = probeBlock();
  assert.match(block, /PC_HANDOVER_GRACE_S=300\n/, "grace window is unchanged");
  assert.match(block, /"\$ATTEMPT" -ge 2 \] && incident_should_alert "phone-channel-duplicate" 3600 3 21600/);
  assert.equal((block.match(/^\s*kill\s/gm) || []).length, 2, "only the orphan reaper's TERM and KILL");
  const helpers = block.slice(block.indexOf("_pc_clean() {"), block.indexOf("PC_PIDS=$(pgrep")).replace(/#.*$/gm, "");
  assert.ok(helpers.length > 0 && !/\bkill\b|\brm\b|\btouch\b/.test(helpers), "the helpers only read");
});
