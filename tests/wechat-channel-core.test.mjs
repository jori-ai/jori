// agent/wechat-channel/core.mjs: chat rows and new messages from a reading of
// WeChat's window. Fixtures are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatId, diffRows, inboxEntry, looksLikeList, parseList } from "../agent/wechat-channel/core.mjs";

const line = (text, x, y, w = 80, h = 13) => ({ text, conf: 1, x, y, w, h });
const chat = (i, name, preview, time) => [line(name, 118, 70 + i * 65), ...(time ? [line(time, 250, 71 + i * 65, 30)] : []), ...(preview ? [line(preview, 118, 93 + i * 65)] : [])];
const reading = (chats, badges = []) => ({ ok: true, width: 880, height: 640, badges, lines: [line("Search", 96, 23), ...chats.flat()] });

test("rows carry name, preview, time and unread", () => {
  const r = reading([chat(0, "Driver", "Pickup at 8:45, ok?", "14:20"), chat(1, "饭店", "好的", "昨天"), chat(2, "Quiet")], [63]);
  const rows = parseList(r);
  assert.deepEqual(rows.map((x) => [x.name, x.preview, x.time, x.unread]), [
    ["Driver", "Pickup at 8:45, ok?", "14:20", true], ["饭店", "好的", "昨天", false], ["Quiet", null, null, false]]);
  assert.ok(looksLikeList(r, rows));
  assert.equal(looksLikeList({ lines: [] }, []), false);
});

test("text from an open conversation, right of the list, is ignored", () => {
  const r = reading([chat(0, "Driver", "Hi", "14:20")]);
  r.lines.push(line("a long message in the open chat", 420, 93));
  assert.equal(parseList(r)[0].preview, "Hi");
});

test("first start logs nothing; then only changed previews", () => {
  const first = diffRows(null, parseList(reading([chat(0, "Driver", "Hi", "14:20")])));
  assert.equal(first.fresh.length, 0);
  assert.equal(diffRows(first.seen, parseList(reading([chat(0, "Driver", "Hi", "14:20")]))).fresh.length, 0);
  assert.equal(diffRows(first.seen, parseList(reading([chat(0, "Driver", "H i.", "14:20")]))).fresh.length, 0, "OCR spacing is not a message");
  const d = diffRows(first.seen, parseList(reading([chat(0, "Other", "New here", "14:21"), chat(1, "Driver", "Hi", "14:20")])));
  assert.deepEqual(d.fresh.map((r) => r.name), ["Other"], "a chat moving down the list is not a message");
});

test("the same text sent again counts when a badge lights at a new time", () => {
  const seen = diffRows(null, parseList(reading([chat(0, "Driver", "ok", "14:20")]))).seen;
  assert.equal(diffRows(seen, parseList(reading([chat(0, "Driver", "ok", "14:30")], [63]))).fresh.length, 1);
  assert.equal(diffRows(seen, parseList(reading([chat(0, "Driver", "ok", "Yesterday")]))).fresh.length, 0, "a relabelled time is not a message");
});

test("a badge means inbound; without one the author is an inferred guess", () => {
  const [a, b] = parseList(reading([chat(0, "Driver", "Hi", "14:20"), chat(1, "Sam", "On my way", "14:19")], [63])).map((r) => inboxEntry(r));
  assert.equal(a.from_me, false);
  assert.equal(a.sender_name, "Driver");
  assert.equal(b.from_me, true);
  assert.ok(a.from_me_inferred && b.from_me_inferred);
  assert.equal(a.chat_id, chatId("driver "));
});

test("a name or time read slightly differently does not log the message again", () => {
  const row = (name, time, unread = false) => ({ name, id: `id-${name}`, time, preview: "see you there", unread });
  const { seen } = diffRows({}, [row("Alex Lee 2O26", "15:12")]);
  assert.equal(diffRows(seen, [row("Alex Lee 2026", "1512")]).fresh.length, 0, "misread name");
  assert.equal(diffRows(seen, [row("Alex Lee 2O26", "1512", true)]).fresh.length, 0, "misread time");
  assert.equal(diffRows(seen, [row("Alex Lee 2O26", "15:12"), row("Sam", "15:12")]).fresh.length, 1, "another chat, same words");
});
