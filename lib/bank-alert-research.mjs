// bank-alert-research — what Jori already knows about a bank transaction,
// gathered BEFORE the bank-alert judge decides whether to interrupt the user.
//
// The user (2026-11-04), after the first Jev-judged run flagged a $37,000
// client payment, a pension wire and a deposit-account payout that the books
// and memory already explained: "we should pass memory and ledger data to jev
// for the decision. many of these transactions are expected and should be
// researched before alerting."
//
// So for every candidate (lib/bank-alert-judge.mjs) this gathers, in parallel
// and each under its own deadline:
//
//   ledger  — the user's recorded finance facts (fin_* tables, bin/finance-facts):
//             a recorded verdict on this transaction (fin_txn_override), expected
//             income and scheduled payments on this account, invoice and
//             security-deposit rows that name this transaction, open invoices,
//             and the deposits held in this account.
//   books   — the rental books' own entry for this transaction
//             (lib/rental-ledger.js; doc `plaid:<transaction_id>`): category,
//             property, the classifier's reason, a matched receipt, an override.
//   memory  — unified recall (lib/unified-recall.mjs: recent chat, the user's
//             replies, the wiki, indexed mail) for the payee/description.
//   email   — Gmail messages within ten days that contain this exact amount
//             (a payout notice, an invoice, a wire confirmation), and, when
//             the hub knows the payee, mail from that provider's address.
//   hub     — what the rental hub knows about whoever this charge paid
//             (lib/rental-ledger.js vendorContext): its service-provider
//             directory matched by the hub's own payee-alias rule, the work
//             orders (tickets) and mail the hub filed for that provider, the
//             books' earlier charges from the same payee, a tenant the payee
//             is, and which property the paying card belonged to that day (the
//             registry's ownership slices). `lane: "portfolio"` when those
//             records tie the charge to the portfolio. Read before anything
//             says a charge is unexplained: an alert once said nothing tied
//             to a contractor's charge the hub's directory already named.
//   receipts — receipts read from mail (Supabase `receipts`, every scanned
//             mailbox) with this exact total, near this date.
//   household_mail — the other household mailboxes the installation names
//             (agent/local/config/charge-research.json `household_mailboxes`),
//             searched through gog when this machine holds a token for one;
//             one it cannot read, or whose search fails, is listed under
//             `not_connected`, so the writer says what it could not check
//             instead of "nothing ties". Their snippets reach the writer (the
//             assistant's own model) but not the judge (judgeState drops them).
//
// Structure only: account ids, transaction ids, amounts and dates select the
// rows, and the bank's own description is handed to search as-is. Whether any
// of it EXPLAINS the transaction is the judge's reading (Rule #0b).
//
// Every source fails soft: an error or a timeout leaves that source `null`
// with a note, and the judge decides on what came back. A source that is not
// configured on this installation (no rental books, no Gmail token) is simply
// absent. Bank data never leaves Jori's own stores here: Supabase, the user's
// own Firestore books, the local wiki/recall index and the user's own Gmail.

import { createRequire } from "node:module";
import { execFile } from "node:child_process";

const require = createRequire(import.meta.url);
const SNIPPET = 280;

/** This installation's charge-research settings (agent/local/config/charge-research.json). */
function researchConfig() {
  try {
    return require("./instance.cjs").localConfig("charge-research", {
      household_mailboxes: [], // [{account, label}]: other mailboxes in the household worth searching
    });
  } catch { return { household_mailboxes: [] }; }
}

function withDeadline(p, ms, what) {
  let t;
  const late = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); t.unref?.(); });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}

const trim = (s, n = SNIPPET) => {
  const v = String(s ?? "").split(/\s+/).join(" ").trim(); // lang-regex-ok: whitespace collapse for display only
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
};

function ids(ref) {
  return [...new Set([ref.transaction_id, ref.pending_transaction_id].filter(Boolean))];
}

// ── ledger: the user's recorded finance facts ──────────────────────────────

async function rest(pathAndQuery) {
  const { request } = require("./supabase-rest.js");
  const rows = await request(pathAndQuery, { method: "GET" });
  return Array.isArray(rows) ? rows : [];
}

const inList = (xs) => `in.(${xs.map((x) => `"${x}"`).join(",")})`;

export async function ledgerFacts(ref, { fetchRows = rest } = {}) {
  const tx = ids(ref);
  const acct = ref.account_id;
  const q = (table, params) => fetchRows(`/rest/v1/${table}?${new URLSearchParams(params)}`).catch(() => null);
  const [override, income, payments, invoiceMatch, openInvoices, depositMoves, depositsHere] = await Promise.all([
    tx.length ? q("fin_txn_override", { select: "kind,property_id,note,set_by,set_at", transaction_id: inList(tx) }) : [],
    acct ? q("fin_expected_income", { select: "label,payer_contains,amount,tolerance,cadence,due_day,grace_days,active_from,active_to,note", account_id: `eq.${acct}` }) : [],
    acct ? q("fin_scheduled_payments", { select: "label,kind,amount_rule,fixed_amount,due_day,autopay,active,descriptor_contains,note,funding_account_id,target_account_id", or: `(funding_account_id.eq.${acct},target_account_id.eq.${acct})` }) : [],
    tx.length ? q("fin_invoice_matches", { select: "invoice_number,amount,paid_on,basis", plaid_transaction_id: inList(tx) }) : [],
    q("fin_invoices", { select: "number,payer,invoice_date,amount,due_date,paid_amount,status", status: "neq.paid", voided: "is.false", order: "invoice_date.desc", limit: "6" }),
    tx.length ? q("fin_deposit_movements", { select: "kind,amount,on_date,basis,evidence", plaid_transaction_id: inList(tx) }) : [],
    ref.account_mask ? q("fin_deposits", { select: "tenant,property_name,amount,state,lease_end,location", location_account_mask: `eq.${ref.account_mask}`, limit: "30" }) : [],
  ]);
  const scrub = (rows) => (rows || []).map((r) => {
    const { funding_account_id, target_account_id, ...rest } = r;
    const out = { ...rest };
    if (funding_account_id !== undefined) out.this_account_is = funding_account_id === acct ? "funding" : "target";
    if (out.note) out.note = trim(out.note, 400);
    if (out.evidence) out.evidence = trim(out.evidence, 300);
    return out;
  });
  return {
    recorded_verdict: scrub(override),
    expected_income_on_this_account: scrub(income),
    scheduled_payments_on_this_account: scrub(payments),
    invoice_payment_match: scrub(invoiceMatch),
    open_invoices: scrub(openInvoices),
    security_deposit_movement: scrub(depositMoves),
    security_deposits_held_in_this_account: (depositsHere || []).length
      ? { count: depositsHere.length, total_usd: depositsHere.reduce((s, d) => s + Number(d.amount || 0), 0), tenants: depositsHere.slice(0, 30).map((d) => ({ tenant: d.tenant, property: d.property_name, amount: Number(d.amount), state: d.state, lease_end: d.lease_end })) }
      : null,
  };
}

// ── books: the rental hub's own entry ───────────────────────────────────────

let _books;
function booksClient() {
  if (_books !== undefined) return _books;
  _books = null;
  try {
    const { config } = require("./rental-ledger.js");
    const cfg = config();
    if (!cfg.firebase_project) return null;
    const { FirestoreClient } = require("./firestore-rest.js");
    _books = new FirestoreClient({ projectId: cfg.firebase_project, envVar: cfg.service_account_env || undefined });
  } catch { _books = null; } // no key on this machine: no books source
  return _books;
}

export async function booksEntry(ref, { client = booksClient() } = {}) {
  if (!client) return undefined;
  for (const id of ids(ref)) {
    const d = await client.get("financial-transactions", `plaid:${id}`);
    if (!d) continue;
    const c = d.override || d.classification || {};
    const r = d.receipt || null;
    return {
      category: c.categoryId || null,
      property: c.propertyId || null,
      classified_by: c.method || null,
      confidence: c.confidence ?? null,
      reason: c.reason ? trim(c.reason, 300) : null,
      overridden: Boolean(d.override),
      reviewed: d.reviewed === true,
      entity: d.entity?.classification ? { category: d.entity.classification.categoryId, entity: d.entity.classification.entityId, reason: trim(d.entity.classification.reason, 200) } : null,
      receipt: r ? { vendor: r.vendor || null, lines: (r.lineItems || []).slice(0, 4).map((l) => trim(l.description, 160)) } : null,
    };
  }
  return null;
}

// ── memory: what the user and Jori already know ─────────────────────────────

export async function memoryHits(query, { recallFn = null } = {}) {
  const q = String(query || "").trim();
  if (!q) return [];
  const recall = recallFn || (await import("./unified-recall.mjs")).recall;
  const r = await recall(q, { k: 6, chatSinceDays: 60, events: false, sourceTimeoutMs: 1500 });
  return (r.results || []).slice(0, 6).map((h) => ({
    source: h.source,
    title: h.title || null,
    when: h.created_at || h.date || null,
    text: trim(h.snippet || h.text || "", SNIPPET),
  }));
}

// ── email: messages that carry this exact amount ────────────────────────────

function gmailDate(iso, days) {
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10).split("-").join("/");
}

export function amountQuery(amount, date) {
  const a = Math.abs(Number(amount));
  const fixed = a.toFixed(2);
  const commas = a.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const forms = [...new Set([commas, fixed])].map((f) => `"${f}"`).join(" OR ");
  return `(${forms}) after:${gmailDate(date, -10)} before:${gmailDate(date, 4)}`;
}

/** Mail from the payee's own addresses (the hub's provider directory), over the last four months. */
export function providerQuery(emails, date) {
  const list = [...new Set((emails || []).map((e) => String(e || "").trim().toLowerCase()).filter((e) => e.includes("@") && !e.includes(" ")))];
  if (!list.length) return null;
  return `from:(${list.join(" OR ")}) after:${gmailDate(date, -120)} before:${gmailDate(date, 4)}`;
}

/** The Gmail searches for one charge: its exact amount, and mail from the provider the hub matched. */
export function mailQueries(ref, hub) {
  const qs = [amountQuery(ref.amount, ref.date)];
  const pq = providerQuery((hub?.providers || []).map((p) => p.email), ref.date);
  if (pq) qs.push(pq);
  return qs;
}

export async function emailHits(amount, date, { gmail = null, queries = null } = {}) {
  const g = gmail || (await import("./gmail-read.mjs"));
  const seen = new Set();
  const out = [];
  for (const q of queries || [amountQuery(amount, date)]) {
    const found = await g.searchIds(q, { max: 3 });
    for (const id of found) {
      if (seen.has(id)) continue;
      seen.add(id);
      const m = await g.getMessage(id);
      out.push({
        from: trim(g.header(m, "From"), 120),
        subject: trim(g.header(m, "Subject"), 160),
        date: g.header(m, "Date"),
        snippet: trim(m.snippet, SNIPPET),
      });
    }
  }
  return out;
}

// ── hub: what the rental hub knows about the payee ──────────────────────────

const _hubCache = new Map();
function hubList(client, collection) {
  if (!_hubCache.has(collection)) _hubCache.set(collection, client.list(collection).catch((e) => { _hubCache.delete(collection); throw e; }));
  return _hubCache.get(collection);
}

/**
 * The hub's records about the payee of one charge. `ref` carries the bank row's
 * descriptor and merchant name. Reads the provider directory and registry
 * (cached per process), the books' rows sharing the payee (equality queries on
 * the descriptor, the merchant name and each matched alias), and the matched
 * providers' tickets and filed mail. undefined when no books are configured.
 */
export async function hubVendor(ref, { client = booksClient() } = {}) {
  if (!client) return undefined;
  const L = require("./rental-ledger.js");
  const source = { description: ref.description || ref.query || "", merchantName: ref.merchant_name || null, date: String(ref.date || "").slice(0, 10), amount: ref.amount };
  const [providers, properties, categories, accounts] = await Promise.all([
    hubList(client, "service-providers"),
    hubList(client, "financial-properties"),
    hubList(client, "financial-categories").catch(() => []),
    hubList(client, "financial-accounts").catch(() => []),
  ]);
  const matched = L.providersForPayee(providers, source);
  const eq = (field, value) => (value ? client.query("financial-transactions", { where: [[field, "EQUAL", value]], limit: 60 }).catch(() => []) : Promise.resolve([]));
  const values = new Set([source.description, source.merchantName].filter(Boolean));
  for (const p of matched) for (const a of (p.payeeAliases || []).slice(0, 4)) values.add(a);
  const lookups = [...values].slice(0, 8).flatMap((v) => [eq("source.description", v), eq("source.merchantName", v)]);
  const byProvider = (collection) => Promise.all(matched.map((p) => client.query(collection, { where: [["providerId", "EQUAL", p.id]], limit: 20 }).catch(() => []))).then((x) => x.flat());
  const needsTenants = Boolean(L.zellePayee(source.description));
  const [history, tickets, inbound, tenants] = await Promise.all([
    Promise.all(lookups).then((x) => x.flat()),
    byProvider("tickets"),
    byProvider("ticket-inbound"),
    needsTenants ? hubList(client, "tenants").catch(() => []) : Promise.resolve([]),
  ]);
  return L.vendorContext({
    source,
    transactionIds: ids(ref),
    providers,
    history,
    tickets,
    inbound,
    tenants,
    properties,
    categories: new Map((categories || []).map((c) => [c.id, c])),
    regions: L.config().provider_regions || {},
    accounts,
    mask: ref.account_mask || null,
  });
}

// ── receipts: what mail said was bought, for this exact total ───────────────

export async function receiptHits(ref, { fetchRows = rest, mailboxes = researchConfig().household_mailboxes } = {}) {
  const a = Math.abs(Number(ref.amount));
  if (!Number.isFinite(a) || !ref.date) return [];
  const day = (n) => gmailDate(ref.date, n).split("/").join("-");
  const params = new URLSearchParams({ select: "account,vendor,date,total,card_last4,email_subject", total: `eq.${a.toFixed(2)}`, order: "date.desc", limit: "5" });
  params.append("date", `gte.${day(-10)}`);
  params.append("date", `lte.${day(4)}`);
  const rows = await fetchRows(`/rest/v1/receipts?${params}`);
  const labelOf = new Map((mailboxes || []).map((m) => [mailboxKey(m.account), m.label || "another household mailbox"]));
  return (rows || []).map((r) => ({
    // A mailbox is named by its label, never its address.
    from_mailbox: labelOf.get(mailboxKey(r.account)) || (String(r.account || "").includes("@") ? "your mailbox" : r.account || null),
    vendor: r.vendor || null,
    date: r.date || null,
    total: r.total != null ? Number(r.total) : null,
    card_last4: r.card_last4 || null,
    subject: r.email_subject ? trim(r.email_subject, 160) : null,
  }));
}

// ── household mail: the other mailboxes in the house ────────────────────────

function runGog(args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("gog", args, {
      encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}` },
    }, (err, stdout) => (err ? reject(new Error(String(err.killed ? `gog timed out after ${timeoutMs} ms` : err.message || err).slice(0, 160))) : resolve(String(stdout || ""))));
  });
}

/** One mailbox, however its address is spelled: Gmail ignores dots and a +tag in the local part. */
export function mailboxKey(address) {
  const a = String(address || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at < 1) return a;
  const domain = a.slice(at + 1);
  let local = a.slice(0, at);
  if (domain === "gmail.com" || domain === "googlemail.com") local = local.split("+")[0].split(".").join("");
  return `${local}@${domain === "googlemail.com" ? "gmail.com" : domain}`;
}

let _connected = null;
/** The mailboxes this machine's gog holds a token for (as mailboxKey()s). */
export async function connectedMailboxes({ run = runGog, fresh = false } = {}) {
  if (fresh) _connected = null;
  if (!_connected) {
    _connected = run(["auth", "list", "-p"]).then((out) => new Set(out.split("\n").map((l) => (l.split("\t")[0] || "").trim()).filter((a) => a.includes("@")).map(mailboxKey)))
      .catch((e) => { _connected = null; throw e; });
  }
  return _connected;
}

const headerOf = (msg, name) => ((msg?.payload?.headers || []).find((h) => String(h.name).toLowerCase() === name.toLowerCase()) || {}).value || null;

/**
 * Search each configured household mailbox for this charge (same queries as
 * the user's own: the amount, and the provider's address). A mailbox with no
 * token on this machine is not searched and is listed in `not_connected`, by
 * label. undefined when the installation names no household mailboxes.
 */
export async function householdMail(ref, hub, { mailboxes = researchConfig().household_mailboxes, run = runGog } = {}) {
  const list = (mailboxes || []).filter((m) => m && m.account);
  if (!list.length) return undefined;
  const connected = await connectedMailboxes({ run, fresh: run !== runGog });
  const out = { searched: [], hits: [], not_connected: [] };
  await Promise.all(list.map(async (mb) => {
    const label = mb.label || "another household mailbox";
    if (!connected.has(mailboxKey(mb.account))) {
      out.not_connected.push({ mailbox: label, reason: "no mail access for it on this machine" });
      return;
    }
    // A failed search is named as not checked, never left as silence.
    try {
      const listings = await Promise.all(mailQueries(ref, hub).map((q) => run(["gmail", "search", q, "--account", mb.account, "--max", "3", "-p"])));
      const ids = [...new Set(listings.flatMap((l) => l.split("\n").slice(1).map((x) => (x.split("\t")[0] || "").trim()).filter(Boolean)))].slice(0, 4);
      const msgs = await Promise.all(ids.map(async (id) => { try { return JSON.parse(await run(["gmail", "read", id, "--account", mb.account, "-j"]))?.thread?.messages?.[0] || null; } catch { return null; } }));
      for (const msg of msgs.filter(Boolean)) out.hits.push({ mailbox: label, from: trim(headerOf(msg, "From"), 120), subject: trim(headerOf(msg, "Subject"), 160), date: headerOf(msg, "Date"), snippet: trim(msg.snippet, SNIPPET) });
      out.searched.push(label);
    } catch (e) {
      out.not_connected.push({ mailbox: label, reason: `the search failed (${trim(e?.message || e, 100)})` });
    }
  }));
  return out;
}

// ── all of it, for one candidate ────────────────────────────────────────────

/**
 * Research one candidate. `ref` = {transaction_id, pending_transaction_id,
 * account_id, account_mask, amount, date, query, description, merchant_name}.
 * The hub is read first (alongside the ledger, books, memory and receipts) so
 * the mail searches can include the provider's own address. Never throws.
 * @returns {Promise<object>} {ledger, books, hub, receipts, memory, email, household_mail, notes[]}
 */
export async function researchCandidate(ref, { deadlineMs = 8000, sources = {} } = {}) {
  const notes = [];
  const run = async (name, fn) => {
    try { return await withDeadline(Promise.resolve().then(fn), deadlineMs, name); }
    catch (e) { notes.push(`${name} unavailable: ${trim(e?.message || e, 120)}`); return null; }
  };
  const [ledger, books, hub, receipts, memory] = await Promise.all([
    run("ledger", () => (sources.ledger || ledgerFacts)(ref)),
    run("books", () => (sources.books || booksEntry)(ref)),
    run("hub", () => (sources.hub || hubVendor)(ref)),
    run("receipts", () => (sources.receipts || receiptHits)(ref)),
    run("memory", () => (sources.memory || memoryHits)(ref.query)),
  ]);
  // gog decrypts its keyring per call, so the household search gets a longer deadline.
  const longRun = async (name, fn, ms) => {
    try { return await withDeadline(Promise.resolve().then(fn), ms, name); }
    catch (e) { notes.push(`${name} unavailable: ${trim(e?.message || e, 120)}`); return null; }
  };
  const [email, household0] = await Promise.all([
    run("email", () => (sources.email || emailHits)(ref.amount, ref.date, { queries: mailQueries(ref, hub) })),
    longRun("household_mail", () => (sources.household_mail || householdMail)(ref, hub), Math.max(deadlineMs, 20000)),
  ]);
  // A household search that failed or timed out as a whole still names every
  // mailbox as not checked, so nothing reads it as "nothing there".
  let household = household0;
  if (household === null) {
    const labels = (researchConfig().household_mailboxes || []).filter((m) => m && m.account).map((m) => m.label || "another household mailbox");
    if (labels.length) household = { searched: [], hits: [], not_connected: labels.map((mailbox) => ({ mailbox, reason: "the search did not finish" })) };
  }
  const out = { ledger, memory, email };
  if (books !== undefined) out.books = books;
  if (hub !== undefined) out.hub = hub;
  if (receipts && receipts.length) out.receipts = receipts;
  if (household !== undefined) out.household_mail = household;
  if (notes.length) out.notes = notes;
  return out;
}
