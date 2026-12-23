// messages-unanswered — the pure half of the `messages_unanswered` hum lane
// (agent/scripts/hum-harvesters/messages_unanswered.mjs).
//
// From the message-alert log (lib/message-alert.mjs, every inbound text judged
// urgent / important / normal the moment it arrived), pick the message that is
// still waiting on the user: judged `important` or `urgent`, at least
// MIN_AGE_MIN old (time to answer it themselves first), at most MAX_AGE_H old,
// and with nothing the user (or Jori as the user) sent in that chat after it.
// An `urgent` message past 24 h is left to bin/message-followup, which owns
// that ask. One candidate per tick: urgent before important, then the oldest
// waiting; the others ride along in `open` so the hum model sees the backlog.
//
// Structure only (Rule #0b): the judge's level, ages, chat ids and who sent
// what. What the message means and what would help is the hum model's reading.

import fs from "node:fs";
import path from "node:path";
import { INBOXES, answered, WAIT_MS } from "./message-followup.mjs";

export const TOPIC = "messages_unanswered";
export const MIN_AGE_MIN = 30;
export const MAX_AGE_H = 36;
export const LEVELS = new Set(["important", "urgent"]);
const TAIL_BYTES = 4 * 1024 * 1024;
const RECENT_N = 6;
const LABEL = { imessage: "iMessage", whatsapp: "WhatsApp", wechat: "WeChat", slack: "Slack" };

/** The last `bytes` of a JSONL file as parsed rows (a cut first line dropped). */
export function tailJsonl(file, bytes = TAIL_BYTES) {
  let buf;
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, "r");
    try {
      const len = Math.min(bytes, st.size);
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const lines = buf.toString("utf8").split("\n");
  if (buf.length >= bytes) lines.shift();
  return lines.flatMap((l) => {
    if (!l) return [];
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}

const sentMs = (r) => Date.parse(r.sent_at || r.ts);

/** Judged rows that are candidates by level and age, newest judgment per message. */
export function waitingRows(logRows, now = Date.now()) {
  const byKey = new Map();
  for (const r of logRows) {
    if (!LEVELS.has(r.level) || !r.chat_id || !r.message_id) continue;
    const age = now - sentMs(r);
    if (!Number.isFinite(age) || age < MIN_AGE_MIN * 60e3 || age > MAX_AGE_H * 3600e3) continue;
    if (r.level === "urgent" && age >= WAIT_MS) continue; // bin/message-followup asks about these
    byKey.set(`${r.channel}:${r.message_id}`, r);
  }
  return [...byKey.values()];
}

/** The chat's last few messages up to and including the waiting one (oldest first). */
export function recentInChat(row, inboxRows, chatKey, n = RECENT_N) {
  const upTo = sentMs(row) + 1000;
  return inboxRows
    .filter((r) => r[chatKey] === row.chat_id && r.kind !== "edit" && r.kind !== "delete" && r.text && Date.parse(r.ts) <= upTo)
    .slice(-n)
    .map((r) => ({
      at: r.ts,
      who: r.from_me || r.kind === "sent" ? "me" : r.sender_name || r.user_name || r.sender || r.user_id || "someone",
      text: String(r.text).slice(0, 220),
    }));
}

function ageWords(ms) {
  const min = Math.round(ms / 60e3);
  if (min < 90) return `${min} min`;
  const h = Math.round(min / 60);
  return `${h} h`;
}

/**
 * The hum candidate, or null. `tools` is the tools dir (data/ under it).
 * `read(file)` returns a JSONL file's rows (tests stub it).
 */
export function pickUnanswered({ tools, now = Date.now(), read = tailJsonl } = {}) {
  const waiting = waitingRows(read(path.join(tools, "data/message-alert-log.jsonl")), now);
  if (!waiting.length) return null;
  const inboxes = new Map();
  const inbox = (ch) => {
    if (!inboxes.has(ch)) inboxes.set(ch, INBOXES[ch] ? read(path.join(tools, INBOXES[ch].file)) : []);
    return inboxes.get(ch);
  };
  const open = waiting.filter((r) => INBOXES[r.channel] && !answered(r, inbox(r.channel), INBOXES[r.channel].chatKey));
  if (!open.length) return null;
  // One per chat: its oldest waiting message (what the user has not answered since).
  const perChat = new Map();
  for (const r of open.sort((a, b) => sentMs(a) - sentMs(b))) {
    const k = `${r.channel}:${r.chat_id}`;
    if (!perChat.has(k)) perChat.set(k, r);
  }
  const ranked = [...perChat.values()].sort((a, b) =>
    (a.level === "urgent" ? 0 : 1) - (b.level === "urgent" ? 0 : 1) || sentMs(a) - sentMs(b));
  const top = ranked[0];
  const age = now - sentMs(top);
  const where = top.is_group && top.chat ? ` in ${top.chat}` : "";
  const label = LABEL[top.channel] || top.channel;
  return {
    topic: TOPIC,
    signal: `${top.from || top.chat || "Someone"}${where} (${label}, ${ageWords(age)} ago) is still waiting on a reply: "${String(top.text || "").slice(0, 160)}"`,
    // Below the 0.9 bypass on purpose: hum's dedup, budget and quiet rules all apply.
    urgency: top.level === "urgent" ? 0.75 : Math.min(0.65, 0.45 + 0.01 * (age / 3600e3)),
    freshness_min: Math.round(age / 60e3),
    dedup_key: `${TOPIC}:${top.channel}:${top.message_id}`,
    supporting_data: {
      evidence_as_of: top.sent_at || null,
      channel: top.channel,
      chat: top.chat || null,
      chat_id: top.chat_id,
      is_group: !!top.is_group,
      from: top.from || null,
      level: top.level,
      sent_at: top.sent_at || null,
      text: top.text || "",
      recent: recentInChat(top, inbox(top.channel), INBOXES[top.channel].chatKey),
      open_count: ranked.length,
      open: ranked.slice(1, 5).map((r) => ({ channel: r.channel, from: r.from, chat: r.is_group ? r.chat : null, level: r.level, sent_at: r.sent_at, text: String(r.text || "").slice(0, 120) })),
    },
  };
}
