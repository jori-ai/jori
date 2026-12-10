// report.mjs — the monthly card-benefits summary, built in code from the
// stored period status (engine.view()). Pure: no model writes any figure.

const usd = (n) => `$${Math.round(Number(n)).toLocaleString("en-US")}`;
const fmtDay = (s) => new Date(`${s}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const monthName = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

/** The month before `today` as YYYY-MM. */
export function previousMonth(today) {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/**
 * @param {object} v  engine.buildView() output
 * @param {{month?: string, link?: string}} [o]  month = the month reported (default: last month)
 */
export function monthlyReport(v, { month = null, link = null } = {}) {
  const ym = month || previousMonth(v.today);
  const rows = v.cards.flatMap((c) => c.rows.map((r) => ({ ...r, card: c })));
  const ended = rows.filter((r) => r.counts && r.period_end.startsWith(ym));
  const got = ended.filter((r) => r.state === "used");
  const lost = ended.filter((r) => r.state === "missed" || r.state === "partial");
  const lines = [];
  lines.push(`Card benefits, ${monthName(ym)}`);
  lines.push("");
  lines.push(`This year: ${v.totals.pct ?? "–"}% used (${usd(v.totals.captured)} of ${usd(v.totals.entitled)}). Lost so far: ${usd(v.totals.lost)}.`);
  if (ended.length) {
    lines.push(`Credits that ended in ${monthName(ym)}: ${got.length} of ${ended.length} fully used.`);
    for (const r of lost) lines.push(`- Lost ${usd(r.remaining)}: ${r.card.nickname}, ${r.benefit?.title}`);
  }
  const open = v.open.filter((r) => r.counts && r.remaining > 0).slice(0, 12);
  if (open.length) {
    lines.push("");
    lines.push("Open now, by the last safe day:");
    for (const r of open) lines.push(`- ${fmtDay(r.last_safe_day)}: ${usd(r.remaining)} ${r.card.nickname}, ${r.benefit?.title}${r.settings?.usage_plan ? ` (${r.settings.usage_plan})` : ""}`);
  }
  const review = v.unmatched.length + v.flags.length + v.proposals.length;
  if (review) { lines.push(""); lines.push(`${review} item${review === 1 ? "" : "s"} to review on the page.`); }
  if (link) { lines.push(""); lines.push(link); }
  return lines.join("\n");
}
