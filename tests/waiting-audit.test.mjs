import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as W from "../lib/waiting-audit.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "waiting-audit");
const NOW = Date.parse("2026-12-05T12:00:00Z");

const thread = (id, from, subject, text, date = "2026-11-25T10:00:00Z") => ({ id, from, subject, date, text });

test("addBusinessDays skips weekends", () => {
  assert.equal(W.addBusinessDays("2026-12-04", 1), "2026-12-07"); // Fri → Mon
  assert.equal(W.addBusinessDays("2026-11-25", 5), "2026-12-02");
});

test("applyUpdates: their words win, defaults by kind, people skipped, quotes checked", () => {
  const t1 = thread("t1", "Claims <claims@acme-ins.test>", "Claim AB-12345", "We will reply to your claim AB-12345 within 10 days, by 2026-12-08.");
  const t2 = thread("t2", "Dana <dana@example.test>", "lunch", "I'll send the photos tomorrow");
  const t3 = thread("t3", "Bank <help@examplebank.test>", "Your application", "Please upload the signed form. We will review your application.");
  const store = { matters: {} };
  const c = W.applyUpdates(store, { updates: [
    { thread_id: "t1", counterparty: "Acme Insurance", kind: "institution", case_numbers: ["AB-12345"], new_items: [{ owner: "them", what: "claim answer", expected_by: "2026-12-08", basis: "their_words", quote: "We will reply to your claim AB-12345 within 10 days" }] },
    { thread_id: "t2", counterparty: "Dana", kind: "person", new_items: [{ owner: "them", what: "photos", quote: "I'll send the photos tomorrow" }] },
    { thread_id: "t3", counterparty: "Example Bank", kind: "institution", case_numbers: [], new_items: [
      { owner: "them", what: "application review", expected_by: null, basis: null, quote: "We will review your application." },
      { owner: "owner", what: "signed form", quote: "Please upload the signed form." },
      { owner: "them", what: "invented", quote: "We approved it" },
    ] },
  ] }, new Map([t1, t2, t3].map((t) => [t.id, t])), { nowMs: NOW });
  assert.equal(c.matters_new, 2);
  assert.equal(c.skipped_kind, 1);
  assert.equal(c.bad_quote, 1);
  const ms = Object.values(store.matters);
  const acme = ms.find((m) => m.counterparty === "Acme Insurance");
  assert.deepEqual(acme.case_numbers, ["AB12345"]);
  assert.equal(acme.items[0].basis, "their_words");
  const bank = ms.find((m) => m.counterparty === "Example Bank");
  const review = bank.items.find((i) => i.what === "application review");
  assert.equal(review.basis, "default");
  assert.equal(review.expected_by, "2026-12-02"); // 5 business days from Nov 25
  assert.equal(bank.items.find((i) => i.owner === "owner").expected_by, null);
  const od = W.overdue(store, NOW);
  assert.equal(od.length, 1);
  assert.equal(od[0].what, "application review");
  assert.equal(od[0].days_late, 3);
});

test("a later thread joins by case number only, and closes an item only with a verbatim delivery quote", () => {
  const t1 = thread("t1", "claims@acme-ins.test", "Claim AB-12345", "We will reply to your claim AB-12345 within 10 days.");
  const store = { matters: {} };
  W.applyUpdates(store, { updates: [{ thread_id: "t1", counterparty: "Acme", kind: "institution", case_numbers: ["AB-12345"], new_items: [{ owner: "them", what: "claim answer", quote: "We will reply to your claim AB-12345" }] }] }, new Map([["t1", t1]]), { nowMs: NOW });
  const itemId = Object.values(store.matters)[0].items[0].id;
  const t2 = thread("t2", "other@acme-ins.test", "Re: ab 12345", "Your claim ab-12345 was passed on for further checking.");
  const open = W.openItemsFor(store, [t2]);
  assert.equal(open.length, 1);
  W.applyUpdates(store, { updates: [{ thread_id: "t2", counterparty: "Acme Insurance Ltd", kind: "institution", case_numbers: ["ab-12345"], closed: [{ item_id: itemId, quote: "We approved" }], holding_quote: "was passed on for further checking" }] }, new Map([["t2", t2]]), { nowMs: NOW });
  assert.equal(Object.keys(store.matters).length, 1);
  const it = Object.values(store.matters)[0].items[0];
  assert.equal(it.status, "open");
  assert.equal(it.holding_replies, 1);
  const t3 = thread("t3", "x@other.test", "Re: AB12345", "Your claim AB12345 is approved and paid.");
  W.applyUpdates(store, { updates: [{ thread_id: "t3", counterparty: "Acme", kind: "institution", case_numbers: ["AB12345"], closed: [{ item_id: itemId, quote: "is approved and paid" }] }] }, new Map([["t3", t3]]), { nowMs: NOW });
  assert.equal(Object.keys(store.matters).length, 1);
  assert.equal(Object.values(store.matters)[0].items[0].status, "closed");
});

test("same domain without a case number is recorded as maybe_same, never merged", () => {
  const store = { matters: {} };
  const a = thread("a", "x@bank.test", "one", "Your request is received and we will respond soon.");
  const b = thread("b", "y@bank.test", "two", "We will send the new card soon.");
  const map = new Map([[a.id, a], [b.id, b]]);
  W.applyUpdates(store, { updates: [{ thread_id: "a", counterparty: "Bank", kind: "institution", new_items: [{ owner: "them", what: "response", quote: "we will respond soon" }] }] }, map, { nowMs: NOW });
  W.applyUpdates(store, { updates: [{ thread_id: "b", counterparty: "Bank", kind: "institution", new_items: [{ owner: "them", what: "new card", quote: "We will send the new card soon." }] }] }, map, { nowMs: NOW });
  const ms = Object.values(store.matters);
  assert.equal(ms.length, 2);
  assert.equal(ms[1].maybe_same.length, 1);
});

test("run end to end with fixtures writes matters and moves the watermark; off switch", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-"));
  const data = path.join(dir, "data");
  fs.mkdirSync(data);
  const th = path.join(dir, "threads.json");
  fs.writeFileSync(th, JSON.stringify([thread("t1", "help@examplebank.test", "Application 778899", "We will review application 778899 by 2026-12-10.")]));
  const fx = path.join(dir, "model.json");
  fs.writeFileSync(fx, JSON.stringify([{ updates: [{ thread_id: "t1", counterparty: "Example Bank", kind: "institution", case_numbers: ["778899"], new_items: [{ owner: "them", what: "review", expected_by: "2026-12-10", basis: "their_words", quote: "We will review application 778899 by 2026-12-10." }] }] }]));
  const env = { ...process.env, WAITING_AUDIT_DATA_DIR: data, WAITING_AUDIT_THREADS_FIXTURE: th, WAITING_AUDIT_MODEL_FIXTURE: fx, WAITING_AUDIT_NO_BRAKE: "1", WAITING_AUDIT_NOW_MS: String(NOW) };
  let r = spawnSync(process.execPath, [BIN, "run"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout);
  assert.equal(res.items_new, 1, r.stdout);
  assert.ok(W.readJson(path.join(data, "waiting-audit", "state.json"), {}).through);
  r = spawnSync(process.execPath, [BIN, "list"], { env, encoding: "utf8" });
  assert.match(r.stdout, /Example Bank \[institution\] 778899/);
  fs.writeFileSync(path.join(data, ".waiting-audit-off"), "");
  r = spawnSync(process.execPath, [BIN, "run"], { env, encoding: "utf8" });
  assert.match(r.stdout, /off/);
});
