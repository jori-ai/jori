// lib/report-fixes.mjs — put the final check's corrections INTO a report email
// before it goes out (system/speak-gate.md § Email: corrected, not just noted).
//
// WHY. A scheduled report (the morning brief, a summary, a digest) is built
// HTML, so the speak gate never rewrote it: it judged the text, wrote its
// corrections as "<what it said> → <what it should say>" lines, and email-send
// kept them only as a "suggested fix shown in the app" — which the app stopped
// showing on 2026-11-13. Of 147 report emails the gate had flagged by
// 2026-12-05 (the brief of that morning among them), every one went out with
// the error still in it.
//
// WHAT. `applyReportFixes(body, fixes, { html })` applies each fix in place when
// the text it says was wrong occurs in the body exactly once, and otherwise adds
// it as a visible correction note at the top, so a finding always reaches the
// reader. Code owns the geometry here (find this span, swap it, count the
// occurrences); the model already said which span is wrong and what it should
// read (Rule #0b). Fixes are never matched by pattern: the arrow is the judge's
// own output format, found with indexOf.

const ARROW = "→";
// A span shorter than this is too likely to occur elsewhere to swap blindly.
const MIN_SPAN = 12;

/** HTML-escape the way a template does, for matching a span inside markup. */
export function escapeHtmlText(s) {
  return String(s).split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;");
}
function escapeHtmlAttrSafe(s) {
  return escapeHtmlText(s).split('"').join("&quot;");
}

function stripQuotes(s) {
  let t = String(s).trim();
  const pairs = [['"', '"'], ["“", "”"], ["'", "'"], ["‘", "’"]];
  for (const [a, b] of pairs) {
    if (t.length >= 2 && t.startsWith(a) && t.endsWith(b)) { t = t.slice(1, -1).trim(); break; }
  }
  return t;
}

/** The judge's fix text → { fixes: [{said, should}], notes: [line] }. A line with no arrow is a note. */
export function parseFixes(text) {
  const fixes = [];
  const notes = [];
  for (const raw of String(text || "").split("\n")) {
    let line = raw.trim();
    for (const bullet of ["- ", "* ", "• "]) if (line.startsWith(bullet)) { line = line.slice(bullet.length).trim(); break; }
    if (!line) continue;
    const i = line.indexOf(ARROW);
    if (i < 0) { notes.push(line); continue; }
    const said = stripQuotes(line.slice(0, i));
    const should = stripQuotes(line.slice(i + ARROW.length));
    if (!said) { notes.push(line); continue; }
    fixes.push({ said, should });
  }
  return { fixes, notes };
}

function occurrences(hay, needle) {
  if (!needle) return 0;
  return hay.split(needle).length - 1;
}

/** Spans to look for in the body, most literal first. */
function variants(said, html) {
  const v = [said];
  if (html) { for (const x of [escapeHtmlText(said), escapeHtmlAttrSafe(said)]) if (!v.includes(x)) v.push(x); }
  return v;
}

const BOX = 'style="border:1px solid #e0c36a;background:#fff8e1;padding:10px 14px;margin:0 0 16px;font:14px/1.45 -apple-system,Helvetica,Arial,sans-serif;color:#222"';

const CORRECTIONS = "Corrections from the final check before this was sent";
const FLAG = "Flagged by the final check before this was sent (not corrected)";

function noteBlock(items, html, heading = CORRECTIONS) {
  if (!items.length) return "";
  if (!html) {
    return `${heading}:\n${items.map((n) => `- ${n}`).join("\n")}\n\n`;
  }
  const li = items.map((n) => `<li style="margin:4px 0">${escapeHtmlText(n)}</li>`).join("");
  return `<div ${BOX}><strong>${heading}</strong><ul style="margin:6px 0 0 18px;padding:0">${li}</ul></div>`;
}

function insertAtTop(body, block, html) {
  if (!block) return body;
  if (!html) return block + body;
  const m = body.match(/<body\b[^>]*>/i); // lang-regex-ok: finds the <body> tag in built HTML
  if (!m) return block + body;
  const at = m.index + m[0].length;
  return body.slice(0, at) + block + body.slice(at);
}

/**
 * @param {string} body    the report as it is about to be sent (HTML or text)
 * @param {string} fixes   the judge's corrections, one "<said> → <should>" per line
 * @param {{html?: boolean}} opts
 * @returns {{body:string, applied:{said:string,should:string}[], noted:string[]}}
 *   applied: swapped in place; noted: added as a note at the top (could not be placed exactly)
 */
export function applyReportFixes(body, fixes, { html = false } = {}) {
  const { fixes: list, notes } = parseFixes(fixes);
  let out = String(body);
  const applied = [];
  const noted = [...notes];
  for (const f of list) {
    let done = false;
    if (f.said.length >= MIN_SPAN) {
      for (const v of variants(f.said, html)) {
        if (occurrences(out, v) !== 1) continue;
        const repl = html ? (v === f.said ? escapeHtmlText(f.should) : v === escapeHtmlText(f.said) ? escapeHtmlText(f.should) : escapeHtmlAttrSafe(f.should)) : f.should;
        out = out.split(v).join(repl);
        applied.push(f);
        done = true;
        break;
      }
    }
    if (!done) noted.push(f.should ? `Where it says “${f.said}”: ${f.should}` : `Disregard “${f.said}”.`);
  }
  return { body: insertAtTop(out, noteBlock(noted, html), html), applied, noted };
}

/**
 * The final check found the report wrong, but its own correction was withdrawn
 * (the rewrite check could not see the source the reviewer opened, so it read the
 * correction's facts as unshown). The report is then sent as written, which is the
 * wrong line going out again. This returns the reviewer's finding, to head the
 * email as a flag, never as the report's own words. Null when there is nothing to
 * flag: no withdrawn correction, a note that opens with ok, or records that
 * contradict the reviewer's own text (its note is not to be trusted then).
 * @param {{checks?: object}|null} review the gate's review row
 */
export function withdrawnFinding(review) {
  const c = review && review.checks && typeof review.checks === "object" && !Array.isArray(review.checks) ? review.checks : null;
  if (!c || !c.rewrite_check || !c.rewrite_check.withdrawn) return null;
  if (Array.isArray(c.rewrite_check.contradicted) && c.rewrite_check.contradicted.length) return null;
  const t = typeof c.true === "string" ? c.true.trim() : "";
  // The judge's schema is "ok|<problem>"; a note that opens with ok is ok (a field check, not language).
  if (!t || t.slice(0, 2).toLowerCase() === "ok") return null;
  return t.slice(0, 500);
}

/** Head the report with the reviewer's finding as a flag. */
export function flagReport(body, finding, { html = false } = {}) {
  if (!finding) return body;
  return insertAtTop(String(body), noteBlock([finding], html, FLAG), html);
}
