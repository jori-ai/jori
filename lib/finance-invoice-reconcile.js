"use strict";
// finance-invoice-reconcile — the user's invoices to a client, matched to the
// payments that settled them, by code, and proved to the cent.
//
// Requirement: invoices and the payments for them are reconciled like the
// bank, for the user's own invoices only. The invoices come from a sheet (one
// row per invoice); the payments are the client's ACH credits into one
// checking account. An invoice is billed at the end of a month and due by a
// set day of the next (`dueDay`, default the 6th). Which sheet, account and
// client: agent/local/config/rental-finance.json `invoices`
// (bin/finance-invoices-reconcile).
//
// Rules, in order — the first that applies wins:
//   1. A recorded match (fin_invoice_matches.recorded) — a person's answer.
//   2. Exact payments. For an invoice, every set of 1–3 unused client payments
//      dated from 10 days before the invoice to 75 days after, whose amounts
//      add up to exactly what is owed, is a candidate; the set that COMPLETED
//      earliest is the claim (one month can be paid in two parts before the
//      next month's invoice amount arrives). Two different sets completing the
//      same day are reported as ambiguous, never picked.
//   2b. Combined payments (only with `combinedPayments`, config
//      `invoices.combined_payments: true`): ONE untouched payment in the same
//      window that is LARGER than what is owed — the client paid it together
//      with another payee's invoice. The invoice takes what it is owed; the
//      remainder stays unmatched (rule 4: another payee's share). A payment
//      whose bank line carries the invoice number wins outright; otherwise the
//      earliest candidate does, and two candidates on that same day are
//      ambiguous, never picked. Added 2026-11-04: one $37,000 client ACH paid
//      the user's $12,000 invoice and another payee's invoice together.
//   2c. Rules 2 and 2b make each invoice's CLAIMS, and the claims of all the
//      invoices are chosen TOGETHER, not one invoice at a time (2026-12-13).
//      Settling oldest-first let an old invoice take a late exact payment that
//      a newer invoice had no other way to be paid by: October's invoice took
//      December's $12,000 although the Nov 2 $37,000 combined payment (which
//      the user had told us paid it) was available, and November was called
//      unpaid. The choice is the assignment that, in this order:
//        (i)   settles the most invoices;
//        (ii)  assumes the fewest combined payments (an exact payment is
//              evidence, a larger one shared with another payee is an
//              assumption);
//        (iii) settles the OLDEST invoices where the count is equal (a payment
//              is never split over two invoices by guessing; the older
//              invoice is settled first, as before);
//        (iv)  has the smallest total days from invoice to payment.
//      A search that would take too long (`searchLimit` nodes) keeps the best
//      assignment found so far and says so (`search.capped`).
//   3. An invoice nothing settles is open: due on the 6th of the month after
//      its invoice month, late after the grace days.
//   4. A payment no invoice used is reported as not matched to the user's
//      invoices (another payee's invoices to the same client are not tracked).
//   5. Proof: invoiced (in scope, not voided) = matched payments + open balances.
//
// Pure: no I/O. bin/finance-invoices-reconcile loads and persists.

const { localConfig } = require("./instance.cjs");

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const cents = (n) => Math.round(Number(n) * 100);
const dayNum = (d) => Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`) / 86400000;
const iso = (n) => new Date(n * 86400000).toISOString().slice(0, 10);

/** 6th of the month after the invoice's month. */
function dueDate(invoiceDate, dueDay = 6) {
  const [y, m] = invoiceDate.split("-").map(Number);
  const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-${String(dueDay).padStart(2, "0")}`;
}

/**
 * @param {object} p
 * @param {object[]} p.invoices  [{number, invoice_date, amount, voided, in_scope}]
 * @param {object[]} p.payments  [{transaction_id, date, amount (positive = received), name}]
 * @param {object[]} p.recorded  recorded matches [{invoice_number, plaid_transaction_id, amount, paid_on}]
 * @param {string} p.today
 * @param {number} [p.graceDays]
 * @param {number} [p.searchLimit]  most search steps rule 2c may take
 */
function reconcileInvoices({ invoices, payments, recorded = [], today, graceDays = 3, dueDay = 6, combinedPayments = false, searchLimit = 250000 }) {
  const live = invoices.filter((i) => i.in_scope && !i.voided).sort((a, b) => a.invoice_date.localeCompare(b.invoice_date) || String(a.number).localeCompare(String(b.number)));
  const used = new Map(); // txn id → remaining cents
  for (const p of payments) used.set(p.transaction_id, cents(p.amount));
  const matches = [];
  const ambiguities = [];
  const paid = new Map(live.map((i) => [i.number, 0]));

  for (const r of recorded) {
    if (!paid.has(r.invoice_number) || !used.has(r.plaid_transaction_id)) continue;
    const c = Math.min(cents(r.amount), used.get(r.plaid_transaction_id));
    used.set(r.plaid_transaction_id, used.get(r.plaid_transaction_id) - c);
    paid.set(r.invoice_number, paid.get(r.invoice_number) + c);
    matches.push({ invoice_number: r.invoice_number, plaid_transaction_id: r.plaid_transaction_id, amount: c / 100, paid_on: r.paid_on, basis: "recorded", recorded: true });
  }

  // Rules 2, 2b, 2c — every invoice's claims, chosen together.
  const plan = settle({ live, payments, used, paid, combinedPayments, searchLimit });
  ambiguities.push(...plan.ambiguities);
  for (const claim of plan.claims) {
    for (const t of claim.takes) {
      used.set(t.p.transaction_id, used.get(t.p.transaction_id) - t.cents);
      paid.set(claim.inv.number, paid.get(claim.inv.number) + t.cents);
    }
    matches.push(...claim.rows);
  }

  const rows = invoices.map((i) => {
    const due = dueDate(i.invoice_date, dueDay);
    const p = (paid.get(i.number) || 0) / 100;
    const open = i.in_scope && !i.voided ? round2(Number(i.amount) - p) : 0;
    const status = !i.in_scope ? "out_of_scope" : i.voided ? "void"
      : open <= 0.004 ? "paid"
      : dayNum(today) > dayNum(due) + graceDays ? "late"
      : p > 0 ? "part_paid" : "open";
    const ms = matches.filter((m) => m.invoice_number === i.number);
    return { ...i, due_date: due, paid_amount: round2(p), open_amount: open, status, paid_on: ms.length ? ms.map((m) => m.paid_on).sort().pop() : null, days_to_pay: ms.length ? dayNum(ms.map((m) => m.paid_on).sort().pop()) - dayNum(i.invoice_date) : null };
  });
  const unmatched = payments.filter((p) => used.get(p.transaction_id) > 0)
    .map((p) => ({ transaction_id: p.transaction_id, date: p.date, amount: round2(used.get(p.transaction_id) / 100), name: p.name }));
  const invoiced = round2(live.reduce((s, i) => s + Number(i.amount), 0));
  const paidTotal = round2(matches.reduce((s, m) => s + m.amount, 0));
  const outstanding = round2(rows.reduce((s, r) => s + (r.status === "void" || r.status === "out_of_scope" ? 0 : r.open_amount), 0));
  return {
    rows, matches, ambiguities, unmatched,
    proof: { invoiced, paid: paidTotal, outstanding, ok: cents(invoiced) === cents(paidTotal) + cents(outstanding) },
    search: { nodes: plan.nodes, capped: plan.capped },
  };
}

/**
 * Rules 2, 2b and 2c. For each invoice still owed something, the exact claim
 * (rule 2) and the combined claim (rule 2b) it would make on the payments
 * still untouched at that point; a depth-first search over "exact / combined /
 * leave open" for each invoice, oldest first, keeps the best assignment by the
 * order in the header. `used` and `paid` are read, never changed here.
 * @returns {{claims: object[], ambiguities: object[], nodes: number, capped: boolean}}
 */
function settle({ live, payments, used: used0, paid: paid0, combinedPayments, searchLimit }) {
  const used = new Map(used0), paid = new Map(paid0);
  const owed = live.map((inv) => cents(inv.amount) - paid.get(inv.number));
  const todo = live.map((_, i) => i).filter((i) => owed[i] > 0);
  // How many invoices from position k of `todo` onward could still be settled.
  const left = (k) => todo.length - k;

  searchLimit = Math.max(searchLimit, todo.length + 2); // always room for one full pass
  let nodes = 0, capped = false, best = null;
  const chosen = new Array(todo.length).fill(null);
  const notes = new Array(todo.length).fill(null);

  const score = (matched, cost, days) => [
    -matched, cost,
    ...chosen.map((c) => (c ? 0 : 1)),
    days,
  ];
  const better = (a, b) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
    return false;
  };
  const apply = (claim, sign) => {
    for (const t of claim.takes) {
      used.set(t.p.transaction_id, used.get(t.p.transaction_id) - sign * t.cents);
      paid.set(claim.inv.number, paid.get(claim.inv.number) + sign * t.cents);
    }
  };
  // A claim is settled for good once nothing can beat it: every invoice
  // settled, no combined payment assumed.
  const unbeatable = () => best && best.matched === todo.length && best.cost === 0;

  function dfs(k, matched, cost, days) {
    if (unbeatable() || capped) return;
    if (++nodes > searchLimit) { capped = true; return; }
    if (best) {
      const reach = matched + left(k);
      if (reach < best.matched) return;
      if (reach === best.matched && cost > best.cost) return;
    }
    if (k === todo.length) {
      const s = score(matched, cost, days);
      if (!best || better(s, best.score)) {
        best = { score: s, matched, cost, claims: chosen.filter(Boolean), ambiguities: notes.flatMap((n) => n || []) };
      }
      return;
    }
    const inv = live[todo[k]];
    const need = cents(inv.amount) - paid.get(inv.number);
    const exact = exactClaim(inv, need, payments, used);
    const combined = combinedPayments ? combinedClaim(inv, need, payments, used) : { claim: null, amb: null };
    // Exact first, then combined, then leave the invoice open.
    if (exact.claim) {
      apply(exact.claim, 1); chosen[k] = exact.claim; notes[k] = null;
      dfs(k + 1, matched + 1, cost, days + exact.claim.days);
      apply(exact.claim, -1); chosen[k] = null;
    }
    if (combined.claim) {
      apply(combined.claim, 1); chosen[k] = combined.claim; notes[k] = exact.amb ? [exact.amb] : null;
      dfs(k + 1, matched + 1, cost + 1, days + combined.claim.days);
      apply(combined.claim, -1); chosen[k] = null;
    }
    chosen[k] = null; notes[k] = [exact.amb, combined.amb].filter(Boolean);
    dfs(k + 1, matched, cost, days);
    notes[k] = null;
  }
  dfs(0, 0, 0, 0);

  const out = best || { claims: [], ambiguities: [] };
  // Exact claims first, then combined, as the two rules always listed them.
  const claims = [...out.claims.filter((c) => c.kind === "exact"), ...out.claims.filter((c) => c.kind === "combined")];
  return { claims, ambiguities: out.ambiguities, nodes, capped };
}

/** Rule 2: the exact set that completed earliest, or an ambiguity. */
function exactClaim(inv, need, payments, used) {
  const lo = dayNum(inv.invoice_date) - 10, hi = dayNum(inv.invoice_date) + 75;
  const pool = payments
    .filter((p) => used.get(p.transaction_id) === cents(p.amount) && dayNum(p.date) >= lo && dayNum(p.date) <= hi)
    .sort((a, b) => a.date.localeCompare(b.date));
  // Every set of 1–3 unused payments that adds up to exactly what is owed;
  // the one that COMPLETED earliest is what paid it (a later lump sum that
  // happens to match did not). Two sets completing on the same day → ambiguous.
  const cands = [];
  for (let k = 1; k <= 3; k++) {
    for (const set of combos(pool, k)) {
      if (set.reduce((x, p) => x + cents(p.amount), 0) === need) cands.push({ set, done: set.map((p) => p.date).sort().pop() });
    }
  }
  cands.sort((a, b) => a.done.localeCompare(b.done) || a.set.length - b.set.length);
  if (!cands.length) return { claim: null, amb: null };
  const first = cands.filter((c) => c.done === cands[0].done && c.set.length === cands[0].set.length);
  if (first.length !== 1) {
    return { claim: null, amb: { invoice_number: inv.number, text: `Invoice ${inv.number} (${inv.invoice_date}, ${usd(need / 100)}) is matched exactly by ${first.length} payment sets completing on ${first[0].done}: ${first.map((c) => c.set.map((p) => `${usd(p.amount)} on ${p.date}`).join(" + ")).join("  OR  ")}.` } };
  }
  const set = first[0].set;
  return {
    claim: {
      inv, kind: "exact", done: first[0].done, days: dayNum(first[0].done) - dayNum(inv.invoice_date),
      takes: set.map((p) => ({ p, cents: cents(p.amount) })),
      rows: set.map((p) => ({ invoice_number: inv.number, plaid_transaction_id: p.transaction_id, amount: round2(p.amount), paid_on: p.date, basis: set.length === 1 ? "rule:exact-payment-fifo" : `rule:exact-set-of-${set.length}`, evidence: p.name, recorded: false })),
    },
    amb: null,
  };
}

/** Rule 2b: one untouched larger payment, the named one else the earliest, or an ambiguity. */
function combinedClaim(inv, need, payments, used) {
  const lo = dayNum(inv.invoice_date) - 10, hi = dayNum(inv.invoice_date) + 75;
  const pool = payments
    .filter((p) => used.get(p.transaction_id) === cents(p.amount) && cents(p.amount) > need && dayNum(p.date) >= lo && dayNum(p.date) <= hi)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!pool.length) return { claim: null, amb: null };
  // The bank line's own invoice reference ("PMT INFO:231164") is the
  // client's machine-stamped id, structure like a confirmation code.
  const named = pool.filter((p) => String(p.name || "").includes(String(inv.number)));
  let pick = null, amb = null;
  if (named.length === 1) pick = named[0];
  else if (!named.length) {
    const first = pool.filter((p) => p.date === pool[0].date);
    if (first.length === 1) pick = first[0];
    else amb = { invoice_number: inv.number, text: `Invoice ${inv.number} (${inv.invoice_date}, ${usd(need / 100)}) could have been paid inside any of ${first.length} larger payments on ${first[0].date}: ${first.map((p) => usd(p.amount)).join(", ")}.` };
  } else {
    amb = { invoice_number: inv.number, text: `Invoice ${inv.number} (${inv.invoice_date}, ${usd(need / 100)}) is named by ${named.length} larger payments: ${named.map((p) => `${usd(p.amount)} on ${p.date}`).join(", ")}.` };
  }
  if (!pick) return { claim: null, amb };
  return {
    claim: {
      inv, kind: "combined", done: pick.date, days: dayNum(pick.date) - dayNum(inv.invoice_date),
      takes: [{ p: pick, cents: need }],
      rows: [{
        invoice_number: inv.number, plaid_transaction_id: pick.transaction_id, amount: need / 100, paid_on: pick.date,
        basis: named.length ? "rule:combined-payment-named" : "rule:combined-payment",
        evidence: `${usd(need / 100)} of a ${usd(pick.amount)} payment; the other ${usd((cents(pick.amount) - need) / 100)} is not this payee's. ${pick.name || ""}`.trim(),
        recorded: false,
      }],
    },
    amb: null,
  };
}

function combos(xs, k, start = 0, acc = [], out = []) {
  if (out.length > 5000) return out;
  if (acc.length === k) { out.push([...acc]); return out; }
  for (let i = start; i < xs.length; i++) { acc.push(xs[i]); combos(xs, k, i + 1, acc, out); acc.pop(); }
  return out;
}
const usd = (n) => `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The reviews' view of the latest persisted run: rows and flags. */
function invoiceSection(run, today, fmtD = (d) => d, label = null) {
  if (!run) return { flags: [], section: null };
  const r = run.report;
  // The invoices' name in a flag ("<label> invoice 164 ..."): the caller's, else
  // the one the run recorded, else plain "Client".
  const L = label || r.label || localConfig("rental-finance", { invoices: {} }).invoices?.label || "Client";
  const flags = [];
  if (!r.proof.ok) flags.push({ priority: 94, tag: "invoice-recon-unbalanced", text: `${L} invoices do not reconcile: ${usd(r.proof.invoiced)} invoiced vs ${usd(r.proof.paid)} paid + ${usd(r.proof.outstanding)} open.` });
  const open = r.rows.filter((x) => ["open", "part_paid", "late"].includes(x.status));
  for (const x of open.filter((x) => x.status === "late")) flags.push({ priority: 93, tag: "invoice-late", text: `${L} invoice ${x.number} (${fmtD(x.invoice_date)}, ${usd(x.amount)}) is unpaid: ${usd(x.open_amount)} open, due ${fmtD(x.due_date)}.` });
  for (const a of r.ambiguities || []) flags.push({ priority: 70, tag: "invoice-ambiguous", text: a.text });
  return {
    flags,
    section: {
      run_at: run.run_at, ok: r.proof.ok, invoiced_fmt: usd(r.proof.invoiced), paid_fmt: usd(r.proof.paid), outstanding_fmt: usd(r.proof.outstanding),
      scope: r.scope,
      open: open.map((x) => ({ number: x.number, date_fmt: fmtD(x.invoice_date), amount_fmt: usd(x.amount), open_fmt: usd(x.open_amount), due_fmt: fmtD(x.due_date), status: x.status })),
      recent: r.rows.filter((x) => x.status === "paid").slice(-4).map((x) => ({ number: x.number, date_fmt: fmtD(x.invoice_date), paid_on_fmt: fmtD(x.paid_on), days: x.days_to_pay })),
      unmatched_count: (r.unmatched || []).length,
    },
  };
}

module.exports = { reconcileInvoices, invoiceSection, dueDate };
