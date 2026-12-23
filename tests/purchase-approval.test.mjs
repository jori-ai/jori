// purchase-approval.test.mjs — the trust core of Face-ID-approved purchases.
// Generated P-256 keys stand in for the phone's Secure Enclave.
//
// Run: node --test tests/purchase-approval.test.mjs

import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  normalizePurchaseItem, purchaseHash, buildPurchaseRequest, verifyPurchaseRow,
  pageMatchesItem, hostMatchesSite, amountRenderings, summarize, PURCHASE_DOMAIN, EXECUTE_GRACE_MS,
  cleanPageTitle, placedMessage, clickOutcome,
} from "../lib/purchase-approval.mjs";
import { pickMessages, redactNumbers, bareUrl, captureEvidence, PAGE_MESSAGES_JS } from "../lib/shop-card.mjs";
import { itemHash, buildApprovalRequest } from "../agent/core/app-approval.mjs";

function makeDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const pad = (b64) => { const b = Buffer.from(b64, "base64url"); return b.length === 32 ? b : Buffer.concat([Buffer.alloc(32 - b.length), b]); };
  return {
    pub: Buffer.concat([Buffer.from([0x04]), pad(jwk.x), pad(jwk.y)]).toString("base64"),
    sign: (m) => crypto.sign("sha256", Buffer.from(m, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64"),
  };
}

const ITEM = {
  merchant: "Example Store", site: "https://www.example-store.com/checkout/review",
  items: [{ title: "Acme  USB-C cable", qty: 2, line_cents: 2598 }],
  subtotal_cents: 2598, shipping_cents: 0, tax_cents: 231, total_cents: 2829,
  card: { label: "Visa Signature", last4: "4242" },
  ship_to: { name: "Alex Sample", address: "100 Main St Apt 2B, Springfield, IL 62701" },
  screenshot_sha256: "a".repeat(64),
};

function signedRow(dev, { now = Date.now(), item = ITEM, tamper } = {}) {
  const req = buildPurchaseRequest("pur_1", item, { now });
  const row = { id: req.id, item_json: req.item, item_hash: req.hash, nonce: req.nonce, expires_at_ms: req.expiresAt,
    signed_by: "dev1", signature: dev.sign(req.message) };
  return tamper ? tamper(row) : row;
}

describe("normalizePurchaseItem", () => {
  it("canonicalizes site, whitespace and currency", () => {
    const n = normalizePurchaseItem(ITEM);
    assert.equal(n.site, "example-store.com");
    assert.equal(n.items[0].title, "Acme USB-C cable");
    assert.equal(n.currency, "USD");
    assert.deepEqual(normalizePurchaseItem(n), n, "idempotent: the stored row re-normalizes to itself");
  });
  it("refuses floats, bad last4 and missing totals", () => {
    assert.throws(() => normalizePurchaseItem({ ...ITEM, total_cents: 28.29 }), /integer cents/);
    assert.throws(() => normalizePurchaseItem({ ...ITEM, card: { label: "x", last4: "10" } }), /last4/);
    assert.throws(() => normalizePurchaseItem({ ...ITEM, total_cents: undefined }), /total_cents/);
    assert.throws(() => normalizePurchaseItem({ ...ITEM, items: [] }), /empty/);
  });
  it("drops unknown fields, so nothing hidden is ever hashed", () => {
    assert.equal(purchaseHash({ ...ITEM, secret: "x" }), purchaseHash(ITEM));
  });
});

describe("verifyPurchaseRow", () => {
  const dev = makeDevice();
  it("accepts a correctly signed row", () => {
    assert.deepEqual(verifyPurchaseRow(signedRow(dev), dev.pub), { ok: true });
  });
  it("rejects a changed total after signing", () => {
    const row = signedRow(dev, { tamper: (r) => ({ ...r, item_json: { ...r.item_json, total_cents: 282900 } }) });
    assert.equal(verifyPurchaseRow(row, dev.pub).reason, "item changed since request");
  });
  it("rejects a swapped card or address", () => {
    const card = signedRow(dev, { tamper: (r) => ({ ...r, item_json: { ...r.item_json, card: { label: "Visa Signature", last4: "9999" } } }) });
    assert.equal(verifyPurchaseRow(card, dev.pub).ok, false);
    const addr = signedRow(dev, { tamper: (r) => ({ ...r, item_json: { ...r.item_json, ship_to: { name: "X", address: "1 Elm St 02139" } } }) });
    assert.equal(verifyPurchaseRow(addr, dev.pub).ok, false);
  });
  it("rejects another device's key", () => {
    assert.equal(verifyPurchaseRow(signedRow(dev), makeDevice().pub).reason, "bad signature");
  });
  it("rejects a self-improvement signature replayed as a purchase", () => {
    const req = buildPurchaseRequest("pur_1", ITEM);
    const si = buildApprovalRequest("pur_1", req.item, { nonce: req.nonce, now: req.expiresAt - 24 * 3600 * 1000 });
    assert.notEqual(si.message, req.message);
    const row = { id: req.id, item_json: req.item, item_hash: req.hash, nonce: req.nonce, expires_at_ms: req.expiresAt,
      signed_by: "dev1", signature: dev.sign(si.message) };
    assert.equal(verifyPurchaseRow(row, dev.pub).reason, "bad signature");
    assert.ok(req.message.startsWith(PURCHASE_DOMAIN + "\n"));
  });
  it("honours the execute grace window, then expires", () => {
    const now = Date.now();
    const row = signedRow(dev, { now });
    assert.equal(verifyPurchaseRow(row, dev.pub, { now: row.expires_at_ms + EXECUTE_GRACE_MS - 1 }).ok, true);
    assert.equal(verifyPurchaseRow(row, dev.pub, { now: row.expires_at_ms + EXECUTE_GRACE_MS + 1 }).reason, "expired");
  });
  it("refuses an unpaired signer and an unsigned row", () => {
    assert.equal(verifyPurchaseRow(signedRow(dev), null).ok, false);
    assert.equal(verifyPurchaseRow({ ...signedRow(dev), signature: null }, dev.pub).reason, "unsigned");
  });
});

describe("pageMatchesItem", () => {
  const item = normalizePurchaseItem(ITEM);
  const page = "Review your order  Order total: $28.29  Paying with Visa ending in 4242  Ship to Alex Sample, Springfield, IL 62701";
  it("passes when total, card and ZIP are on the page", () => {
    assert.deepEqual(pageMatchesItem(page, item), { ok: true, missing: [] });
  });
  it("fails when the total changed", () => {
    const r = pageMatchesItem(page.replace("28.29", "31.07"), item);
    assert.equal(r.ok, false);
    assert.match(r.missing[0], /total/);
  });
  it("does not accept the total inside a larger number", () => {
    assert.equal(pageMatchesItem(page.replace("$28.29", "$128.29"), item).ok, false);
  });
  it("fails on a different card or address", () => {
    assert.equal(pageMatchesItem(page.replace("4242", "4421"), item).ok, false);
    assert.equal(pageMatchesItem(page.replace("62701", "33161"), item).ok, false);
  });
  it("renders thousands in US and EU styles", () => {
    assert.ok(amountRenderings(123456).includes("1,234.56"));
    assert.ok(amountRenderings(123456).includes("1.234,56"));
  });
});

describe("hostMatchesSite", () => {
  it("accepts subdomains, refuses look-alikes", () => {
    assert.equal(hostMatchesSite("https://smile.example-store.com/x", "example-store.com"), true);
    assert.equal(hostMatchesSite("https://www.example-store.com/x", "example-store.com"), true);
    assert.equal(hostMatchesSite("https://example-store.com.evil.io/x", "example-store.com"), false);
    assert.equal(hostMatchesSite("https://notexample-store.com/x", "example-store.com"), false);
  });
});

describe("Swift parity vector", () => {
  // PurchaseApproval.swift's canonicalJSON() must produce exactly this string for
  // this item (pinned so a change on either side fails a test, not a purchase).
  // Non-ASCII, a quote, a slash (Foundation escapes it, JSON.stringify doesn't),
  // a control character, a null, a negative and a null ship_to.
  it("canonical JSON + hash are stable", () => {
    const n = normalizePurchaseItem({ ...ITEM, site: "example-store.com", ship_to: null, discount_cents: -500,
      items: [{ title: "Café \"quote\" / slash\u0007", qty: 1, line_cents: null }] });
    assert.equal(itemHash(n), "446259767bfbd83aa1476e5a81ec1926e33e5e461ac55a239772d0853a5011ae");
    assert.match(summarize(n), /^\$28\.29 at Example Store — Café/);
  });
});

describe("placedMessage", () => {
  // A ticket order shaped like a real stored purchase_approvals row: two seats
  // on one line plus a fee line. The confirmation once read "3 items" and quoted
  // the confirmation page's title as empty quotes (its title was "").
  const TWO_SEATS = normalizePurchaseItem({
    merchant: "Example Tickets", site: "example-tickets.com",
    items: [
      { title: "Comedy Night: An Evening of Stand-Up, City Theatre, Sun Nov 12 7:30pm: Orchestra 4, Row P, seats 40, 42", qty: 2, line_cents: 12300 },
      { title: "Service fees", qty: 1, line_cents: 4180 },
    ],
    subtotal_cents: 12300, shipping_cents: 0, tax_cents: 0, total_cents: 16000,
    card: { label: "Mastercard World", last4: "5100" }, ship_to: null,
    screenshot_sha256: "b".repeat(64),
  });
  const FALLBACK = " The confirmation email should follow shortly.";

  it("says two seats for the two-seat order, never a summed item count", () => {
    const m = placedMessage(TWO_SEATS, "");
    assert.equal(m, "Your Example Tickets order went through, $160.00 on your Mastercard World ending 5100, "
      + "for 2 × Comedy Night: An Evening of Stand-Up, City Theatre, Sun Nov 12 7:30pm: Orchestra 4, Row P, seats 40, 42, "
      + "plus Service fees." + FALLBACK);
    assert.doesNotMatch(m, /\bitems?\b/);
    assert.doesNotMatch(m, /\b3\b/);
  });
  it("falls back to a plain sentence when the title is empty, blank or invisible, never empty quotes", () => {
    for (const t of ["", "   ", "\u200B", "\u200B\u200C\u200D\uFEFF", " \n\t\u00A0\u2060\u200E ", "\u3164\u2800", "\u00AD", null, undefined]) {
      const m = placedMessage(TWO_SEATS, t);
      assert.ok(m.endsWith("." + FALLBACK), `title ${JSON.stringify(t)} -> ${m}`);
      assert.ok(!m.includes("“") && !m.includes("”"), `title ${JSON.stringify(t)} quoted`);
      assert.equal(cleanPageTitle(t), "");
    }
  });
  it("quotes a visible title with the invisible characters and extra spaces taken out", () => {
    const m = placedMessage(TWO_SEATS, "\u200B  Order\u00A0 Confirmed \u200D| Example Tickets\uFEFF\n");
    assert.ok(m.endsWith(" Example Tickets's page now reads “Order Confirmed | Example Tickets”."), m);
  });
  it("cuts a very long title", () => {
    const t = cleanPageTitle("x".repeat(500));
    assert.equal([...t].length, 120);
    assert.ok(t.endsWith("…"));
  });
  it("names a single line, its quantity and the ship-to", () => {
    const m = placedMessage(normalizePurchaseItem(ITEM), "Thank you, your order has been placed");
    assert.equal(m, "Your Example Store order went through, $28.29 on your Visa Signature ending 4242, for 2 × Acme USB-C cable, "
      + "shipping to Alex Sample. Example Store's page now reads “Thank you, your order has been placed”.");
    const one = normalizePurchaseItem({ ...ITEM, items: [{ title: "Acme USB-C cable", qty: 1, line_cents: 1299 }] });
    assert.match(placedMessage(one, ""), /, for Acme USB-C cable, shipping to/);
  });
  it("names the first line and counts the rest on a long order", () => {
    const many = normalizePurchaseItem({ ...ITEM, items: ["A", "B", "C", "D"].map((t) => ({ title: t, qty: 1, line_cents: 100 })) });
    assert.match(placedMessage(many, ""), /, for A, plus B and 2 more, shipping to /);
    const three = normalizePurchaseItem({ ...ITEM, items: ["A", "B", "C"].map((t) => ({ title: t, qty: 1, line_cents: 100 })) });
    assert.match(placedMessage(three, ""), /, for A, plus B and C, shipping to /);
  });
});

describe("clickOutcome — the evidence behind \"placed\"", () => {
  it("a new URL, a button that left a redrawn page, a navigation, or nothing", () => {
    assert.deepEqual(clickOutcome({ beforeUrl: "a", afterUrl: "b", buttonStill: true }), { moved: true, signal: "url_changed" });
    assert.deepEqual(clickOutcome({ beforeUrl: "a", afterUrl: "a", buttonStill: false }), { moved: true, signal: "button_gone" });
    assert.deepEqual(clickOutcome({ beforeUrl: "a", afterUrl: "a", navigated: true }), { moved: true, signal: "navigated" });
    assert.deepEqual(clickOutcome({ beforeUrl: "a", afterUrl: "a", buttonStill: true }), { moved: false, signal: null });
  });
});

// ── purchase-queue: `done` keeps WHY a request ended ───────────────────────
// A queue record that said only "failed" (pq_614add11, pq_6e46498b on 2023-12-11)
// left no trace of the refusal behind it. Runs the real CLI against a throwaway
// installation (JORI_HOME).
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "purchase-queue");

function home(records, lastError) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pq-test-"));
  fs.mkdirSync(path.join(dir, "data/purchases"), { recursive: true });
  fs.writeFileSync(path.join(dir, "data/purchases/queue.json"), JSON.stringify(records));
  if (lastError) fs.writeFileSync(path.join(dir, "data/purchases/last-error.json"), JSON.stringify(lastError));
  return dir;
}
const done = (dir, ...args) => {
  const r = spawnSync(process.execPath, [BIN, "done", ...args], { env: { ...process.env, JORI_HOME: dir }, encoding: "utf8" });
  const rec = r.stdout.trim() ? JSON.parse(r.stdout) : null;
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "data/purchases/queue.json"), "utf8"));
  return { r, rec, saved: saved.find((x) => x.id === "pq_a") };
};
const claimed = { id: "pq_a", asked: "x", status: "in_progress", queued_at: "2023-12-11T14:00:00Z", claimed_at: "2023-12-11T14:00:05Z" };

test("done --reason is stored on the record", (t) => {
  const dir = home([claimed]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { rec, saved } = done(dir, "pq_a", "--status", "failed", "--reason", "  the review page\n does not show: card ending 8765 ");
  assert.equal(rec.status, "failed");
  assert.equal(saved.reason, "the review page does not show: card ending 8765");
  assert.equal(saved.reason_from, undefined);
});

test("done with no --reason takes the refusal purchase logged since the claim", (t) => {
  const dir = home([claimed], { at: "2023-12-11T14:01:30Z", cmd: "request", code: 3, message: "the review page does not show: card ending 8765" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { saved } = done(dir, "pq_a", "--status", "failed");
  assert.equal(saved.reason, "the review page does not show: card ending 8765");
  assert.match(saved.reason_from, /purchase request \(exit 3\) at 2023-12-11T14:01:30Z/);
});

test("an older refusal (before the claim) is not borrowed; a missing reason is flagged", (t) => {
  const dir = home([claimed], { at: "2023-12-10T09:00:00Z", cmd: "request", code: 3, message: "yesterday's problem" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { r, saved } = done(dir, "pq_a", "--status", "failed");
  assert.equal(saved.reason, undefined);
  assert.match(r.stderr, /no reason recorded/);
});

test("placed / denied / expired need no reason and borrow none", (t) => {
  for (const status of ["placed", "denied", "expired"]) {
    const dir = home([claimed], { at: "2023-12-11T14:01:30Z", cmd: "request", code: 3, message: "an earlier refusal" });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { r, saved } = done(dir, "pq_a", "--status", status);
    assert.equal(saved.reason, undefined, status);
    assert.equal(r.stderr, "", status);
  }
});

// ── evidence: a failed step keeps what the page showed ─────────────────────
// A Place Order that is clicked but changes nothing used to leave only "the
// page did not change" and a closed tab. Covers lib/shop-card.mjs captureEvidence, `purchase-queue attach`, and what `done`
// borrows from last-error.json.

test("pickMessages: collapses whitespace, drops duplicates, empties and page-sized wrappers", () => {
  const raw = ["  Your   payment\n could not be processed ", "Your payment could not be processed", "", "x".repeat(900),
    "Something went wrong. Your payment could not be processed", "Try a different card"];
  // the wrapper that merely contains a shorter message is dropped, the long block is dropped
  assert.equal(pickMessages(raw), "Your payment could not be processed | Try a different card");
  assert.equal(pickMessages(null), "");
});

test("pickMessages: at most five messages, 400 characters in all", () => {
  const raw = Array.from({ length: 9 }, (_, i) => `message number ${i} ${"y".repeat(100)}`);
  const out = pickMessages(raw);
  assert.equal(out.split(" | ").length <= 5, true);
  assert.equal(out.length <= 400, true);
});

test("redactNumbers hides anything shaped like a card number, keeps a last 4", () => {
  const t = "Card 4111 1111 1111 1111 and 4111-1111-1111-1111 ending 4321, total $300.50, order 20231211";
  const r = redactNumbers(t);
  assert.equal(r.includes("4111"), false);
  assert.match(r, /ending 4321/);
  assert.match(r, /\$300\.50/);
});

test("a number-shaped run is hidden in the page's message too, whatever separates the digits", () => {
  assert.equal(pickMessages(["Card number 4111 1111 1111 1111 was declined"]), "Card number [number hidden] was declined");
  assert.equal(redactNumbers("4111\u00a01111\u00a01111\u00a01111").includes("4111"), false);
  assert.equal(redactNumbers("4111.1111.1111.1111").includes("4111"), false);
});

test("bareUrl drops the query and fragment (a session token can ride there)", () => {
  assert.equal(bareUrl("https://www.example-store.com/checkout/review?sid=SECRET#x"), "https://www.example-store.com/checkout/review");
});

test("the in-page reader looks only for where pages put messages, never at words", () => {
  assert.match(PAGE_MESSAGES_JS, /role=\\"alert\\"/);
  assert.match(PAGE_MESSAGES_JS, /error/);
});

// A fake shop-tab session: the page reads work, the picture cannot be taken.
function fakeSession({ text, messages }) {
  return { send: async (method, params) => {
    if (method === "Runtime.evaluate") {
      const e = params.expression;
      if (e.includes("document.body.innerText")) return { result: { value: { url: "https://www.example-store.com/checkout?sid=SECRET", title: "Checkout", text } } };
      if (e.includes("querySelectorAll")) return { result: { value: messages } };
    }
    throw new Error(`${method} unavailable`);
  } };
}

test("captureEvidence saves the page text (numbers hidden) and the page's own message, and never an unmasked picture", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pe-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ev = await captureEvidence(fakeSession({
    text: "Review your order\nVisa 4111 1111 1111 1111\nTotal $300.50",
    messages: ["Your session timed out. Please sign in again."],
  }), { id: "pur_test 1", why: "the page did not change", dir });
  assert.equal(ev.message, "Your session timed out. Please sign in again.");
  assert.equal(ev.url, "https://www.example-store.com/checkout");
  const savedText = fs.readFileSync(ev.text_path, "utf8");
  assert.match(savedText, /why: the page did not change/);
  assert.match(savedText, /Total \$300\.50/);
  assert.equal(savedText.includes("4111"), false);
  assert.equal(savedText.includes("SECRET"), false);
  assert.equal(ev.shot_path, null);               // no covers possible -> no picture at all
  assert.match(ev.shot_error, /unavailable/);
  assert.equal(path.basename(ev.text_path), "pur_test_1.txt");
});

test("captureEvidence never throws, even when the page cannot be read at all", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pe-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ev = await captureEvidence({ send: async () => { throw new Error("socket closed"); } }, { id: "x", dir });
  assert.equal(ev.text_path, null);
  assert.equal(ev.message, "");
});

// ── purchase-queue attach / done (uses BIN and home() above) ──
const evRun = (dir, ...args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, JORI_HOME: dir }, encoding: "utf8" });
const evSaved = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, "data/purchases/queue.json"), "utf8")).find((x) => x.id === id);
const evRec = (id, claimed, extra = {}) => ({ id, asked: "x", site: "example-store.com", status: "in_progress", queued_at: claimed, claimed_at: claimed, ...extra });

test("attach puts the page's message on the request in flight at that time, before or after done", (t) => {
  const dir = home([evRec("pq_old", "2023-12-11T10:00:00Z", { status: "failed", done_at: "2023-12-11T10:05:00Z" }), evRec("pq_now", "2023-12-11T23:38:51Z")]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // the executor clicked at 23:44; the agent has not reported yet
  let r = evRun(dir, "attach", "--since", "2023-12-11T23:43:00Z", "--site", "example-store.com", "--message", "  Session\n expired ", "--evidence", "/e/x.txt", "--shot", "/e/x.jpg");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(evSaved(dir, "pq_now").page_message, "Session expired");
  assert.equal(evSaved(dir, "pq_now").evidence, "/e/x.txt");
  assert.equal(evSaved(dir, "pq_old").page_message, undefined);
  // the agent then reports "clicked" with its own reason: both end up in it, once
  evRun(dir, "done", "pq_now", "--status", "clicked", "--reason", "Place Order was clicked and the page did not change.");
  assert.equal(evSaved(dir, "pq_now").reason, "Place Order was clicked and the page did not change. The page said: “Session expired”.");
  evRun(dir, "done", "pq_now", "--status", "clicked", "--reason", evSaved(dir, "pq_now").reason);
  assert.equal(evSaved(dir, "pq_now").reason.split("The page said").length, 2);
});

test("attach after done adds the page's message to the recorded reason", (t) => {
  const dir = home([evRec("pq_a", "2023-12-11T23:38:51Z", { status: "clicked", done_at: "2023-12-11T23:45:57Z", reason: "not confirmed" })]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = evRun(dir, "attach", "--since", "2023-12-11T23:43:00Z", "--site", "example-store.com", "--message", "Card declined");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(evSaved(dir, "pq_a").reason, "not confirmed The page said: “Card declined”.");
});

test("attach with no request in flight changes nothing", (t) => {
  const dir = home([evRec("pq_a", "2023-12-11T23:38:51Z", { status: "failed", done_at: "2023-12-11T23:40:00Z" })]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = evRun(dir, "attach", "--since", "2023-12-11T23:43:00Z", "--message", "x");
  assert.equal(r.status, 1);
  assert.equal(evSaved(dir, "pq_a").page_message, undefined);
});

test("done after a step that died copies the page's message from last-error with the refusal", (t) => {
  const dir = home([evRec("pq_a", "2023-12-11T23:38:51Z")], { at: "2023-12-11T23:41:00Z", cmd: "request", code: 3, message: "the review page does not show: card ending 4321", page_message: "Your cart has changed", evidence: "/e/s.txt" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  evRun(dir, "done", "pq_a", "--status", "failed");
  const s = evSaved(dir, "pq_a");
  assert.equal(s.reason, "the review page does not show: card ending 4321 The page said: “Your cart has changed”.");
  assert.equal(s.evidence, "/e/s.txt");
});

test("a clicked order does not borrow a message left by an earlier step either", (t) => {
  const dir = home([evRec("pq_a", "2023-12-11T23:38:51Z")], { at: "2023-12-11T23:41:00Z", cmd: "click", code: 3, message: "retry", page_message: "Please wait" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  evRun(dir, "done", "pq_a", "--status", "clicked", "--reason", "page did not change");
  assert.equal(evSaved(dir, "pq_a").reason, "page did not change");
});

test("a placed order never borrows an earlier step's page message", (t) => {
  const dir = home([evRec("pq_a", "2023-12-11T23:38:51Z")], { at: "2023-12-11T23:41:00Z", cmd: "click", code: 3, message: "retry", page_message: "Please wait" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  evRun(dir, "done", "pq_a", "--status", "placed");
  assert.equal(evSaved(dir, "pq_a").reason, undefined);
  assert.equal(evSaved(dir, "pq_a").page_message, undefined);
});
