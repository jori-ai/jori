// match.mjs — turns bank rows into benefit usage. Pure and deterministic: the
// same transactions, catalog and decisions always give the same usage, so the
// engine rebuilds it on every run instead of patching it (design §5).
//
//   matchAccount({ account, txns, catalog, decisions, today })
//     → { usage[], unmatched[], flags[] }
//
// Plaid's sign: amount > 0 is money out (a purchase), < 0 money in (a credit,
// a refund, a payment). Pending rows are ignored until they post.
//
// What each bank row can be, checked in this order:
//   1. a row the owner already decided on (cb_decisions, by fingerprint or id)
//   2. money in matching a `credit` rule      → a credit (usage, posted)
//   3. money out matching a `use` rule        → the use itself (a promo applied at checkout)
//   4. money out matching a `purchase` rule   → a qualifying purchase (awaits its credit)
//   5. money out matching a `credit` rule that takes back an earlier credit of
//      the same amount (within 90 days), with no same-amount credit following
//      within a week → a reversal (negative usage)
//   6. money in that is a card payment        → ignored
//   7. money in that refunds an earlier purchase at the same merchant for the
//      same amount → ignored (and, if that purchase earned a credit, a
//      possible clawback is flagged)
//   8. any other money in                      → unmatched (Review)

import { periodsFor, periodOf, addDays } from "./periods.mjs";

const PAYMENT = /\b(payment|autopay|thank you|pymt|online transfer)\b/i; // lang-regex-ok: card-statement payment descriptors
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); // lang-regex-ok: descriptor folding
const text = (t) => `${t.name || ""} ${t.merchant_name || ""}`;
const money = (n) => Math.round(Number(n) * 100) / 100;

/** The key a decision survives a relink or a pending→posted id change by. */
export function fingerprint(t, mask) {
  return `${mask || "?"}|${t.date}|${money(t.amount).toFixed(2)}|${norm(t.name)}`;
}

const compiled = new Map();
function re(pattern) {
  if (!compiled.has(pattern)) compiled.set(pattern, new RegExp(pattern, "i"));
  return compiled.get(pattern);
}

const inForce = (row, day) => (row.effective_from || "0000-01-01") <= day && (!row.effective_to || day <= row.effective_to);

function ruleHits(rules, t, side) {
  const amt = Math.abs(Number(t.amount));
  return rules.filter(
    (r) =>
      r.side === side &&
      inForce(r, t.date) &&
      re(r.pattern).test(text(t)) &&
      (r.amount_min == null || amt >= Number(r.amount_min) - 0.005) &&
      (r.amount_max == null || amt <= Number(r.amount_max) + 0.005),
  );
}

/**
 * @param {object} a
 * @param {object} a.account   { id, products: [{product_id, from, to}], anchors: {benefit_id: 'MM-DD'}, masks: {plaid_account_id: mask} }
 * @param {object[]} a.txns    plaid_transactions rows of the account's linked Plaid accounts
 * @param {object} a.catalog   { benefits: [{id, product_id, ...}], versions: {benefit_id: [...]}, rules: [...] }
 * @param {object} a.decisions { byFingerprint: Map, byId: Map }
 * @param {string} a.today     YYYY-MM-DD
 */
export function matchAccount({ account, txns, catalog, decisions, today }) {
  const usage = [];
  const unmatched = [];
  const flags = [];
  const productAt = (day) => account.products.find((p) => p.from <= day && (!p.to || day <= p.to))?.product_id || null;
  const benefitsOf = (pid) => catalog.benefits.filter((b) => b.product_id === pid);
  const rulesOf = (pid) => {
    const ids = new Set(benefitsOf(pid).map((b) => b.id));
    return catalog.rules.filter((r) => ids.has(r.benefit_id));
  };
  const versionsOf = (bid) => catalog.versions[bid] || [];

  const posted = txns.filter((t) => !t.pending).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : String(x.transaction_id).localeCompare(String(y.transaction_id))));
  const purchases = []; // qualifying purchases: { t, benefit_id, rule, paired }
  const credits = []; // { t, benefit_id, rule }
  const spend = []; // every purchase, for refund pairing

  for (const t of posted) {
    const mask = account.masks?.[t.account_id] || null;
    const fp = fingerprint(t, mask);
    const d = decisions.byId.get(t.transaction_id) || decisions.byFingerprint.get(fp);
    const pid = productAt(t.date);
    const amt = Number(t.amount);
    if (d) {
      if (d.decision === "assign" && d.benefit_id && amt < 0) credits.push({ t, benefit_id: d.benefit_id, rule: null, decided: true });
      continue;
    }
    if (!pid) continue; // before or after we held a tracked product
    const rules = rulesOf(pid);
    if (amt < 0) {
      const hit = ruleHits(rules, t, "credit");
      if (hit.length) { credits.push({ t, benefit_id: hit[0].benefit_id, rule: hit[0] }); continue; }
      if (PAYMENT.test(t.name || "")) continue;
      const refunded = spend.find((p) => !p.refunded && norm(p.t.merchant_name || p.t.name) === norm(t.merchant_name || t.name) && money(p.t.amount) === money(-amt));
      if (refunded) {
        refunded.refunded = true;
        const q = purchases.find((p) => p.t === refunded.t);
        if (q) {
          q.refunded = t;
          flags.push({ kind: "possible_clawback", account_id: account.id, benefit_id: q.benefit_id, purchase_ref: q.t.transaction_id, refund_ref: t.transaction_id, date: t.date, amount: money(-amt) });
        }
        continue;
      }
      unmatched.push({ account_id: account.id, transaction_id: t.transaction_id, fingerprint: fp, date: t.date, amount: money(-amt), name: t.name, merchant_name: t.merchant_name, mask });
      continue;
    }
    // money out. A purchase or use rule wins: a membership fee that reads like
    // its own credit ("Walmart" a day before the "Walmart" credit) is the
    // purchase that earns it.
    const entry = { t };
    spend.push(entry);
    const use = ruleHits(rules, t, "use");
    if (use.length) {
      usage.push(mkUsage(account.id, use[0].benefit_id, t.authorized_date || t.date, money(amt), "posted", { purchase_ref: t.transaction_id, note: "the purchase is the use" }));
      continue;
    }
    const q = ruleHits(rules, t, "purchase");
    if (q.length) { purchases.push({ t, benefit_id: q[0].benefit_id, rule: q[0], paired: false }); continue; }
    // A reversal takes back an earlier credit of the same benefit for the same
    // amount (within 90 days), and no fresh credit of that amount follows
    // within a week (which would make it the charge that earns that credit).
    const rev = ruleHits(rules, t, "credit");
    if (rev.length) {
      const taken = credits.find((c) => !c.reversed && rev.some((r) => r.benefit_id === c.benefit_id) && money(-Number(c.t.amount)) === money(amt) && c.t.date <= t.date && addDays(c.t.date, 90) >= t.date);
      const earns = posted.some((n) => n !== t && Number(n.amount) < 0 && money(-Number(n.amount)) === money(amt) && n.date >= t.date && n.date <= addDays(t.date, 7) && ruleHits(rules, n, "credit").length);
      if (taken && !earns) {
        taken.reversed = true;
        usage.push(mkUsage(account.id, taken.benefit_id, t.date, -money(amt), "posted", { credit_ref: t.transaction_id, note: "credit reversed" }));
      }
    }
  }

  // Pair each credit with a qualifying purchase of the same benefit.
  for (const c of credits) {
    const camt = money(-Number(c.t.amount));
    const cands = purchases.filter(
      (p) => !p.paired && !p.refunded && p.benefit_id === c.benefit_id && p.t.date <= c.t.date &&
        addDays(p.t.date, Number(p.rule.lag_days ?? 45)) >= c.t.date && money(p.t.amount) + 0.005 >= camt,
    );
    cands.sort((a, b) => Math.abs(money(a.t.amount) - camt) - Math.abs(money(b.t.amount) - camt) || (a.t.date < b.t.date ? -1 : 1));
    const p = cands[0] || null;
    if (p) p.paired = true;
    if (cands.length > 1 && money(cands[0].t.amount) === money(cands[1].t.amount)) {
      flags.push({ kind: "ambiguous_pairing", account_id: account.id, benefit_id: c.benefit_id, credit_ref: c.t.transaction_id, date: c.t.date, amount: camt });
    }
    const v = versionAt(versionsOf(c.benefit_id), (p || c).t.date);
    const attr = v?.attribution || "credit_date";
    const day =
      p && attr === "purchase_date" ? p.t.authorized_date || p.t.date :
      p && attr === "purchase_posted" ? p.t.date :
      c.t.date;
    usage.push(mkUsage(account.id, c.benefit_id, day, camt, "posted", { purchase_ref: p?.t.transaction_id || null, credit_ref: c.t.transaction_id, note: c.decided ? "assigned by owner" : null }));
  }

  // Qualifying purchases still waiting for their credit.
  for (const p of purchases) {
    if (p.paired || p.refunded) continue;
    const v = versionAt(versionsOf(p.benefit_id), p.t.date);
    const day = v?.attribution === "purchase_posted" ? p.t.date : p.t.authorized_date || p.t.date;
    usage.push(mkUsage(account.id, p.benefit_id, day, money(p.t.amount), "awaiting_credit", { purchase_ref: p.t.transaction_id }));
    const due = addDays(p.t.date, Number(p.rule.lag_days ?? 45));
    if (due < today) flags.push({ kind: "credit_never_posted", account_id: account.id, benefit_id: p.benefit_id, purchase_ref: p.t.transaction_id, date: p.t.date, amount: money(p.t.amount), merchant: p.t.merchant_name || p.t.name });
  }

  return { usage, unmatched, flags };
}

function versionAt(versions, day) {
  return versions.find((v) => inForce(v, day)) || versions[versions.length - 1] || null;
}

function mkUsage(account_id, benefit_id, event_date, amount, state, extra = {}) {
  return { account_id, benefit_id, event_date, amount, state, purchase_ref: null, credit_ref: null, note: null, derived: true, ...extra };
}

/**
 * Period status for one account × benefit (design §6 score rules).
 * @param {object} a
 * @param {object[]} a.periods   periodsFor() output
 * @param {object[]} a.usage     usage rows of this account × benefit (derived and manual)
 * @param {object}   a.settings  cb_account_benefits row or {}
 * @param {string}   a.today
 */
export function periodStatus({ periods, usage, settings = {}, today, tracked = true }) {
  // A credit that posted proves enrollment: the earliest record stands in for
  // an enrollment date nobody wrote down.
  const firstUse = usage.filter((u) => u.state !== "awaiting_credit" && Number(u.amount) > 0).map((u) => u.event_date).sort()[0] || null;
  return periods.map((p) => {
    const inP = usage.filter((u) => u.event_date >= p.start && u.event_date <= p.end);
    const got = money(inP.filter((u) => u.state !== "awaiting_credit").reduce((s, u) => s + Number(u.amount), 0));
    const captured = money(Math.max(0, Math.min(p.entitled, got)));
    const waiting = money(inP.filter((u) => u.state === "awaiting_credit").reduce((s, u) => s + Number(u.amount), 0));
    const awaiting = money(Math.max(0, Math.min(p.entitled - captured, waiting)));
    const remaining = money(Math.max(0, p.entitled - captured));
    const enrolledBy = settings.enrolled_on || firstUse;
    const needsEnroll = p.version.enrollment_required && captured <= 0 && (!enrolledBy || enrolledBy > p.end);
    let state;
    if (settings.opted_out && captured <= 0) state = "opted_out";
    else if (needsEnroll && p.end < today) state = "not_enrolled";
    else if (p.start > today) state = "upcoming";
    else if (remaining <= 0.005) state = "used";
    else if (p.end >= today) state = needsEnroll ? "not_enrolled" : "open";
    else if (captured > 0) state = "partial";
    else state = tracked ? "missed" : "no_record"; // nothing in the bank feed could show it: not a loss we can prove
    const counts = settings.counts_toward_score !== false && !["opted_out", "not_enrolled", "upcoming", "no_record"].includes(state);
    return { period_start: p.start, period_end: p.end, entitled: p.entitled, unit: p.unit, captured, awaiting, remaining, state, last_safe_day: p.last_safe_day, counts };
  });
}

/** Score: captured ÷ entitled over the counting periods that have started. */
export function score(rows) {
  const c = rows.filter((r) => r.counts && r.unit !== "count");
  const entitled = money(c.reduce((s, r) => s + Number(r.entitled), 0));
  const captured = money(c.reduce((s, r) => s + Number(r.captured), 0));
  return { entitled, captured, pct: entitled > 0 ? Math.round((captured / entitled) * 1000) / 10 : null };
}

export { periodsFor, periodOf };
