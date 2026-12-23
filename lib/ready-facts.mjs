// ready-facts — facts a chat turn needs at once, kept ready on this machine's disk.
//
// A turn must not wait on the network for context. A background job
// (bin/ready-facts refresh, every minute) builds each fact and writes it here; the
// turn only reads a file. General on purpose: a fact is { name, person, build,
// check?, maxAgeMs? } and knows nothing about chat.
//
//   build()  → the data (JSON). Throws when it can't be read properly: the last good
//              copy then stays, and its age keeps growing.
//   check()  → optional and cheap: a string that changes when the data does. Same string
//              → nothing is rebuilt until `maxAgeMs` has passed since the last build.
//
// Rules:
//   1. One file per name AND person, and both are written inside it. Reading needs both
//      and returns null unless they match: never someone else's copy, never a default.
//   2. Readable by this user only, written to a temp file and renamed, under data/.cache
//      (outside git).
//   3. Nothing relative to "now" goes in the data. "Today", "in 3 days" and "still fresh
//      enough" are worked out by the reader.
//   4. `age_ms` counts from when the data was last known to be current: built, or
//      checked and found unchanged (the file's mtime).

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { writeFileAtomic } = require("./atomic-write.js");

const FORMAT = 1;
const REBUILD_MS = 10 * 60_000;

const who = (person) => (typeof person === "string" ? person.trim().toLowerCase() : "");
const baseDir = () => process.env.JORI_READY_FACTS_DIR || require("./root.cjs").installTools("data", ".cache", "ready-facts");

function fileFor(name, person, dir = baseDir()) {
  if (!name || !who(person)) return null;
  const key = createHash("sha256").update(`${name}\n${who(person)}`).digest("hex").slice(0, 24);
  return path.join(dir, `${key}.json`);
}

const memo = new Map(); // file → { stamp, fact }: a long-running reader parses each copy once

/** The ready copy for exactly this person, or null. `{ data, version, built_at, current_at, age_ms }` */
export function readFact(name, person, { dir, now = Date.now() } = {}) {
  const file = fileFor(name, person, dir);
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    const stamp = `${st.ino}:${st.size}:${st.birthtimeMs}`; // a new copy is a new file; a check only moves its mtime
    let kept = memo.get(file);
    if (kept?.stamp !== stamp) {
      const fact = JSON.parse(fs.readFileSync(file, "utf8"));
      kept = { stamp, fact };
      memo.set(file, kept);
    }
    const f = kept.fact;
    if (f.format !== FORMAT || f.name !== name || f.person !== who(person)) return null;
    return { data: f.data, version: f.version, built_at: f.built_at, current_at: new Date(st.mtimeMs).toISOString(), age_ms: Math.max(0, now - st.mtimeMs) };
  } catch { return null; }
}

/** Bring one fact up to date. Never throws: { name, state: "built" | "current" | "failed", ms, error? } */
export async function refreshFact({ name, person, build, check = null, maxAgeMs = REBUILD_MS }, { dir, now = Date.now } = {}) {
  const t0 = now();
  const done = (state, more = {}) => ({ name, state, ms: now() - t0, ...more });
  const file = fileFor(name, person, dir);
  if (!file) return done("failed", { error: "a fact needs a name and a person" });
  try {
    // Taken BEFORE the build: a change made while building is seen by the next check.
    const version = check ? String(await check()) : null;
    const have = readFact(name, person, { dir });
    if (check && have && have.version === version && t0 - Date.parse(have.built_at) < maxAgeMs) {
      fs.utimesSync(file, new Date(t0), new Date(t0));
      return done("current");
    }
    const data = await build();
    // Another run that started later may have finished first: keep the newer one.
    const other = readFact(name, person, { dir });
    if (other && Date.parse(other.built_at) > t0) return done("current");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, JSON.stringify({ format: FORMAT, name, person: who(person), version, built_at: new Date(t0).toISOString(), data }), { mode: 0o600, fsync: false });
    fs.utimesSync(file, new Date(t0), new Date(t0));
    return done("built");
  } catch (e) {
    return done("failed", { error: String(e?.message || e).slice(0, 200) });
  }
}

let asked = 0;
/** Ask for a refresh in a process of its own, at most once every 30 s from here. Never waits, never throws. */
export function refreshSoon({ now = Date.now(), run = spawn } = {}) {
  if (process.env.JORI_READY_FACTS_OFF === "1" || now - asked < 30_000) return false;
  asked = now;
  try {
    const child = run(process.execPath, [require("./root.cjs").toolsPath("bin", "ready-facts"), "refresh"], { detached: true, stdio: "ignore", env: process.env });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch { return false; }
}
