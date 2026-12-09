// bank-alert-research.test — the bank-alert judge sees what Jori already knows
// before it decides (the user, 2026-11-04: "we should pass memory and ledger
// data to jev for the decision. many of these transactions are expected and
// should be researched before alerting"). Synthetic data; every source is
// stubbed, so no Supabase, Firestore, Gmail or recall.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { researchCandidate, ledgerFacts, booksEntry, amountQuery, emailHits, hubVendor, householdMail, receiptHits, mailQueries, mailboxKey } from "../lib/bank-alert-research.mjs";
import { judgeBankAlerts, judgeState, writerPrompt } from "../lib/bank-alert-judge.mjs";

const require = createRequire(import.meta.url);
const L = require("../lib/rental-ledger.js");

const REF = { transaction_id: "tx1", pending_transaction_id: "ptx1", account_id: "acct-a", account_mask: "1234", amount: 12000, date: "2026-11-02", query: "EXAMPLE CLIENT ACH PMT" };

test("ledger asks for this transaction's rows by id and this account's rows by account", async () => {
  const asked = [];
  const fetchRows = async (p) => {
    asked.push(decodeURIComponent(p));
    if (p.startsWith("/rest/v1/fin_expected_income")) return [{ label: "Client retainer", payer_contains: "example client", amount: "12000.00", cadence: "monthly", note: "x".repeat(900) }];
    if (p.startsWith("/rest/v1/fin_scheduled_payments")) return [{ label: "Card autopay", funding_account_id: "acct-a", target_account_id: "card" }];
    return [];
  };
  const l = await ledgerFacts(REF, { fetchRows });
  assert.equal(l.expected_income_on_this_account[0].label, "Client retainer");
  assert.ok(l.expected_income_on_this_account[0].note.length <= 400);
  assert.equal(l.scheduled_payments_on_this_account[0].this_account_is, "funding");
  assert.equal(l.scheduled_payments_on_this_account[0].funding_account_id, undefined);
  assert.ok(asked.some((p) => p.startsWith("/rest/v1/fin_txn_override") && p.includes('in.("tx1","ptx1")')), asked.join("\n"));
  assert.ok(asked.some((p) => p.startsWith("/rest/v1/fin_expected_income") && p.includes("account_id=eq.acct-a")));
  assert.ok(asked.some((p) => p.startsWith("/rest/v1/fin_deposits") && p.includes("location_account_mask=eq.1234")));
  assert.equal(l.security_deposits_held_in_this_account, null);
});

test("books: the entry is found under the pending id when the posted one is absent", async () => {
  const client = { get: async (col, id) => (id === "plaid:ptx1" ? { classification: { categoryId: "income", propertyId: "house-a", method: "model", reason: "matches known rent" }, receipt: { vendor: "Example", lineItems: [{ description: "Rent" }] } } : null) };
  const b = await booksEntry(REF, { client });
  assert.equal(b.category, "income");
  assert.equal(b.property, "house-a");
  assert.deepEqual(b.receipt, { vendor: "Example", lines: ["Rent"] });
  assert.equal(await booksEntry(REF, { client: null }), undefined); // no books on this install: source absent
});

test("email search looks for this exact amount in both spellings around the date", () => {
  const q = amountQuery(14262.41, "2026-11-02");
  assert.equal(q, '("14,262.41" OR "14262.41") after:2026/10/23 before:2026/11/06');
  assert.equal(amountQuery(500, "2026-11-02").startsWith('("500.00")'), true);
});

test("email hits carry sender, subject and snippet only", async () => {
  const gmail = {
    searchIds: async () => ["m1"],
    getMessage: async () => ({ snippet: "Your payout of 12,000.00 is on its way", payload: { headers: [{ name: "From", value: "Payments <p@example.com>" }, { name: "Subject", value: "Payout sent" }, { name: "Date", value: "Mon, 2 Nov 2026" }] } }),
    header: (m, n) => (m.payload.headers.find((h) => h.name === n) || {}).value || null,
  };
  const e = await emailHits(12000, "2026-11-02", { gmail });
  assert.deepEqual(e, [{ from: "Payments <p@example.com>", subject: "Payout sent", date: "Mon, 2 Nov 2026", snippet: "Your payout of 12,000.00 is on its way" }]);
});

test("a failing or slow source leaves a note, never an exception", async () => {
  const r = await researchCandidate(REF, {
    deadlineMs: 50,
    sources: {
      ledger: async () => ({ recorded_verdict: [] }),
      books: async () => { throw new Error("no key"); },
      memory: () => new Promise(() => {}),
      email: async () => [],
      hub: async () => undefined,
      receipts: async () => [],
      household_mail: async () => undefined,
    },
  });
  assert.deepEqual(r.ledger, { recorded_verdict: [] });
  assert.equal(r.memory, null);
  assert.equal(r.books, null);
  assert.ok(r.notes.some((n) => n.startsWith("books unavailable")));
  assert.ok(r.notes.some((n) => n.startsWith("memory unavailable")));
});

test("the judge decides on the research, and never sees the lookup refs", async () => {
  const item = {
    id: "tx1", kind: "transaction", ref: REF,
    account: { name: "Business Checking", mask: "1234" },
    transaction: { date: "2026-11-02", direction: "in", amount_usd: 12000, description: "EXAMPLE CLIENT ACH PMT" },
  };
  const seen = [];
  const r = await judgeBankAlerts([item], [], {
    research: async (ref) => ({ ledger: { expected_income_on_this_account: [{ label: "Client retainer", amount: "12000.00" }] }, memory: [], email: [] }),
    judge: async (state) => { seen.push(state); return { alert: !state.item.research?.ledger?.expected_income_on_this_account?.length }; },
    writer: async () => "unused",
  });
  assert.equal(seen[0].item.ref, undefined);
  assert.equal(seen[0].item.research.ledger.expected_income_on_this_account[0].label, "Client retainer");
  assert.equal(r.message, null); // expected income explains it: no alert
  assert.equal(judgeState(item).item.ref, undefined);
});

// ── The hub's vendor records (2026-12-09) ──────────────────────────────────
// A charge paid to a provider in the rental hub's directory is the portfolio's,
// whatever card paid it; the research reads the hub before anything says
// "nothing explains this". Synthetic vendor, synthetic properties.

const PROVIDER = { id: "prov-1", name: "Northshore Plumbing", company: "Northshore Plumbing LLC", trades: ["plumbing"], regions: ["north"], payeeAliases: ["NORTHSHORE PLMB", "Northshore Plumbing"], email: "office@northshore.example", notes: "Fixed the boiler at House A.", active: true };
const PROPS = [
  { id: "house-a", name: "House A", kind: "property", publicSlug: "HouseA", acquiredOn: "2020-01-01" },
  { id: "house-b", name: "House B", kind: "property", publicSlug: "HouseB", acquiredOn: "2020-01-01" },
  { id: "house-c", name: "House C", kind: "property", publicSlug: "HouseC", acquiredOn: "2020-01-01", disposedOn: "2025-01-01" },
  { id: "personal", name: "Personal", kind: "personal" },
];
const REGIONS = { north: ["house-a", "house-b", "house-c"] };
const row = (id, date, amount, extra = {}) => ({ id: `plaid:${id}`, source: { date, amount, description: "NORTHSHORE PLMB 216-555-0100", merchantName: "Northshore Plumbing", accountId: "card" }, classification: { categoryId: "ask", propertyId: "personal", method: "deterministic", confidence: 0 }, ...extra });

test("the hub's payee key mirrors its own rule: exact alias keys, Zelle payees, no word overlap", () => {
  assert.equal(L.merchantKey("NORTHSHORE PLMB 216-555-0100"), "northshore plmb");
  assert.equal(L.merchantKey("Zelle payment to JANE ROE Conf# ab12cd34"), "jane roe");
  assert.equal(L.merchantKey("SQ *CORNER CAFE #1234 NY"), "corner cafe");
  assert.ok(L.paysProvider({ description: "NORTHSHORE PLMB 216-555-0100", merchantName: null }, PROVIDER));
  assert.ok(L.paysProvider({ description: "something else", merchantName: "Northshore Plumbing" }, PROVIDER));
  assert.equal(L.paysProvider({ description: "NORTHSHORE PLUMBING SUPPLY", merchantName: null }, PROVIDER), false); // a longer name is not an alias
  assert.deepEqual(L.providersForPayee([{ ...PROVIDER, active: false }], { description: "NORTHSHORE PLMB" }), []);
});

test("vendorContext: a directory provider puts the charge in the portfolio lane; regions give the properties it could be", () => {
  const vc = L.vendorContext({
    source: { description: "NORTHSHORE PLMB 216-555-0100", merchantName: "Northshore Plumbing", date: "2026-12-08" },
    transactionIds: ["now"], providers: [PROVIDER], properties: PROPS, regions: REGIONS,
    history: [row("now", "2026-12-08", 540), row("old1", "2026-09-17", 99), row("old2", "2026-09-18", 285), row("other", "2026-09-18", 5, { source: { date: "2026-09-18", amount: 5, description: "COFFEE", merchantName: "Coffee" } })],
  });
  assert.equal(vc.lane, "portfolio");
  assert.deepEqual(vc.lane_basis, ["provider_directory"]);
  assert.equal(vc.providers[0].name, "Northshore Plumbing");
  assert.deepEqual(vc.history.map((h) => h.date), ["2026-09-18", "2026-09-17"]); // its own row and other payees left out
  assert.deepEqual(vc.properties, []); // an account-owner default on a personal card names no property
  assert.deepEqual(vc.possible_properties.map((p) => p.property_id), ["house-a", "house-b"]); // sold House C is not offered
  assert.match(L.vendorSummary(vc), /^Northshore Plumbing, a provider in the hub's directory \(plumbing, North\); one of House A or House B$/);
  assert.equal(L.vendorProperty(vc), null);
});

test("vendorContext: a work order or a filed earlier charge names the property", () => {
  const vc = L.vendorContext({
    source: { description: "NORTHSHORE PLMB", merchantName: null, date: "2026-12-08" },
    providers: [PROVIDER], properties: PROPS, regions: REGIONS,
    tickets: [{ number: 1042, providerId: "prov-1", propertySlug: "HouseA", title: "Boiler", status: "resolved", createdAt: "2026-11-30T00:00:00Z", money: { quoted: 540, spent: 0 } }],
    history: [row("old", "2026-10-01", 120, { override: { propertyId: "house-b", categoryId: "repairs" } })],
  });
  assert.deepEqual(vc.properties.map((p) => [p.property_id, p.basis[0]]), [["house-a", "work order #1042"], ["house-b", "earlier charge on 2026-10-01 filed to it"]]);
  assert.deepEqual(vc.possible_properties, []);
  assert.deepEqual(vc.lane_basis, ["provider_directory", "work_orders"]);
});

test("vendorContext: a broad store filed to a property once does not make a personal-card charge portfolio work", () => {
  const store = (id, date, extra) => ({ id: `plaid:${id}`, source: { date, amount: 40, description: "BIG BOX STORE #12", merchantName: "Big Box Store", accountId: "x" }, classification: { categoryId: "supplies", propertyId: "house-a", method: "deterministic", confidence: 1 }, ...extra });
  const vc = L.vendorContext({
    source: { description: "BIG BOX STORE #44", merchantName: "Big Box Store", date: "2026-12-08" },
    providers: [PROVIDER], properties: PROPS, regions: REGIONS,
    history: [store("a", "2026-11-01"), store("b", "2026-11-02", { override: { propertyId: "house-b", categoryId: "supplies" } })],
  });
  assert.equal(vc.lane, null); // the account-filed row is no evidence; the person-filed one is evidence only
  assert.deepEqual(vc.properties.map((p) => p.property_id), ["house-b"]);
  assert.equal(L.vendorSummary(vc), null);
});

test("vendorContext: no provider, no filed history: no lane", () => {
  const vc = L.vendorContext({ source: { description: "COFFEE SHOP", merchantName: "Coffee", date: "2026-12-08" }, providers: [PROVIDER], properties: PROPS, regions: REGIONS });
  assert.equal(vc.lane, null);
  assert.equal(L.vendorSummary(vc), null);
});

function fakeHub(docs) {
  const get = (o, path) => path.split(".").reduce((v, k) => (v == null ? v : v[k]), o);
  return {
    list: async (c) => docs[c] || [],
    query: async (c, { where = [] } = {}) => (docs[c] || []).filter((d) => where.every(([f, , v]) => get(d, f) === v)),
    get: async () => null,
  };
}

test("hubVendor reads the directory, the payee's earlier charges and the provider's work orders", async () => {
  const client = fakeHub({
    "service-providers": [PROVIDER],
    "financial-properties": PROPS,
    "financial-categories": [{ id: "ask", name: "Ask My Accountant" }],
    "financial-transactions": [row("old1", "2026-09-17", 99)],
    tickets: [],
    "ticket-inbound": [{ providerId: "prov-1", propertySlug: "HouseA", subject: "Invoice 77", amount: 540, receivedAt: "2026-12-07T10:00:00Z" }],
  });
  const vc = await hubVendor({ transaction_id: "now", amount: 540, date: "2026-12-08", description: "NORTHSHORE PLMB 216-555-0100", merchant_name: "Northshore Plumbing" }, { client });
  assert.equal(vc.lane, "portfolio");
  assert.equal(vc.history[0].category, "Ask My Accountant");
  assert.equal(vc.hub_mail[0].subject, "Invoice 77");
  assert.deepEqual(vc.properties.map((p) => p.property_id), ["house-a"]);
  assert.equal(await hubVendor({}, { client: null }), undefined);
});

test("mail searches add the provider's own address; household mailboxes report what they could not read", async () => {
  const hub = { providers: [{ email: "office@northshore.example" }, { email: null }] };
  const qs = mailQueries({ amount: 540, date: "2026-12-08" }, hub);
  assert.equal(qs.length, 2);
  assert.equal(qs[1], "from:(office@northshore.example) after:2026/08/10 before:2026/12/12");
  assert.equal(mailboxKey("Jane.Roe+bills@Gmail.com"), "janeroe@gmail.com"); // kernel-guard-ok: synthetic placeholder address, tests the dot and +tag rule

  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === "auth") return "owner@example.com\tdefault\tgmail\nhousemate@example.com\t\tgmail\n";
    if (args[1] === "search") return "ID\tDATE\tFROM\tSUBJECT\nt1\t2026-12-07\tx\ty\n";
    if (args[1] === "read") return JSON.stringify({ thread: { messages: [{ snippet: "Invoice 77, total 540.00", payload: { headers: [{ name: "From", value: "Northshore <office@northshore.example>" }, { name: "Subject", value: "Invoice 77" }, { name: "Date", value: "Mon, 7 Dec 2026" }] } }] } });
    return "";
  };
  const out = await householdMail({ amount: 540, date: "2026-12-08" }, hub, { run, mailboxes: [{ account: "Housemate@Example.com", label: "Housemate" }, { account: "other@example.com", label: "Other" }] });
  assert.deepEqual(out.searched, ["Housemate"]);
  assert.deepEqual(out.not_connected, [{ mailbox: "Other", reason: "no mail access for it on this machine" }]);
  assert.equal(out.hits.length, 1); // the same thread from both searches is read once
  assert.equal(out.hits[0].subject, "Invoice 77");
  assert.ok(calls.every((a) => !a.includes("other@example.com")));
  assert.equal(await householdMail({ amount: 1, date: "2026-12-08" }, null, { run, mailboxes: [] }), undefined);
});

test("receipts are matched on the exact total near the date, and a mailbox is named by its label", async () => {
  const asked = [];
  const fetchRows = async (p) => { asked.push(decodeURIComponent(p)); return [{ account: "housemate@example.com", vendor: "Northshore", date: "2026-12-07", total: "540.00", card_last4: "1234", email_subject: "Receipt" }, { account: "owner@example.com", vendor: "X", date: "2026-12-06", total: "540.00" }]; };
  const r = await receiptHits({ amount: 540, date: "2026-12-08" }, { fetchRows, mailboxes: [{ account: "housemate@example.com", label: "Housemate" }] });
  assert.ok(asked[0].includes("total=eq.540.00") && asked[0].includes("date=gte.2026-11-28") && asked[0].includes("date=lte.2026-12-12"), asked[0]);
  assert.deepEqual(r.map((x) => x.from_mailbox), ["Housemate", "your mailbox"]);
});

test("the writer is told the hub's lane decides, and never to say 'nothing explains' without naming what it could not read", () => {
  const p = writerPrompt([{ kind: "transaction", transaction: { amount_usd: 540 }, research: { hub: { lane: "portfolio" } } }]);
  assert.ok(p.includes("`research.hub.lane` is \"portfolio\""));
  assert.ok(p.includes("household_mail.not_connected"));
});

test("a work order that links this charge by the books' document id is found and named", () => {
  const vc = L.vendorContext({
    source: { description: "SOMEONE ELSE", merchantName: null, date: "2026-12-08" },
    transactionIds: ["tx9"], providers: [PROVIDER], properties: PROPS, regions: REGIONS,
    tickets: [{ number: 1050, providerId: "other", propertySlug: "HouseB", title: "Leak", status: "resolved", transactionLinks: [{ transactionId: "plaid:tx9", amount: 80 }] }],
  });
  assert.equal(vc.tickets.length, 1);
  assert.equal(vc.tickets[0].pays_this_charge, true);
  assert.deepEqual(vc.properties.map((p) => p.property_id), ["house-b"]);
  assert.equal(vc.lane, "portfolio");
});

test("a household search that fails names the mailbox as not checked", async () => {
  const run = async (args) => { if (args[0] === "auth") return "housemate@example.com\t\tgmail\n"; throw new Error("keyring locked"); };
  const out = await householdMail({ amount: 540, date: "2026-12-08" }, null, { run, mailboxes: [{ account: "housemate@example.com", label: "Housemate" }] });
  assert.deepEqual(out.searched, []);
  assert.equal(out.not_connected[0].mailbox, "Housemate");
  assert.match(out.not_connected[0].reason, /search failed/);
});

test("the judge never sees another household member's message text", () => {
  const item = { id: "x", kind: "transaction", ref: {}, transaction: { amount_usd: 5 }, research: { household_mail: { searched: ["Housemate"], hits: [{ mailbox: "Housemate", from: "a", subject: "b", date: "c", snippet: "private words" }], not_connected: [] } } };
  const st = judgeState(item);
  assert.deepEqual(st.item.research.household_mail.hits, [{ mailbox: "Housemate", from: "a", subject: "b", date: "c" }]);
  assert.equal(item.research.household_mail.hits[0].snippet, "private words"); // the writer's copy is untouched
});
