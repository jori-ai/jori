// party-threads — what was said with a named person or organization, from the
// logs already on disk: iMessage, WhatsApp and Slack (both directions) and the
// owner's sent mail (data/email-sent.jsonl).
//
// Harness W10 ("know before asking"): before Jori asks the owner about a
// case, a person or a status, the gate reads the threads with the other party.
// The 2026-12-05 miss: a question about a bank upload and an insurer escalation
// whose answers sat in messages the owner had already sent.
//
// Rule #0b: code does not pick the words. The parties come from the model
// (hum-resolve-first's `look_further.people`); code only matches those names,
// case-insensitive, against a row's chat name, sender, recipients, subject and
// text, and bounds the volume by time and count. Read-only, no network, and
// fail-open: any error is an empty result.

import fs from "node:fs";
import { createRequire } from "node:module";
import { paths as messagePaths, windowRows } from "./live-messages.mjs";

const require = createRequire(import.meta.url);
const { installTools } = require("./root.cjs");

export const PARTY = Object.freeze({ people: 3, name_chars: 60, days: 60, per_party: 12, cap: 9000, text: 280, mail_tail: 4 * 1024 * 1024 });

/** Model-chosen names → up to PARTY.people trimmed, distinct names of 3+ characters. */
export function normalizePeople(raw) {
  const seen = new Set();
  const out = [];
  for (const s of Array.isArray(raw) ? raw : []) {
    const t = typeof s === "string" ? s.trim().replace(/\s+/g, " ").slice(0, PARTY.name_chars) : "";
    if (t.length < 3 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= PARTY.people) break;
  }
  return out;
}

const oneLine = (s, n = PARTY.text) => String(s || "").split("\n").map((x) => x.trim()).filter(Boolean).join(" / ").slice(0, n);
const day = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

function sentMailRows(file, startMs, endMs, bytes = PARTY.mail_tail) {
  let buf;
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, "r");
    try {
      const len = Math.min(bytes, st.size);
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
    } finally { fs.closeSync(fd); }
  } catch { return []; }
  const lines = buf.toString("utf8").split("\n");
  if (buf.length >= bytes) lines.shift();
  const out = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    const ms = Date.parse(e.ts || "");
    if (!(ms >= startMs && ms < endMs)) continue;
    out.push({ channel: "email", ms, chat: e.subject || "(no subject)", to: [e.to, e.cc].filter(Boolean).join(", "), from_me: e.from_me !== false, who: e.from_me !== false ? null : e.from, text: e.text || "" });
  }
  return out;
}

const LABEL = { imessage: "iMessage", whatsapp: "WhatsApp", slack: "Slack", email: "Email" };

/**
 * Rows that name any of `people`, newest PARTY.per_party per party, as one
 * bounded text block, or {error}. `ownerLabel` names the owner's own lines.
 */
export function partyThreads({ people, nowMs = Date.now(), days = PARTY.days, ownerLabel = "the owner", p = messagePaths(), sentLog = process.env.PARTY_THREADS_SENT_LOG || installTools("data", "email-sent.jsonl") } = {}) {
  try {
    const names = normalizePeople(people);
    if (!names.length) return { error: "no names" };
    const w = { startMs: nowMs - days * 86_400_000, endMs: nowMs + 1 };
    const rows = [...windowRows(w, p).rows, ...sentMailRows(sentLog, w.startMs, w.endMs)];
    const blocks = [];
    let total = 0;
    for (const name of names) {
      const n = name.toLowerCase();
      const hits = rows
        .filter((r) => [r.chat, r.who, r.to, r.text].some((f) => typeof f === "string" && f.toLowerCase().includes(n)))
        .sort((a, b) => a.ms - b.ms)
        .slice(-PARTY.per_party);
      if (!hits.length) { blocks.push(`## ${name}\n(nothing in the last ${days} days of messages or sent mail)`); continue; }
      total += hits.length;
      const lines = hits.map((r) => {
        const where = `${LABEL[r.channel] || r.channel} · ${oneLine(r.chat, 80)}${r.is_group ? " (group)" : ""}`;
        const who = r.from_me ? `${ownerLabel} wrote${r.to ? ` to ${oneLine(r.to, 100)}` : ""}` : `${r.who || "someone"} wrote`;
        return `- [${day(r.ms)}] ${where}: ${who}: ${oneLine(r.text)}`;
      });
      blocks.push(`## ${name}\n${lines.join("\n")}`);
    }
    if (!total) return { error: `nothing naming ${names.join(", ")} in ${days} days` };
    const text = blocks.join("\n\n");
    return { text: text.length > PARTY.cap ? `${text.slice(0, PARTY.cap)}\n(cut)` : text, matched: total };
  } catch (e) {
    return { error: String(e?.message || e).slice(0, 120) };
  }
}
