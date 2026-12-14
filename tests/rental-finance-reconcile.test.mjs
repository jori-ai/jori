// rental-finance-reconcile.test.mjs — the rental-finance rules on synthetic
// books: valuation keys and parcels, the cash buckets (brokerage by generic or
// legacy names), security-deposit questions and answers, and client-invoice
// reconciliation. Every config this needs is written to a temp
// JORI_LOCAL_DIR, so the result is the same on any installation.
//
// Run: node --test tests/rental-finance-reconcile.test.mjs

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const prevLocal = process.env.JORI_LOCAL_DIR, prevOwner = process.env.JORI_OWNER_NAME;
const LOCAL = fs.mkdtempSync(path.join(os.tmpdir(), "rental-finance-"));
fs.mkdirSync(path.join(LOCAL, "config"), { recursive: true });
process.env.JORI_LOCAL_DIR = LOCAL;
process.env.JORI_OWNER_NAME = "Sam";
const CFG = path.join(LOCAL, "config", "rental-finance.json");
const setConfig = (v) => (v ? fs.writeFileSync(CFG, JSON.stringify(v)) : fs.rmSync(CFG, { force: true }));
beforeEach(() => setConfig(null));
after(() => {
  fs.rmSync(LOCAL, { recursive: true, force: true });
  if (prevLocal === undefined) delete process.env.JORI_LOCAL_DIR; else process.env.JORI_LOCAL_DIR = prevLocal;
  if (prevOwner === undefined) delete process.env.JORI_OWNER_NAME; else process.env.JORI_OWNER_NAME = prevOwner;
});

const { valueByProperty, buildCashBuckets, attributionFor, bucketOf } = require("../lib/finance-real-estate.js");
const { reconcileInvoices, invoiceSection, dueDate } = require("../lib/finance-invoice-reconcile.js");

test("one deed, two properties: parcels mapped in config are priced to their own property; the rest follow the holding", () => {
  setConfig({ property_value_keys: { "maple-house": "maple", "river-e12": "river_12" }, parcel_property: { maple_a: "maple-house", maple_b: "maple-annex" } });
  const rec = [
    { parcel_id: "maple_a", holding: "maple", value: 900000 },
    { parcel_id: "maple_b", holding: "maple", value: 400000 },
    { parcel_id: "river_1", holding: "river_12", value: 80000 },
    { parcel_id: "river_2", holding: "river_12", value: 70000 },
    { parcel_id: "oak_lot", holding: "oak_lane", value: 300000 },
  ];
  const v = valueByProperty(rec, ["maple-house", "maple-annex", "river-e12", "oak-lane"], {});
  assert.equal(v.byProperty["maple-house"], 900000);
  assert.equal(v.byProperty["maple-annex"], 400000);
  assert.equal(v.byProperty["river-e12"], 150000);
  assert.equal(v.byProperty["oak-lane"], 300000);            // hyphens → underscores fallback
  // A caller's config wins over the local file.
  const w = valueByProperty(rec, ["maple-house"], { parcel_property: { maple_a: "elsewhere" } });
  assert.equal(w.byProperty.elsewhere, 900000);
  assert.equal(w.byProperty["maple-house"], undefined);
});

test("a closing total that spans several properties is credited to nobody", () => {
  const v = valueByProperty([{ parcel_id: "holding:pair", holding: "pair", value: 500000 }], ["pair-a", "pair-b"], { property_value_keys: { "pair-a": "pair", "pair-b": "pair" } });
  assert.deepEqual(v.byProperty, {});
  assert.equal(v.unsplit.length, 1);
});

const registry = {
  accounts: [
    { mask: "1111", name: "House A Checking", ownership: [{ propertyId: "old-house", to: "2026-05-30" }, { propertyId: "house-a", from: "2026-05-31" }] },
    { mask: "2222", name: "Deposits", ownership: [{ propertyId: "deposit-pot" }] },
    { mask: "3333", name: "Business", ownership: [{ propertyId: "biz" }] },
  ],
  properties: [
    { id: "house-a", kind: "property" }, { id: "old-house", kind: "property" },
    { id: "deposit-pot", kind: "buffer" }, { id: "biz", kind: "business" },
  ],
};

test("an account belongs to a property on a date", () => {
  assert.equal(attributionFor(registry.accounts, { mask: "1111" }, "2026-05-01").propertyId, "old-house");
  assert.equal(attributionFor(registry.accounts, { mask: "1111" }, "2026-06-01").propertyId, "house-a");
  assert.deepEqual(attributionFor(registry.accounts, { mask: "9999" }, "2026-06-01"), { propertyId: null, mapped: false });
  assert.equal(bucketOf("deposit-pot", true, registry.properties), "deposits");
});

test("cash buckets: deposits are restricted, retirement is not spendable, an unknown account is its own line", () => {
  const plaid = [
    { account_id: "a", mask: "1111", type: "depository", balance_current: 10000, name: "x" },
    { account_id: "d", mask: "2222", type: "depository", balance_current: 4800, name: "y" },
    { account_id: "b", mask: "3333", type: "depository", balance_current: 2000, name: "z" },
    { account_id: "u", mask: "9999", type: "depository", balance_current: 50, name: "Mystery" },
  ];
  const posted = [{ account_id: "a", date: "2026-10-10", amount: 500 }]; // $500 out this week
  const brokerageAccounts = [
    { account_hash: "h1", account_name: "Individual Brokerage", cash_balance: 1000, as_of: "2026-10-12" },
    { account_hash: "h2", account_name: "Roth IRA", cash_balance: 700, as_of: "2026-10-12" },
  ];
  const brokeragePositions = [{ account_hash: "h1", asset_type: "CASH_EQUIVALENT", market_value: 3000 }];
  const c = buildCashBuckets({ plaidAccounts: plaid, registry, brokerageAccounts, brokeragePositions, posted, today: "2026-10-12", config: {} });
  assert.equal(c.buckets.real_estate.total, 10000);
  assert.equal(c.buckets.real_estate.accounts[0].week_ago_balance, 10500);
  assert.equal(c.buckets.business.total, 2000);
  assert.equal(c.buckets.brokerage_taxable.total, 4000);
  assert.match(c.buckets.brokerage_taxable.settlement_note, /T\+1/);
  assert.equal(c.restricted.security_deposits.total, 4800);
  assert.equal(c.not_spendable.retirement_cash, 700);
  assert.equal(c.unmapped.total, 50);
  assert.equal(c.free_cash, 16000);
});

test("cash buckets: an installation's legacy brokerage prefix is read and the bucket is also served under it", () => {
  setConfig({ brokerage_key: "acme" });
  const c = buildCashBuckets({
    plaidAccounts: [], registry,
    acmeAccounts: [{ account_hash: "h1", account_name: "Joint", cash_balance: 250, as_of: "2026-10-12" }],
    acmePositions: [], posted: [], today: "2026-10-12", config: { acme_taxable_accounts: ["joint"] },
  });
  assert.equal(c.buckets.acme_taxable.total, 250);
  assert.equal(c.buckets.acme_taxable, c.buckets.brokerage_taxable);
  // Without config there is no legacy bucket, and no brokerage at all is fine.
  setConfig(null);
  const bare = buildCashBuckets({ plaidAccounts: [], registry, posted: [], today: "2026-10-12", config: {} });
  assert.equal(bare.buckets.brokerage_taxable.total, 0);
  assert.equal(bare.buckets.acme_taxable, undefined);
});

// ── Client invoices ──
test("invoices: a two-part payment settles one invoice, a later lump does not steal it, the rest is unmatched", () => {
  const I = (number, invoice_date, extra = {}) => ({ number, invoice_date, amount: 5000, voided: false, in_scope: true, ...extra });
  const P = (id, date, amount) => ({ transaction_id: id, date, amount, name: "CLIENT ACH" });
  const invoices = [I("1", "2026-04-22"), I("2", "2026-05-22"), I("0", "2026-03-22", { voided: true })];
  const payments = [P("a", "2026-04-30", 5000), P("b", "2026-05-25", 1500), P("other", "2026-05-27", 9000), P("c", "2026-05-31", 3500)];
  const r = reconcileInvoices({ invoices, payments, today: "2026-06-12" });
  const by = Object.fromEntries(r.rows.map((x) => [x.number, x]));
  assert.equal(by["1"].status, "paid");
  assert.equal(by["2"].status, "paid");
  assert.deepEqual(r.matches.filter((m) => m.invoice_number === "2").map((m) => m.plaid_transaction_id).sort(), ["b", "c"]);
  assert.equal(by["0"].status, "void");
  assert.deepEqual(r.unmatched.map((u) => u.transaction_id), ["other"]);
  assert.ok(r.proof.ok);
  assert.equal(dueDate("2026-12-22"), "2027-01-06");
  const late = reconcileInvoices({ invoices: [I("3", "2026-06-22")], payments: [], today: "2026-07-10", dueDay: 6, graceDays: 3 });
  assert.equal(late.rows[0].status, "late");
});

// 2026-11-04: one client ACH paid the user's invoice together with another
// payee's (12,000 + 25,000 = 37,000), and the exact-sum rule could only call
// the invoice unpaid. Rule 2b (combinedPayments) settles it from the larger
// payment and leaves the remainder as the other payee's share.
test("invoices: a combined payment settles the invoice, the remainder stays another payee's", () => {
  const I = (number, invoice_date, amount = 12000) => ({ number, invoice_date, amount, voided: false, in_scope: true });
  const P = (id, date, amount, name = "CLIENT ACH") => ({ transaction_id: id, date, amount, name });
  const invoices = [I("164", "2026-09-22"), I("165", "2026-10-22")];
  const payments = [P("oct", "2026-10-02", 12000, "CLIENT ACH PMT INFO:164"), P("nov", "2026-11-02", 37000)];

  // Off by default: exactly as before, the invoice is open and the whole payment unmatched.
  const off = reconcileInvoices({ invoices, payments, today: "2026-11-04" });
  assert.equal(off.rows.find((x) => x.number === "165").status, "open");
  assert.equal(off.unmatched[0].amount, 37000);

  const r = reconcileInvoices({ invoices, payments, today: "2026-11-04", combinedPayments: true });
  const by = Object.fromEntries(r.rows.map((x) => [x.number, x]));
  assert.equal(by["164"].status, "paid");
  assert.equal(r.matches.find((m) => m.invoice_number === "164").basis, "rule:exact-payment-fifo"); // exact still first
  assert.equal(by["165"].status, "paid");
  const m = r.matches.find((x) => x.invoice_number === "165");
  assert.equal(m.basis, "rule:combined-payment");
  assert.equal(m.amount, 12000);
  assert.ok(m.evidence.startsWith("$12,000.00 of a $37,000.00 payment; the other $25,000.00"), m.evidence);
  assert.deepEqual(r.unmatched, [{ transaction_id: "nov", date: "2026-11-02", amount: 25000, name: "CLIENT ACH" }]);
  assert.ok(r.proof.ok);
});

test("invoices: combined payments — an exact match wins, the invoice number decides, same-day rivals are ambiguous", () => {
  const I = (number, invoice_date, amount = 12000) => ({ number, invoice_date, amount, voided: false, in_scope: true });
  const P = (id, date, amount, name = "CLIENT ACH") => ({ transaction_id: id, date, amount, name });
  // A later exact payment is preferred over an earlier larger one.
  let r = reconcileInvoices({ invoices: [I("1", "2026-10-22")], payments: [P("big", "2026-10-25", 30000), P("exact", "2026-11-03", 12000)], today: "2026-11-10", combinedPayments: true });
  assert.equal(r.matches[0].plaid_transaction_id, "exact");
  // The bank line naming the invoice beats an earlier larger payment.
  r = reconcileInvoices({ invoices: [I("777", "2026-10-22")], payments: [P("early", "2026-10-25", 30000), P("named", "2026-11-03", 20000, "CLIENT ACH PMT INFO:777")], today: "2026-11-10", combinedPayments: true });
  assert.equal(r.matches[0].plaid_transaction_id, "named");
  assert.equal(r.matches[0].basis, "rule:combined-payment-named");
  // Two larger payments on the same day, neither named: ambiguous, nothing picked.
  r = reconcileInvoices({ invoices: [I("2", "2026-10-22")], payments: [P("x", "2026-11-02", 20000), P("y", "2026-11-02", 25000)], today: "2026-11-04", combinedPayments: true });
  assert.equal(r.matches.length, 0);
  assert.equal(r.ambiguities.length, 1);
  assert.equal(r.rows[0].status, "open");
  // A smaller payment never settles an invoice under this rule.
  r = reconcileInvoices({ invoices: [I("3", "2026-10-22")], payments: [P("small", "2026-11-02", 5000)], today: "2026-11-04", combinedPayments: true });
  assert.equal(r.matches.length, 0);
  // One payment is never split across two of the user's invoices by this rule.
  r = reconcileInvoices({ invoices: [I("4", "2026-09-22"), I("5", "2026-10-22")], payments: [P("one", "2026-10-30", 30000)], today: "2026-11-04", combinedPayments: true });
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].invoice_number, "4");
});

// 2026-12-13: settling oldest-first let October's invoice take December's exact
// $12,000 although the Nov 2 $37,000 (the user's invoice + another payee's) was free,
// so November looked unpaid and the weekly review told the user to chase the
// client. The claims of all the invoices are now chosen together (rule 2c).
test("invoices: an old invoice does not take a late exact payment a newer invoice needs; the combined payment settles the old one", () => {
  const I = (number, invoice_date, amount = 12000) => ({ number, invoice_date, amount, voided: false, in_scope: true });
  const P = (id, date, amount, name = "CLIENT ACH") => ({ transaction_id: id, date, amount, name });
  const invoices = [I("163", "2026-08-22"), I("164", "2026-09-22"), I("165", "2026-10-22"), I("166", "2026-11-22")];
  const payments = [
    P("aug17", "2026-08-17", 3674.15), P("aug24", "2026-08-24", 25000), P("aug31", "2026-08-31", 8325.85),
    P("sep15", "2026-09-15", 20000), P("oct02", "2026-10-02", 12000, "CLIENT ACH PMT INFO:164"),
    P("nov02", "2026-11-02", 37000), P("dec01", "2026-12-01", 12000),
  ];
  const r = reconcileInvoices({ invoices, payments, today: "2026-12-13", combinedPayments: true });
  const by = Object.fromEntries(r.rows.map((x) => [x.number, x]));
  for (const n of ["163", "164", "165", "166"]) assert.equal(by[n].status, "paid", n);
  const via = (n) => r.matches.filter((m) => m.invoice_number === n).map((m) => m.plaid_transaction_id).sort();
  assert.deepEqual(via("163"), ["aug17", "aug31"]);        // the two-part payment, not another payee's $25,000 on Aug 24
  assert.deepEqual(via("164"), ["oct02"]);                 // the exact payment, not another payee's $20,000 on Sep 15
  assert.deepEqual(via("165"), ["nov02"]);                 // the combined payment, 11 days after the invoice
  assert.deepEqual(via("166"), ["dec01"]);                 // December's $12,000 pays November's invoice
  assert.equal(by["165"].days_to_pay, 11);
  assert.equal(by["166"].days_to_pay, 9);
  assert.deepEqual(r.unmatched.map((u) => [u.transaction_id, u.amount]), [["aug24", 25000], ["sep15", 20000], ["nov02", 25000]]);
  assert.equal(r.ambiguities.length, 0);
  assert.ok(r.proof.ok);
  assert.equal(r.proof.outstanding, 0);
  assert.equal(r.search.capped, false);

  // Without the combined-payment setting the old behaviour stands: October takes
  // the $12,000 and November is open (nothing else could settle it).
  const off = reconcileInvoices({ invoices, payments, today: "2026-12-13" });
  assert.equal(off.rows.find((x) => x.number === "166").status, "late");

  // With only the payments that exist on Dec 1 minus the $12,000, November is
  // honestly open: no invented match.
  const early = reconcileInvoices({ invoices, payments: payments.filter((p) => p.transaction_id !== "dec01"), today: "2026-12-13", combinedPayments: true });
  assert.equal(early.rows.find((x) => x.number === "165").status, "paid");
  assert.equal(early.rows.find((x) => x.number === "166").status, "late");

  // A recorded answer still comes first, and the rest follows around it.
  const rec = reconcileInvoices({ invoices, payments, today: "2026-12-13", combinedPayments: true, recorded: [{ invoice_number: "165", plaid_transaction_id: "nov02", amount: 12000, paid_on: "2026-11-02" }] });
  assert.equal(rec.matches.find((m) => m.invoice_number === "165").basis, "recorded");
  assert.equal(rec.rows.find((x) => x.number === "166").status, "paid");
});

test("invoices: fewest assumptions — when every invoice can be settled by exact payments, no combined payment is assumed; a search cap keeps a valid answer", () => {
  const I = (number, invoice_date, amount = 12000) => ({ number, invoice_date, amount, voided: false, in_scope: true });
  const P = (id, date, amount, name = "CLIENT ACH") => ({ transaction_id: id, date, amount, name });
  const invoices = [I("1", "2026-09-22"), I("2", "2026-10-22")];
  const payments = [P("a", "2026-10-02", 12000), P("b", "2026-11-02", 12000), P("big", "2026-10-05", 30000)];
  const r = reconcileInvoices({ invoices, payments, today: "2026-11-10", combinedPayments: true });
  assert.ok(r.matches.every((m) => m.basis.startsWith("rule:exact")), JSON.stringify(r.matches.map((m) => m.basis)));
  assert.deepEqual(r.unmatched.map((u) => u.transaction_id), ["big"]);
  // A cap far below what the search needs still returns a complete, balanced answer.
  const capped = reconcileInvoices({ invoices, payments, today: "2026-11-10", combinedPayments: true, searchLimit: 1 });
  assert.ok(capped.proof.ok);
  assert.equal(capped.rows.length, 2);
});

test("invoices: flags name the configured label, else the run's, else a plain one", () => {
  const run = { run_at: "2026-07-10T00:00:00Z", report: { proof: { ok: true, invoiced: 5000, paid: 0, outstanding: 5000 }, rows: [{ number: "3", invoice_date: "2026-06-22", amount: 5000, open_amount: 5000, due_date: "2026-07-06", status: "late" }], ambiguities: [] } };
  assert.match(invoiceSection(run, "2026-07-10").flags[0].text, /^Client invoice 3/);
  setConfig({ invoices: { label: "Acme Consulting" } });
  assert.match(invoiceSection(run, "2026-07-10").flags[0].text, /^Acme Consulting invoice 3/);
  assert.match(invoiceSection({ ...run, report: { ...run.report, label: "Run Label" } }, "2026-07-10").flags[0].text, /^Run Label invoice 3/);
  assert.match(invoiceSection(run, "2026-07-10", (d) => d, "Given").flags[0].text, /^Given invoice 3/);
});
