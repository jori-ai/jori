// lib/messages-unanswered.mjs: the hum lane's pick of a judged text still
// waiting on the user. lib/hum-kernel-lanes.mjs: the lane reaches every registry.

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pickUnanswered, waitingRows, TOPIC } from "../lib/messages-unanswered.mjs";
import { withKernelLanes, KERNEL_LANES } from "../lib/hum-kernel-lanes.mjs";

const H = 3600e3;
const NOW = Date.parse("2023-12-04T15:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

const judged = (over) => ({ channel: "whatsapp", message_id: "m1", chat_id: "user@s.whatsapp.net", chat: null, is_group: false, from: "Dana", text: "Can you send me the lease today?", level: "important", sent_at: iso(NOW - 3 * H), ...over });

function reader(files) {
  return (file) => files[path.basename(file)] || [];
}

test("only important/urgent rows between 30 min and 36 h; urgent past 24 h is message-followup's", () => {
  const rows = waitingRows([
    judged({ message_id: "a" }),
    judged({ message_id: "b", level: "normal" }),
    judged({ message_id: "c", sent_at: iso(NOW - 25 * 60e3) }),
    judged({ message_id: "g", sent_at: iso(NOW - 35 * 60e3) }),
    judged({ message_id: "d", sent_at: iso(NOW - 40 * H) }),
    judged({ message_id: "e", level: "urgent", sent_at: iso(NOW - 25 * H) }),
    judged({ message_id: "f", level: "urgent", sent_at: iso(NOW - 2 * H) }),
  ], NOW);
  assert.deepEqual(rows.map((r) => r.message_id).sort(), ["a", "f", "g"]);
});

test("a message the user answered in that chat is not offered", () => {
  const files = {
    "message-alert-log.jsonl": [judged()],
    "whatsapp-inbox.jsonl": [
      { ts: iso(NOW - 3 * H), kind: "message", chat_id: "user@s.whatsapp.net", sender_name: "Dana", text: "Can you send me the lease today?" },
      { ts: iso(NOW - 2 * H), kind: "message", chat_id: "user@s.whatsapp.net", from_me: true, text: "Sending it tonight" },
    ],
  };
  assert.equal(pickUnanswered({ tools: "/x", now: NOW, read: reader(files) }), null);
});

test("an unanswered one becomes a candidate with its chat context and the backlog", () => {
  const files = {
    "message-alert-log.jsonl": [
      judged(),
      judged({ channel: "slack", message_id: "1764500000.1", chat_id: "D9", from: "Robin", text: "Deck review?", sent_at: iso(NOW - 5 * H) }),
      judged({ channel: "imessage", message_id: "g2", chat_id: "chat-x", from: "Lee", level: "urgent", text: "Locked out, are you home?", sent_at: iso(NOW - 1 * H) }),
    ],
    "whatsapp-inbox.jsonl": [
      { ts: iso(NOW - 4 * H), kind: "message", chat_id: "user@s.whatsapp.net", sender_name: "Dana", text: "Hi!" },
      { ts: iso(NOW - 3 * H), kind: "message", chat_id: "user@s.whatsapp.net", sender_name: "Dana", text: "Can you send me the lease today?" },
    ],
    "slack-inbox.jsonl": [{ ts: iso(NOW - 5 * H), kind: "message", channel_id: "D9", user_name: "Robin", text: "Deck review?" }],
    "imessage-inbox.jsonl": [{ ts: iso(NOW - 1 * H), kind: "message", chat_id: "chat-x", sender_name: "Lee", text: "Locked out, are you home?" }],
  };
  const c = pickUnanswered({ tools: "/x", now: NOW, read: reader(files) });
  assert.equal(c.topic, TOPIC);
  assert.equal(c.supporting_data.from, "Lee", "urgent first");
  assert.equal(c.dedup_key, `${TOPIC}:imessage:g2`);
  assert.ok(c.urgency < 0.9);
  assert.equal(c.supporting_data.open_count, 3);
  assert.equal(c.supporting_data.open.length, 2);
  assert.equal(c.supporting_data.recent.at(-1).text, "Locked out, are you home?");

  delete files["imessage-inbox.jsonl"];
  files["message-alert-log.jsonl"] = files["message-alert-log.jsonl"].slice(0, 2);
  const next = pickUnanswered({ tools: "/x", now: NOW, read: reader(files) });
  assert.equal(next.supporting_data.from, "Robin", "then the oldest waiting");
  const dana = pickUnanswered({ tools: "/x", now: NOW, read: reader({ ...files, "message-alert-log.jsonl": [judged()] }) });
  assert.deepEqual(dana.supporting_data.recent.map((r) => r.text), ["Hi!", "Can you send me the lease today?"]);
});

test("the kernel lane joins a registry that does not name it, and never overrides one that does", () => {
  const merged = withKernelLanes({ topics: [{ name: "tasks", enabled: true }] });
  assert.deepEqual(merged.topics.map((t) => t.name), ["tasks", ...KERNEL_LANES.map((l) => l.name)]);
  assert.ok(merged.topics.at(-1).script);
  const off = withKernelLanes({ topics: [{ name: "messages_unanswered", enabled: false }] });
  assert.equal(off.topics.length, 1);
  assert.equal(off.topics[0].enabled, false);
  assert.equal(withKernelLanes(null).topics.length, KERNEL_LANES.length);
});
