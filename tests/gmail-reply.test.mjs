// gmail-reply.test — pins how `gmail-action reply` addresses and threads a
// reply: the default recipient (Reply-To, else From; the original's To when the
// original was the user's own), --to / --cc / --reply-all, the "Re:" subject,
// and In-Reply-To / References. lib/gmail-reply.js is pure precisely so this
// needs no Gmail token; gmail-action itself runs main() on import.
// Also checks the CLI refuses a reply without --from before touching the network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  header, splitAddressList, addressOf, replySubject, replyReferences, planReply, plainTextOf, quoteBlock,
} = require("../lib/gmail-reply.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF = new Set(["user@example.com", "assistant@example.com"]);
const isSelf = (a) => SELF.has(a);
const H = (obj) => Object.entries(obj).map(([name, value]) => ({ name, value }));

const inbound = H({
  From: '"Andy Builder" <andy@contractor.example>',
  To: "user@example.com",
  Cc: '"Doe, Jane" <jane@example.org>, assistant@example.com',
  Subject: "Bathroom quote",
  "Message-Id": "<abc123@mail.contractor.example>",
  References: "<first@mail.example> <second@mail.example>",
});

test("header lookup ignores case (Message-Id vs Message-ID)", () => {
  assert.equal(header(inbound, "Message-ID"), "<abc123@mail.contractor.example>");
  assert.equal(header(inbound, "x-missing"), "");
});

test("address lists split on separating commas only", () => {
  assert.deepEqual(splitAddressList('"Doe, Jane" <jane@example.org>, bob@example.com'), ['"Doe, Jane" <jane@example.org>', "bob@example.com"]);
  assert.deepEqual(splitAddressList(""), []);
  assert.equal(addressOf('"Doe, Jane" <Jane@Example.org>'), "jane@example.org");
  assert.equal(addressOf("bob@example.com"), "bob@example.com");
});

test("subject gets one Re: prefix, whatever its case", () => {
  assert.equal(replySubject("Bathroom quote"), "Re: Bathroom quote");
  assert.equal(replySubject("Re: Bathroom quote"), "Re: Bathroom quote");
  assert.equal(replySubject("RE: Bathroom quote"), "RE: Bathroom quote");
  assert.equal(replySubject(""), "Re:");
});

test("References = original References + its Message-ID, deduped", () => {
  assert.equal(replyReferences("<a@x> <b@x>", "<c@x>"), "<a@x> <b@x> <c@x>");
  assert.equal(replyReferences("<a@x> <c@x>", "<c@x>"), "<a@x> <c@x>");
  assert.equal(replyReferences("", "<c@x>"), "<c@x>");
  assert.equal(replyReferences("", ""), "");
});

test("default reply goes to the sender, threaded", () => {
  const p = planReply({ headers: inbound, isSelf });
  assert.equal(p.ok, true);
  assert.deepEqual(p.to, ['"Andy Builder" <andy@contractor.example>']);
  assert.deepEqual(p.cc, []);
  assert.equal(p.subject, "Re: Bathroom quote");
  assert.equal(p.inReplyTo, "<abc123@mail.contractor.example>");
  assert.equal(p.references, "<first@mail.example> <second@mail.example> <abc123@mail.contractor.example>");
});

test("Reply-To wins over From", () => {
  const p = planReply({ headers: [...inbound, { name: "Reply-To", value: "office@contractor.example" }], isSelf });
  assert.deepEqual(p.to, ["office@contractor.example"]);
});

test("--reply-all copies the original To and Cc minus the user's own addresses", () => {
  const p = planReply({ headers: inbound, isSelf, replyAll: true });
  assert.deepEqual(p.to, ['"Andy Builder" <andy@contractor.example>']);
  assert.deepEqual(p.cc, ['"Doe, Jane" <jane@example.org>']);
});

test("--to replaces the recipient; --cc adds; nobody appears twice", () => {
  const p = planReply({
    headers: inbound, isSelf, replyAll: true,
    to: ["office@contractor.example"],
    cc: ["Jane@example.org, extra@example.net", "office@contractor.example"],
  });
  assert.deepEqual(p.to, ["office@contractor.example"]);
  assert.deepEqual(p.cc, ['"Andy Builder" <andy@contractor.example>', '"Doe, Jane" <jane@example.org>', "extra@example.net"]);
});

test("a reply to the user's own message continues with whoever they wrote to", () => {
  const own = H({ From: "User <user@example.com>", To: "andy@contractor.example, user@example.com", Cc: "jane@example.org", Subject: "Re: Bathroom quote", "Message-ID": "<own@mail.example>" });
  const p = planReply({ headers: own, isSelf });
  assert.deepEqual(p.to, ["andy@contractor.example"]);
  assert.deepEqual(p.cc, []);
  assert.equal(p.subject, "Re: Bathroom quote");
  assert.deepEqual(planReply({ headers: own, isSelf, replyAll: true }).cc, ["jane@example.org"]);
});

test("a note to self with no other recipient needs --to, and --to makes it work", () => {
  const note = H({ From: "user@example.com", To: "user@example.com", Subject: "test", "Message-ID": "<n@mail.example>" });
  const p = planReply({ headers: note, isSelf });
  assert.equal(p.ok, false);
  assert.match(p.message, /--to/); // lang-regex-ok: checks a fixed CLI error string names the flag
  const q = planReply({ headers: note, isSelf, to: ["user@example.com"] });
  assert.equal(q.ok, true);
  assert.deepEqual(q.to, ["user@example.com"]);
  assert.equal(q.inReplyTo, "<n@mail.example>");
});

test("--quote text: plain part preferred, HTML stripped as fallback, quoted Gmail-style", () => {
  const b64 = (s) => Buffer.from(s).toString("base64url");
  const payload = { mimeType: "multipart/alternative", parts: [
    { mimeType: "text/html", body: { data: b64("<p>Hi &amp; bye</p>") } },
    { mimeType: "text/plain", body: { data: b64("Hi & bye\nline 2") } },
  ] };
  assert.equal(plainTextOf(payload), "Hi & bye\nline 2");
  assert.equal(plainTextOf({ mimeType: "text/html", body: { data: b64("<div>Hi<br>there &lt;3</div>") } }), "Hi\nthere <3");
  const plain = quoteBlock({ text: "Hi\n\nthere", date: "Mon, 1 Dec 2026", from: "andy@contractor.example" });
  assert.equal(plain, "\n\nOn Mon, 1 Dec 2026, andy@contractor.example wrote:\n> Hi\n>\n> there\n");
  const html = quoteBlock({ text: "a <b>", date: "d", from: "f", html: true });
  assert.match(html, /<blockquote[^>]*>a &lt;b&gt;<\/blockquote>/);
});

test("gmail-action reply refuses without --from, before any network call", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin/gmail-action"), "reply", "msg123", "hello", "--to", "someone@example.com"], {
    encoding: "utf8",
    // A throwaway HOME: no installation, no Gmail token, so a network call could not succeed anyway.
    env: { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), "gmail-reply-home-")) },
    timeout: 20000,
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /refusing to send without --from/);
});
