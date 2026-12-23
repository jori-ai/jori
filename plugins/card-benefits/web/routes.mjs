// routes.mjs — the card benefits page (served by the kernel's plugin pages,
// lib/plugin-pages.mjs, at /x/card-benefits/ and on its own hostname).
//
//   GET  /                         now: what is open, by last safe day; totals; cards
//   GET  /card/<account>?year=Y    one card: benefits × periods grid
//   GET  /b/<account>/<benefit>    one benefit: terms by version, rules, periods with their records
//   GET  /review                   unmatched credits, credits that never posted, clawbacks, proposals
//   POST /act                      one change (lib/actions.mjs), then back to where it came from
//
// Every figure comes from the engine's stored results (cb_period_status,
// cb_usage); the page computes nothing but layout. Everything from the bank
// or a proposal is escaped.

import { view } from "../lib/engine.mjs";
import * as A from "../lib/actions.mjs";
import { addDays } from "../lib/periods.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const usd = (n) => { const x = Number(n) || 0; return `$${x.toLocaleString("en-US", { minimumFractionDigits: x % 1 ? 2 : 0, maximumFractionDigits: 2 })}`; };
const fmtDay = (s) => (s ? new Date(`${s}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: s.slice(0, 4) === String(new Date().getUTCFullYear()) ? undefined : "numeric", timeZone: "UTC" }) : "");
const amt = (r, n) => (r.unit === "count" || r.benefit?.kind === "certificate" ? `${Number(n)} cert${Number(n) === 1 ? "" : "s"}` : usd(n));
const todayLocal = () => new Date().toLocaleDateString("en-CA");

const STATE = {
  used: ["Used", "s-used"], partial: ["Partly used", "s-partial"], missed: ["Missed", "s-missed"], open: ["Open", "s-open"],
  upcoming: ["Upcoming", "s-upcoming"], not_enrolled: ["Not enrolled", "s-enroll"], opted_out: ["Not chasing", "s-opt"],
  no_record: ["No record", "s-opt"],
};

const CSS = `
:root{--bg:#fbfaf8;--fg:#1d1c1a;--dim:#6b6862;--line:#e6e2dc;--card:#fff;--accent:#2f5d50;
--used:#2f7d4f;--partial:#c08a1e;--missed:#b3402f;--open:#2c63a8;--upcoming:#c9c5be;--enroll:#8a5bb0;--opt:#a8a39b}
@media (prefers-color-scheme:dark){:root{--bg:#161514;--fg:#eceae6;--dim:#a19d96;--line:#33302c;--card:#1e1d1b;--accent:#7fb8a4;--upcoming:#4a4742;--opt:#5d5953}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
header{border-bottom:1px solid var(--line);background:var(--card)}header .w{display:flex;gap:20px;align-items:center;padding:12px 20px}
header b{font-size:16px}header nav{display:flex;gap:16px;font-size:14px}header nav a[aria-current]{color:var(--fg);font-weight:600}
.w{max-width:1100px;margin:0 auto;padding:20px}h1{font-size:22px;margin:4px 0 4px}h2{font-size:16px;margin:28px 0 10px}
.dim{color:var(--dim)}.small{font-size:13px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:16px 0}
.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}.tile .n{font-size:24px;font-weight:600;font-variant-numeric:tabular-nums}.tile .l{color:var(--dim);font-size:13px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;color:var(--dim);font-weight:500;text-transform:uppercase;letter-spacing:.03em}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}tr:last-child td{border-bottom:0}
.pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;color:#fff;white-space:nowrap}
.s-used{background:var(--used)}.s-partial{background:var(--partial)}.s-missed{background:var(--missed)}.s-open{background:var(--open)}.s-upcoming{background:var(--upcoming);color:var(--fg)}.s-enroll{background:var(--enroll)}.s-opt{background:var(--opt)}
.grid td.cell{padding:3px;text-align:center}.grid .c{display:block;border-radius:5px;padding:5px 2px;font-size:12px;color:#fff;font-variant-numeric:tabular-nums;min-width:46px}
.grid .c.s-upcoming{color:var(--dim)}.bar{height:8px;border-radius:4px;background:var(--line);overflow:hidden;min-width:80px}.bar i{display:block;height:100%;background:var(--used)}
form.inline{display:inline}button,input,select{font:inherit;font-size:13px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg)}
button{cursor:pointer}button.primary{background:var(--accent);color:#fff;border-color:var(--accent)}
.legend span{margin-right:10px}.note{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--partial);padding:8px 12px;border-radius:6px;margin:10px 0}
code{font-size:12px;background:var(--line);padding:1px 4px;border-radius:4px}
@media (max-width:640px){.hide-s{display:none}.w{padding:14px}}
`;

function doc({ title, body, base, active }) {
  const nav = [["now", "/", "Now"], ["review", "/review", "Review"]]
    .map(([k, href, label]) => `<a href="${base}${href}"${active === k ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="robots" content="noindex"><title>${esc(title)} · Card benefits</title>
<link rel="icon" href="/favicon.png"><style>${CSS}</style></head><body>
<header><div class="w"><b>Card benefits</b><nav>${nav}</nav></div></header><main class="w">${body}</main></body></html>`;
}

const pill = (state) => { const [label, cls] = STATE[state] || [state, ""]; return `<span class="pill ${cls}">${esc(label)}</span>`; };
const hidden = (token, fields) => `<input type="hidden" name="_token" value="${esc(token)}">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}`;

function nowPage(v, { base, token }) {
  const t = v.totals;
  const open = v.open.filter((r) => r.remaining > 0 && r.counts);
  const horizon = addDays(v.today, 60);
  const soon = open.filter((r) => r.last_safe_day <= horizon);
  const later = open.filter((r) => r.last_safe_day > horizon);
  const rows = soon.map((r) => {
    const days = Math.round((Date.parse(r.last_safe_day) - Date.parse(v.today)) / 86400000);
    return `<tr><td>${fmtDay(r.last_safe_day)}<div class="dim small">${days <= 0 ? "today" : `${days} day${days === 1 ? "" : "s"}`}</div></td>
<td><a href="${base}/b/${esc(r.card.id)}/${encodeURIComponent(r.benefit_id)}">${esc(r.benefit?.title)}</a><div class="dim small">${esc(r.card.nickname)}${r.settings.usage_plan ? ` · ${esc(r.settings.usage_plan)}` : ""}</div></td>
<td class="num">${amt(r, r.remaining)}${r.awaiting > 0 ? `<div class="dim small">${amt(r, r.awaiting)} awaiting credit</div>` : ""}</td>
<td>${pill(r.state)}${r.issuer && r.issuer.remaining != null ? `<div class="dim small">issuer says ${usd(r.issuer.remaining)} left${r.issuer.read_at ? ` (as of ${fmtDay(String(r.issuer.read_at).slice(0, 10))})` : ""}</div>` : ""}</td></tr>`;
  }).join("");
  const cards = v.cards.filter((c) => c.status !== "closed" || c.rows.some((r) => r.period_start.startsWith(v.today.slice(0, 4)))).map((c) => {
    const fee = c.fees.find((f) => !f.authorized_user);
    const pct = c.score.pct;
    return `<tr><td><a href="${base}/card/${esc(c.id)}">${esc(c.nickname)}</a><div class="dim small">${esc(c.product ? `${c.product.issuer} ${c.product.name}` : "")}${c.status !== "active" ? ` · ${esc(c.status)}` : ""}</div></td>
<td class="num hide-s">${fee ? `${usd(fee.amount)}<div class="dim small">${fmtDay(fee.date)}</div>` : "–"}</td>
<td class="num">${usd(c.score.captured)} <span class="dim">of ${usd(c.score.entitled)}</span></td>
<td><div class="bar" title="${pct ?? "–"}%"><i style="width:${Math.min(100, pct || 0)}%"></i></div><div class="dim small">${pct == null ? "–" : `${pct}%`}</div></td></tr>`;
  }).join("");
  const reviewN = v.unmatched.length + v.flags.length + v.proposals.length;
  return `<h1>Card benefits</h1><p class="dim">${esc(v.today.slice(0, 4))} so far. Last update ${v.run ? fmtDay(String(v.run.finished_at).slice(0, 10)) + " " + new Date(v.run.finished_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : "never"}.</p>
<div class="tiles">
<div class="tile"><div class="n">${t.pct == null ? "–" : `${t.pct}%`}</div><div class="l">used this year</div></div>
<div class="tile"><div class="n">${usd(t.captured)}</div><div class="l">captured of ${usd(t.entitled)}</div></div>
<div class="tile"><div class="n">${usd(t.open)}</div><div class="l">open now</div></div>
<div class="tile"><div class="n">${usd(t.lost)}</div><div class="l">lost this year</div></div>
</div>
${reviewN ? `<div class="note"><a href="${base}/review">${reviewN} item${reviewN === 1 ? "" : "s"} to review</a>: credits we couldn't place, credits that never posted, or proposed changes.</div>` : ""}
<h2>Use before it lapses</h2>
${rows ? `<table><tr><th>Last safe day</th><th>Benefit</th><th class="num">Left</th><th>State</th></tr>${rows}</table>` : `<p class="dim">Nothing open.</p>`}
${later.length ? `<details><summary class="small">${later.length} more with longer to run (${usd(later.reduce((x, r) => x + Number(r.remaining), 0))})</summary><table>${later.map((r) => `<tr><td>${fmtDay(r.last_safe_day)}</td><td><a href="${base}/b/${esc(r.card.id)}/${encodeURIComponent(r.benefit_id)}">${esc(r.benefit?.title)}</a><div class="dim small">${esc(r.card.nickname)}</div></td><td class="num">${amt(r, r.remaining)}</td></tr>`).join("")}</table></details>` : ""}
<h2>Cards</h2>
<table><tr><th>Card</th><th class="num hide-s">Last fee</th><th class="num">This year</th><th>Score</th></tr>${cards}</table>
<p class="dim small">A credit is counted once it posts (or you mark it used). A benefit the bank feed can't show (Uber Cash, a certificate) counts only when you mark it used; until then its past periods read "No record" and stay out of the score. The last safe day leaves a few days for a purchase to post before the period ends.</p>`;
}

function cardPage(v, id, year, { base }) {
  const c = v.cards.find((x) => x.id === id);
  if (!c) return null;
  const y = String(year || v.today.slice(0, 4));
  const yrs = [...new Set(c.rows.map((r) => r.period_start.slice(0, 4)))].sort();
  const byBenefit = {};
  for (const r of c.rows) if (r.period_end >= `${y}-01-01` && r.period_start <= `${y}-12-31`) (byBenefit[r.benefit_id] ||= []).push(r);
  const lines = Object.entries(byBenefit).sort((a, b) => String(a[1][0].benefit?.title).localeCompare(String(b[1][0].benefit?.title))).map(([bid, rs]) => {
    const cells = rs.map((r) => `<td class="cell"><a class="c ${STATE[r.state]?.[1] || ""}" href="${base}/b/${esc(c.id)}/${encodeURIComponent(bid)}" title="${esc(`${fmtDay(r.period_start)} – ${fmtDay(r.period_end)}: ${STATE[r.state]?.[0]}, ${amt(r, r.captured)} of ${amt(r, r.entitled)}`)}">${r.state === "upcoming" ? esc(fmtDay(r.period_start).split(" ")[0]) : amt(r, r.captured)}</a></td>`).join("");
    const got = rs.filter((r) => r.counts && r.period_start <= v.today);
    const cap = got.reduce((s, r) => s + Number(r.captured), 0);
    const ent = got.reduce((s, r) => s + Number(r.entitled), 0);
    return `<tr><td><a href="${base}/b/${esc(c.id)}/${encodeURIComponent(bid)}">${esc(rs[0].benefit?.title)}</a><div class="dim small">${amt(rs[0], cap)} of ${amt(rs[0], ent)}</div></td><td><table class="grid" style="border:0;background:none"><tr>${cells}</tr></table></td></tr>`;
  }).join("");
  const fees = c.fees.map((f) => `${usd(f.amount)} ${fmtDay(f.date)}${f.authorized_user ? " (authorized user)" : ""}`).join(" · ");
  return { title: c.nickname, html: `<p class="small"><a href="${base}/">← Now</a></p><h1>${esc(c.nickname)}</h1>
<p class="dim">${esc(c.product ? `${c.product.issuer} ${c.product.name}` : "")}${c.holders.length ? ` · cards ${c.holders.map((h) => `…${esc(h.mask)}${h.holder ? ` (${esc(h.holder)})` : ""}`).join(", ")}` : ""}${c.purpose ? ` · ${esc(c.purpose)}` : ""}</p>
${fees ? `<p class="small">Fees charged: ${fees}</p>` : ""}
<p>${yrs.map((x) => (x === y ? `<b>${x}</b>` : `<a href="${base}/card/${esc(c.id)}?year=${x}">${x}</a>`)).join(" · ")}</p>
<p class="legend small">${Object.keys(STATE).map((k) => pill(k)).join(" ")}</p>
<table>${lines || `<tr><td class="dim">No benefits tracked in ${esc(y)}.</td></tr>`}</table>` };
}

function benefitPage(v, account, bid, { base, token }) {
  const c = v.cards.find((x) => x.id === account);
  const b = v.benefitById[bid];
  if (!c || !b) return null;
  const rows = c.rows.filter((r) => r.benefit_id === bid).sort((x, y) => (x.period_start < y.period_start ? 1 : -1));
  const settings = rows[0]?.settings || v.data.accBenefits.find((s) => s.account_id === account && s.benefit_id === bid) || {};
  const versions = v.data.versions.filter((x) => x.benefit_id === bid).sort((x, y) => (x.effective_from < y.effective_from ? 1 : -1));
  const rules = v.data.rules.filter((r) => r.benefit_id === bid);
  const use = v.usage.filter((u) => u.account_id === account && u.benefit_id === bid);
  const periods = rows.filter((r) => r.period_start <= addDays(v.today, 31)).map((r) => {
    const recs = use.filter((u) => u.event_date >= r.period_start && u.event_date <= r.period_end).map((u) => `<div class="small">${fmtDay(u.event_date)} ${amt(r, u.amount)} · ${u.state === "awaiting_credit" ? "purchase, credit not posted yet" : u.state === "manual" ? `marked used${u.note ? `: ${esc(u.note)}` : ""}` : `credit${u.purchase_ref ? " (paired with its purchase)" : ""}`}${u.note && u.state !== "manual" ? ` · ${esc(u.note)}` : ""}${u.state === "manual" ? ` <form class="inline" method="post" action="${base}/act">${hidden(token, { action: "unmark", id: u.id, back: `/b/${account}/${bid}` })}<button>Undo</button></form>` : ""}</div>`).join("");
    return `<tr><td>${fmtDay(r.period_start)} – ${fmtDay(r.period_end)}</td><td>${pill(r.state)}</td><td class="num">${amt(r, r.captured)} <span class="dim">of ${amt(r, r.entitled)}</span></td><td>${recs || '<span class="dim small">no records</span>'}</td></tr>`;
  }).join("");
  const vrows = versions.map((x) => `<tr><td>${fmtDay(x.effective_from)} – ${x.effective_to ? fmtDay(x.effective_to) : "now"}</td><td class="num">${x.unit === "count" ? x.amount : usd(x.amount)}</td><td>${esc(x.period_type.replace(/_/g, " "))}${x.period_n ? ` (${x.period_n})` : ""}${x.schedule ? ` · ${esc(JSON.stringify(x.schedule))}` : ""}</td><td class="small">${esc(x.terms || "")}${x.enrollment_required ? " · enrollment needed" : ""}${x.source_url ? ` · <a href="${esc(x.source_url)}" rel="noreferrer">source</a>` : ""}${x.verified_at ? ` · checked ${fmtDay(x.verified_at)}` : ""}</td></tr>`).join("");
  const rrows = rules.map((r) => `<div class="small"><code>${esc(r.side)}</code> <code>${esc(r.pattern)}</code>${r.amount_min != null || r.amount_max != null ? ` ${usd(r.amount_min ?? 0)}–${usd(r.amount_max ?? 0)}` : ""} <span class="dim">${esc(r.origin)}</span></div>`).join("") || '<p class="dim small">No bank rule: this benefit is tracked from the issuer balance or what you mark used.</p>';
  const back = `/b/${account}/${bid}`;
  const f = (field, input) => `<form class="inline" method="post" action="${base}/act">${hidden(token, { action: "set", account, benefit: bid, field, back })}${input}</form>`;
  return { title: b.title, html: `<p class="small"><a href="${base}/card/${esc(account)}">← ${esc(c.nickname)}</a></p><h1>${esc(b.title)}</h1>
<p class="dim">${esc(c.nickname)}</p>
<h2>Mark used</h2>
<form method="post" action="${base}/act">${hidden(token, { action: "used", account, benefit: bid, back })}
<input name="date" type="date" value="${esc(v.today)}"> <input name="amount" type="number" step="0.01" min="0" placeholder="${b.kind === "certificate" ? "1" : "amount"}" style="width:110px"> <input name="note" placeholder="what it was for" style="width:220px"> <button class="primary">Mark used</button></form>
<p class="dim small">For a use the bank feed can't show (Uber Cash, a free-night certificate). Credits that post are counted by themselves.</p>
<h2>Our settings</h2>
<p class="small">How we use it: ${f("usage_plan", `<input name="value" value="${esc(settings.usage_plan || "")}" placeholder="e.g. Disney bundle on this card" style="width:280px"> <button>Save</button>`)}</p>
<p class="small">Enrolled on: ${f("enrolled_on", `<input name="value" type="date" value="${esc(settings.enrolled_on || "")}"> <button>Save</button>`)}</p>
<p class="small">${settings.opted_out ? `Not chasing this one${settings.opted_out_reason ? ` (${esc(settings.opted_out_reason)})` : ""}. ${f("opted_out", `<input type="hidden" name="value" value="false"><button>Chase it again</button>`)}` : f("opted_out", `<input type="hidden" name="value" value="true"><button>Stop chasing this (leave it out of the score)</button>`)}</p>
<h2>Periods</h2><table><tr><th>Period</th><th>State</th><th class="num">Used</th><th>Records</th></tr>${periods}</table>
<h2>Terms</h2><table><tr><th>In force</th><th class="num">Amount</th><th>Period</th><th>Notes</th></tr>${vrows}</table>
<h2>How it is matched</h2>${rrows}` };
}

async function reviewPage(v, { base, token, viewer }) {
  const opts = (accountId) => {
    const c = v.cards.find((x) => x.id === accountId);
    const pid = c?.product?.id;
    return Object.values(v.benefitById).filter((b) => b.product_id === pid).map((b) => `<option value="${esc(b.id)}">${esc(b.title)}</option>`).join("");
  };
  const accOf = (u) => v.cards.find((c) => c.id === u.account_id);
  const un = v.unmatched.map((u) => `<tr><td>${fmtDay(u.date)}</td><td>${esc(u.name)}${u.merchant_name ? `<div class="dim small">${esc(u.merchant_name)}</div>` : ""}</td><td>${esc(accOf(u)?.nickname || "")} …${esc(u.mask || "")}</td><td class="num">${usd(u.amount)}</td>
<td><form class="inline" method="post" action="${base}/act">${hidden(token, { action: "assign", ref: u.transaction_id, account: u.account_id, back: "/review" })}<select name="benefit">${opts(u.account_id)}</select> <label class="small"><input type="checkbox" name="learn" value="1"> same name next time</label> <button class="primary">Assign</button></form>
<form class="inline" method="post" action="${base}/act">${hidden(token, { action: "dismiss", ref: u.transaction_id, account: u.account_id, back: "/review" })}<button>Not a benefit</button></form></td></tr>`).join("");
  const KIND = { credit_never_posted: "Credit never posted", possible_clawback: "Refunded after a credit (possible clawback)", ambiguous_pairing: "Credit could pair with two purchases" };
  const fl = v.flags.map((f) => `<tr><td>${fmtDay(f.date)}</td><td>${esc(KIND[f.kind] || f.kind)}</td><td>${esc(v.benefitById[f.benefit_id]?.title || f.benefit_id)}<div class="dim small">${esc(v.cards.find((c) => c.id === f.account_id)?.nickname || "")}${f.merchant ? ` · ${esc(f.merchant)}` : ""}</div></td><td class="num">${usd(f.amount)}</td></tr>`).join("");
  let props = "";
  for (const p of v.proposals) {
    let preview = "";
    try {
      const pv = await A.previewRules(p.diff, { from: addDays(v.today, -730) });
      preview = pv.map((r) => `<div class="small"><code>${esc(r.side)}</code> <code>${esc(r.pattern)}</code>: ${r.error ? esc(r.error) : `${r.count || 0} past match${r.count === 1 ? "" : "es"}`}${(r.hits || []).slice(-3).map((t) => `<div class="dim">${fmtDay(t.date)} ${usd(Math.abs(t.amount))} ${esc(t.name)}</div>`).join("")}</div>`).join("");
    } catch { preview = '<p class="dim small">Could not preview its rules.</p>'; }
    const benefits = (p.diff.products || []).flatMap((pr) => (pr.benefits || []).map((b) => `<li>${esc(b.title)}: ${(b.versions || []).map((x) => `${x.unit === "count" ? x.amount : usd(x.amount)} ${esc(String(x.period_type).replace(/_/g, " "))} from ${fmtDay(x.from)}${x.to ? ` to ${fmtDay(x.to)}` : ""}`).join("; ")}</li>`)).join("");
    const src = (p.sources || []).map((s) => `<a href="${esc(s.url || s)}" rel="noreferrer">${esc(s.title || s.url || s)}</a>`).join(" · ");
    props += `<div class="tile" style="margin-bottom:12px"><b>${esc(p.title)}</b> <span class="dim small">${esc(p.kind.replace(/_/g, " "))} · from ${esc(p.found_by)}</span><ul>${benefits}</ul>${preview}${src ? `<p class="small">Sources: ${src}</p>` : ""}
${viewer.owner ? `<form class="inline" method="post" action="${base}/act">${hidden(token, { action: "approve", id: p.id, back: "/review" })}<button class="primary">Approve</button></form> <form class="inline" method="post" action="${base}/act">${hidden(token, { action: "reject", id: p.id, back: "/review" })}<button>Reject</button></form>` : '<p class="dim small">Only the owner can approve changes to the terms.</p>'}</div>`;
  }
  return { title: "Review", html: `<h1>Review</h1>
<h2>Credits we couldn't place</h2>${un ? `<table><tr><th>Date</th><th>Bank says</th><th>Card</th><th class="num">Amount</th><th></th></tr>${un}</table>` : '<p class="dim">None.</p>'}
<h2>Worth a look</h2>${fl ? `<table><tr><th>Date</th><th>What</th><th>Benefit</th><th class="num">Amount</th></tr>${fl}</table>` : '<p class="dim">Nothing.</p>'}
<h2>Proposed changes to the terms</h2>${props || '<p class="dim">None.</p>'}` };
}

async function act(body, viewer) {
  const today = todayLocal();
  const by = viewer.email || viewer.label || "owner";
  switch (body.action) {
    case "used": return A.markUsed({ account: body.account, benefit: body.benefit, amount: body.amount || 0, date: body.date || today, note: body.note || null, by, today });
    case "unmark": return A.unmarkUsed({ id: body.id, today });
    case "set": return A.setSetting({ account: body.account, benefit: body.benefit, field: body.field, value: body.value, today });
    case "assign":
    case "dismiss": {
      const v = await view({ today });
      const row = v.unmatched.find((u) => u.transaction_id === body.ref);
      if (!row) throw new Error("That credit is no longer unplaced.");
      return A.decide({ row, decision: body.action, account: body.account, benefit: body.benefit, learn: body.learn === "1", by, today });
    }
    case "approve":
    case "reject":
      if (!viewer.owner) throw new Error("Only the owner can change the terms.");
      return A.decideProposal({ id: body.id, approve: body.action === "approve", by, today });
    default: throw new Error("unknown action");
  }
}

export async function handle({ method, path, query, body, viewer, token, base }) {
  const p = path.replace(/\/+$/, "") || "/";
  if (method === "POST" && p === "/act") {
    try { await act(body || {}, viewer); } catch (e) {
      return { status: 400, document: doc({ title: "Not done", base, body: `<h1>Not done</h1><p>${esc(e.message)}</p><p><a href="${base}${esc(body?.back || "/")}">Back</a></p>` }) };
    }
    const back = String(body?.back || "/");
    return { redirect: back.startsWith("/") && !back.startsWith("//") ? back : "/" };
  }
  if (method !== "GET" && method !== "HEAD") return null;
  const v = await view({ today: todayLocal() });
  const ctx = { base, token, viewer };
  if (p === "/") return { document: doc({ title: "Now", base, active: "now", body: nowPage(v, ctx) }) };
  if (p === "/review") { const r = await reviewPage(v, ctx); return { document: doc({ title: r.title, base, active: "review", body: r.html }) }; }
  let m = p.match(/^\/card\/([a-z0-9-]+)$/); // lang-regex-ok: URL route
  if (m) { const r = cardPage(v, m[1], query.get("year"), ctx); return r && { document: doc({ title: r.title, base, body: r.html }) }; }
  m = p.match(/^\/b\/([a-z0-9-]+)\/(.+)$/); // lang-regex-ok: URL route
  if (m) { const r = benefitPage(v, m[1], decodeURIComponent(m[2]), ctx); return r && { document: doc({ title: r.title, base, body: r.html }) }; }
  if (p === "/api/open") return { json: v.open.filter((r) => r.counts && r.remaining > 0).map((r) => ({ card: r.card.nickname, benefit: r.benefit?.title, remaining: r.remaining, last_safe_day: r.last_safe_day })) };
  return null;
}

// for tests
export const _pages = { nowPage, cardPage, benefitPage, reviewPage, doc };
