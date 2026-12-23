"use strict";
// day-messages — the day's iMessage, WhatsApp and Slack messages for the daily
// summary harvest (lib/daily-summary-harvest.js), both directions,
// 1:1 and groups.
//
// The daily summary includes all relevant messages. Which messages are
// relevant is the narrator's reading (Rule #0b), so code
// hands it the day's conversations and only bounds the volume by STRUCTURE:
//   - every 1:1 conversation, up to DIRECT_MAX messages per chat;
//   - a group the user wrote in that day: up to GROUP_ACTIVE_MAX (the user's own always kept);
//   - a group the user only read: its last GROUP_PASSIVE_MAX messages;
//   - reactions, protocol rows, story/status broadcasts and newsletters dropped.
// Whatever the caps cut is counted in `dropped`, never hidden.
//
// Sources (each fail-open with its own error):
//   imessage  ~/Library/Messages/chat.db via imessage-db.js (decodes attributedBody)
//   whatsapp  data/whatsapp-inbox.jsonl (gateway log; the user's own phone-typed
//             messages are logged as from_me, Jori's sends as kind "sent")
//   slack     data/slack-inbox.jsonl (slack-channel socket log)

const fs = require("fs");
const { spawnSync } = require("child_process");
const path = require("path");
const { installTools } = require("./root.cjs");
const { port } = require("./ports.cjs");

const DATA = installTools("data");
const WECHAT_INBOX = process.env.DAY_MESSAGES_WECHAT_INBOX || path.join(DATA, "wechat-inbox.jsonl");
const WA_INBOX = process.env.DAY_MESSAGES_WA_INBOX || path.join(DATA, "whatsapp-inbox.jsonl");
const SLACK_INBOX = process.env.DAY_MESSAGES_SLACK_INBOX || path.join(DATA, "slack-inbox.jsonl");

const TEXT_MAX = 300;
const DIRECT_MAX = 80;
const GROUP_ACTIVE_MAX = 60;
const GROUP_PASSIVE_MAX = 12;

const inWindow = (ms, w) => Number.isFinite(ms) && ms >= w.startMs && ms < w.endMs;
const trim = (s) => String(s || "").trim().slice(0, TEXT_MAX);

// A text that is only a bracketed placeholder ("[reactionMessage]") carries no words.
function hasWords(text) {
  const t = String(text || "").trim();
  return !!t && !(t.startsWith("[") && t.endsWith("]") && !t.includes(" "));
}

function readJsonl(file, w) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  // Inbox logs are append-only and time-ordered; read the tail generously.
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const ms = Date.parse(r.ts);
    if (inWindow(ms, w)) out.push({ ...r, _ms: ms });
  }
  return out;
}

// ── per-source readers → uniform rows ──

function imessageRows(w, { chatDb } = {}) {
  const idb = require("./imessage-db.js");
  const db = chatDb || idb.openChatDb();
  try {
    const startNs = idb.msToAppleNs(w.startMs);
    const r = db.db.prepare("SELECT MIN(ROWID) - 1 AS r FROM message WHERE date >= ?").get(startNs);
    const from = Number(r?.r ?? db.maxRowid());
    const rows = [];
    let cursor = from;
    for (;;) {
      const batch = db.since(cursor, 1000);
      if (!batch.length) break;
      for (const m of batch) {
        cursor = m.rowid;
        const ms = Date.parse(m.ts);
        if (ms >= w.endMs) return rows;
        if (!inWindow(ms, w) || m.kind !== "message" || !hasWords(m.text)) continue;
        rows.push({ channel: "imessage", ms, chat_id: m.chat_id, chat: m.chat_name, is_group: m.is_group,
          from_me: m.from_me, who: m.from_me ? "me" : m.sender_name || m.sender, text: m.text });
      }
      if (batch.length < 1000) break;
    }
    return rows;
  } finally {
    if (!chatDb) db.close();
  }
}

// Group subjects from the live gateway (GET /groups), for rows logged before
// the gateway stored group_name. Empty when the runner is unreachable.
function liveGroupNames(url = process.env.WHATSAPP_RUNNER_URL || `http://localhost:${port("whatsapp")}`) {
  const out = new Map();
  try {
    const r = spawnSync("curl", ["-s", "-m", "5", `${url}/groups`], { encoding: "utf8" });
    for (const g of JSON.parse(r.stdout || "{}").groups || []) if (g.id && g.subject) out.set(g.id, g.subject);
  } catch {
    // runner down: rows keep their own group_name or the generic label
  }
  return out;
}

// `raw` (optional): inbox rows already read, each with `_ms` (lib/live-messages.mjs
// tail-reads the log on the chat hot path instead of reading the whole file).
function whatsappRows(w, { file = WA_INBOX, groupNames = null, raw: given = null } = {}) {
  const raw = given || readJsonl(file, w);
  const needNames = raw.some((r) => r.is_group && !r.group_name);
  const subjects = groupNames || (needNames ? liveGroupNames() : new Map());
  // A 1:1 chat's name is the other person's push name, seen on their own rows.
  const nameOf = new Map();
  for (const r of raw) if (!r.is_group && !r.from_me && r.kind === "message" && r.sender_name) nameOf.set(r.chat_id, r.sender_name);
  const rows = [];
  for (const r of raw) {
    const chatId = String(r.chat_id || "");
    if (chatId === "status@broadcast" || chatId.endsWith("@newsletter")) continue;
    if (r.kind !== "message" && r.kind !== "sent") continue;
    if (!hasWords(r.text)) continue;
    const fromMe = r.kind === "sent" || r.from_me === true;
    const isGroup = r.is_group === true || chatId.endsWith("@g.us");
    rows.push({ channel: "whatsapp", ms: r._ms, chat_id: chatId,
      chat: isGroup ? r.group_name || subjects.get(chatId) || "a WhatsApp group" : nameOf.get(chatId) || chatId.split("@")[0],
      is_group: isGroup, from_me: fromMe, who: fromMe ? (r.kind === "sent" ? `${require("./instance.cjs").assistantName()} (as me)` : "me") : r.sender_name || r.sender,
      text: r.text });
  }
  return rows;
}

// wechat-inbox.jsonl: the WeChat channel's log. Every row carries its chat_name.
function wechatRows(w, { file = WECHAT_INBOX, raw: given = null } = {}) {
  const rows = [];
  for (const r of given || readJsonl(file, w)) {
    if (r.kind !== "message" && r.kind !== "sent") continue;
    if (!hasWords(r.text)) continue;
    const fromMe = r.kind === "sent" || r.from_me === true;
    const isGroup = r.is_group === true;
    rows.push({ channel: "wechat", ms: r._ms, chat_id: String(r.chat_id || r.chat_name || ""),
      chat: r.chat_name || (isGroup ? "a WeChat group" : r.sender_name) || "a WeChat chat",
      is_group: isGroup, from_me: fromMe,
      who: fromMe ? (r.kind === "sent" ? `${require("./instance.cjs").assistantName()} (as me)` : "me") : r.sender_name || r.sender || (isGroup ? "someone" : r.chat_name),
      text: r.text });
  }
  return rows;
}

function slackRows(w, { file = SLACK_INBOX, raw: given = null } = {}) {
  const rows = [];
  const raw = given || readJsonl(file, w);
  // A DM's name is the other person, seen on their own rows.
  const dmName = new Map();
  for (const r of raw) if (r.channel_type === "im" && !r.from_me && r.user_name) dmName.set(r.channel_id, r.user_name);
  for (const r of raw) {
    if (r.kind && r.kind !== "message" && r.kind !== "sent") continue;
    if (!hasWords(r.text)) continue;
    const type = r.channel_type || "";
    const isGroup = type !== "im";
    const fromMe = r.kind === "sent" || r.from_me === true;
    const chat = type === "im" ? dmName.get(r.channel_id) || (fromMe ? null : r.user_name) || r.channel_name || "a DM"
      : type === "mpim" ? r.channel_name || "a group DM"
      : r.channel_name ? `#${r.channel_name}` : "a Slack conversation";
    rows.push({ channel: "slack", ms: r._ms, chat_id: r.channel_id || chat, chat, is_group: isGroup,
      from_me: fromMe, who: fromMe ? "me" : r.user_name || r.user_id, text: r.text });
  }
  return rows;
}

// ── volume bounds (structure only) ──

function bound(rows, caps = {}) {
  const { direct = DIRECT_MAX, groupActive = GROUP_ACTIVE_MAX, groupPassive = GROUP_PASSIVE_MAX } = caps;
  const byChat = new Map();
  for (const r of rows) {
    const k = `${r.channel}:${r.chat_id}`;
    if (!byChat.has(k)) byChat.set(k, []);
    byChat.get(k).push(r);
  }
  const kept = [];
  let dropped = 0;
  for (const list of byChat.values()) {
    list.sort((a, b) => a.ms - b.ms);
    const group = list[0].is_group;
    const active = list.some((r) => r.from_me);
    const cap = !group ? direct : active ? groupActive : groupPassive;
    if (list.length <= cap) { kept.push(...list); continue; }
    // Keep the user's own, then the most recent others up to the cap.
    const mine = list.filter((r) => r.from_me);
    const others = list.filter((r) => !r.from_me).slice(-Math.max(0, cap - mine.length));
    const pick = [...mine, ...others].sort((a, b) => a.ms - b.ms);
    dropped += list.length - pick.length;
    kept.push(...pick);
  }
  return { kept, dropped };
}

/**
 * The day's messages as harvest facts, plus counts and per-source errors.
 * @param w day window {startMs, endMs}
 * @param sources test stubs: { imessage, whatsapp, wechat, slack } each (w) => rows
 * @param caps per-chat bounds { direct, groupActive, groupPassive } (message-digest
 *   reads more of each group than the daily summary does)
 */
function dayMessages(w, sources = {}, caps = {}) {
  const errors = {};
  const all = [];
  const counts = {};
  const read = (name, fn) => {
    try {
      const rows = fn(w) || [];
      counts[name] = rows.length;
      all.push(...rows);
    } catch (e) {
      errors[name] = String(e.message || e).slice(0, 200);
    }
  };
  read("imessage", sources.imessage || imessageRows);
  read("whatsapp", sources.whatsapp || whatsappRows);
  read("wechat", sources.wechat || wechatRows);
  read("slack", sources.slack || slackRows);
  const { kept, dropped } = bound(all, caps);
  const facts = kept
    .sort((a, b) => a.ms - b.ms)
    .map((r) => ({ kind: "message", at: new Date(r.ms).toISOString(), ms: r.ms, channel: r.channel,
      chat: r.chat, chat_id: r.chat_id, is_group: r.is_group, from_me: r.from_me, who: r.who, text: trim(r.text) }));
  return { facts, counts: { ...counts, kept: facts.length, dropped }, errors };
}

// ── links sent just before the day ──
//
// The day window starts at midnight, so a place a person sent the evening before
// (a bare restaurant link) is never in the day's messages; when the user later
// says "the place Sam sent me", nothing could be matched to it. Code collects, by structure only (the message has a link, it was sent in
// the hours before the window), and gives each link the page's own title; which
// link a later sentence means is the narrator's reading.

const LOOKBACK_HOURS = 36;
const LOOKBACK_MAX = 20;
const LOOKBACK_PER_CHAT = 3;
const LINK_TITLE_TIMEOUT_MS = 5000;

// A link is machine structure, not language.
const urlsIn = (text) => [...new Set(String(text || "").match(/https?:\/\/[^\s<>"')\]|]+/g) || [])]; // lang-regex-ok: pulling a URL out of text is structure (Slack's "<url|label>" ends at the pipe)
const withoutAttachmentMarkers = (text) => String(text || "").replace(/\[file:[^\]]*\]/g, "").replace(/\s+/g, " ").trim(); // lang-regex-ok: drops the "[file: …]" placeholders chat.db leaves for attachments

// The page's own title via bin/og-card (same fetcher the emails use); "" when
// the page does not answer, so a dead link costs a title, never the harvest.
function linkTitle(url) {
  try {
    const r = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "og-card"), "--json", "--timeout", String(LINK_TITLE_TIMEOUT_MS), url],
      { encoding: "utf8", timeout: LINK_TITLE_TIMEOUT_MS + 3000 });
    const meta = JSON.parse(r.stdout || "{}");
    return meta.ok ? String(meta.title || "").trim().slice(0, 160) : "";
  } catch {
    return "";
  }
}

/**
 * Messages with a link from the `hours` before the window opens, newest `max`
 * kept, oldest first, each link with its page title.
 * @param w day window {startMs, endMs}
 * @param sources test stubs, as dayMessages
 * @param opts { hours, max, titleOf }
 */
function lookbackLinks(w, sources = {}, { hours = LOOKBACK_HOURS, max = LOOKBACK_MAX, perChatMax = LOOKBACK_PER_CHAT, titleOf = linkTitle } = {}) {
  const lw = { startMs: w.startMs - hours * 3600 * 1000, endMs: w.startMs };
  const errors = {};
  const rows = [];
  const readers = [["imessage", sources.imessage || imessageRows], ["whatsapp", sources.whatsapp || whatsappRows], ["wechat", sources.wechat || wechatRows], ["slack", sources.slack || slackRows]];
  for (const [name, fn] of readers) {
    try { rows.push(...(fn(lw) || [])); } catch (e) { errors[name] = String(e.message || e).slice(0, 200); }
  }
  const titles = new Map();
  const titleFor = (u) => { if (!titles.has(u)) titles.set(u, titleOf(u)); return titles.get(u); };
  // People send places, not bots: a Slack channel ("#alerts") is dropped, and no
  // single chat may fill the list (a group that pastes links all day).
  const perChat = new Map();
  const facts = rows
    .filter((r) => !(r.channel === "slack" && String(r.chat || "").startsWith("#")))
    .map((r) => ({ r, urls: urlsIn(r.text) }))
    .filter((x) => x.urls.length)
    .sort((a, b) => b.r.ms - a.r.ms)
    .filter(({ r }) => { const k = `${r.channel}:${r.chat_id}`; const n = (perChat.get(k) || 0) + 1; perChat.set(k, n); return n <= perChatMax; })
    .slice(0, max)
    .sort((a, b) => a.r.ms - b.r.ms)
    .map(({ r, urls }) => ({ kind: "lookback_link", at: new Date(r.ms).toISOString(), ms: r.ms, channel: r.channel,
      chat: r.chat, chat_id: r.chat_id, is_group: r.is_group, from_me: r.from_me, who: r.who,
      text: trim(withoutAttachmentMarkers(r.text)), links: urls.map((url) => ({ url, title: titleFor(url) })) }));
  return { facts, errors };
}

module.exports = { dayMessages, bound, whatsappRows, wechatRows, slackRows, imessageRows, hasWords, lookbackLinks, linkTitle, urlsIn,
  TEXT_MAX, DIRECT_MAX, GROUP_ACTIVE_MAX, GROUP_PASSIVE_MAX, LOOKBACK_HOURS, LOOKBACK_MAX, LOOKBACK_PER_CHAT };
