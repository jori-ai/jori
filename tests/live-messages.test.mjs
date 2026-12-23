// lib/live-messages.mjs: every chat turn gets the iMessage / WhatsApp / Slack
// messages that arrived since the session's previous turn.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { liveMessagesTurn, turnWindow, formatBlock, tailRows, FIRST_WINDOW_H, MAX_WINDOW_H } from "../lib/live-messages.mjs";

const H = 3600e3;
const NOW = Date.parse("2023-12-04T15:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-msgs-"));
  const p = {
    imessage: path.join(dir, "imessage-inbox.jsonl"),
    whatsapp: path.join(dir, "whatsapp-inbox.jsonl"),
    wechat: path.join(dir, "wechat-inbox.jsonl"),
    slack: path.join(dir, "slack-inbox.jsonl"),
    state: path.join(dir, "state.json"),
    off: path.join(dir, ".off"),
    session: path.join(dir, "session.json"),
  };
  const write = (file, rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  write(p.imessage, [
    { ts: iso(NOW - 20 * H), kind: "message", chat_id: "im1", chat_name: "Alex", is_group: false, from_me: false, sender: "+1555", sender_name: "Alex", text: "too old for any window" },
    { ts: iso(NOW - 2 * H), kind: "message", chat_id: "im1", chat_name: "Alex", is_group: false, from_me: false, sender: "+1555", sender_name: "Alex", text: "Dinner at 8?" },
    { ts: iso(NOW - 2 * H + 60e3), kind: "reaction", chat_id: "im1", chat_name: "Alex", from_me: true, text: "Liked" },
    { ts: iso(NOW - 1 * H), kind: "message", chat_id: "im1", chat_name: "Alex", is_group: false, from_me: true, sender: "me", text: "Yes, see you there" },
  ]);
  write(p.whatsapp, [
    { ts: iso(NOW - 30 * 60e3), kind: "message", chat_id: "g1@g.us", is_group: true, group_name: "Book club", sender: "user@s.whatsapp.net", sender_name: "Sam", text: "Next meeting moves to Thursday" },
    { ts: iso(NOW - 25 * 60e3), kind: "message", chat_id: "status@broadcast", sender: "status", text: "a story post" },
  ]);
  write(p.wechat, [
    { ts: iso(NOW - 20 * 60e3), kind: "message", chat_id: "wx-driver", chat_name: "Driver", is_group: false, from_me: false, sender_name: "Driver", text: "Pickup at 8:45, ok?" },
    { ts: iso(NOW - 19 * 60e3), kind: "message", chat_id: "wx-driver", chat_name: "Driver", is_group: false, from_me: true, text: "Yes, thank you" },
    { ts: iso(NOW - 18 * 60e3), kind: "message", chat_id: "wx-driver", chat_name: "Driver", is_group: false, from_me: false, sender_name: "Driver", text: "[image]" },
  ]);
  write(p.slack, [
    { ts: iso(NOW - 10 * 60e3), kind: "message", channel_id: "D1", channel_type: "im", user_name: "Robin", text: "Can you review the deck today?" },
  ]);
  return { dir, p };
}

test("a new session's first turn reaches back FIRST_WINDOW_H hours", () => {
  const w = turnWindow(null, "s1", NOW);
  assert.equal(w.startMs, NOW - FIRST_WINDOW_H * H);
  assert.equal(w.fresh, true);
  const rotated = turnWindow({ session_id: "s0", through_ms: NOW - H }, "s1", NOW);
  assert.equal(rotated.startMs, NOW - FIRST_WINDOW_H * H);
});

test("the same session continues from the last block, never beyond MAX_WINDOW_H", () => {
  assert.equal(turnWindow({ session_id: "s1", through_ms: NOW - H }, "s1", NOW).startMs, NOW - H);
  assert.equal(turnWindow({ session_id: "s1", through_ms: NOW - 72 * H }, "s1", NOW).startMs, NOW - MAX_WINDOW_H * H);
});

test("the block carries every channel, both directions, and drops noise", () => {
  const { p } = fixture();
  fs.writeFileSync(p.session, JSON.stringify({ sessionId: "s1" }));
  const { block } = liveMessagesTurn({ now: NOW, tz: "UTC", ownerLabel: "Owner", p });
  assert.ok(block.startsWith("<live-messages>"));
  assert.ok(block.includes("iMessage · Alex (1:1)"));
  assert.ok(block.includes("Alex: Dinner at 8?"));
  assert.ok(block.includes("Owner: Yes, see you there"));
  assert.ok(block.includes("WhatsApp · Book club (group)"));
  assert.ok(block.includes("WeChat · Driver (1:1)"));
  assert.ok(block.includes("Driver: Pickup at 8:45, ok?"));
  assert.ok(block.includes("Owner: Yes, thank you"));
  assert.ok(!block.includes("[image]"));
  assert.ok(block.includes("Slack · Robin (1:1)"));
  assert.ok(!block.includes("too old"));
  assert.ok(!block.includes("Liked"));
  assert.ok(!block.includes("story post"));
  // Most recent chat last, nearest the new request.
  assert.ok(block.indexOf("Slack · Robin") > block.indexOf("WhatsApp · Book club"));
  assert.ok(block.indexOf("WhatsApp · Book club") > block.indexOf("iMessage · Alex"));
});

test("state advances only on commit, and the next turn carries only what is new", () => {
  const { p } = fixture();
  fs.writeFileSync(p.session, JSON.stringify({ sessionId: "s1" }));
  const first = liveMessagesTurn({ now: NOW, tz: "UTC", p });
  assert.ok(first.block);
  assert.ok(!fs.existsSync(p.state), "nothing written before commit");
  first.commit();
  assert.equal(JSON.parse(fs.readFileSync(p.state, "utf8")).through_ms, NOW);
  assert.equal(liveMessagesTurn({ now: NOW + 60e3, tz: "UTC", p }).block, "", "nothing new since the last turn");
  fs.appendFileSync(p.whatsapp, JSON.stringify({ ts: iso(NOW + 30e3), kind: "message", chat_id: "g1@g.us", is_group: true, group_name: "Book club", sender_name: "Sam", text: "Bring the second book" }) + "\n");
  const next = liveMessagesTurn({ now: NOW + 60e3, tz: "UTC", p }).block;
  assert.ok(next.includes("Bring the second book"));
  assert.ok(!next.includes("Dinner at 8?"));
});

test("off switch and a broken session file fail soft", () => {
  const { p } = fixture();
  fs.writeFileSync(p.off, "");
  assert.equal(liveMessagesTurn({ now: NOW, p }).block, "");
  fs.unlinkSync(p.off);
  fs.writeFileSync(p.session, "{not json");
  assert.ok(liveMessagesTurn({ now: NOW, tz: "UTC", p }).block.includes("Dinner at 8?"));
});

test("per-chat and overall caps are stated, not hidden", () => {
  const rows = [];
  for (let i = 0; i < 30; i++) rows.push({ channel: "whatsapp", ms: NOW - (30 - i) * 60e3, chat_id: "c1", chat: "Pat", is_group: false, from_me: false, who: "Pat", text: `m${i}` });
  const w = { startMs: NOW - H, endMs: NOW };
  const block = formatBlock(rows, w, { tz: "UTC" });
  assert.ok(block.includes("m29"));
  assert.ok(!block.includes("Pat: m0\n"));
  assert.ok(block.includes("10 older messages in these chats not shown"));
  const many = [];
  for (let c = 0; c < 10; c++) for (let i = 0; i < 20; i++) many.push({ channel: "slack", ms: NOW - (c * 20 + i) * 1000, chat_id: `c${c}`, chat: `#c${c}`, is_group: true, from_me: true, who: "me", text: `x${c}-${i}` });
  const capped = formatBlock(many, w, { tz: "UTC", maxLines: 40 });
  assert.match(capped, /quieter chats? \(\d+ messages?\) not shown/); // lang-regex-ok: generated truncation counter
  assert.ok(capped.includes("#c0"), "the most recent chat is kept");
});

test("tailRows reads only the tail and skips a cut first line", () => {
  const { p } = fixture();
  const rows = tailRows(p.imessage, { startMs: 0, endMs: Infinity }, 200);
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((r) => r.ts));
});
