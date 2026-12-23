// gmail-draft.test — every way gmail-action writes a draft runs the same checks.
//
// The question this answers: does UPDATING an existing Gmail draft enforce the
// same recipient and identity checks as CREATING one? Each case below goes
// through all four write paths of lib/gmail-draft.cjs, over the REAL writing
// rules (lib/draft-gate.js, with a test config) and the REAL recipient check
// (lib/recipient-source.cjs), against an in-memory Gmail and Contacts:
//
//   create   gmail-action draft <to> …
//   reply    gmail-action draft-reply <messageId> … --to <to>
//   update   gmail-action update-draft <id> --to <to> --body …  (a draft first written unchecked)
//   retarget gmail-action update-draft <id> --to <to>            (only the recipient changes; the
//                                                                  unchecked body is judged too)
//
// and must get the same verdict (allowed, or refused with the same exit code
// and rule) and, when refused, write nothing. Then the identity check, which
// only an update can meet (a new draft never carries a From of its own), and
// the plumbing: a header-only update keeps the body byte for byte, a reply
// keeps its thread, and bin/gmail-action writes drafts through this module only.
//
// Run: node --test tests/gmail-draft.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// This test's own installation config for the writing rules, set before draft-gate reads it.
const LOCAL = fs.mkdtempSync(path.join(os.tmpdir(), "gmail-draft-"));
fs.mkdirSync(path.join(LOCAL, "config"));
fs.writeFileSync(path.join(LOCAL, "config", "draft-gate.json"), JSON.stringify({ forbid_dashes: true, signature_token: "Jordan Example" }));
process.env.JORI_LOCAL_DIR = LOCAL;

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { checkDraft } = require("../lib/draft-gate.js");
const { recipientSource } = require("../lib/recipient-source.cjs");
const gd = require("../lib/gmail-draft.cjs");

const USER = "user@example.com";
const ASSISTANT = "assistant@agent.example";
const SIGNED = "Hi,\n\nDo you have any questions about the plans?\n\nThanks,\nJordan Example\n555 0100";
const b64 = (s) => Buffer.from(String(s), "utf-8").toString("base64url");
const unb64 = (s) => Buffer.from(String(s), "base64url").toString("utf-8");

// ── An in-memory mailbox ──────────────────────────────────────────────────
const H = (o) => Object.entries(o).filter(([, v]) => v).map(([name, value]) => ({ name, value }));
const msg = (id, threadId, headers, { labels = [], text = "" } = {}) => ({
  id, threadId, labelIds: labels,
  payload: { mimeType: "text/plain", headers: H(headers), body: { data: b64(text) } },
});

function mailbox() {
  const messages = [
    // the user wrote to ann (sent-to)
    msg("m-ann", "t-ann", { From: USER, To: "Ann Lee <ann@sent.example>", Subject: "Plans" }, { labels: ["SENT"] }),
    // bo wrote with eve on Cc; the user answered bo (eve: a Cc beside the person the user answered)
    msg("m-bo1", "t-bo", { From: "Bo Ray <bo@replied.example>", To: USER, Cc: "Eve Park <eve@replied.example>", Subject: "Quote" }, { labels: ["INBOX"] }),
    msg("m-bo2", "t-bo", { From: USER, To: "Bo Ray <bo@replied.example>", Subject: "Re: Quote" }, { labels: ["SENT"] }),
    // the user wrote to carol; her reply's signature carries dave's address (signature-in-reply)
    msg("m-c1", "t-carol", { From: USER, To: "carol@sig.example", Subject: "Site visit", "Message-ID": "<c1@x>" }, { labels: ["SENT"] }),
    msg("m-c2", "t-carol", { From: "carol@sig.example", To: USER, Subject: "Re: Site visit" },
      { labels: ["INBOX"], text: "Thursday works.\n\nCarol\nExample Builders\nProjects: dave@sig.example | 555 0199" }),
    // a cold pitch the user never answered
    msg("m-cold", "t-cold", { From: "Cold Pitch <cold@spam.example>", To: USER, Subject: "Grow your business" },
      { labels: ["INBOX"], text: "Reply to cold@spam.example to book a call." }),
    // the message every draft-reply in the matrix answers (its sender is in Contacts)
    msg("m-base", "t-base", { From: "Sam Contact <sam@contact.example>", To: USER, Subject: "Proposal", "Message-ID": "<base@x>" }, { labels: ["INBOX"] }),
  ];
  const drafts = new Map();
  const writes = [];
  let seq = 0;

  const draftView = (id, format) => {
    const d = drafts.get(id);
    if (!d) throw new Error(`no draft ${id}`);
    if (format === "raw") return { id, message: { id: `dm-${id}`, threadId: d.threadId, raw: d.raw } };
    const text = unb64(d.raw);
    const cut = text.indexOf("\r\n\r\n");
    const headers = text.slice(0, cut).split("\r\n").filter((l) => !l.startsWith(" ")).map((l) => {
      const i = l.indexOf(":");
      return { name: l.slice(0, i), value: l.slice(i + 1).trim() };
    });
    return {
      id,
      message: { id: `dm-${id}`, threadId: d.threadId, labelIds: ["DRAFT"],
        payload: { mimeType: "text/plain", headers, body: { data: b64(text.slice(cut + 4)) } } },
    };
  };

  async function gmail(endpoint, method = "GET", body = null) {
    const [p, qs] = endpoint.split("?");
    const format = new URLSearchParams(qs || "").get("format");
    if (method === "POST" && p === "/drafts") {
      const id = `d${++seq}`;
      drafts.set(id, { raw: body.message.raw, threadId: body.message.threadId || `t-new-${id}` });
      writes.push({ method, id });
      return { id, message: { id: `dm-${id}`, threadId: drafts.get(id).threadId } };
    }
    if (method === "PUT" && p.startsWith("/drafts/")) {
      const id = p.slice("/drafts/".length);
      drafts.set(id, { raw: body.message.raw, threadId: body.message.threadId || drafts.get(id).threadId });
      writes.push({ method, id });
      return { id };
    }
    if (method === "GET" && p.startsWith("/drafts/")) return draftView(p.slice("/drafts/".length), format);
    if (method === "GET" && p.startsWith("/messages/")) {
      const m = messages.find((x) => x.id === p.slice("/messages/".length));
      if (!m) throw new Error(`no message ${p}`);
      return m;
    }
    throw new Error(`unexpected ${method} ${endpoint}`);
  }

  // Gmail search over the fake mailbox, structurally: from:/to:/cc:/bcc: and a quoted string.
  const allMessages = () => [...messages, ...[...drafts.keys()].map((id) => draftView(id, "full").message)];
  const headerAddrs = (m, names) => names.flatMap((n) => (m.payload.headers.find((h) => h.name.toLowerCase() === n.toLowerCase())?.value || "")
    .toLowerCase().split(",").map((x) => (x.match(/<([^>]+)>/) || [null, x])[1].trim()));
  // Gmail search, structurally, over the three query shapes lib/recipient-source.cjs sends.
  async function gmailSearch(q) {
    const noDrafts = (m) => !m.labelIds.includes("DRAFT");
    const quoted = q.match(/^"([^"]+)"/); // lang-regex-ok: a Gmail query the code wrote
    if (quoted) {
      const a = quoted[1];
      return allMessages().filter(noDrafts)
        .filter((m) => unb64(m.payload.body.data).toLowerCase().includes(a) || headerAddrs(m, ["From", "To", "Cc"]).includes(a))
        .map((m) => ({ id: m.id, threadId: m.threadId }));
    }
    const a = q.match(/(?:from|to):([^\s)]+)/)[1]; // lang-regex-ok: a Gmail query the code wrote
    const sentOnly = q.startsWith("in:sent");
    return allMessages().filter(noDrafts).filter((m) => !sentOnly || m.labelIds.includes("SENT"))
      .filter((m) => headerAddrs(m, sentOnly ? ["To", "Cc", "Bcc"] : ["From", "To", "Cc"]).includes(a))
      .map((m) => ({ id: m.id, threadId: m.threadId }));
  }
  const thread = async (id) => ({ id, messages: allMessages().filter((m) => m.threadId === id) });
  const message = async (id) => allMessages().find((m) => m.id === id);

  return { gmail, gmailSearch, thread, message, drafts, writes, put: (raw, threadId) => { const id = `d${++seq}`; drafts.set(id, { raw: b64(raw), threadId }); return id; } };
}

const CONTACTS = [
  { resource: "people/c1", name: "Sam Contact", email: "sam@contact.example" },
  { resource: "people/c2", name: "Nora Vale", email: "nora@home.example" },
];

function depsFor(box) {
  const isUser = (a) => a === USER;
  const isSelf = (a) => a === USER || a === ASSISTANT;
  const srcDeps = {
    isSelf, isUser,
    contactsSearch: async (a) => CONTACTS.filter((c) => c.email === a),
    contactsByName: async (n) => CONTACTS.filter((c) => c.name.toLowerCase() === n.toLowerCase()).map((c) => ({ ...c, emails: [c.email] })),
    gmailSearch: box.gmailSearch, gmailMessage: box.message, gmailThread: box.thread,
  };
  return {
    selfAddress: USER, isSelf, isUserIdentity: async (a) => isUser(a), checkDraft,
    recipientSource: (a, ctx) => recipientSource(a, ctx, srcDeps),
    gmail: box.gmail,
  };
}

// Run one path; return a comparable verdict and how many writes it made.
async function verdict(run) {
  const box = mailbox();
  const deps = depsFor(box);
  const before = box.writes.length;
  try {
    const r = await run(box, deps);
    return { ok: true, sources: (r.sources || []).map((s) => s.source).sort().join(","), writes: box.writes.length - before };
  } catch (e) {
    if (e.name !== "DraftRefused") throw e;
    return { ok: false, exit: e.exit, rule: e.rule, writes: box.writes.length - before, message: e.message };
  }
}

const PATHS = {
  create: (c) => (box, deps) => gd.createDraft({ to: c.to, subject: "Plans", body: c.body, authorized: c.authorized }, deps),
  reply: (c) => (box, deps) => gd.createDraftReply("m-base", c.body, { to: [c.to], authorized: c.authorized }, deps),
  update: (c) => (box, deps) => {
    // a draft first written some other way, unchecked: no recipient, a placeholder body
    const id = box.put(`To: \r\nSubject: Plans\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nplaceholder`, "t-new");
    return gd.updateDraft(id, { to: [c.to], body: c.body, authorized: c.authorized }, deps);
  },
  retarget: (c) => (box, deps) => {
    // a draft first written some other way, unchecked, already holding the case's body
    const id = box.put(`To: \r\nSubject: Plans\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${c.body}`, "t-new");
    return gd.updateDraft(id, { to: [c.to], authorized: c.authorized }, deps);
  },
};

const CASES = [
  { name: "an address in Google Contacts", to: "sam@contact.example", body: SIGNED, want: { ok: true, sources: "google-contacts" } },
  { name: "an address the user sent to", to: "Ann Lee <ann@sent.example>", body: SIGNED, want: { ok: true, sources: "sent-to" } },
  { name: "an address from a thread the user replied in (a Cc beside the person answered)", to: "eve@replied.example", body: SIGNED, want: { ok: true, sources: "replied-thread" } },
  { name: "an address from the signature in a reply to the user", to: "dave@sig.example", body: SIGNED, want: { ok: true, sources: "signature-in-reply" } },
  { name: "a person Google Contacts has at another address", to: "Nora Vale <nora@work.example>", body: SIGNED, want: { ok: false, exit: 14, rule: "recipient-source" } },
  { name: "the same person at the address Contacts has", to: "Nora Vale <nora@home.example>", body: SIGNED, want: { ok: true, sources: "google-contacts" } },
  { name: "an address only in mail the user never answered", to: "cold@spam.example", body: SIGNED, want: { ok: false, exit: 14, rule: "recipient-source" } },
  { name: "a guessed address", to: "guess@guessed.example", body: SIGNED, want: { ok: false, exit: 14, rule: "recipient-source" } },
  { name: "an address in the user's own words", to: "new@typed.example", authorized: "put new@typed.example on it", body: SIGNED, want: { ok: true, sources: "user-words" } },
  { name: "user's words that name a different address", to: "new@typed.example", authorized: "put other@typed.example on it", body: SIGNED, want: { ok: false, exit: 14, rule: "recipient-source" } },
  { name: "an em dash in the body (identity of voice)", to: "sam@contact.example", body: `${SIGNED}\n\nOne more thing — Tuesday.`, want: { ok: false, exit: 1, rule: "em-dash" } },
  { name: "no signature (identity of voice)", to: "sam@contact.example", body: "Hi,\n\nAny questions?\n\nThanks", want: { ok: false, exit: 1, rule: "signature" } },
  { name: "a note to the user's own address", to: USER, body: "remember the plans", want: { ok: true, sources: "" } },
];

for (const c of CASES) {
  test(`same verdict on create, reply, update and retarget: ${c.name}`, async () => {
    const got = {};
    for (const [p, make] of Object.entries(PATHS)) got[p] = await verdict(make(c));
    for (const [p, v] of Object.entries(got)) {
      assert.equal(v.ok, c.want.ok, `${p}: ${v.message || "allowed"}`);
      if (c.want.ok) {
        assert.equal(v.sources, c.want.sources, `${p} source`);
        assert.equal(v.writes, 1, `${p} wrote once`);
      } else {
        assert.equal(v.exit, c.want.exit, `${p} exit`);
        assert.equal(v.rule, c.want.rule, `${p} rule`);
        assert.equal(v.writes, 0, `${p} must write nothing when refused`);
      }
    }
  });
}

test("an update also checks the recipients it did not change (Cc added, To left alone)", async () => {
  const box = mailbox();
  const deps = depsFor(box);
  const id = box.put(`To: guess@guessed.example\r\nSubject: Plans\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${SIGNED}`, "t-new");
  await assert.rejects(gd.updateDraft(id, { cc: ["sam@contact.example"] }, deps), (e) => e.exit === 14 && /guess@guessed\.example/.test(e.message)); // lang-regex-ok: an address in a refusal the code wrote
  assert.equal(box.writes.length, 0);
  // and a Cc with no source is refused even when To is fine
  const id2 = box.put(`To: sam@contact.example\r\nSubject: Plans\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${SIGNED}`, "t-new");
  await assert.rejects(gd.updateDraft(id2, { cc: ["cold@spam.example"] }, deps), (e) => e.exit === 14 && /never answered/.test(e.message)); // lang-regex-ok: a fixed phrase of a refusal the code wrote
  assert.equal(box.writes.length, 0);
});

test("identity: an update keeps a draft the user's own; a foreign or assistant From is refused, nothing written", async () => {
  for (const [from, ok] of [[USER, true], [`Jordan Example <${USER}>`, true], ["someone@else.example", false], [ASSISTANT, false]]) {
    const box = mailbox();
    const deps = depsFor(box);
    const id = box.put(`From: ${from}\r\nTo: sam@contact.example\r\nSubject: Plans\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${SIGNED}`, "t-new");
    if (ok) {
      await gd.updateDraft(id, { subject: "Plans, updated" }, deps);
      assert.equal(box.writes.length, 1, from);
    } else {
      await assert.rejects(gd.updateDraft(id, { subject: "Plans, updated" }, deps), (e) => e.rule === "identity" && e.exit === 1, from);
      assert.equal(box.writes.length, 0, from);
    }
  }
});

test("a reply draft answering its own message is allowed there, and never marked as a source to save", async () => {
  const box = mailbox();
  const deps = depsFor(box);
  const r = await gd.createDraftReply("m-cold", SIGNED, {}, deps);
  assert.equal(r.threadId, "t-cold");
  assert.deepEqual(r.sources.map((s) => [s.source, s.saveable]), [["reply-target", false]]);
  // the same draft re-addressed later is judged the same way (it is in that thread) ...
  const r2 = await gd.updateDraft(r.draft.id, { to: ["cold@spam.example"] }, deps);
  assert.deepEqual(r2.sources.map((s) => s.source), ["reply-target"]);
  // ... but outside that thread the cold sender is still no source
  await assert.rejects(gd.createDraft({ to: "cold@spam.example", subject: "Hi", body: SIGNED }, deps), (e) => e.exit === 14);
});

test("a new body is refused on a draft with attachments (it would drop them); a header change is fine", async () => {
  const box = mailbox();
  const deps = depsFor(box);
  const raw = `To: sam@contact.example\r\nSubject: Plans\r\nContent-Type: multipart/mixed; boundary="b2"\r\n\r\n--b2\r\nContent-Type: text/plain\r\n\r\n${SIGNED}\r\n--b2--\r\n`;
  const id = box.put(raw, "t-new");
  const orig = deps.gmail;
  deps.gmail = async (e, mth, b) => {
    const r = await orig(e, mth, b);
    if (mth === "GET" || mth === undefined) {
      if (e.includes("format=full") && r.message) r.message.payload.parts = [{ mimeType: "application/pdf", filename: "plans.pdf", body: {} }];
    }
    return r;
  };
  await assert.rejects(gd.updateDraft(id, { body: SIGNED }, deps), (e) => e.rule === "attachments" && e.exit === 1);
  assert.equal(box.writes.length, 0);
  await gd.updateDraft(id, { subject: "Plans, v2" }, deps);
  assert.equal(box.writes.length, 1);
});

test("a display name with a comma does not turn a note to self into a third-party draft", async () => {
  const box = mailbox();
  const deps = depsFor(box);
  const r = await gd.createDraft({ to: `"Example, Jordan" <${USER}>`, subject: "note", body: "unsigned note" }, deps);
  assert.equal(r.sources.length, 0);
});

test("a header-only update keeps the body and its MIME parts byte for byte, and the thread", async () => {
  const box = mailbox();
  const deps = depsFor(box);
  const body = `--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${SIGNED}\r\n--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hi,</p><p>Jordan Example</p>\r\n--b1--\r\n`;
  const raw = `To: sam@contact.example\r\nSubject: Re: Proposal\r\nIn-Reply-To: <base@x>\r\nReferences: <base@x>\r\nContent-Type: multipart/alternative; boundary="b1"\r\n\r\n${body}`;
  const id = box.put(raw, "t-base");
  const out = await gd.updateDraft(id, { cc: ["Ann Lee <ann@sent.example>"] }, deps);
  const after = unb64(box.drafts.get(id).raw);
  assert.ok(after.endsWith(`\r\n\r\n${body}`), "body unchanged");
  assert.match(after, /^Cc: Ann Lee <ann@sent\.example>$/m);
  assert.match(after, /^In-Reply-To: <base@x>$/m); // lang-regex-ok: an RFC 5322 header line
  assert.match(after, /^To: sam@contact\.example$/m);
  assert.equal(out.threadId, "t-base");
  assert.equal(box.drafts.get(id).threadId, "t-base");
});

test("a draft reply carries the thread and the reply headers; --cc and --reply-all work as for reply", async () => {
  const box = mailbox();
  const deps = depsFor(box);
  const r = await gd.createDraftReply("m-base", SIGNED, { cc: ["ann@sent.example"] }, deps);
  const raw = unb64(box.drafts.get(r.draft.id).raw);
  assert.equal(r.threadId, "t-base");
  assert.match(raw, /^To: Sam Contact <sam@contact\.example>$/m);
  assert.match(raw, /^Cc: ann@sent\.example$/m);
  assert.match(raw, /^Subject: Re: Proposal$/m);
  assert.match(raw, /^In-Reply-To: <base@x>$/m); // lang-regex-ok: an RFC 5322 header line
});

test("rewriteHeaders replaces folded headers whole and leaves the rest alone", () => {
  const raw = "To: a@x.example,\r\n b@x.example\r\nSubject: Hello\r\nX-Keep: yes\r\n\r\nbody\r\n";
  const out = gd.rewriteHeaders(raw, { To: "c@x.example", Cc: "" });
  assert.equal(out, "Subject: Hello\r\nX-Keep: yes\r\nTo: c@x.example\r\n\r\nbody\r\n");
});

test("bin/gmail-action writes every draft through lib/gmail-draft.cjs and nowhere else", () => {
  const src = fs.readFileSync(path.join(ROOT, "bin/gmail-action"), "utf8");
  for (const fn of ["gmailDraft.createDraft(", "gmailDraft.createDraftReply(", "gmailDraft.updateDraft("]) assert.ok(src.includes(fn), fn);
  // no draft is created or replaced by the CLI itself (sending an existing draft is not writing one)
  assert.ok(!/gmailRequest\(\s*["'`]\/drafts["'`]\s*,\s*["']POST/.test(src), "a POST /drafts outside lib/gmail-draft.cjs");
  assert.ok(!/["'`]PUT["'`]/.test(src), "a PUT outside lib/gmail-draft.cjs");
  for (const c of ['case "draft":', 'case "draft-reply":', 'case "update-draft":', 'case "recipient-source":']) assert.ok(src.includes(c), c);
});

test("cleanup", () => { fs.rmSync(LOCAL, { recursive: true, force: true }); });
