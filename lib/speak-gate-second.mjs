// lib/speak-gate-second.mjs — the second review of an email (system/speak-gate.md
// § Email: corrected, and nothing left unchecked).
//
// WHY. On 2026-12-05 the speak gate reviewed the morning brief, found two stale
// lines, and ended its truth note with "Airbnb email, weather and news not
// checked". The unchecked overnight line was the one that was wrong (it cast the
// owner as the guest of their own listing). Nothing acted on "not checked": the
// reviewer chose what to verify and could skip the rest in silence.
//
// WHAT. The judge now lists every part it did not verify (`unchecked`). For an
// email, when that list is not empty a second judge pass verifies exactly those
// parts, against their sources, and its findings are merged into the first
// pass's. Pure helpers only; the orchestration is in bin/speak-gate.mjs.

const MAX_PARTS = 12;
const HELD = new Set(["drop", "digest", "resolve"]);

/** The parts of the message the judge says it did not verify (clean strings). */
export function partsLeft(r) {
  const u = r && Array.isArray(r.unchecked) ? r.unchecked : [];
  return u.map((x) => String(x == null ? "" : x).trim()).filter(Boolean).slice(0, MAX_PARTS);
}

const checksOf = (r) => (r && r.checks && typeof r.checks === "object" && !Array.isArray(r.checks) ? r.checks : {});

// The judge's schema is "ok|<problem>"; a note that opens with ok is ok.
const isOk = (t) => typeof t !== "string" || !t.trim() || t.trim().slice(0, 2).toLowerCase() === "ok";

/** The block that tells the second judge what the first left alone. */
export function secondReviewBlock(left, first) {
  const c = checksOf(first);
  const found = [first && first.reason, !isOk(c.true) ? c.true : ""].filter(Boolean).join(" ").slice(0, 600);
  return `SECOND REVIEW. A first reviewer already checked this message and left these parts unchecked:
${left.map((p) => `- ${p}`).join("\n")}
Verify exactly these parts now, each against its source. A line that summarises another email is checked by opening that email (gog gmail search, then gog gmail get) and reading who wrote to whom, who is booked or asked, the dates and the amounts; a summary written from an excerpt can cast the user in the wrong role. The first reviewer's findings are already being fixed, do not repeat them: ${found || "none"}. Your "message" lists only the corrections you find in these parts. When they are all right, the verdict is "send". Name in "unchecked" anything you still could not verify.
`;
}

/** First pass + second pass → one result. `second` is null when the second pass could not run. */
export function mergeSecond(first, second, left, { error = null } = {}) {
  const c1 = checksOf(first);
  if (!second) {
    return { ...first, unchecked: left, checks: { ...c1, unchecked: left, second_review: { parts: left, error: error || "did not run" } } };
  }
  const c2 = checksOf(second);
  const rewrite = first.verdict === "rewrite" || second.verdict === "rewrite";
  const message = [first.verdict === "rewrite" ? first.message : "", second.verdict === "rewrite" ? second.message : ""]
    .map((s) => String(s || "").trim()).filter(Boolean).join("\n");
  const remaining = partsLeft(second);
  let truth = c1.true;
  if (isOk(c1.true)) truth = c2.true ?? c1.true;
  else if (!isOk(c2.true)) truth = `${c1.true} | ${c2.true}`;
  const sources = [...new Set([...(Array.isArray(first.sources) ? first.sources : []), ...(Array.isArray(second.sources) ? second.sources : [])])];
  // The second reviewer may find the message should not go at all (its premise is
  // false, or it tells the user nothing): that holds it like a first-pass hold.
  // Until 2026-12-13 only a rewrite was taken, so a second "drop" was sent anyway
  // (a trip review claiming 18 homeless nights for a trip between two homes).
  // The caller still sends a reply or a report: only a proactive message is held.
  const held = HELD.has(second.verdict) ? second.verdict : null;
  return {
    ...first,
    verdict: held || (rewrite && message ? "rewrite" : "send"),
    ...(held && second.research_plan ? { research_plan: second.research_plan } : {}),
    ...(!held && rewrite && message ? { message } : { message: undefined }),
    reason: [first.reason, second.reason ? `Second review: ${second.reason}` : ""].filter(Boolean).join(" ").slice(0, 300),
    sources,
    unchecked: remaining,
    checks: { ...c1, true: truth, unchecked: remaining, second_review: { parts: left, verdict: second.verdict, true: c2.true ?? null, unchecked: remaining } },
  };
}
