"use strict";
// recipient-source — where may an email address for a third party come from?
//
// The rule (agent/CLAUDE.md § Contact Lookups): Google Contacts is authoritative
// for anyone it already has. An address it does not have may come from the
// user's own correspondence: a thread the user sent to or replied in, or the
// person's signature in their reply to the user. Never from an email the user
// never answered, and never guessed. The user's own words ("draft it to
// bob@example.com") are a source too.
//
// This module is the code half of that rule. gmail-action runs it on every
// third-party recipient of every draft it writes (a new draft, a draft reply,
// an update to an existing draft; lib/gmail-draft.cjs), and `gmail-action
// recipient-source <address>` runs it on its own, so an agent can check an
// address and learn its source before drafting or saving it to Contacts.
//
// WHAT IT CHECKS IS STRUCTURE, NOT MEANING (agent/CLAUDE.md Rule #0b). It asks
// whether the exact address string sits in a Contacts entry, in a header of a
// message the user sent, in a header of a thread the user wrote in, or in the
// text of someone's reply to the user in such a thread. Whether that text is
// the person's own signature is a reading of language: the agent makes it and
// says so. The gate only refuses what no reading could make allowed: an
// address seen nowhere, or seen only in mail the user never answered.
//
// Drafts are never evidence. A draft sits in the thread it answers, carrying
// the very address being checked, so every message labelled DRAFT is skipped.
//
// Every Gmail and Contacts call is injected (deps), so the whole decision is
// unit tested without a network: tests/recipient-source.test.mjs.

const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { header, splitAddressList, addressOf, plainTextOf } = require("./gmail-reply.js");

const GOG = process.env.GOG_BIN || ["/opt/homebrew/bin/gog", "/usr/local/bin/gog"].find((p) => fs.existsSync(p)) || "gog";

const SEARCH_MAX = 10;        // messages read per text search
const PARTICIPANT_MAX = 50;   // messages listed per participant search (ids only)
const THREAD_MAX = 10;        // threads opened per step

const norm = (s) => String(s || "").trim().toLowerCase();

/** Every bare address on the address headers of one message. */
function addressesOn(msg, names = ["From", "Reply-To", "To", "Cc", "Bcc"]) {
  const headers = (msg && msg.payload && msg.payload.headers) || [];
  return names.flatMap((n) => splitAddressList(header(headers, n)).map(addressOf)).filter(Boolean);
}

const isDraft = (msg) => ((msg && msg.labelIds) || []).includes("DRAFT");

/**
 * A message the user wrote: Gmail labels it SENT (mail sent from the user's own
 * account, on their behalf included), or its From is one of the user's own
 * addresses. The assistant's own mail to the user is not the user's
 * correspondence, so `isUser` holds the user's addresses only.
 */
function byUser(msg, isUser) {
  if (!msg || isDraft(msg)) return false;
  if ((msg.labelIds || []).includes("SENT")) return true;
  const from = addressesOn(msg, ["From"]);
  return from.length > 0 && from.every((a) => isUser(a));
}

/** The address appears, as a whole address, in this text (case-insensitive). */
function textHasAddress(text, address) {
  const t = norm(text), a = norm(address);
  let i = t.indexOf(a);
  const addrChar = (c) => /[a-z0-9._%+-]/.test(c); // lang-regex-ok: the RFC 5322 addr-spec character set, a format
  while (i !== -1) {
    // A neighbouring address character makes it part of a longer address
    // ("xbob@example.com", "bob@example.com.au"); a full stop that ends a sentence does not.
    const before = i > 0 ? t[i - 1] : " ";
    const after = t[i + a.length] || " ";
    const next = t[i + a.length + 1] || " ";
    const longer = addrChar(before) || (addrChar(after) && !(after === "." && !addrChar(next)));
    if (!longer) return true;
    i = t.indexOf(a, i + 1);
  }
  return false;
}

/** A plain-looking email address (format only). */
function looksLikeAddress(s) {
  return /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(String(s || "")); // lang-regex-ok: addr-spec shape
}

/** A thread's messages, drafts left out, oldest first. */
function messagesOf(t) {
  return ((t && t.messages) || []).filter((m) => !isDraft(m))
    .map((m, i) => ({ m, i, at: Number(m.internalDate) || 0 }))
    .sort((a, b) => (a.at - b.at) || (a.i - b.i)).map((x) => x.m);
}

/**
 * Where may `address` come from?
 *
 * A thread counts as the user's correspondence with an address only when the
 * user wrote to someone on a message that carries it: the user wrote to the
 * address itself, or answered a message it was on (its sender, or a Cc beside
 * the person the user answered). A thread the user only forwarded, or a message
 * the assistant wrote, proves nothing. The signature case needs the address's
 * FIRST appearance in the thread to be in the text of a reply to the user from
 * someone the user wrote to in that thread (their reply, or their first email that
 * the user answered), so a quote of older mail never vouches for it.
 *
 * @param {string} address
 * @param {object} [ctx]
 * @param {string} [ctx.threadId]    the Gmail thread the draft belongs to (a reply)
 * @param {string} [ctx.authorized]  the user's own words naming this address
 * @param {string} [ctx.displayName] the display name the draft gives it ("Jane Doe" <jane@…>)
 * @param {object} deps
 * @param {(addr:string)=>boolean} deps.isSelf                    the user's and the assistant's own addresses (never "third parties")
 * @param {(addr:string)=>boolean} [deps.isUser]                  the user's own addresses only (who wrote a message); default isSelf
 * @param {(addr:string)=>Promise<Array<{email?:string,emails?:string[],resource?:string,name?:string}>>} [deps.contactsSearch]
 *        Google Contacts entries holding this address (throws when Contacts cannot be read)
 * @param {(name:string)=>Promise<Array<{name:string,emails:string[],resource?:string}>>} [deps.contactsByName]
 *        Google Contacts entries whose name is exactly this name
 * @param {(q:string,max:number)=>Promise<Array<{id:string,threadId:string}>>} deps.gmailSearch
 * @param {(id:string)=>Promise<object>} deps.gmailMessage        one message, metadata (labelIds + address headers)
 * @param {(threadId:string, format:"metadata"|"full")=>Promise<object>} deps.gmailThread
 * @returns {Promise<{ok:boolean, address:string, source?:string, saveable?:boolean, detail?:string, reason?:string, errors?:string[]}>}
 *   source: "own-address" | "user-words" | "google-contacts" | "this-thread" | "reply-target" | "sent-to" | "replied-thread" | "signature-in-reply".
 *   saveable: whether the address may be saved to Google Contacts on this evidence. "reply-target"
 *   (answering the sender of a message in its own thread, which the user never wrote in) is good for
 *   that one draft only: it is not the user's correspondence, so it is never saved.
 */
async function recipientSource(address, ctx = {}, deps = {}) {
  const addr = norm(address);
  const errors = [];
  const isSelf = deps.isSelf || (() => false);
  const isUser = deps.isUser || isSelf;
  const out = (o) => ({ address: addr, ...o, ...(o.ok ? { saveable: o.saveable !== false } : {}), ...(errors.length ? { errors } : {}) });
  // A message by a third party: not a draft, not the user's, and not the assistant's own.
  const byOther = (m) => !isDraft(m) && !byUser(m, isUser) && !addressesOn(m, ["From"]).some((a) => isSelf(a));

  if (!looksLikeAddress(addr)) {
    return out({ ok: false, reason: `"${address}" is not an email address` });
  }
  if (isSelf(addr)) return out({ ok: true, source: "own-address", saveable: false, detail: "the user's or the assistant's own address" });

  // 1. The user's own words.
  if (ctx.authorized && textHasAddress(ctx.authorized, addr)) {
    return out({ ok: true, source: "user-words", detail: `the user's words: "${String(ctx.authorized).slice(0, 160)}"` });
  }

  // 2. Google Contacts, authoritative for anyone it has (by name too: 3b below).
  if (deps.contactsSearch) {
    try {
      const rows = (await deps.contactsSearch(addr)) || [];
      const hit = rows.find((r) => [r.email, ...(r.emails || [])].some((e) => norm(e) === addr));
      if (hit) return out({ ok: true, source: "google-contacts", saveable: false, detail: `Google Contacts: ${hit.name || hit.resource || addr}` });
    } catch (e) {
      errors.push(`Google Contacts could not be read (${String((e && e.message) || e).slice(0, 120)})`);
    }
  }
  const threadCache = new Map();
  const thread = async (id, format) => {
    const key = `${id}:${format}`;
    if (!threadCache.has(key)) threadCache.set(key, await deps.gmailThread(id, format));
    return threadCache.get(key);
  };
  // The user wrote to someone on a message of this thread that carries the address.
  const correspondedIn = (t) => {
    const msgs = messagesOf(t);
    const wroteTo = new Set(msgs.filter((m) => byUser(m, isUser)).flatMap((m) => addressesOn(m, ["To", "Cc", "Bcc"])).filter((a) => !isSelf(a)));
    if (!wroteTo.size) return false;
    return msgs.some((m) => {
      const on = addressesOn(m);
      return on.includes(addr) && on.some((a) => wroteTo.has(a));
    });
  };

  try {
    // 3. The draft's own thread: the addresses already used there are fine to answer, even
    //    one Contacts holds differently (replying is not looking anyone up).
    if (ctx.threadId) {
      const t = await thread(ctx.threadId, "metadata");
      if (correspondedIn(t)) {
        return out({ ok: true, source: "this-thread", detail: `on a message in this thread, which the user answered or wrote to (thread ${ctx.threadId})` });
      }
      const sender = messagesOf(t).find((m) => byOther(m) && addressesOn(m, ["From", "Reply-To"]).includes(addr));
      if (sender) {
        return out({ ok: true, source: "reply-target", saveable: false, detail: `wrote the message this draft answers (thread ${ctx.threadId}); good for answering it there, not a source to save to Contacts` });
      }
    }
  } catch (e) {
    errors.push(`Gmail could not be read (${String((e && e.message) || e).slice(0, 120)})`);
    return out({ ok: false, reason: `could not check ${addr}: ${errors.join("; ")}` });
  }

  // 3b. Contacts is authoritative by name: outside the draft's own thread, a contact of
  //     exactly the draft's display name holding other addresses refuses this one.
  const name = String(ctx.displayName || "").split(" ").filter(Boolean).join(" ");
  if (name && deps.contactsByName) {
    try {
      const same = ((await deps.contactsByName(name)) || []).filter((c) => (c.emails || []).length);
      if (same.length && !same.some((c) => c.emails.some((e) => norm(e) === addr))) {
        const has = same.flatMap((c) => c.emails).join(", ");
        return out({ ok: false, reason: `Google Contacts has ${name} at ${has}, and it is authoritative for anyone it has. If ${addr} is a different person or a new address, ask the user and pass their words with --to-authorized` });
      }
    } catch (e) {
      errors.push(`Google Contacts could not be read by name (${String((e && e.message) || e).slice(0, 120)})`);
    }
  }

  try {
    // 4. The user's correspondence: a message the user sent to it ...
    const sent = (await deps.gmailSearch(`in:sent (to:${addr} OR cc:${addr} OR bcc:${addr}) -in:drafts`, 5)) || [];
    for (const h of sent.slice(0, 5)) {
      const m = await deps.gmailMessage(h.id);
      if (m && byUser(m, isUser) && addressesOn(m, ["To", "Cc", "Bcc"]).includes(addr)) {
        return out({ ok: true, source: "sent-to", detail: `the user wrote to it (message ${h.id})` });
      }
    }
    // ... or a thread where the user wrote to someone on a message that carries it.
    const seen = (await deps.gmailSearch(`(from:${addr} OR to:${addr} OR cc:${addr}) -in:drafts`, PARTICIPANT_MAX)) || [];
    const participantThreads = [...new Set(seen.map((h) => h.threadId))].slice(0, THREAD_MAX);
    for (const id of participantThreads) {
      if (correspondedIn(await thread(id, "metadata"))) {
        return out({ ok: true, source: "replied-thread", detail: `in a thread the user answered or wrote to its people (thread ${id})` });
      }
    }

    // 5. The person's signature in their mail with the user: the address's first
    //    appearance in the thread is in the text of a message from someone the user
    //    wrote to there (a quote of older mail is never first).
    const textHits = (await deps.gmailSearch(`"${addr}" -in:drafts`, SEARCH_MAX)) || [];
    const textThreads = [...new Set(textHits.map((h) => h.threadId))].slice(0, THREAD_MAX);
    for (const id of textThreads) {
      const msgs = messagesOf(await thread(id, "full"));
      const wroteTo = new Set(msgs.filter((x) => byUser(x, isUser)).flatMap((x) => addressesOn(x, ["To", "Cc", "Bcc"])).filter((a) => !isSelf(a)));
      if (!wroteTo.size) continue;
      const first = msgs.findIndex((m) => addressesOn(m).includes(addr) || textHasAddress(plainTextOf(m.payload), addr));
      if (first === -1) continue;
      const m = msgs[first];
      // first seen in the text of a message from someone the user wrote to in this thread
      // (their reply, or their first email that the user answered): a quote of older mail
      // shows up first in that older mail, or in the user's own forward, and fails here
      if (byOther(m) && addressesOn(m, ["From"]).some((a) => wroteTo.has(a)) && textHasAddress(plainTextOf(m.payload), addr)) {
        return out({ ok: true, source: "signature-in-reply", detail: `in the text of a reply to the user (message ${m.id})` });
      }
    }

    if (participantThreads.length || textThreads.length) {
      return out({ ok: false, reason: `${addr} appears only in mail the user never answered or wrote to; that is not a source (agent/CLAUDE.md § Contact Lookups)` });
    }
  } catch (e) {
    errors.push(`Gmail could not be read (${String((e && e.message) || e).slice(0, 120)})`);
    return out({ ok: false, reason: `could not check ${addr}: ${errors.join("; ")}` });
  }
  return out({ ok: false, reason: `${addr} is not in Google Contacts or anywhere in the user's correspondence; never guess an address (agent/CLAUDE.md § Contact Lookups)` });
}

/** `gog contacts <args>` → parsed JSON. Throws on a non-zero exit (Contacts unreadable). */
function gogContacts(args) {
  try { require("./load-env.js").loadEnv(); } catch { /* the keyring password may already be in the environment */ }
  const r = spawnSync(GOG, ["contacts", ...args, "--no-input"], {
    encoding: "utf8", timeout: 30000, env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH || ""}` },
  });
  if (r.error) throw new Error(r.error.message);
  if (r.status !== 0) throw new Error(String(r.stderr || r.stdout || `gog exited ${r.status}`).trim().slice(0, 200));
  const out = String(r.stdout || "").trim();
  return out ? JSON.parse(out) : null;
}

/**
 * The Google Contacts entries holding `address`, through gog (agent/CLAUDE.md:
 * never hand-rolled People API calls). A search row shows only a contact's
 * primary email, so a row found by a secondary one is read in full.
 */
async function contactsSearch(address, run = gogContacts) {
  const a = norm(address);
  const rows = run(["search", a, "-j", "--results-only", "--max", "10"]) || [];
  const out = [];
  for (const r of Array.isArray(rows) ? rows : (rows.contacts || [])) {
    if (norm(r.email) === a) { out.push(r); continue; }
    if (!r.resource) continue;
    const got = run(["get", r.resource, "-j", "--results-only"]) || {};
    const c = got.contact || got;
    const emails = (c.emailAddresses || []).map((e) => e && e.value).filter(Boolean);
    out.push({ ...r, emails });
  }
  return out;
}

/** Google Contacts entries whose name is exactly `name` (case and spacing aside), each with all its emails. */
async function contactsByName(name, run = gogContacts) {
  const want = String(name || "").split(" ").filter(Boolean).join(" ").toLowerCase();
  if (!want) return [];
  const rows = run(["search", want, "-j", "--results-only", "--max", "10"]) || [];
  const out = [];
  for (const r of Array.isArray(rows) ? rows : (rows.contacts || [])) {
    if (!r.resource) continue;
    const got = run(["get", r.resource, "-j", "--results-only"]) || {};
    const c = got.contact || got;
    const names = (c.names || []).flatMap((n) => [n.displayName, n.unstructuredName, [n.givenName, n.familyName].filter(Boolean).join(" ")])
      .map((x) => String(x || "").split(" ").filter(Boolean).join(" ").toLowerCase()).filter(Boolean);
    if (!names.includes(want)) continue;
    out.push({ resource: r.resource, name: r.name || name, emails: (c.emailAddresses || []).map((e) => e && e.value).filter(Boolean) });
  }
  return out;
}

module.exports = { recipientSource, contactsSearch, contactsByName, gogContacts, messagesOf, textHasAddress, looksLikeAddress, byUser, addressesOn };
