// wechat-channel core: the pure half. Turns one reading of WeChat's window
// (wxread.swift) into chat rows, and two readings into new messages.
//
// WeChat for Mac gives Accessibility nothing but its menus, so the chat list is
// read from a picture. What that means for every row logged here:
//   - the text is the list's one-line PREVIEW (cut when long), read by OCR;
//   - several messages in one chat between two readings show only the last;
//   - who wrote it is inferred: an unread badge means someone else did. With no
//     badge it is probably the user's own, but could be one they read on the
//     phone first. So `from_me` is a guess (`from_me_inferred`), and nothing may
//     treat a WeChat row as the user's instruction (no @-mention handling).

import { createHash } from "node:crypto";

// Chat list geometry, points, WeChat 4.2 (rows are a fixed height).
export const LIST = { left: 110, right: 300, top: 60, row: 65 };

// Letters and digits of any script, so a reading slip in spacing, punctuation or emoji changes nothing.
export const fold = (s) => (String(s || "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]/gu) || []).join(""); // lang-regex-ok: character classes, not words

/** Stable id of a chat from its displayed name (there is no real id on screen). */
export const chatId = (name) => `wechat:${createHash("sha256").update(fold(name) || String(name)).digest("hex").slice(0, 16)}`;

/** The chat rows on screen, top first: { name, preview, time, unread }. */
export function parseList(reading) {
  const rows = new Map();
  for (const l of reading.lines || []) {
    if (l.x < LIST.left || l.x >= LIST.right || l.y < LIST.top) continue;
    const i = Math.floor((l.y - LIST.top) / LIST.row);
    if (!rows.has(i)) rows.set(i, []);
    rows.get(i).push({ ...l, dy: l.y - LIST.top - i * LIST.row });
  }
  const out = [];
  for (const [i, ls] of [...rows].sort((a, b) => a[0] - b[0])) {
    const upper = ls.filter((l) => l.dy < 25).sort((a, b) => a.x - b.x);
    const lower = ls.filter((l) => l.dy >= 25).sort((a, b) => a.x - b.x);
    const name = upper.filter((l) => l.x < 200).map((l) => l.text).join(" ").trim();
    if (!name) continue;
    const top = LIST.top + i * LIST.row;
    out.push({
      name, id: chatId(name), index: i,
      time: upper.filter((l) => l.x >= 200).map((l) => l.text).join(" ").trim() || null,
      preview: lower.map((l) => l.text).join(" ").trim() || null,
      unread: (reading.badges || []).some((y) => y >= top - 5 && y < top + 30),
    });
  }
  return out;
}

/** Is this a reading of the chat list at all (not the login or a blank window)? */
export const looksLikeList = (reading, rows) => rows.length > 0 && (reading.lines || []).some((l) => l.y < LIST.top && l.x >= 80 && l.x < LIST.right);

/**
 * New messages between the remembered rows and this reading.
 * `seen`: { <chat id>: { key, unread } }. A row is new when its preview text
 * changed (OCR jitter folded away), or the same text came with a new time and a
 * newly lit badge. A chat whose name reads slightly differently after the screen's
 * resolution changed (same preview and time as a chat no longer in the list) is
 * remembered under its new id, not logged again. With no `seen` (first start) everything is only remembered.
 */
export function diffRows(seen, rows) {
  const next = { ...(seen || {}) };
  const fresh = [];
  const shown = new Set(rows.map((r) => r.id));
  for (const r of rows) {
    if (!r.preview) continue;
    const key = fold(r.preview) || r.preview;
    const was = next[r.id];
    const repeat = was && was.key === key && r.unread && !was.unread && fold(r.time) !== fold(was.time);
    const reread = !was && r.time && Object.entries(next).some(([id, s]) => !shown.has(id) && s.key === key && fold(s.time) === fold(r.time));
    if (seen && !reread && (!was || was.key !== key || repeat)) fresh.push(r);
    next[r.id] = { key, unread: r.unread, time: r.time };
  }
  return { fresh, seen: next };
}

/** One inbox row for a fresh chat row. */
export function inboxEntry(r, now = new Date()) {
  const ts = now.toISOString();
  const fromMe = !r.unread;
  return {
    ts, logged_at: ts, kind: "message", source: "screen",
    message_id: `${r.id}:${now.getTime()}`, chat_id: r.id, chat_name: r.name, is_group: false,
    from_me: fromMe, from_me_inferred: true,
    sender: fromMe ? "me" : r.name, sender_name: fromMe ? null : r.name,
    text: r.preview, preview: true, shown_time: r.time,
  };
}
