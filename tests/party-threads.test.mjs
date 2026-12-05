import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { partyThreads, normalizePeople } from "../lib/party-threads.mjs";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const iso = (daysAgo) => new Date(NOW - daysAgo * 86_400_000).toISOString();

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "party-threads-"));
  const p = {
    imessage: path.join(dir, "imessage.jsonl"), whatsapp: path.join(dir, "whatsapp.jsonl"),
    slack: path.join(dir, "slack.jsonl"), state: path.join(dir, "s.json"), off: path.join(dir, "off"), session: path.join(dir, "x.json"),
  };
  const im = [
    { kind: "message", ts: iso(3), chat_id: "c1", chat_name: "Dana", sender_name: "Dana", from_me: false, text: "Did Acme Insurance call you back?" },
    { kind: "message", ts: iso(2), chat_id: "c1", chat_name: "Dana", from_me: true, text: "Yes, escalated to their head of service, they promised by Thursday" },
    { kind: "message", ts: iso(1), chat_id: "c2", chat_name: "Lee", sender_name: "Lee", from_me: false, text: "dinner friday?" },
    { kind: "message", ts: iso(90), chat_id: "c1", chat_name: "Dana", from_me: true, text: "old Acme Insurance note" },
  ];
  fs.writeFileSync(p.imessage, im.map((r) => JSON.stringify(r)).join("\n") + "\n");
  for (const f of [p.whatsapp, p.slack]) fs.writeFileSync(f, "");
  const sent = path.join(dir, "sent.jsonl");
  fs.writeFileSync(sent, [
    { ts: iso(4), from_me: true, to: "support@examplebank.test", subject: "Example Bank application upload", text: "Uploaded the form today." },
    { ts: iso(5), from_me: true, to: "lee@example.test", subject: "hi", text: "nothing relevant" },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  return { p, sent };
}

test("normalizePeople: trims, dedupes case-insensitively, drops short names, caps at 3", () => {
  assert.deepEqual(normalizePeople([" Acme ", "ACME", "x", 5, "Dana", "Lee", "More"]), ["Acme", "Dana", "Lee"]);
  assert.deepEqual(normalizePeople("Acme"), []);
});

test("partyThreads: messages both ways and sent mail that name the party; old rows and other chats left out", () => {
  const { p, sent } = fixture();
  const r = partyThreads({ people: ["Acme Insurance", "Example Bank"], nowMs: NOW, p, sentLog: sent, ownerLabel: "Owner" });
  assert.ok(r.text, JSON.stringify(r));
  assert.match(r.text, /## Acme Insurance\n- \[.*\] iMessage · Dana: Dana wrote: Did Acme Insurance call you back\?/);
  assert.match(r.text, /## Example Bank\n- \[.*\] Email · Example Bank application upload: Owner wrote to support@examplebank\.test: Uploaded the form today\./);
  assert.ok(!r.text.includes("old Acme Insurance note"));
  assert.ok(!r.text.includes("dinner friday"));
  // The owner's reply in that chat does not name the party, so the name in the chat must: match on the chat name.
  const byChat = partyThreads({ people: ["Dana"], nowMs: NOW, p, sentLog: sent, ownerLabel: "Owner" });
  assert.match(byChat.text, /Owner wrote: Yes, escalated to their head of service/);
});

test("partyThreads: nothing found or no logs is an error, never a throw", () => {
  const { p, sent } = fixture();
  assert.ok(partyThreads({ people: ["Nobody Here"], nowMs: NOW, p, sentLog: sent }).error);
  assert.ok(partyThreads({ people: [], nowMs: NOW, p, sentLog: sent }).error);
  assert.ok(partyThreads({ people: ["Acme"], nowMs: NOW, p: { imessage: "/nope", whatsapp: "/nope", slack: "/nope" }, sentLog: "/nope" }).error);
});
