"use strict";
// fix-commit — what the self-improve jobs write when they commit a change.
//
// The code repo is published, so its commit message says only which code changed
// and a reference. Why it changed (the card's summary and explanation) is written
// to data/commit-notes.jsonl, which stays on this installation. Readers that want
// the reason (the daily summary) look it up by the reference.
//
//   "self-improve: approved fix 1a2b3c4d — lib/a.mjs and 2 more files"
//   "[auto-impl] change 9f8e7d6c — bin/b"

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { installTools } = require("./root.cjs");

const TAGS = { approved: "self-improve: approved fix", auto: "[auto-impl] change" };
const notesFile = () => process.env.JORI_COMMIT_NOTES || installTools("data", "commit-notes.jsonl");

/** A short reference for a card or change: nothing readable in it. */
function refOf(id) {
  return createHash("sha256").update(String(id)).digest("hex").slice(0, 10);
}

/** The fixed start of the message, enough to find the commit again. */
function commitKey(kind, id) {
  return `${TAGS[kind]} ${refOf(id)}`;
}

/** Paths git ignores belong to the installation, so they are not named. */
function publicPaths(files, root) {
  if (!files.length) return [];
  let ignored;
  try {
    ignored = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], { cwd: root, input: files.join("\n"), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
  } catch (e) {
    if (e.status !== 1) return []; // couldn't tell: name none
    ignored = "";
  }
  const skip = new Set(ignored.split("\n").filter(Boolean));
  return files.filter((f) => !skip.has(f));
}

function commitMessage(kind, id, files, root) {
  const named = publicPaths([...(files || [])], root);
  const rest = (files || []).length - 1;
  const what = !named.length ? "" : ` — ${named[0]}${rest > 0 ? ` and ${rest} more file${rest > 1 ? "s" : ""}` : ""}`;
  return commitKey(kind, id) + what;
}

/** Keep the reason here. Never throws: a lost note must not stop a fix. */
function writeNote(id, { subject, body = "" }) {
  try {
    fs.appendFileSync(notesFile(), `${JSON.stringify({ ref: refOf(id), at: new Date().toISOString(), subject, ...(body ? { body } : {}) })}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}

/** ref → the last note written for it. */
function readNotes() {
  const out = new Map();
  let text = "";
  try { text = fs.readFileSync(notesFile(), "utf8"); } catch { return out; }
  for (const l of text.split("\n")) {
    try { const n = JSON.parse(l); if (n.ref) out.set(n.ref, n); } catch { /* a cut-off line */ }
  }
  return out;
}

/** A commit subject with its reason put back, for private use. Any other subject comes back as it is. */
function privateSubject(subject, notes = readNotes()) {
  const s = String(subject || "");
  for (const t of Object.values(TAGS)) {
    if (s.startsWith(`${t} `)) return notes.get(s.slice(t.length + 1).split(" ")[0])?.subject || s;
  }
  return s;
}

module.exports = { commitKey, commitMessage, publicPaths, writeNote, readNotes, privateSubject, refOf };
