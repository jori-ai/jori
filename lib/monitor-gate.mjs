// monitor-gate — wake the model only when a cheap check's output changed.
//
// Adapted from Hermes Agent's monitor cron jobs (NousResearch/hermes-agent,
// MIT, cron/monitor.py). A polling job runs a cheap command first (a script, a
// curl, a DB query) and hashes its EXACT stdout. Same hash as the last run that
// woke the model → skip the model. Changed or first run → run the model with a
// capped unified diff and the new output. The cheap command failing → run the
// model as before (fail open) and keep the old hash. The new hash is committed
// only after the job succeeds (`commit`), so a failed job sees the change again
// on its next tick.
//
// Scripts must print stable output (no timestamps) or every run looks changed.
// State: data/monitor-gate/<key>/ — committed.json {hash, at}, staged.json,
// last_output.txt (the committed output, for the diff), staged_output.txt, diff.txt.
//
// Not wired to any job yet (2026-12-19). Use from a trigger:
//   if ! out=$(~/Dev/jori/bin/monitor-gate check --key festival-watch -- ./bin/festival-scan --list); then
//     exit 0                                   # no change: nothing for the model to do
//   fi
//   … run the model with $out's diff=/output= paths …
//   ~/Dev/jori/bin/monitor-gate commit --key festival-watch   # after the job succeeded

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

export const MAX_DIFF_CHARS = 4000;
export const MAX_OUTPUT_CHARS = 8000;

const KEY_OK = /^[a-z0-9][a-z0-9._-]{0,80}$/i;

export function dirFor(root, key) {
  if (!KEY_OK.test(key)) throw new Error(`monitor-gate: bad key "${key}"`);
  return path.join(root, "data", "monitor-gate", key);
}
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const writeAtomic = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.${process.pid}.tmp`, s); fs.renameSync(`${f}.${process.pid}.tmp`, f); };
export const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Minimal line diff (LCS) as unified-ish text: "-old" / "+new" lines, capped. */
export function lineDiff(a, b, cap = MAX_DIFF_CHARS) {
  const A = a.split("\n"), B = b.split("\n");
  if (A.length * B.length > 4_000_000) {
    const out = `--- previous (${A.length} lines)\n+++ current (${B.length} lines)\n(too large to diff; see the full output)`;
    return out.slice(0, cap);
  }
  const L = Array.from({ length: A.length + 1 }, () => new Int32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) { i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) out.push(`-${A[i++]}`); else out.push(`+${B[j++]}`);
  }
  while (i < A.length) out.push(`-${A[i++]}`);
  while (j < B.length) out.push(`+${B[j++]}`);
  let text = out.join("\n");
  if (text.length > cap) text = text.slice(0, cap) + `\n… (diff cut at ${cap} chars)`;
  return text;
}

/**
 * Run the cheap command and decide.
 * @returns {{run: boolean, reason: "first"|"changed"|"unchanged"|"source_failed", diff?: string, output?: string}}
 */
export function check({ root, key, cmd, timeoutS = 60 }) {
  const dir = dirFor(root, key);
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8", timeout: timeoutS * 1000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { run: true, reason: "source_failed", error: r.error ? r.error.message : `exit ${r.status}: ${(r.stderr || "").slice(0, 300)}` };
  const outText = r.stdout || "";
  const hash = sha(outText);
  const committed = readJson(path.join(dir, "committed.json"));
  if (committed && committed.hash === hash) return { run: false, reason: "unchanged" };
  let prev = "";
  try { prev = fs.readFileSync(path.join(dir, "last_output.txt"), "utf8"); } catch {}
  const diff = committed ? lineDiff(prev, outText) : "(first run: no previous output)";
  writeAtomic(path.join(dir, "staged.json"), JSON.stringify({ hash, at: new Date().toISOString() }) + "\n");
  writeAtomic(path.join(dir, "staged_output.txt"), outText);
  writeAtomic(path.join(dir, "diff.txt"), diff);
  writeAtomic(path.join(dir, "output.txt"), outText.length > MAX_OUTPUT_CHARS ? outText.slice(0, MAX_OUTPUT_CHARS) + `\n… (output cut at ${MAX_OUTPUT_CHARS} chars)` : outText);
  return { run: true, reason: committed ? "changed" : "first", diff: path.join(dir, "diff.txt"), output: path.join(dir, "output.txt") };
}

/** Make the staged hash the baseline (call after the job succeeded). */
export function commit({ root, key }) {
  const dir = dirFor(root, key);
  const staged = readJson(path.join(dir, "staged.json"));
  if (!staged) return false;
  try { fs.copyFileSync(path.join(dir, "staged_output.txt"), path.join(dir, "last_output.txt")); } catch { return false; }
  writeAtomic(path.join(dir, "committed.json"), JSON.stringify({ hash: staged.hash, at: new Date().toISOString() }) + "\n");
  try { fs.unlinkSync(path.join(dir, "staged.json")); } catch {}
  return true;
}

export function logRun(root, row) {
  try {
    const f = path.join(root, "data", "logs", "monitor-gate.jsonl");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n");
  } catch {}
}
