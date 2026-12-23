// recipient-source.test — lib/recipient-source.cjs: where an email address for
// a third party may come from (agent/CLAUDE.md § Contact Lookups). The source
// order and the cases the rule names: Google Contacts first; the user's own
// correspondence (sent to it, a thread they wrote in, the person's signature in
// their reply); the user's own words; never mail the user never answered, never
// a guess, and never a draft as evidence. Run: node --test tests/recipient-source.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const rs = require("../lib/recipient-source.cjs");

const USER = "user@example.com";
const b64 = (s) => Buffer.from(String(s)).toString("base64url");
const m = (id, threadId, headers, labels = [], text = "") => ({
  id, threadId, labelIds: labels,
  payload: { mimeType: "text/plain", headers: Object.entries(headers).map(([name, value]) => ({ name, value })), body: { data: b64(text) } },
});

// deps over a list of messages; gmailSearch answers the three query shapes the module sends.
function deps(messages, { contacts = [], contactsThrows = false, gmailThrows = false } = {}) {
  const calls = { search: 0, thread: 0 };
  const hdr = (x) => JSON.stringify(x.payload.headers).toLowerCase();
  const txt = (x) => Buffer.from(x.payload.body.data, "base64url").toString().toLowerCase();
  const on = (x, names) => names.flatMap((n) => (x.payload.headers.find((h) => h.name === n)?.value || "").toLowerCase().split(",")
    .map((e) => (e.match(/<([^>]+)>/) || [null, e])[1].trim())); // lang-regex-ok: RFC 5322 angle address in a test fixture
  return {
    calls,
    isSelf: (a) => a === USER || a === "assistant@agent.example",
    isUser: (a) => a === USER,
    contactsSearch: async (a) => { if (contactsThrows) throw new Error("keyring locked"); return contacts.filter((c) => c.email === a || (c.emails || []).includes(a)); },
    contactsByName: async (n) => contacts.filter((c) => c.name.toLowerCase() === n.toLowerCase()).map((c) => ({ ...c, emails: c.emails || [c.email] })),
    gmailSearch: async (q) => {
      calls.search++;
      if (gmailThrows) throw new Error("http 500");
      const live = messages.filter((x) => !x.labelIds.includes("DRAFT"));
      const quoted = q.match(/^"([^"]+)"/); // lang-regex-ok: a Gmail query the module wrote
      if (quoted) return live.filter((x) => hdr(x).includes(quoted[1]) || txt(x).includes(quoted[1])).map((x) => ({ id: x.id, threadId: x.threadId }));
      const a = q.match(/(?:from|to):([^\s)]+)/)[1]; // lang-regex-ok: a Gmail query the module wrote
      if (q.startsWith("in:sent")) return live.filter((x) => x.labelIds.includes("SENT") && on(x, ["To", "Cc", "Bcc"]).includes(a)).map((x) => ({ id: x.id, threadId: x.threadId }));
      return live.filter((x) => on(x, ["From", "To", "Cc"]).includes(a)).map((x) => ({ id: x.id, threadId: x.threadId }));
    },
    gmailMessage: async (id) => messages.find((x) => x.id === id),
    gmailThread: async (id) => { calls.thread++; return { id, messages: messages.filter((x) => x.threadId === id) }; },
  };
}

test("Google Contacts is asked first and wins, including a contact's secondary address", async () => {
  const d = deps([], { contacts: [{ resource: "people/c1", name: "Ann", email: "ann@a.example", emails: ["ann@a.example", "ann.lee@b.example"] }] });
  const r = await rs.recipientSource("Ann.Lee@B.example", {}, d);
  assert.equal(r.ok, true);
  assert.equal(r.source, "google-contacts");
  assert.equal(r.address, "ann.lee@b.example");
  assert.equal(d.calls.search, 0, "no mail search once Contacts has it");
});

test("contactsSearch reads a contact in full when the search row shows a different primary email", async () => {
  const run = (args) => args[0] === "search"
    ? [{ resource: "people/c9", name: "Kim", email: "kim@home.example" }]
    : { contact: { emailAddresses: [{ value: "kim@home.example" }, { value: "kim@work.example" }] } };
  const rows = await rs.contactsSearch("kim@work.example", run);
  assert.deepEqual(rows[0].emails, ["kim@home.example", "kim@work.example"]);
});

test("a Contacts failure falls through to the correspondence check (and is reported), never to yes", async () => {
  const msgs = [m("s1", "t1", { From: USER, To: "bo@b.example" }, ["SENT"])];
  const r = await rs.recipientSource("bo@b.example", {}, deps(msgs, { contactsThrows: true }));
  assert.equal(r.source, "sent-to");
  assert.match(r.errors[0], /Contacts could not be read/);
  const r2 = await rs.recipientSource("no@b.example", {}, deps([], { contactsThrows: true }));
  assert.equal(r2.ok, false);
});

test("a Gmail failure refuses (fails closed) and says it could not check", async () => {
  const r = await rs.recipientSource("bo@b.example", {}, deps([], { gmailThrows: true }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /could not check/);
});

test("the user's correspondence: sent to it, or a Cc on a message the user answered", async () => {
  const msgs = [
    m("a1", "tA", { From: "Bo <bo@b.example>", To: USER, Cc: "kim@b.example" }, ["INBOX"]),
    m("a2", "tA", { From: USER, To: "bo@b.example" }, ["SENT"]),
  ];
  assert.equal((await rs.recipientSource("bo@b.example", {}, deps(msgs))).source, "sent-to");
  assert.equal((await rs.recipientSource("kim@b.example", {}, deps(msgs))).source, "replied-thread");
});

test("mail the user never answered is not a source, and the refusal says so", async () => {
  const msgs = [m("c1", "tC", { From: "cold@c.example", To: USER }, ["INBOX"], "write to cold@c.example")];
  const r = await rs.recipientSource("cold@c.example", {}, deps(msgs));
  assert.equal(r.ok, false);
  assert.match(r.reason, /never answered/);
});

test("the person's signature in their reply to the user counts; the same text before the user wrote does not", async () => {
  const sig = "Thanks\nCarol\ndave@k.example";
  const replied = [
    m("z1", "tZ", { From: USER, To: "carol@k.example" }, ["SENT"]),
    m("z2", "tZ", { From: "carol@k.example", To: USER }, ["INBOX"], sig),
  ];
  assert.equal((await rs.recipientSource("dave@k.example", {}, deps(replied))).source, "signature-in-reply");
  const unanswered = [m("y1", "tY", { From: "carol@k.example", To: USER }, ["INBOX"], sig)];
  assert.equal((await rs.recipientSource("dave@k.example", {}, deps(unanswered))).ok, false);
});

test("a signature in the person's first email counts once the user answered it", async () => {
  const msgs = [
    m("v1", "tV", { From: "Carol <carol@k.example>", To: USER }, ["INBOX"], "Proposal attached.\n\nCarol\nProjects: dave@k.example"),
    m("v2", "tV", { From: USER, To: "carol@k.example" }, ["SENT"], "Thanks Carol"),
  ];
  assert.equal((await rs.recipientSource("dave@k.example", {}, deps(msgs))).source, "signature-in-reply");
  // the same email, never answered, is no source
  assert.equal((await rs.recipientSource("dave@k.example", {}, deps(msgs.slice(0, 1)))).ok, false);
});

test("answering someone in their own thread at a new address is fine even when Contacts has another; a new draft is not", async () => {
  const msgs = [m("n1", "tN", { From: "Nora Vale <nora@work.example>", To: USER }, ["INBOX"])];
  const d = deps(msgs, { contacts: [{ name: "Nora Vale", email: "nora@home.example" }] });
  const r = await rs.recipientSource("nora@work.example", { threadId: "tN", displayName: "Nora Vale" }, d);
  assert.equal(r.source, "reply-target");
  assert.equal((await rs.recipientSource("nora@work.example", { displayName: "Nora Vale" }, d)).ok, false);
});

test("the assistant's own reply in a thread never vouches for an address (a guess stays a guess)", async () => {
  const msgs = [
    m("g1", "tG", { From: USER, To: "assistant@agent.example" }, ["SENT"], "what is their email?"),
    m("g2", "tG", { From: "assistant@agent.example", To: USER }, ["INBOX"], "Probably info@guessed-co.example"),
  ];
  assert.equal((await rs.recipientSource("info@guessed-co.example", {}, deps(msgs))).ok, false);
});

test("quoted history never vouches: the address must first appear in the reply itself", async () => {
  // a cold message, forwarded by the user to a colleague, who replies quoting it
  const msgs = [
    m("q1", "tF", { From: "cold@c.example", To: USER }, ["INBOX"], "call cold@c.example"),
    m("q2", "tF", { From: USER, To: "pat@colleague.example" }, ["SENT"], "> call cold@c.example"),
    m("q3", "tF", { From: "pat@colleague.example", To: USER }, ["INBOX"], "Spam.\n> > call cold@c.example"),
  ];
  const r = await rs.recipientSource("cold@c.example", {}, deps(msgs));
  assert.equal(r.ok, false);
  // and the colleague the user wrote to is fine
  assert.equal((await rs.recipientSource("pat@colleague.example", {}, deps(msgs))).source, "sent-to");
});

test("a Cc beside the person the user answered counts; a stranger in a thread the user only forwarded does not", async () => {
  const msgs = [
    m("a1", "tA", { From: "Bo <bo@b.example>", To: USER, Cc: "zed@b.example" }, ["INBOX"]),
    m("a2", "tA", { From: USER, To: "bo@b.example" }, ["SENT"]),
    m("f1", "tB", { From: "stranger@s.example", To: USER }, ["INBOX"]),
    m("f2", "tB", { From: USER, To: "pat@colleague.example" }, ["SENT"]),
  ];
  assert.equal((await rs.recipientSource("zed@b.example", {}, deps(msgs))).source, "replied-thread");
  assert.equal((await rs.recipientSource("stranger@s.example", {}, deps(msgs))).ok, false);
});

test("Google Contacts is authoritative by name: the same person at another address is refused, unless the user said it", async () => {
  const d = deps([m("s1", "t1", { From: USER, To: "nora@work.example" }, ["SENT"])], { contacts: [{ name: "Nora Vale", email: "nora@home.example" }] });
  const r = await rs.recipientSource("nora@work.example", { displayName: "Nora  Vale" }, d);
  assert.equal(r.ok, false);
  assert.match(r.reason, /authoritative/); // lang-regex-ok: a fixed phrase of a refusal the code wrote
  assert.equal((await rs.recipientSource("nora@work.example", { displayName: "Nora Vale", authorized: "use nora@work.example now" }, d)).source, "user-words");
  // a contact with that name but no email yet does not block (the case of a new contact)
  const d2 = deps([m("s1", "t1", { From: USER, To: "nora@work.example" }, ["SENT"])], { contacts: [{ name: "Nora Vale", emails: [] }] });
  assert.equal((await rs.recipientSource("nora@work.example", { displayName: "Nora Vale" }, d2)).source, "sent-to");
});

test("a draft is never evidence: the address on a draft in a thread proves nothing", async () => {
  const msgs = [
    m("d1", "tD", { From: USER, To: "guess@d.example" }, ["DRAFT"]),
    m("d0", "tD", { From: "other@d.example", To: USER }, ["INBOX"]),
  ];
  const r = await rs.recipientSource("guess@d.example", { threadId: "tD" }, deps(msgs));
  assert.equal(r.ok, false);
});

test("in the draft's own thread: answering the message's sender is allowed but not saveable; a stranger on nothing is not", async () => {
  const msgs = [m("q1", "tQ", { From: "Jo <jo@q.example>", "Reply-To": "desk@q.example", To: USER }, ["INBOX"])];
  const r = await rs.recipientSource("jo@q.example", { threadId: "tQ" }, deps(msgs));
  assert.equal(r.source, "reply-target");
  assert.equal(r.saveable, false);
  assert.equal((await rs.recipientSource("desk@q.example", { threadId: "tQ" }, deps(msgs))).source, "reply-target");
  assert.equal((await rs.recipientSource("else@q.example", { threadId: "tQ" }, deps(msgs))).ok, false);
  assert.equal((await rs.recipientSource("jo@q.example", {}, deps(msgs))).ok, false, "outside its thread it is no source");
  // once the user has written in the thread, it is their correspondence, and saveable
  const answered = [...msgs, m("q2", "tQ", { From: USER, To: "jo@q.example" }, ["SENT"])];
  const r2 = await rs.recipientSource("jo@q.example", { threadId: "tQ" }, deps(answered));
  assert.equal(r2.source, "this-thread");
  assert.equal(r2.saveable, true);
});

test("the user's own words name it: only when the exact address is in the words", async () => {
  assert.equal((await rs.recipientSource("new@n.example", { authorized: "send it to new@n.example please" }, deps([]))).source, "user-words");
  assert.equal((await rs.recipientSource("new@n.example", { authorized: "send it to renew@n.example" }, deps([]))).ok, false);
});

test("the assistant's mail to the user is not the user's correspondence", async () => {
  const msgs = [
    m("x1", "tX", { From: "assistant@agent.example", To: USER }, ["INBOX"]),
    m("x2", "tX", { From: "vendor@v.example", To: USER }, ["INBOX"], "contact vendor@v.example"),
  ];
  assert.equal((await rs.recipientSource("vendor@v.example", {}, deps(msgs))).ok, false);
});

test("not an address, or the user's own: answered without a lookup", async () => {
  const d = deps([]);
  assert.equal((await rs.recipientSource("Morgan", {}, d)).ok, false);
  assert.equal((await rs.recipientSource(USER, {}, d)).source, "own-address");
  assert.equal(d.calls.search, 0);
});

test("textHasAddress matches a whole address only", () => {
  assert.equal(rs.textHasAddress("Email: bob@x.example.", "bob@x.example"), true);
  assert.equal(rs.textHasAddress("<bob@x.example>", "bob@x.example"), true);
  assert.equal(rs.textHasAddress("jimbob@x.example", "bob@x.example"), false);
  assert.equal(rs.textHasAddress("bob@x.example.au", "bob@x.example"), false);
  assert.equal(rs.textHasAddress("BOB@X.EXAMPLE", "bob@x.example"), true);
});
