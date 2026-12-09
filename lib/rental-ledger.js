"use strict";
// rental-ledger — a rental portfolio's books: reference data and accounting
// rules, in one place, for every reader.
//
// The books live in a Firestore project (collections financial-properties,
// financial-accounts, financial-categories, financial-transactions) written by
// the portfolio's own hub app. Which project, and the names the user calls the
// properties by, are this installation's: agent/local/config/rentals.json
// (`firebase_project`, `service_account_env`, `aliases`). No project
// configured = no rental books on this installation; readers say so.
//
// WHY THIS IS A LIBRARY AND NOT A COPY. The rules below mirror the hub app's
// financials library line for line, and the reason that mirroring is
// tolerable at all is that there is exactly one mirror. `bin/rentals` held
// them first; when the weekly finance review needed per-property P&L, the
// choice was to copy them a second time or to lift them out. Two tools
// answering "what did one house cost last year" with different numbers is
// worse than one of them not answering — and three tools is how that happens.
// So: one implementation, many readers.
//
// READ-ONLY, by construction. There is no write path here and none in
// lib/firestore-rest.js, which has `get`, `list` and `query` and nothing
// else. The ledger has three authors — sync writes the bank's facts, a
// classifier writes its verdict, the admin writes corrections — and survives
// being continuously re-synced *and* freely corrected precisely because each
// layer has one writer. A fourth author arriving over a CLI is how a
// correction gets silently overwritten at 3am. Corrections happen in the hub's
// Financials tab, where they are attributed to a person.
//
// Callers must have called loadEnv() themselves; this module reads credentials
// but deliberately does not install them.

const { FirestoreClient } = require("./firestore-rest.js");
const { instance, localConfig } = require("./instance.cjs");

/** This installation's rental books: where they live and what the user calls each property. */
function config() {
  return localConfig("rentals", {
    firebase_project: "",        // the Firestore project holding the books; "" = none
    service_account_env: "",     // env var naming its service-account key file
    key_hint: "",                // where the key lives on this machine (shown when it is missing)
    aliases: {},                 // spoken name (lowercase) → registry id
  });
}

// ── Small shared helpers ────────────────────────────────────────────────────

/** Dates are shown in the user's zone; storage stays whatever it is. */
const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: instance().tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

const has = (haystack, needle) => String(haystack || "").toLowerCase().includes(String(needle).toLowerCase());

// ── Stores ──────────────────────────────────────────────────────────────────

let _fs = null;
function firestore() {
  if (_fs) return _fs;
  const cfg = config();
  if (!cfg.firebase_project) {
    console.error("rentals: no rental books are configured on this installation (agent/local/config/rentals.json `firebase_project`).");
    process.exit(2);
  }
  try {
    _fs = new FirestoreClient({ projectId: cfg.firebase_project, envVar: cfg.service_account_env || undefined });
  } catch (err) {
    // A missing key is the one failure worth explaining rather than stack-tracing:
    // it is what a fresh machine looks like.
    console.error(`rentals: ${err.message}`);
    console.error("The key is the books' Firebase admin SDK service account.");
    if (cfg.key_hint) console.error(`  ${cfg.key_hint}`);
    process.exit(2);
  }
  return _fs;
}

/** The three small reference collections every money answer needs. */
let _registry = null;
async function registry() {
  if (_registry) return _registry;
  const db = firestore();
  const [properties, accounts, categories] = await Promise.all([
    db.list("financial-properties"),
    db.list("financial-accounts"),
    db.list("financial-categories"),
  ]);
  properties.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  categories.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  _registry = {
    properties,
    accounts,
    categories,
    propertyById: new Map(properties.map((p) => [p.id, p])),
    categoryById: new Map(categories.map((c) => [c.id, c])),
    accountById: new Map(accounts.map((a) => [a.id, a])),
    unclassifiedId: categories.find((c) => c.isUnclassified)?.id ?? null,
  };
  return _registry;
}

// ── Naming ──────────────────────────────────────────────────────────────────
//
// One property has up to four names: the financial registry id (`oak-12`),
// the public/site slug the tenants and leases carry (`12OakSt`), the display
// name (`Oak 12`), and whatever the user calls it out loud. The last one is
// why the alias table exists — a spoken name often matches none of the other
// three. The table is this installation's (rentals.json `aliases`).

function lowerKeys(o) {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) if (!k.startsWith("_")) out[k.toLowerCase()] = v;
  return out;
}
const ALIASES = lowerKeys(config().aliases);

/**
 * Resolve however the question named a property to the registry id.
 * Exact id, public slug, alias, then a unique substring of the name or address.
 * An ambiguous name fails loudly rather than picking the first match — two
 * houses on one street share most of an address, and guessing between them
 * misfiles money.
 */
function resolveProperty(properties, q) {
  if (!q) return null;
  const needle = String(q).trim().toLowerCase();
  const byId = properties.find((p) => p.id.toLowerCase() === needle);
  if (byId) return byId;
  const bySlug = properties.find((p) => (p.publicSlug || "").toLowerCase() === needle);
  if (bySlug) return bySlug;
  if (ALIASES[needle]) {
    const aliased = properties.find((p) => p.id === ALIASES[needle]);
    if (aliased) return aliased;
  }
  const matches = properties.filter((p) => has(p.name, needle) || has(p.address, needle));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`"${q}" matches ${matches.length} properties: ${matches.map((m) => m.id).join(", ")}. Name one.`);
  }
  throw new Error(`No property matches "${q}". Known: ${properties.map((p) => p.id).join(", ")}`);
}

/** The unit-availability doc a property's units live under. */
const publicSlugOf = (property) => property.publicSlug || null;

// ── Ledger semantics ────────────────────────────────────────────────────────
//
// Mirrors the hub app's financials library — deliberately, line for line. Two
// tools answering "what did one house cost last year" with different numbers is
// worse than one of them not answering at all, so the rules are copied rather
// than reinvented: override beats classification, splits and group assignments
// fan a charge out, excluded and ignored rows count nowhere, and the sign flips
// exactly once — at the statement.

const effectiveCategoryId = (t) => t.override?.categoryId ?? t.classification?.categoryId ?? null;
const effectivePropertyId = (t) => (t.override?.propertyGroup ? null : (t.override?.propertyId ?? t.classification?.propertyId ?? null));
const countsInReports = (t) => t.override?.excluded !== true && t.override?.ignored !== true;

const onOrAfter = (date, from) => !from || date >= from;
const onOrBefore = (date, to) => !to || date <= to;

/** The properties a group reaches on a date — held that day, of that type. */
function propertiesInGroup(properties, group, onDate) {
  return properties
    .filter((p) => p.kind === "property")
    .filter((p) => group === "all" || p.rentalType === group)
    .filter((p) => onOrAfter(onDate, p.acquiredOn) && onOrBefore(onDate, p.disposedOn))
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
}

/** Divide in cents, remainder to the earliest — no cent invented or lost. */
function divideEvenly(amount, ids) {
  const totalCents = Math.round(amount * 100);
  const base = Math.trunc(totalCents / ids.length);
  let remainder = Math.abs(totalCents - base * ids.length);
  const step = totalCents < 0 ? -1 : 1;
  return ids.map((propertyId) => {
    const extra = remainder > 0 ? step : 0;
    if (remainder > 0) remainder -= 1;
    return { propertyId, amount: (base + extra) / 100 };
  });
}

/** How one transaction lands on the statements: one row, several, or none. */
function contributionsOf(txn, properties) {
  const group = txn.override?.propertyGroup ?? null;
  if (group) {
    const members = propertiesInGroup(properties, group, txn.source.date);
    const categoryId = effectiveCategoryId(txn);
    // No members that day: keep the money visible as unattributed rather than
    // letting it drop out of the statement entirely.
    if (!members.length) return [{ categoryId, propertyId: null, amount: txn.source.amount }];
    return divideEvenly(txn.source.amount, members.map((p) => p.id))
      .map((s) => ({ categoryId, propertyId: s.propertyId, amount: s.amount }));
  }
  if (txn.splits && txn.splits.length) {
    return txn.splits.map((s) => ({
      categoryId: s.categoryId,
      propertyId: s.propertyId ?? effectivePropertyId(txn),
      amount: s.amount,
    }));
  }
  return [{ categoryId: effectiveCategoryId(txn), propertyId: effectivePropertyId(txn), amount: txn.source.amount }];
}

/**
 * Load transactions for a date range. The ledger is denormalised by calendar
 * year (`fiscalYear`) precisely so a report reads one year instead of the whole
 * book, so a range spanning years is fetched a year at a time.
 */
async function loadTransactions({ since, until }) {
  const db = firestore();
  const firstYear = Number(since.slice(0, 4));
  const lastYear = Number(until.slice(0, 4));
  const years = [];
  for (let y = firstYear; y <= lastYear; y++) years.push(y);
  const pages = await Promise.all(
    years.map((y) => db.query("financial-transactions", { where: [["fiscalYear", "EQUAL", y]], limit: 20000 }))
  );
  return pages
    .flat()
    .filter((t) => t.source && t.source.date >= since && t.source.date <= until)
    .sort((a, b) => (a.source.date < b.source.date ? 1 : -1));
}

/** The window a command should read, from --year / --since / --until. */
function dateRange(flags) {
  if (flags.year) return { since: `${flags.year}-01-01`, until: `${flags.year}-12-31` };
  const until = flags.until || today();
  const since = flags.since || `${until.slice(0, 4)}-01-01`;
  return { since, until };
}

/** buildStatement, in cents, mirroring the hub's pnl.ts. */
function statement(txns, reg, property) {
  const reportable = new Set(reg.properties.filter((p) => p.kind === "property").map((p) => p.id));
  const totals = new Map();
  let unclassifiedCount = 0;
  let unclassifiedCents = 0;

  for (const txn of txns) {
    if (!countsInReports(txn)) continue;
    for (const c of contributionsOf(txn, reg.properties)) {
      if (property) { if (c.propertyId !== property.id) continue; }
      else if (c.propertyId === null || !reportable.has(c.propertyId)) continue;

      const category = c.categoryId ? reg.categoryById.get(c.categoryId) : null;
      if (category?.excludedFromReports) continue;   // a transfer is a finished answer
      if (!c.categoryId || c.categoryId === reg.unclassifiedId) {
        unclassifiedCount += 1;
        unclassifiedCents += Math.round(c.amount * 100);
        continue;
      }
      const entry = totals.get(c.categoryId) || { cents: 0, count: 0 };
      entry.cents += Math.round(c.amount * 100);
      entry.count += 1;
      totals.set(c.categoryId, entry);
    }
  }

  const lines = [];
  let incomeCents = 0;
  let expenseCents = 0;
  for (const [categoryId, entry] of totals) {
    const category = reg.categoryById.get(categoryId);
    if (!category) continue;
    // Plaid's convention flips exactly once, here: money in is negative.
    const signed = category.kind === "income" ? -entry.cents : entry.cents;
    if (category.kind === "income") incomeCents += signed; else expenseCents += signed;
    lines.push({ categoryId, name: category.name, kind: category.kind, scheduleELine: category.scheduleELine, amount: signed / 100, count: entry.count, sortOrder: category.sortOrder || 0 });
  }
  lines.sort((a, b) => a.sortOrder - b.sortOrder);
  return {
    lines,
    income: incomeCents / 100,
    expenses: expenseCents / 100,
    noi: Math.round((incomeCents - expenseCents)) / 100,
    unclassifiedCount,
    unclassifiedAmount: unclassifiedCents / 100,
  };
}

// ── Payouts: which bank credit is which payout ──────────────────────────────
//
// The hub pays each tenant's rent, and each security deposit, out to the bank
// as a transfer of its own and records it (`billing-payouts`: the bank's last
// four, the cents, when, the ten characters the bank prints, rent or deposit,
// whose). Its daily financials sync then links the bank row to that record and
// writes the evidence onto the row (`payout`: rent or deposit, which tenants,
// which month). A bank credit carrying that link is not a mystery to anyone
// reading the books: it is a named tenant's rent, or their deposit. Readers
// that ask "what was this money?" must ask the books first, or they ask the user
// about every tenant's rent, one new tenant at a time.
//
// The link runs a day behind the bank: the sync runs once a day, so a payout
// that lands after it (or on a day the sync failed) is unlinked until the next
// run, and a weekly reader can run in between. For such a credit this applies
// the hub's own matching rule (its payout-match) to the payout records, one
// notch stricter: same bank, same cents, inside the hub's window, and a payout
// that has a descriptor claims only a credit whose bank line carries it (the
// hub would also take a lone same-cents credit without it; read before the money
// lands, that lone credit may be someone else's). Otherwise exactly one
// candidate or nothing, and a credit two payouts both want belongs to neither.
// A three-letter code on a bank line with no payout record behind it is not
// evidence of anything.

const PAYOUT_WINDOW_BEFORE_DAYS = 1;
const PAYOUT_WINDOW_AFTER_DAYS = 7;
const PAYOUT_NOT_SENT = new Set(["failed", "canceled"]);
const PAYOUT_DAY_MS = 86400000;

/** Banks re-space and re-punctuate a descriptor (`OK-SMI R10` prints as `DES:OK SMI R10`): compare letters and digits only. */
// lang-regex-ok: an ACH descriptor and a bank line are machine-written structure, not anyone's words
const payoutNorm = (s) => ` ${String(s || "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim()} `;

/** Firestore timestamps arrive as ISO strings from firestore-rest; tolerate the SDK shapes too. */
function payoutMs(v) {
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (typeof v === "string") { const ms = Date.parse(v); return Number.isFinite(ms) ? ms : null; }
  if (v instanceof Date) return v.getTime();
  const s = v.seconds ?? v._seconds;
  return s == null ? null : Number(s) * 1000;
}

function payoutParties(tenants) {
  const list = (tenants || []).filter(Boolean);
  const one = (f) => { const d = [...new Set(list.map(f).filter(Boolean))]; return d.length === 1 ? d[0] : null; };
  return {
    tenants: [...new Set(list.map((x) => String(x.name || "").trim()).filter(Boolean))],
    period: one((x) => x.period),
    property: one((x) => x.propertyName),
  };
}

/**
 * Which bank credits are the hub's payouts, and of what.
 *
 * @param {object}   p
 * @param {object[]} p.ledgerRows  financial-transactions docs (id `plaid:<transaction_id>`), as loadTransactions returns them
 * @param {object[]} p.payouts     billing-payouts docs
 * @param {object[]} p.posted      bank rows: {transaction_id, account_id, amount (Plaid sign: < 0 is money in), date, name, merchant_name}
 * @param {object[]} p.accounts    bank accounts: {account_id, mask}
 * @param {string}   [p.depositSlug] the payout slug of the deposits bank: a record sent there is a deposit even with no `kind`
 * @returns {Map<string, {kind:"rent"|"deposit", source:"hub_link"|"payout_record", payout_id:string, tenants:string[], period:?string, property:?string}>}
 *          keyed by bank transaction_id; only credits.
 */
function payoutsForBankRows({ ledgerRows = [], payouts = [], posted = [], accounts = [], depositSlug = null } = {}) {
  const out = new Map();
  const credits = new Map((posted || []).filter((t) => Number(t.amount) < 0).map((t) => [t.transaction_id, t]));

  // 1. The hub's link on the row.
  const linkedPayouts = new Set();
  const linkedRows = new Set();
  for (const r of ledgerRows || []) {
    const link = r && r.payout;
    if (!link || !link.payoutId) continue;
    linkedPayouts.add(link.payoutId);
    const id = String(r.id || "");
    if (!id.startsWith("plaid:")) continue;
    const txnId = id.slice("plaid:".length);
    linkedRows.add(txnId);
    if (!credits.has(txnId) || (link.kind !== "rent" && link.kind !== "deposit")) continue;
    out.set(txnId, { kind: link.kind, source: "hub_link", payout_id: link.payoutId, ...payoutParties(link.tenants) });
  }

  // 2. The payout record, for a credit the hub has not linked yet.
  const maskOf = new Map((accounts || []).map((a) => [a.account_id, String(a.mask ?? "")]));
  const free = [...credits.values()].filter((t) => !linkedRows.has(t.transaction_id));
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  const proposed = [];
  for (const p of payouts || []) {
    if (!p || !p.id || linkedPayouts.has(p.id) || PAYOUT_NOT_SENT.has(p.status) || !p.bankLast4) continue;
    const created = payoutMs(p.createdAt);
    if (created == null) continue;
    const from = isoDay(created - PAYOUT_WINDOW_BEFORE_DAYS * PAYOUT_DAY_MS);
    const to = isoDay((payoutMs(p.arrivalDate) ?? created) + PAYOUT_WINDOW_AFTER_DAYS * PAYOUT_DAY_MS);
    const fits = free.filter((t) => maskOf.get(t.account_id) === String(p.bankLast4)
      && Math.round(-Number(t.amount) * 100) === Math.round(Number(p.amountCents))
      && t.date >= from && t.date <= to);
    const pick = p.descriptor
      ? (() => { const named = fits.filter((t) => payoutNorm(`${t.name || ""} ${t.merchant_name || ""}`).includes(payoutNorm(p.descriptor))); return named.length === 1 ? named[0] : null; })()
      : (fits.length === 1 ? fits[0] : null);
    if (pick) proposed.push({ p, t: pick });
  }
  const claims = new Map();
  for (const { t } of proposed) claims.set(t.transaction_id, (claims.get(t.transaction_id) || 0) + 1);
  for (const { p, t } of proposed) {
    if (claims.get(t.transaction_id) > 1) continue;
    out.set(t.transaction_id, {
      kind: p.kind === "deposit" || (depositSlug && p.propertySlug === depositSlug) ? "deposit" : "rent", source: "payout_record", payout_id: p.id,
      ...payoutParties([{ name: p.tenantName, period: p.period }]),
    });
  }
  return out;
}

// ── Answers: what the books already say a bank row was ──────────────────────
//
// Every bank row the hub syncs gets a category, but not every category is an
// answer. The hub's own classifier guesses most of them (method "model", with a
// confidence), and a guess is not something a reader may state as fact. These
// are answers: a person's correction in the hub (`override`); a row an admin
// has looked at and marked reviewed, changed or not; the hub applying an
// earlier decision to a repeat of it (method "precedent"); and the hub's own
// rules at full confidence (method "deterministic" / "structural": a payout
// the hub sent, a card being paid). A reader about to ask the user "what was
// this money?" must read these first, or it asks what somebody already said.

const ANSWER_METHODS = new Set(["deterministic", "structural", "precedent"]);

/**
 * The bank rows whose category in the books is an answer, not a guess.
 *
 * @param {object}   p
 * @param {object[]} p.ledgerRows  financial-transactions docs (id `plaid:<transaction_id>`)
 * @param {object}   p.registry    registry(): categoryById, unclassifiedId
 * @returns {Map<string, {categories: {id:string, kind:string, name:string}[], basis: "person"|"reviewed"|"precedent"|"rule", by: ?string, property_id: ?string}>}
 *          keyed by bank transaction_id. Left out: rows the hub ignores or
 *          excludes, and rows whose category is unclassified, unknown, or a
 *          transfer (excluded from reports: which of the user's own accounts
 *          it moved between is the reader's own pairing, not a category's).
 */
function answeredCategoriesForBankRows({ ledgerRows = [], registry: reg = null } = {}) {
  const out = new Map();
  if (!reg || !reg.categoryById) return out;
  for (const r of ledgerRows || []) {
    const id = String(r?.id || "");
    if (!id.startsWith("plaid:") || !countsInReports(r)) continue;
    const c = r.classification || {};
    let basis = null;
    if (r.override?.categoryId) basis = "person";
    else if (r.reviewed === true) basis = "reviewed";
    else if (ANSWER_METHODS.has(c.method) && Number(c.confidence) >= 1) basis = c.method === "precedent" ? "precedent" : "rule";
    if (!basis) continue;
    const ids = r.splits && r.splits.length ? r.splits.map((s) => s.categoryId) : [effectiveCategoryId(r)];
    const cats = ids.map((cid) => (cid ? reg.categoryById.get(cid) : null));
    if (!cats.length || cats.some((x) => !x || x.id === reg.unclassifiedId || x.isUnclassified || x.excludedFromReports)) continue;
    out.set(id.slice("plaid:".length), {
      categories: cats.map((x) => ({ id: x.id, kind: x.kind, name: x.name })),
      basis,
      by: basis === "person" ? r.override.updatedBy || null : null,
      property_id: effectivePropertyId(r),
    });
  }
  return out;
}

// ── Payees: which of the hub's own vendors a bank row paid ──────────────────
//
// The hub keeps a directory of the portfolio's service providers (the plumber,
// the HVAC company, the cleaner), each with the payee aliases its charges
// arrive under, and its tickets (the work orders) name the provider and the
// property. A charge that pays one of them is the portfolio's money, whatever
// card paid it, and a reader about to say "nothing explains this charge" must
// ask the hub first.
//
// Matching mirrors the hub's own rule, line for line (packages/ledger
// merchant.ts `merchantKey`, providers.server.ts `transactionPaysProvider`):
// an alias is a recorded fact, and it matches when its canonical key EQUALS
// the row's merchant key or its descriptor's. No prefix match, no word
// overlap: the hub's owner ruled those out. A bank descriptor is
// machine-written structure, so parsing it is code's job; whether the vendor
// explains the charge is still the reader's (a model's) judgment.

// lang-regex-ok: canonical key of a machine-written bank descriptor (mirror of the hub's merchant.ts)
const MK_PROCESSOR_PREFIX = /^(sq|tst|sp|pp|pay|paypal|ptx|ci|in|dd|chk|ach|pos|dbt|crd)\s*\*+\s*/i;
// lang-regex-ok: as above
const MK_BANK_VERB_PREFIX = /^(purchase|payment|recurring payment|debit card purchase|checkcard|pos debit|ach debit|ach credit|withdrawal|deposit)\s+/i;
// lang-regex-ok: as above
const MK_TRAILING_NOISE = /\s+(#?\d{3,}|x{2,}\d+|\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?|\d{3}-\d{3}-\d{4}|[a-z]{2}(\s*\d{5})?)$/i;
// lang-regex-ok: as above
const MK_ZELLE = /^zelle\s+(?:money\s+)?(?:payment|transfer)\s+(?:to|from)\s+(.+)$/i;
// lang-regex-ok: as above
const MK_CONFIRMATION = /\s*[;,]?\s*conf(?:irmation)?\s*#?\s*[a-z0-9]+\s*$/i;
// lang-regex-ok: as above
const MK_ZELLE_QUOTED_MEMO = /\s+for\s+"[^"]*"\s*[;,]?\s*$/i;
// lang-regex-ok: as above
const MK_ZELLE_TERMINATED_MEMO = /\s+for\s+[^";]*;\s*$/i;
// lang-regex-ok: as above
const MK_ONLINE_TRANSFER = /^online\s+(?:banking\s+)?transfer\s+(to|from)\s+(.+)$/i;
// lang-regex-ok: as above
const MK_ACH = /^(.+?)\s+des:/i;
// lang-regex-ok: as above
const MK_ACH_FIELD = /\s+(?:id|indn|co\s+id):/i;
// lang-regex-ok: as above
const MK_ACH_COMPANY_ID = /\bco\s+id:(\S+)/i;
const MK_PUNCTUATION = /[^a-z0-9 ]+/g; // lang-regex-ok: as above
const MK_WHITESPACE = /\s+/g; // lang-regex-ok: as above
const MK_DIGITS_ONLY = /^\d+$/; // lang-regex-ok: as above

/** The payee of a Zelle line, without its memo or confirmation code; null when the line is not Zelle. */
function zellePayee(descriptor) {
  const m = MK_ZELLE.exec(String(descriptor || "").trim()); // lang-regex-ok: bank descriptor structure
  if (!m) return null;
  const payee = m[1].replace(MK_CONFIRMATION, "").replace(MK_ZELLE_QUOTED_MEMO, "").replace(MK_ZELLE_TERMINATED_MEMO, "").trim(); // lang-regex-ok: bank descriptor structure
  return payee || null;
}

function transferCounterparty(descriptor) {
  const m = MK_ONLINE_TRANSFER.exec(String(descriptor || "").trim()); // lang-regex-ok: bank descriptor structure
  if (!m) return null;
  const account = m[2].replace(MK_CONFIRMATION, "").trim(); // lang-regex-ok: bank descriptor structure
  return account ? `transfer ${m[1].toLowerCase()} ${account}` : null;
}

function achKeySource(descriptor) {
  const line = String(descriptor || "").trim();
  const m = MK_ACH.exec(line); // lang-regex-ok: bank descriptor structure
  if (!m) return null;
  const originator = m[1].trim();
  if (!originator) return null;
  const description = line.slice(m[0].length).split(MK_ACH_FIELD)[0].trim();
  const company = (MK_ACH_COMPANY_ID.exec(line) || [])[1] || ""; // lang-regex-ok: bank descriptor structure
  return [originator, description, company && `co id ${company}`].filter(Boolean).join(" ");
}

/** The hub's canonical merchant key for a descriptor ("" when nothing usable is left). */
function merchantKey(descriptor) {
  const d = String(descriptor || "");
  const transfer = transferCounterparty(d);
  const ach = transfer ? null : achKeySource(d);
  const parsed = transfer ? `online ${transfer}` : ach;
  if (parsed) {
    const key = parsed.toLowerCase().replace(MK_PUNCTUATION, " ").replace(MK_WHITESPACE, " ").trim(); // lang-regex-ok: bank descriptor structure
    return MK_DIGITS_ONLY.test(key) ? "" : key; // lang-regex-ok: bank descriptor structure
  }
  let key = (zellePayee(d) ?? d).toLowerCase().trim();
  key = key.replace(MK_BANK_VERB_PREFIX, ""); // lang-regex-ok: bank descriptor structure
  key = key.replace(MK_PROCESSOR_PREFIX, ""); // lang-regex-ok: bank descriptor structure
  key = key.replace(/\s*#\d+\s*/g, " ").trim(); // lang-regex-ok: bank descriptor structure
  let previous;
  do {
    previous = key;
    key = key.replace(MK_TRAILING_NOISE, "").trim(); // lang-regex-ok: bank descriptor structure
  } while (key !== previous);
  key = key.replace(MK_PUNCTUATION, " ").replace(MK_WHITESPACE, " ").trim(); // lang-regex-ok: bank descriptor structure
  key = key.replace(/(?<!co )\bid [a-z0-9]{8,}\b/g, " ").replace(MK_WHITESPACE, " ").trim(); // lang-regex-ok: bank descriptor structure
  return MK_DIGITS_ONLY.test(key) ? "" : key; // lang-regex-ok: bank descriptor structure
}

/** A row's merchant key: the Zelle payee from the descriptor, else Plaid's merchant name, else the descriptor. */
function transactionMerchantKey(source = {}) {
  if (zellePayee(source.description)) return merchantKey(source.description);
  return merchantKey(source.merchantName || source.description);
}

/** The hub's transactionPaysProvider: an alias whose key equals the row's merchant key or its descriptor's. */
function paysProvider(source = {}, provider = {}) {
  const keys = new Set([transactionMerchantKey(source), merchantKey(source.description)].filter(Boolean));
  return (provider.payeeAliases || []).some((alias) => {
    const k = merchantKey(alias);
    return Boolean(k) && keys.has(k);
  });
}

/** The active providers in the hub's directory that a bank row paid. */
function providersForPayee(providers = [], source = {}) {
  return (providers || []).filter((p) => p && p.active !== false && paysProvider(source, p));
}

/** Properties held on a date (acquired on or before it, not yet sold). */
const heldOn = (p, date) => p.kind === "property" && onOrAfter(date, p.acquiredOn) && onOrBefore(date, p.disposedOn);

/**
 * What the hub knows about whoever a bank row paid, from records only: the
 * provider directory, the work orders (tickets) and mail the hub filed for
 * that provider, the books' earlier charges from the same payee, and a tenant
 * the payee is. Pure: every collection comes in as data.
 *
 * `lane` is "portfolio" when the hub's own records tie the payee or the card
 * to the portfolio (a provider in its directory, a work order, a tenant, or a
 * paying card a property owned that day), else null. Earlier charges a person
 * filed to a property are listed as evidence but do not set the lane alone. `properties`
 * lists every property a record names, each with its basis; when none does,
 * the provider's regions (agent/local/config/rentals.json `provider_regions`)
 * give the properties it could be, marked as such. Which one it was, when the
 * records leave several, is the reader's call (the provider's notes are
 * words, and words are a model's to read).
 *
 * @param {object} p
 * @param {{description:string, merchantName:?string, date:string, amount?:number}} p.source  the bank row
 * @param {string[]} [p.transactionIds]  this row's ids (excluded from its own history)
 * @param {object[]} p.providers   service-providers docs
 * @param {object[]} [p.history]   financial-transactions docs that may share the payee
 * @param {object[]} [p.tickets]   tickets docs for the matched providers
 * @param {object[]} [p.inbound]   ticket-inbound docs for the matched providers
 * @param {object[]} [p.tenants]   tenants docs
 * @param {object[]} p.properties  financial-properties docs
 * @param {object}   [p.categories] categoryById map (id → {name, kind})
 * @param {object}   [p.regions]   provider region → registry property ids
 * @param {object[]} [p.accounts]  financial-accounts docs (the registry: which property owns a card on a date)
 * @param {string}   [p.mask]      the paying account's last four
 */
function vendorContext({ source = {}, transactionIds = [], providers = [], history = [], tickets = [], inbound = [], tenants = [], properties = [], categories = null, regions = {}, accounts = [], mask = null } = {}) {
  const date = String(source.date || "").slice(0, 10);
  const own = new Set((transactionIds || []).filter(Boolean).map((id) => `plaid:${id}`));
  // A ticket's link carries the books' document id (`plaid:<id>`); accept a bare id too.
  const linksHere = (l) => own.has(String(l?.transactionId || "")) || own.has(`plaid:${l?.transactionId}`);
  const propById = new Map((properties || []).map((p) => [p.id, p]));
  const propBySlug = new Map((properties || []).filter((p) => p.publicSlug).map((p) => [p.publicSlug, p]));
  const nameOf = (id) => propById.get(id)?.name || id;
  const isProperty = (id) => propById.get(id)?.kind === "property";
  const catName = (id) => (id && categories && (categories.get ? categories.get(id) : categories[id]))?.name || id || null;
  const trim = (s, n) => { const v = String(s ?? "").split(/\s+/).join(" ").trim(); return v.length > n ? `${v.slice(0, n - 1)}…` : v; }; // lang-regex-ok: whitespace collapse for display only

  const matched = providersForPayee(providers, source);
  const matchedIds = new Set(matched.map((p) => p.id));
  const key = transactionMerchantKey(source);
  const sameKey = (row) => row?.source && (transactionMerchantKey(row.source) === key || merchantKey(row.source.description) === key);

  // The books' earlier charges from the same payee, newest first.
  const seen = new Set();
  const earlier = (history || [])
    .filter((r) => r && r.id && !own.has(r.id) && !seen.has(r.id) && seen.add(r.id))
    .filter((r) => sameKey(r) || matched.some((p) => paysProvider(r.source, p)))
    .filter((r) => !date || String(r.source.date) <= date)
    .sort((a, b) => (a.source.date < b.source.date ? 1 : -1));
  const historyOut = earlier.slice(0, 12).map((r) => {
    const pid = effectivePropertyId(r);
    const c = r.classification || {};
    return {
      date: r.source.date,
      amount: r.source.amount,
      category: catName(effectiveCategoryId(r)),
      property: pid ? nameOf(pid) : null,
      filed_by: r.override?.categoryId || r.override?.propertyId ? "a person" : r.reviewed === true ? "reviewed" : c.method || null,
      tickets: (r.tickets || []).map((t) => t.ticketId).filter(Boolean).slice(0, 3),
    };
  });

  // Every property a record names, each with what names it.
  const evidence = new Map();
  const note = (pid, basis) => {
    if (!pid || !isProperty(pid)) return;
    const e = evidence.get(pid) || { property_id: pid, name: nameOf(pid), basis: [] };
    if (!e.basis.includes(basis)) e.basis.push(basis);
    evidence.set(pid, e);
  };
  const ticketsOut = (tickets || [])
    .filter((t) => t && (matchedIds.has(t.providerId) || (t.transactionLinks || []).some(linksHere)))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
    .slice(0, 8)
    .map((t) => {
      const prop = propBySlug.get(t.propertySlug) || propById.get(t.propertySlug) || null;
      if (prop) note(prop.id, `work order #${t.number}`);
      return {
        number: t.number,
        property: prop ? prop.name : t.propertySlug || null,
        title: trim(t.title, 140),
        category: t.category || null,
        status: t.status || null,
        opened: String(t.createdAt || "").slice(0, 10) || null,
        quoted: t.money?.quoted ?? null,
        spent: t.money?.spent ?? null,
        resolution: t.resolution?.summary ? trim(t.resolution.summary, 200) : null,
        pays_this_charge: (t.transactionLinks || []).some(linksHere),
      };
    });
  const inboundOut = (inbound || [])
    .filter((m) => m && matchedIds.has(m.providerId))
    .sort((a, b) => String(b.receivedAt || "").localeCompare(String(a.receivedAt || "")))
    .slice(0, 6)
    .map((m) => {
      const prop = propBySlug.get(m.propertySlug) || propById.get(m.propertySlug) || null;
      if (prop) note(prop.id, "mail the hub filed for this provider");
      return { received: String(m.receivedAt || "").slice(0, 10) || null, kind: m.kind || null, vendor: m.vendor || null, amount: m.amount ?? null, subject: trim(m.subject, 160), property: prop ? prop.name : m.propertySlug || null, ticket: m.ticketNumber ?? null };
    });
  for (const r of earlier) {
    const pid = effectivePropertyId(r);
    const c = r.classification || {};
    // Only an earlier charge a person filed or reviewed, or the books' precedent
    // for this payee, counts. A deterministic row was filed by the account that
    // paid it, which says nothing about the payee.
    const decided = r.override?.propertyId || r.reviewed === true || (c.method === "precedent" && Number(c.confidence) >= 1);
    if (decided) note(pid, `earlier charge on ${r.source.date} filed to it`);
  }
  // The card or account that paid, and whose it was that day (the registry's
  // ownership slices, the same rule the books' sync files a row by).
  let paidFrom = null;
  const cardMasks = (a) => [a.mask, ...(a.cards || []).map((c) => (c && typeof c === "object" ? c.mask : c))].filter(Boolean).map(String);
  const acctRow = mask ? (accounts || []).find((a) => cardMasks(a).includes(String(mask))) : null;
  if (acctRow) {
    const held = (acctRow.ownership || []).find((o) => (!o.from || !date || date >= String(o.from).slice(0, 10)) && (!o.to || !date || date <= String(o.to).slice(0, 10)));
    const owner = held ? propById.get(held.propertyId) : null;
    paidFrom = { account: acctRow.name || null, owner: owner ? owner.name : held?.propertyId || null, owner_is_property: owner?.kind === "property", since: held?.from ? String(held.from).slice(0, 10) : null };
    if (owner?.kind === "property") note(owner.id, "the card that paid belongs to it on that date");
  }
  const fromRecords = [...evidence.values()];
  const regionOf = new Map();
  for (const p of matched) for (const rg of p.regions || []) for (const pid of (regions || {})[rg] || []) if (!regionOf.has(pid)) regionOf.set(pid, rg);
  const fromRegion = [...regionOf.keys()]
    .map((pid) => propById.get(pid))
    .filter((p) => p && (!date || heldOn(p, date)))
    .map((p) => ({ property_id: p.id, name: p.name, basis: [`held in the provider's region (${regionOf.get(p.id)})`] }));

  // A tenant the payee is (a refund, a deposit back): the same exact key.
  const tenantOut = (tenants || [])
    .filter((t) => t && (t.firstName || t.lastName) && merchantKey(`${t.firstName || ""} ${t.lastName || ""}`) === key)
    .slice(0, 3)
    .map((t) => {
      const prop = propBySlug.get(t.propertySlug) || null;
      return { name: `${t.firstName || ""} ${t.lastName || ""}`.trim(), property: prop ? prop.name : t.propertySlug || null, status: t.status || null };
    });

  // The lane is set only by records about THIS payee or THIS card. Earlier
  // charges filed to a property stay evidence (`properties`) but never set the
  // lane on their own: a store that sells everything is filed to a property
  // one day and is household shopping the next.
  const portfolioBasis = [];
  if (matched.length) portfolioBasis.push("provider_directory");
  if (ticketsOut.length) portfolioBasis.push("work_orders");
  if (tenantOut.length) portfolioBasis.push("tenant");
  if (paidFrom?.owner_is_property) portfolioBasis.push("paying_account");
  return {
    lane: portfolioBasis.length ? "portfolio" : null,
    lane_basis: portfolioBasis,
    providers: matched.map((p) => ({
      name: p.name,
      company: p.company || null,
      trades: p.trades || [],
      regions: p.regions || [],
      email: p.email || null,
      notes: p.notes ? trim(p.notes, 400) : null,
    })),
    paid_from: paidFrom,
    properties: fromRecords.length ? fromRecords : [],
    possible_properties: fromRecords.length ? [] : fromRegion,
    history: historyOut,
    tickets: ticketsOut,
    hub_mail: inboundOut,
    tenants: tenantOut,
  };
}

const titleWords = (id) => String(id || "").split("_").filter(Boolean).map((w) => (w === "hvac" ? "HVAC" : w[0].toUpperCase() + w.slice(1))).join(" ");

/**
 * One plain sentence a reader can print about a vendorContext: who the payee
 * is in the hub, and which property the records name (or could name). Records
 * only; null when the hub ties the payee to nothing.
 */
function vendorSummary(vc) {
  if (!vc || vc.lane !== "portfolio") return null;
  const p = (vc.providers || [])[0];
  const trades = p ? (p.trades || []).map((t) => (t === "hvac" ? "HVAC" : String(t).split("_").join(" "))).join(", ") : "";
  const where = p && (p.regions || []).length ? `, ${(p.regions || []).map(titleWords).join(", ")}` : "";
  const who = p ? `${p.name}, a provider in the hub's directory${trades ? ` (${trades}${where})` : where ? ` (${where.slice(2)})` : ""}`
    : (vc.tenants || [])[0] ? `${vc.tenants[0].name}, a tenant${vc.tenants[0].property ? ` at ${vc.tenants[0].property}` : ""}`
      : `a charge on ${vc.paid_from?.owner || "a property"}'s ${vc.paid_from?.account || "account"}`;
  const named = (vc.properties || []).map((e) => `${e.name} (${e.basis[0]})`);
  const could = (vc.possible_properties || []).map((e) => e.name);
  const prop = named.length ? `; the records name ${named.join(" and ")}`
    : could.length === 1 ? `; the only property it serves is ${could[0]}`
      : could.length > 1 ? `; one of ${could.slice(0, -1).join(", ")} or ${could[could.length - 1]}` : "";
  return `${who}${prop}`;
}

/** The property a vendorContext points to, when exactly one: a record's, else the only one in the provider's region. */
function vendorProperty(vc) {
  if (!vc || vc.lane !== "portfolio") return null;
  if ((vc.properties || []).length === 1) return vc.properties[0];
  if (!(vc.properties || []).length && (vc.possible_properties || []).length === 1) return vc.possible_properties[0];
  return null;
}

/**
 * An index of the books' rows by payee key, for a reader that asks about many
 * charges against one loaded ledger (the weekly review): key → rows.
 */
function indexByPayee(rows = []) {
  const idx = new Map();
  for (const r of rows || []) {
    if (!r?.source) continue;
    for (const k of new Set([transactionMerchantKey(r.source), merchantKey(r.source.description)].filter(Boolean))) {
      if (!idx.has(k)) idx.set(k, []);
      idx.get(k).push(r);
    }
  }
  return idx;
}

/** The rows of an indexByPayee() index that may share a payee with this row or a provider it paid. */
function payeeRows(idx, source = {}, providers = []) {
  const keys = new Set([transactionMerchantKey(source), merchantKey(source.description)].filter(Boolean));
  for (const p of providersForPayee(providers, source)) for (const a of p.payeeAliases || []) { const k = merchantKey(a); if (k) keys.add(k); }
  const out = new Set();
  for (const k of keys) for (const r of idx.get(k) || []) out.add(r);
  return [...out];
}

module.exports = {
  config,
  today,
  has,
  firestore,
  registry,
  ALIASES,
  resolveProperty,
  publicSlugOf,
  effectiveCategoryId,
  effectivePropertyId,
  countsInReports,
  propertiesInGroup,
  divideEvenly,
  contributionsOf,
  loadTransactions,
  dateRange,
  statement,
  payoutsForBankRows,
  answeredCategoriesForBankRows,
  zellePayee,
  merchantKey,
  transactionMerchantKey,
  paysProvider,
  providersForPayee,
  vendorContext,
  vendorSummary,
  vendorProperty,
  indexByPayee,
  payeeRows,
};
