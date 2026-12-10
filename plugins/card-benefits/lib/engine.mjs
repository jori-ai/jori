// engine.mjs — one run of the card-benefits engine: read the catalog, our
// cards, the bank rows and the owner's decisions from Supabase; rebuild every
// derived usage row and every period status in code (match.mjs, periods.mjs);
// write them back. Idempotent: the same inputs always write the same rows.
//
// Also: the issuer-balance snapshot (AwardWallet sub-accounts that report what
// is left of a credit) and the read model the page and the CLI use (view()).

import { createRequire } from "node:module";
import { periodsFor, addDays, ymd } from "./periods.mjs";
import { matchAccount, periodStatus, score } from "./match.mjs";

const require = createRequire(import.meta.url);
let _supa = null;
const supa = () => (_supa ||= require("../../../lib/supabase-rest.js"));

const q = encodeURIComponent;
const inList = (xs) => `in.(${xs.map((x) => `"${String(x).replace(/"/g, "")}"`).join(",")})`;
const FEE = /(annual|renewal)?\s*(membership|member)\s+fee|annual fee/i; // lang-regex-ok: card-statement fee descriptors
const AU_FEE = /auth(orized)?\s*user|\bAU\b/i; // lang-regex-ok: card-statement fee descriptors

export async function loadAll({ request = (p) => supa().request(p), requestAll = (p) => supa().requestAll(p) } = {}) {
  const [products, fees, benefits, versions, rules, accounts, accProducts, links, holders, accBenefits, decisions, manual] = await Promise.all([
    requestAll("/rest/v1/cb_products?select=*&order=id"),
    requestAll("/rest/v1/cb_product_fees?select=*&order=product_id,effective_from"),
    requestAll("/rest/v1/cb_benefits?select=*&order=id"),
    requestAll("/rest/v1/cb_benefit_versions?select=*&order=benefit_id,effective_from"),
    requestAll("/rest/v1/cb_rules?select=*&order=id"),
    requestAll("/rest/v1/cb_accounts?select=*&order=id"),
    requestAll("/rest/v1/cb_account_products?select=*&order=account_id,effective_from"),
    requestAll("/rest/v1/cb_account_links?select=*&order=account_id"),
    requestAll("/rest/v1/cb_cardholders?select=*&order=account_id"),
    requestAll("/rest/v1/cb_account_benefits?select=*&order=account_id"),
    requestAll("/rest/v1/cb_decisions?select=*&order=fingerprint"),
    requestAll("/rest/v1/cb_usage?select=*&derived=eq.false&order=id"),
  ]);
  const plaidIds = [...new Set(links.map((l) => l.plaid_account_id))];
  const plaidAccounts = plaidIds.length ? await request(`/rest/v1/plaid_accounts?select=account_id,mask,name,official_name&account_id=${inList(plaidIds)}`) : [];
  return { products, fees, benefits, versions, rules, accounts, accProducts, links, holders, accBenefits, decisions, manual, plaidAccounts: plaidAccounts || [] };
}

async function loadTxns(plaidIds, from, requestAll) {
  if (!plaidIds.length) return [];
  return requestAll(
    `/rest/v1/plaid_transactions?select=transaction_id,account_id,amount,date,authorized_date,name,merchant_name,pending,updated_at` +
      `&account_id=${inList(plaidIds)}&date=gte.${from}&order=date,transaction_id`,
  );
}

function groupBy(rows, key) {
  const m = {};
  for (const r of rows) (m[r[key]] ||= []).push(r);
  return m;
}

/** The anchor (MM-DD) of an account's cardmember year: owner override, else the latest annual fee, else the open date. */
export function anchorFor({ account, txns, override }) {
  if (override) return String(override).slice(5, 10);
  const fees = txns.filter((t) => !t.pending && Number(t.amount) > 40 && FEE.test(t.name || "") && !AU_FEE.test(t.name || "")).sort((a, b) => (a.date < b.date ? 1 : -1));
  if (fees[0]) return fees[0].date.slice(5, 10);
  return account.opened_on ? account.opened_on.slice(5, 10) : null;
}

/** Annual fees actually charged, newest first. */
export function feesCharged(txns) {
  return txns
    .filter((t) => !t.pending && Number(t.amount) > 0 && FEE.test(t.name || ""))
    .map((t) => ({ date: t.date, amount: Number(t.amount), name: t.name, authorized_user: AU_FEE.test(t.name || "") }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

/**
 * Compute everything from loaded data. Pure apart from its inputs.
 * @returns {{ usage, status, unmatched, flags, fees, anchors }}
 */
export function compute(data, txns, { today, from }) {
  const versions = groupBy(data.versions, "benefit_id");
  const catalog = { benefits: data.benefits, versions, rules: data.rules };
  const decisions = {
    byId: new Map(data.decisions.filter((d) => d.transaction_id).map((d) => [d.transaction_id, d])),
    byFingerprint: new Map(data.decisions.map((d) => [d.fingerprint, d])),
  };
  const maskOf = Object.fromEntries(data.plaidAccounts.map((p) => [p.account_id, p.mask]));
  const txByPlaid = groupBy(txns, "account_id");
  const usage = [];
  const status = [];
  const unmatched = [];
  const flags = [];
  const fees = {};
  const anchors = {};
  for (const acc of data.accounts) {
    const links = data.links.filter((l) => l.account_id === acc.id);
    const accTx = links.flatMap((l) => (txByPlaid[l.plaid_account_id] || []).filter((t) => t.date >= l.effective_from && (!l.effective_to || t.date <= l.effective_to)));
    const products = data.accProducts.filter((p) => p.account_id === acc.id).map((p) => ({ product_id: p.product_id, from: p.effective_from, to: p.effective_to || acc.closed_on || null }));
    const account = { id: acc.id, products, masks: Object.fromEntries(links.map((l) => [l.plaid_account_id, maskOf[l.plaid_account_id]])) };
    const r = matchAccount({ account, txns: accTx, catalog, decisions, today });
    unmatched.push(...r.unmatched);
    flags.push(...r.flags);
    fees[acc.id] = feesCharged(accTx);
    const settingsOf = Object.fromEntries(data.accBenefits.filter((s) => s.account_id === acc.id).map((s) => [s.benefit_id, s]));
    const accUsage = [...r.usage, ...data.manual.filter((m) => m.account_id === acc.id)];
    usage.push(...r.usage);
    for (const p of products) {
      for (const b of data.benefits.filter((x) => x.product_id === p.product_id)) {
        const vs = versions[b.id] || [];
        if (!vs.length) continue;
        const settings = settingsOf[b.id] || {};
        const needsAnchor = vs.some((v) => v.period_type === "cardmember_year");
        const anchor = needsAnchor ? anchorFor({ account: acc, txns: accTx, override: settings.cardmember_anchor }) : vs[0].period_type === "every_n_years" ? acc.opened_on || null : null;
        if (needsAnchor) { anchors[`${acc.id}:${b.id}`] = anchor; if (!anchor) continue; }
        const periods = periodsFor({ versions: vs, held: [{ from: p.from, to: p.to }], from, to: addDays(today, 400), anchor })
          .filter((x) => x.start <= addDays(today, 366));
        const mine = accUsage.filter((u) => u.benefit_id === b.id);
        // A certificate's issuer row shows only the ones in hand, never one that
        // lapsed, so it can't prove a loss either.
        const tracked = data.rules.some((r) => r.benefit_id === b.id) || (!!b.aw_label && b.kind !== "certificate");
        for (const s of periodStatus({ periods, usage: mine, settings, today, tracked })) {
          status.push({ account_id: acc.id, benefit_id: b.id, ...s });
        }
      }
    }
  }
  // Each usage row gets its period (the status row whose window holds it).
  for (const u of usage) {
    const s = status.find((x) => x.account_id === u.account_id && x.benefit_id === u.benefit_id && x.period_start <= u.event_date && u.event_date <= x.period_end);
    u.period_start = s ? s.period_start : u.event_date;
    u.period_end = s ? s.period_end : u.event_date;
  }
  return { usage, status, unmatched, flags, fees, anchors };
}

/** AwardWallet sub-accounts that say what is left of a credit, matched to our benefits. */
export function issuerBalances({ data, loyalty, today }) {
  const out = [];
  const holdersByAcc = groupBy(data.holders, "account_id");
  const linksByAcc = groupBy(data.links, "account_id");
  const maskOf = Object.fromEntries(data.plaidAccounts.map((p) => [p.account_id, p.mask]));
  for (const acc of data.accounts) {
    const masks = new Set([...(holdersByAcc[acc.id] || []).map((h) => h.mask), ...(linksByAcc[acc.id] || []).map((l) => maskOf[l.plaid_account_id]).filter(Boolean)]);
    const pid = data.accProducts.find((p) => p.account_id === acc.id && p.effective_from <= today && (!p.effective_to || today <= p.effective_to))?.product_id;
    for (const b of data.benefits.filter((x) => x.product_id === pid && x.aw_label)) {
      for (const row of loyalty) {
        for (const s of row.sub_accounts || []) {
          const name = String(s.display_name || s.displayName || "");
          if (!name.includes(b.aw_label)) continue;
          const m = name.match(/(\d{4})\D*$/); // lang-regex-ok: trailing card mask in AwardWallet's own label
          // A credit's label ends in the card's mask. A certificate sits in the
          // hotel program's account and names the card instead (e.g. "Amex
          // Brilliant Benefit"), so for those the label match is enough.
          if (b.kind === "certificate" ? m && !masks.has(m[1]) : !m || !masks.has(m[1])) continue;
          const exp = s.expiration_date || s.expirationDate || null;
          const expires_on = exp ? String(exp).slice(0, 10) : null;
          if (b.kind === "certificate" && expires_on && expires_on < today) continue;
          out.push({ account_id: acc.id, benefit_id: b.id, as_of_date: today, remaining: typeof s.balance_raw === "number" ? s.balance_raw : b.kind === "certificate" ? 1 : null, expires_on, label: name, read_at: row.last_retrieve_date || null });
        }
      }
    }
  }
  // The table keeps one row per account × benefit × day: several certificates
  // in hand become one row with their count and the soonest expiry.
  const merged = {};
  for (const r of out) {
    const k = `${r.account_id}:${r.benefit_id}`;
    if (!merged[k]) { merged[k] = { ...r }; continue; }
    const m = merged[k];
    if (r.remaining != null) m.remaining = (m.remaining || 0) + r.remaining;
    if (r.expires_on && (!m.expires_on || r.expires_on < m.expires_on)) m.expires_on = r.expires_on;
  }
  return Object.values(merged);
}

/**
 * Certificates (free nights, companion fares) live until the date printed on
 * them, usually a year after they were issued, not until the card year ends.
 * When the issuer reports certificates in hand, the current period shows them:
 * open, with the soonest expiry as its deadline. Pure; returns new rows.
 */
export function applyCertificates(status, balances, benefits, today) {
  const kind = Object.fromEntries(benefits.map((b) => [b.id, b.kind]));
  const bal = Object.fromEntries((balances || []).filter((b) => kind[b.benefit_id] === "certificate" && b.remaining > 0 && b.expires_on && b.expires_on >= today).map((b) => [`${b.account_id}:${b.benefit_id}`, b]));
  const current = {};
  for (const s of status) {
    const k = `${s.account_id}:${s.benefit_id}`;
    if (!bal[k] || s.period_start > today || s.state === "opted_out") continue;
    if (!current[k] || s.period_start > current[k].period_start) current[k] = s;
  }
  return status.map((s) => {
    const k = `${s.account_id}:${s.benefit_id}`;
    if (current[k] !== s) return s;
    const b = bal[k];
    return { ...s, state: "open", remaining: Number(b.remaining), last_safe_day: addDays(b.expires_on, -3), counts: s.counts || s.state === "no_record" };
  });
}

/** One engine run against Supabase. */
export async function sync({ today = ymd(new Date()), historyMonths = 24, dryRun = false, ifChanged = false, log = () => {} } = {}) {
  const { request, requestAll } = supa();
  if (ifChanged) {
    const last = await request("/rest/v1/cb_runs?select=watermark&finished_at=not.is.null&order=id.desc&limit=1");
    const top = await request("/rest/v1/plaid_transactions?select=updated_at&order=updated_at.desc&limit=1");
    if (last?.[0]?.watermark && top?.[0]?.updated_at && top[0].updated_at <= last[0].watermark && last[0].watermark.slice(0, 10) === today) {
      return { skipped: true, reason: "no new bank rows since the last run today" };
    }
  }
  const data = await loadAll({ request, requestAll });
  const from = ymd(new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - historyMonths, 1)));
  const txns = await loadTxns([...new Set(data.links.map((l) => l.plaid_account_id))], from, requestAll);
  const watermark = txns.reduce((m, t) => (t.updated_at && t.updated_at > m ? t.updated_at : m), "");
  const out = compute(data, txns, { today, from });
  let loyalty = [];
  try { loyalty = await requestAll("/rest/v1/loyalty_accounts?select=account_id,sub_accounts,last_retrieve_date&order=account_id"); } catch { loyalty = []; }
  const balances = issuerBalances({ data, loyalty, today });
  out.status = applyCertificates(out.status, balances, data.benefits, today);
  const summary = { today, from, accounts: data.accounts.length, txns: txns.length, usage: out.usage.length, periods: out.status.length, unmatched: out.unmatched.length, flags: out.flags.length, balances: balances.length };
  if (dryRun) return { dryRun: true, summary, ...out, balances };
  const run = await request("/rest/v1/cb_runs", { method: "POST", body: { summary }, prefer: "return=representation" });
  await request("/rest/v1/cb_usage?derived=eq.true", { method: "DELETE" });
  for (let i = 0; i < out.usage.length; i += 500) {
    const chunk = out.usage.slice(i, i + 500).map((u) => ({ account_id: u.account_id, benefit_id: u.benefit_id, period_start: u.period_start, period_end: u.period_end, amount: u.amount, state: u.state, purchase_ref: u.purchase_ref, credit_ref: u.credit_ref, event_date: u.event_date, derived: true, note: u.note }));
    await request("/rest/v1/cb_usage", { method: "POST", body: chunk });
  }
  await request(`/rest/v1/cb_period_status?period_start=gte.1900-01-01`, { method: "DELETE" });
  for (let i = 0; i < out.status.length; i += 500) {
    const chunk = out.status.slice(i, i + 500).map(({ unit, ...s }) => s);
    await request("/rest/v1/cb_period_status", { method: "POST", body: chunk });
  }
  if (balances.length) await request("/rest/v1/cb_issuer_balances?on_conflict=account_id,benefit_id,as_of_date", { method: "POST", body: balances, prefer: "resolution=merge-duplicates" });
  await request(`/rest/v1/cb_runs?id=eq.${run[0].id}`, { method: "PATCH", body: { finished_at: new Date().toISOString(), watermark: watermark || null, summary: { ...summary, unmatched_rows: out.unmatched.slice(0, 200), flag_rows: out.flags.slice(0, 200), fees: out.fees, anchors: out.anchors } } });
  log(`card-benefits sync: ${JSON.stringify(summary)}`);
  return { summary };
}

/**
 * The read model: everything the page and `status` show, from the stored
 * results of the last run (no recomputation on a page view).
 */
export async function view({ today = ymd(new Date()) } = {}) {
  const { request, requestAll } = supa();
  const [data, status, usage, run, balances, proposals] = await Promise.all([
    loadAll({ request, requestAll }),
    requestAll("/rest/v1/cb_period_status?select=*&order=account_id,benefit_id,period_start"),
    requestAll("/rest/v1/cb_usage?select=*&order=event_date,id"),
    request("/rest/v1/cb_runs?select=*&finished_at=not.is.null&order=id.desc&limit=1"),
    requestAll(`/rest/v1/cb_issuer_balances?select=*&as_of_date=gte.${addDays(today, -14)}&order=account_id,benefit_id,as_of_date`),
    requestAll("/rest/v1/cb_proposals?select=*&status=eq.pending&order=id"),
  ]);
  return buildView({ data, status, usage, run: run?.[0] || null, balances, proposals, today });
}

/** Shape the stored rows for display. Pure. */
export function buildView({ data, status, usage, run, balances, proposals, today }) {
  const benefitById = Object.fromEntries(data.benefits.map((b) => [b.id, b]));
  const productById = Object.fromEntries(data.products.map((p) => [p.id, p]));
  const settings = Object.fromEntries(data.accBenefits.map((s) => [`${s.account_id}:${s.benefit_id}`, s]));
  const latestBal = {};
  for (const b of balances || []) latestBal[`${b.account_id}:${b.benefit_id}`] = b;
  const fees = run?.summary?.fees || {};
  const year = today.slice(0, 4);
  const cards = data.accounts.map((acc) => {
    const prod = data.accProducts.filter((p) => p.account_id === acc.id).sort((a, b) => (a.effective_from < b.effective_from ? 1 : -1))[0];
    const rows = status.filter((s) => s.account_id === acc.id).map((s) => ({ ...s, benefit: benefitById[s.benefit_id], settings: settings[`${acc.id}:${s.benefit_id}`] || {}, issuer: latestBal[`${acc.id}:${s.benefit_id}`] || null }));
    const thisYear = rows.filter((r) => r.period_end >= `${year}-01-01` && r.period_start <= `${year}-12-31` && r.period_start <= today);
    const holders = data.holders.filter((h) => h.account_id === acc.id);
    return {
      ...acc,
      product: prod ? productById[prod.product_id] : null,
      holders,
      fees: (fees[acc.id] || []).slice(0, 4),
      rows,
      score: score(thisYear.map((r) => ({ ...r, unit: r.benefit?.kind === "certificate" ? "count" : "usd" }))),
    };
  });
  const open = cards.flatMap((c) => c.rows.filter((r) => r.state === "open" || (r.state === "not_enrolled" && r.period_end >= today)).map((r) => ({ ...r, card: c })))
    .sort((a, b) => (a.last_safe_day < b.last_safe_day ? -1 : 1));
  const all = cards.flatMap((c) => c.rows.filter((r) => r.period_end >= `${year}-01-01` && r.period_start <= today).map((r) => ({ ...r, unit: r.benefit?.kind === "certificate" ? "count" : "usd" })));
  const lost = all.filter((r) => r.counts && (r.state === "missed" || r.state === "partial")).reduce((s, r) => s + Number(r.remaining), 0);
  return {
    today,
    run,
    cards,
    open,
    totals: { ...score(all), lost: Math.round(lost * 100) / 100, awaiting: all.reduce((s, r) => s + Number(r.awaiting || 0), 0), open: open.filter((r) => r.counts).reduce((s, r) => s + Number(r.remaining), 0) },
    unmatched: run?.summary?.unmatched_rows || [],
    flags: run?.summary?.flag_rows || [],
    proposals: proposals || [],
    usage,
    benefitById,
    data,
  };
}

/** The legacy shape hotel-compare and hum read: [{id, left, ends}] for open periods. */
export function legacyCredits(v) {
  return v.cards.flatMap((c) => c.rows.filter((r) => r.state !== "upcoming" && r.period_start <= v.today && r.period_end >= v.today && r.settings.alias)
    .map((r) => ({ id: r.settings.alias, left: Number(r.remaining), ends: r.period_end, last_safe_day: r.last_safe_day })));
}
