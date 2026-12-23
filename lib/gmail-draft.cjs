"use strict";
// gmail-draft — the three ways gmail-action writes a Gmail draft (a new draft,
// a draft reply, an update to an existing draft), all through ONE check,
// vetDraft, before anything is written.
//
// WHY ONE FUNCTION. A draft goes out as the user the moment they press send, so
// what it says and who it goes to are checked when it is written: the user's
// identity (it is from the user's own address), the installation's writing
// rules (lib/draft-gate.js: no em/en dashes, the user's signature) and the
// source of every third-party address (lib/recipient-source.cjs, agent/CLAUDE.md
// § Contact Lookups). An update that skipped them would let a checked draft be
// re-addressed or rewritten unchecked, so updateDraft runs vetDraft on the
// draft as it will stand after the change, exactly as a new draft is run.
// tests/gmail-draft.test.mjs drives the same cases through all three and
// requires the same verdicts.
//
// Gmail, the writing rules and the recipient check are injected (deps), so the
// module is pure and testable without a network or a token. bin/gmail-action
// wires the real ones and maps a refusal to its exit code.
//
// Refusals throw DraftRefused {exit, rule}: exit 14 for a recipient with no
// allowed source, 1 for the identity and writing rules (gmail-action's
// historic exit for a draft rule).

const { header, splitAddressList, addressOf, planReply, plainTextOf } = require("./gmail-reply.js");

class DraftRefused extends Error {
  constructor(message, { exit = 1, rule = "draft-rule", details = [] } = {}) {
    super(message);
    this.name = "DraftRefused";
    this.exit = exit;
    this.rule = rule;
    this.details = details;
  }
}

// Strip CR/LF from a header value (header injection).
const sanitizeHeader = (v) => String(v == null ? "" : v).replace(/[\r\n]+/g, " "); // lang-regex-ok: line breaks in a header value, a format

// RFC 2047 B-encoding for a header value with non-ASCII characters.
function encodeHeaderValue(value) {
  const v = String(value == null ? "" : value);
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(v)) return v; // lang-regex-ok: ASCII range test, a format
  return `=?UTF-8?B?${Buffer.from(v, "utf-8").toString("base64")}?=`;
}

// Markup detection (format, not language): the body opens with a tag or has a block-level close.
function looksLikeHtml(body) {
  const t = String(body || "").trimStart();
  return /^<(!doctype|html|body|div|p|table|h[1-6]|ul|ol|span|br)\b/i.test(t) // lang-regex-ok: HTML tag syntax
    || /<\/(div|p|table|ul|ol|li|h[1-6])>/i.test(t); // lang-regex-ok: HTML tag syntax
}

/** An address list (string, or array of strings that may themselves be lists) → entries. */
function entries(v) {
  const arr = Array.isArray(v) ? v : [v];
  return arr.flatMap((x) => splitAddressList(x || "")).filter(Boolean);
}

/** The display name of one address-list entry ("Jane Doe" <jane@…> → Jane Doe), or "". RFC 5322 structure. */
function displayNameOf(entry) {
  const e = String(entry || "");
  const lt = e.indexOf("<");
  if (lt <= 0) return "";
  let n = e.slice(0, lt).trim();
  if (n.startsWith('"') && n.endsWith('"') && n.length >= 2) n = n.slice(1, -1).split('\\"').join('"');
  return n.trim();
}

/** A complete RFC 5322 message for a draft. */
function buildMime({ from = "", to = "", cc = "", bcc = "", subject = "", inReplyTo = "", references = "", body = "", html = false }) {
  const lines = [];
  if (from) lines.push(`From: ${sanitizeHeader(from)}`);
  lines.push(`To: ${sanitizeHeader(to)}`);
  if (cc) lines.push(`Cc: ${sanitizeHeader(cc)}`);
  if (bcc) lines.push(`Bcc: ${sanitizeHeader(bcc)}`);
  lines.push(`Subject: ${encodeHeaderValue(sanitizeHeader(subject))}`);
  if (inReplyTo) lines.push(`In-Reply-To: ${sanitizeHeader(inReplyTo)}`);
  if (references) lines.push(`References: ${sanitizeHeader(references)}`);
  lines.push("MIME-Version: 1.0");
  const isHtml = html || looksLikeHtml(body);
  lines.push(`Content-Type: ${isHtml ? "text/html" : "text/plain"}; charset=utf-8`);
  return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

/**
 * Replace some headers of a raw RFC 5322 message, keeping everything else
 * byte for byte (the body, its MIME parts, the other headers). `set` maps a
 * header name to its new value; "" or null removes it. A header is folded
 * across lines when its continuation lines start with whitespace (RFC 5322
 * §2.2.3), and a replaced header takes its continuation lines with it.
 */
function rewriteHeaders(raw, set) {
  const s = String(raw);
  let cut = s.indexOf("\r\n\r\n");
  let nl = "\r\n";
  if (cut === -1) { cut = s.indexOf("\n\n"); nl = "\n"; }
  const head = cut === -1 ? s : s.slice(0, cut);
  const rest = cut === -1 ? "" : s.slice(cut);
  const names = new Set(Object.keys(set).map((n) => n.toLowerCase()));
  const kept = [];
  let dropping = false;
  for (const line of head.split(nl)) {
    const continuation = line.startsWith(" ") || line.startsWith("\t");
    if (continuation) { if (!dropping) kept.push(line); continue; }
    const colon = line.indexOf(":");
    const name = colon > 0 ? line.slice(0, colon).trim().toLowerCase() : "";
    dropping = names.has(name);
    if (!dropping) kept.push(line);
  }
  for (const [name, value] of Object.entries(set)) {
    const subject = name.toLowerCase() === "subject";
    if (value == null || (value === "" && !subject)) continue; // an empty Subject stays a header, empty
    const v = subject ? encodeHeaderValue(sanitizeHeader(value)) : sanitizeHeader(value);
    kept.push(`${name}: ${v}`);
  }
  return kept.join(nl) + (rest || `${nl}${nl}`);
}

/**
 * The one check every draft passes before it is written.
 *
 * @param {object} d
 * @param {string|string[]} d.to   @param {string|string[]} [d.cc]   @param {string|string[]} [d.bcc]
 * @param {string} [d.from]        the draft's From header ("" = the account's own default)
 * @param {string} [d.subject]     @param {string} [d.body]
 * @param {boolean} [d.inheritedSubject] the subject is the answered message's, carried forward
 * @param {string} [d.threadId]    the thread the draft belongs to
 * @param {string} [d.authorized]  the user's own words naming an address
 * @param {object} deps
 * @param {string} deps.selfAddress                 the authenticated account
 * @param {(a:string)=>boolean} deps.isSelf          the user's and the assistant's own addresses
 * @param {(a:string)=>Promise<boolean>|boolean} [deps.isUserIdentity] an address the user may send as (account + verified aliases)
 * @param {(args:object)=>{ok:boolean,message?:string,rule?:string}} [deps.checkDraft] the writing rules
 * @param {(addr:string, ctx:object)=>Promise<{ok:boolean,source?:string,reason?:string}>} [deps.recipientSource]
 * @param {{allowDashes?:boolean, allowUnsigned?:boolean}} [deps.overrides]
 * @returns {Promise<{external:string[], sources:Array<{address:string,source:string,detail?:string}>}>}
 */
async function vetDraft(d, deps) {
  const all = [...entries(d.to), ...entries(d.cc), ...entries(d.bcc)];
  const addrs = [...new Set(all.map(addressOf).filter(Boolean))];
  const nameOf = new Map();
  for (const e of all) { const a = addressOf(e), n = displayNameOf(e); if (a && n && !nameOf.has(a)) nameOf.set(a, n); }

  // 1. Identity: the draft speaks as the user, so its From (when it has one) is
  //    the user's own account or one of their verified send-as aliases, never
  //    the assistant's address or anyone else's.
  const fromEntries = entries(d.from);
  if (fromEntries.length) {
    const self = String(deps.selfAddress || "").toLowerCase();
    for (const e of fromEntries) {
      const a = addressOf(e);
      const ok = a === self || (deps.isUserIdentity ? await deps.isUserIdentity(a) : false);
      if (!ok) {
        throw new DraftRefused(`the draft is From ${a}, which is not the user's own address; a draft is written as the user only.`, { exit: 1, rule: "identity" });
      }
    }
  }

  // 2. The installation's writing rules (lib/draft-gate.js), judged with every
  //    recipient, Cc and Bcc included.
  if (deps.checkDraft) {
    const v = deps.checkDraft({
      // bare addresses: the rules only ask who is a third party, and a display name
      // with a comma ("Doe, Jane") must not split into a fake recipient
      to: addrs.join(", "), subject: d.subject || "", body: d.body || "", inheritedSubject: !!d.inheritedSubject,
      selfAddress: deps.selfAddress,
      allowDashes: !!(deps.overrides && deps.overrides.allowDashes),
      allowUnsigned: !!(deps.overrides && deps.overrides.allowUnsigned),
    });
    if (!v.ok) {
      const who = (v.external || []).join(", ");
      throw new DraftRefused(v.message || `draft to ${who} breaks the installation's draft rule "${v.rule || "unnamed"}".`, { exit: 1, rule: v.rule || "draft-rule" });
    }
  }

  // 3. Where each third-party address came from (lib/recipient-source.cjs).
  const external = addrs.filter((a) => !(deps.isSelf && deps.isSelf(a)) && a !== String(deps.selfAddress || "").toLowerCase());
  const sources = [];
  if (external.length && deps.recipientSource) {
    const missing = [];
    for (const a of external) {
      const r = await deps.recipientSource(a, { threadId: d.threadId || null, authorized: d.authorized || "", displayName: nameOf.get(a) || "" });
      if (r && r.ok) sources.push({ address: a, source: r.source, saveable: r.saveable !== false, detail: r.detail });
      else missing.push(`${a}: ${(r && r.reason) || "no allowed source"}`);
    }
    if (missing.length) {
      throw new DraftRefused(
        `no allowed source for ${missing.length === 1 ? "this recipient" : "these recipients"}. ${missing.join(" | ")}. `
        + "An address comes from Google Contacts or the user's own correspondence (a thread they sent to or replied in, or the person's signature in their reply), "
        + "or from the user's own words (--to-authorized \"<what they said>\"). Never guess one.",
        { exit: 14, rule: "recipient-source", details: missing },
      );
    }
  }
  return { external, sources };
}

const b64url = (s) => Buffer.from(String(s), "utf-8").toString("base64url");
const fromB64url = (s) => Buffer.from(String(s || ""), "base64url").toString("utf-8");

/** `draft <to> <subject> <body>`: a new draft, not in any thread. */
async function createDraft({ to, cc = [], bcc = [], subject = "", body = "", html = false, authorized = "" }, deps) {
  const toS = entries(to).join(", "), ccS = entries(cc).join(", "), bccS = entries(bcc).join(", ");
  const vet = await vetDraft({ to: toS, cc: ccS, bcc: bccS, subject, body, threadId: null, authorized }, deps);
  const raw = buildMime({ to: toS, cc: ccS, bcc: bccS, subject, body, html });
  const draft = await deps.gmail("/drafts", "POST", { message: { raw: b64url(raw) } });
  return { draft, to: toS, cc: ccS, subject, threadId: null, sources: vet.sources };
}

/**
 * `draft-reply <messageId> <body>`: a draft in the message's own thread. The
 * recipients, subject and threading headers come from planReply (the same plan
 * `reply` sends with): its Reply-To, else its From; --to replaces, --cc adds,
 * --reply-all copies the original To and Cc minus the user's own addresses.
 */
async function createDraftReply(messageId, body, { to = [], cc = [], replyAll = false, html = false, authorized = "" } = {}, deps) {
  const hs = ["From", "Reply-To", "To", "Cc", "Subject", "Message-ID", "References"].map((h) => `metadataHeaders=${h}`).join("&");
  const msg = await deps.gmail(`/messages/${messageId}?format=metadata&${hs}`);
  const headers = (msg && msg.payload && msg.payload.headers) || [];
  const plan = planReply({ headers, isSelf: deps.isSelf || (() => false), to, cc, replyAll });
  if (!plan.ok) throw new DraftRefused(plan.message, { exit: 1, rule: "reply-plan" });
  const toS = plan.to.join(", "), ccS = plan.cc.join(", ");
  // The subject is THEIRS, carried forward verbatim: rules about what is written do not judge it.
  const vet = await vetDraft({ to: toS, cc: ccS, subject: plan.subject, body, inheritedSubject: true, threadId: msg.threadId, authorized }, deps);
  const raw = buildMime({ to: toS, cc: ccS, subject: plan.subject, inReplyTo: plan.inReplyTo, references: plan.references, body, html });
  const draft = await deps.gmail("/drafts", "POST", { message: { raw: b64url(raw), threadId: msg.threadId } });
  return { draft, to: toS, cc: ccS, subject: plan.subject, threadId: msg.threadId, sources: vet.sources };
}

/**
 * `update-draft <draftId>`: change an existing draft's To, Cc, subject or body.
 * The draft as it will stand after the change is vetted exactly as a new one:
 * identity, writing rules (a reply's unchanged subject counts as inherited,
 * as it does for draft-reply) and every recipient's source, the unchanged ones
 * included, so a draft written some other way is checked the first time Jori
 * touches it. Nothing is written when the check refuses.
 *
 * @param {object} changes { to?: string[], cc?: string[], subject?: string, body?: string, html?: boolean, authorized?: string }
 *   `to`/`cc` replace the draft's list when given (an empty array clears Cc; To cannot be cleared).
 */
async function updateDraft(draftId, changes = {}, deps) {
  const cur = await deps.gmail(`/drafts/${draftId}?format=full`);
  const m = (cur && cur.message) || {};
  const headers = (m.payload && m.payload.headers) || [];
  const isReply = !!header(headers, "In-Reply-To");
  const next = {
    from: header(headers, "From"),
    to: changes.to && changes.to.length ? entries(changes.to).join(", ") : header(headers, "To"),
    cc: changes.cc ? entries(changes.cc).join(", ") : header(headers, "Cc"),
    bcc: header(headers, "Bcc"),
    subject: changes.subject != null ? changes.subject : header(headers, "Subject"),
    body: changes.body != null ? changes.body : plainTextOf(m.payload),
  };
  if (changes.body != null) {
    // A new body is a new text/plain or text/html message: attachments would be lost.
    const files = [];
    const walk = (p) => { if (!p) return; if (p.filename) files.push(p.filename); (p.parts || []).forEach(walk); };
    walk(m.payload);
    if (files.length) {
      throw new DraftRefused(`this draft has attachments (${files.join(", ")}); a new body would drop them. Change its recipients or subject only, or ask the user to edit the body in Gmail.`, { exit: 1, rule: "attachments" });
    }
  }
  const vet = await vetDraft({
    ...next,
    inheritedSubject: isReply && changes.subject == null,
    threadId: m.threadId || null,
    authorized: changes.authorized || "",
  }, deps);

  let raw;
  if (changes.body != null) {
    // A new body: a fresh message carrying the draft's own threading headers.
    raw = buildMime({
      from: next.from, to: next.to, cc: next.cc, bcc: next.bcc, subject: next.subject,
      inReplyTo: header(headers, "In-Reply-To"), references: header(headers, "References"),
      body: changes.body, html: !!changes.html,
    });
  } else {
    // Headers only: the draft's own bytes with To / Cc / Subject replaced, so its
    // body, layout and attachments stay exactly as they were.
    const rawDraft = await deps.gmail(`/drafts/${draftId}?format=raw`);
    raw = rewriteHeaders(fromB64url(rawDraft && rawDraft.message && rawDraft.message.raw), {
      ...(changes.to && changes.to.length ? { To: next.to } : {}),
      ...(changes.cc ? { Cc: next.cc } : {}),
      ...(changes.subject != null ? { Subject: next.subject } : {}),
    });
  }
  const message = { raw: b64url(raw), ...(m.threadId ? { threadId: m.threadId } : {}) };
  const draft = await deps.gmail(`/drafts/${draftId}`, "PUT", { id: draftId, message });
  return { draft, to: next.to, cc: next.cc, subject: next.subject, threadId: m.threadId || null, sources: vet.sources };
}

module.exports = {
  DraftRefused, vetDraft, createDraft, createDraftReply, updateDraft,
  buildMime, rewriteHeaders, encodeHeaderValue, looksLikeHtml, entries, displayNameOf,
};
