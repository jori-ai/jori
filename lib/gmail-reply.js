// gmail-reply — the pure half of `gmail-action reply`: who a threaded reply
// goes to, its subject, and the headers that put it in the original's thread.
//
// gmail-action runs main() on import, so this logic lives here where a test can
// reach it without a Gmail token (tests/gmail-reply.test.mjs). Everything below
// reads machine-generated header syntax (RFC 5322 address lists, Message-ID
// tokens, the "Re:" reply prefix); none of it interprets what anyone wrote.

"use strict";

// Header lookup by name, case-insensitively: senders emit Message-ID,
// Message-Id and message-id alike.
function header(headers, name) {
  const n = String(name).toLowerCase();
  const h = (headers || []).find((x) => String(x.name || "").toLowerCase() === n);
  return h ? String(h.value || "") : "";
}

// Split an RFC 5322 address list on the commas that separate entries, not the
// ones inside a quoted display name ("Doe, Jane" <jane@x>) or an angle address.
function splitAddressList(value) {
  const out = [];
  let cur = "";
  let quoted = false;
  let angle = 0;
  const s = String(value || "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && quoted && i + 1 < s.length) { cur += c + s[++i]; continue; }
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === "<") angle++;
    else if (!quoted && c === ">" && angle > 0) angle--;
    if (c === "," && !quoted && angle === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// The bare, lowercased address of one list entry.
function addressOf(entry) {
  const angle = String(entry || "").match(/<([^>]*)>/); // lang-regex-ok: pulls the addr-spec out of RFC 5322 header syntax
  return (angle ? angle[1] : String(entry || "")).trim().toLowerCase();
}

// "Re: <subject>", unless the subject already carries a reply prefix (any case).
function replySubject(subject) {
  const s = String(subject || "").trim();
  if (/^re:/i.test(s)) return s; // lang-regex-ok: the RFC 5322 reply prefix, a header convention
  return s ? `Re: ${s}` : "Re:";
}

// References for a reply = the original's References followed by its own
// Message-ID (RFC 5322 §3.6.4), deduped, order kept.
function replyReferences(references, messageId) {
  const ids = String(references || "").split(/\s+/).filter(Boolean);
  const mid = String(messageId || "").trim();
  if (mid) ids.push(mid);
  return [...new Set(ids)].join(" ");
}

/**
 * Plan a threaded reply to one message.
 *
 * @param {object}   args
 * @param {Array<{name:string,value:string}>} args.headers  the original's headers
 * @param {(addr:string)=>boolean} args.isSelf  true for the user's and the agent's own addresses
 * @param {string[]} [args.to]        explicit --to values (each may itself be a list); replaces the default recipient
 * @param {string[]} [args.cc]        explicit --cc values, added to the Cc
 * @param {boolean}  [args.replyAll]  also copy the original's To and Cc, minus the user's own addresses
 * @returns {{ok:true, to:string[], cc:string[], subject:string, inReplyTo:string, references:string}
 *          | {ok:false, message:string}}
 *
 * Default recipient: the original's Reply-To, else its From. When the
 * original was the user's own message (its From is one of their addresses), a
 * reply to it continues the conversation with whoever they wrote to, so the
 * default becomes the original's To minus their own addresses. When that leaves
 * no one, the plan fails and asks for --to rather than guess.
 */
function planReply({ headers, isSelf = () => false, to = [], cc = [], replyAll = false } = {}) {
  const list = (vals) => vals.flatMap((v) => splitAddressList(v));
  const notSelf = (entries) => entries.filter((e) => !isSelf(addressOf(e)));

  const fromEntries = splitAddressList(header(headers, "From"));
  const origTo = splitAddressList(header(headers, "To"));
  const origCc = splitAddressList(header(headers, "Cc"));
  const ownOriginal = fromEntries.length > 0 && fromEntries.every((e) => isSelf(addressOf(e)));

  const replyTo = splitAddressList(header(headers, "Reply-To"));
  const defaultTo = ownOriginal ? notSelf(origTo) : (replyTo.length ? replyTo : fromEntries);
  let toList = to.length ? list(to) : defaultTo;
  let ccList = [];

  if (replyAll) {
    // Everyone else on the original: with --to, that includes whoever the
    // reply would otherwise have gone to. On a reply to the user's own
    // message, its To is already the default To.
    if (to.length) ccList.push(...notSelf(defaultTo));
    ccList.push(...notSelf(ownOriginal ? origCc : [...origTo, ...origCc]));
  }
  ccList.push(...list(cc));

  // Dedupe by address: nobody appears twice, and nobody in To is also in Cc.
  const seen = new Set();
  const dedupe = (entries) => entries.filter((e) => {
    const a = addressOf(e);
    if (!a || seen.has(a)) return false;
    seen.add(a);
    return true;
  });
  toList = dedupe(toList);
  ccList = dedupe(ccList);

  if (!toList.length) {
    return {
      ok: false,
      message: ownOriginal
        ? "the original message is your own and was addressed to no one else; pass --to <address>."
        : "the original message has no From or Reply-To to answer; pass --to <address>.",
    };
  }

  const messageId = header(headers, "Message-ID").trim();
  return {
    ok: true,
    to: toList,
    cc: ccList,
    subject: replySubject(header(headers, "Subject")),
    inReplyTo: messageId,
    references: replyReferences(header(headers, "References"), messageId),
  };
}

// The original's readable text, for --quote: the first text/plain part, else
// the first text/html part with its markup removed (format, not language).
function plainTextOf(payload) {
  const parts = [];
  const walk = (p) => { if (!p) return; parts.push(p); (p.parts || []).forEach(walk); };
  walk(payload);
  const decode = (p) => Buffer.from(String(p.body?.data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  const plain = parts.find((p) => p.mimeType === "text/plain" && p.body?.data);
  if (plain) return decode(plain);
  const html = parts.find((p) => p.mimeType === "text/html" && p.body?.data);
  if (!html) return "";
  return decode(html)
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The quoted original appended under a reply body: Gmail's own attribution
// line and quote form, plain or HTML to match the reply.
function quoteBlock({ text, date, from, html = false }) {
  const attribution = `On ${date || "an earlier date"}, ${from || "the sender"} wrote:`;
  const body = String(text || "").replace(/\r\n/g, "\n").trimEnd();
  if (html) {
    return `<br><br><div class="gmail_quote"><div>${escapeHtml(attribution)}</div>`
      + `<blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px #ccc solid;padding-left:1ex">`
      + `${escapeHtml(body).replace(/\n/g, "<br>")}</blockquote></div>`;
  }
  return `\n\n${attribution}\n${body.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n")}\n`;
}

module.exports = { header, splitAddressList, addressOf, replySubject, replyReferences, planReply, plainTextOf, quoteBlock };
