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
// WHAT. `applyReportFixes(body, fixes, { html })` applies each fix in place and
// leaves out of the email a fix it cannot place (returned in `noted` and
// logged; the user, 2026-12-10: correct the email, never comment on it). A fix with nothing after the arrow is a
// REMOVAL. Code owns the geometry here (find this span, swap it, count the
// occurrences, take out a marked block); the model already said which span is
// wrong and what it should read (Rule #0b). Fixes are never matched by pattern:
// the arrow is the judge's own output format, found with indexOf.
//
// ITEMS. One item of a built report (an event: its title, its date, venue and
// price line with a booking link, the line on why) is several elements, so the
// text a fix copies is rarely one span of the HTML. A report builder marks each
// item with reportItem() (and each section, heading and items, with
// SECTION_OPEN / SECTION_CLOSE), and then:
//   - a removal that copies an item's first line (its title) takes the whole
//     item out;
//   - a section whose items are all gone goes too, heading and all;
//   - a fix inside a removed item or section is done by that removal;
//   - a fix inside one kept item that crosses its markup (a line with a link in
//     it) is placed by its changed words alone: what the two sides share at
//     either end is dropped, out to whole words, and the rest must occur exactly
//     once in that item's text.
// A report with no markers gets the plain span swap and the note, as before.
// bin/email-send calls this for every HTML report: one path for all of them.

const ARROW = "→";
// A span shorter than this is too likely to occur elsewhere to swap blindly.
const MIN_SPAN = 12;

/** Marks around one item of a built report (HTML comments: invisible, and gone from the text the reviewer reads). */
export const ITEM_OPEN = "<!--report-item-->";
export const ITEM_CLOSE = "<!--/report-item-->";
/** Marks around one section: its heading and its items. */
export const SECTION_OPEN = "<!--report-section-->";
export const SECTION_CLOSE = "<!--/report-section-->";

/** One item of a built report, marked so a correction can take it out whole. */
export function reportItem(html) {
  return `${ITEM_OPEN}${html}${ITEM_CLOSE}`;
}

/** HTML-escape the way a template does, for matching a span inside markup. */
export function escapeHtmlText(s) {
  return String(s).split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;");
}
function escapeHtmlAttrSafe(s) {
  return escapeHtmlText(s).split('"').join("&quot;");
}

/**
 * The text of an HTML report, as the reviewer reads it. The same conversion as
 * bin/email-send's htmlToText (that is the text the speak gate is given, and so
 * the text a fix copies); tests/report-fixes.test.mjs holds the two together.
 * Every pattern here is HTML structure (tags, entities, whitespace).
 */
export function htmlToText(html) {
  return String(html)
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/(td|th)>\s*(?=<(td|th)\b)/gi, " | ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|table)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([^<]*)<\/a>/gi, "$2 ($1)")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripQuotes(s) {
  let t = String(s).trim();
  const pairs = [['"', '"'], ["“", "”"], ["'", "'"], ["‘", "’"]];
  for (const [a, b] of pairs) {
    if (t.length >= 2 && t.startsWith(a) && t.endsWith(b)) { t = t.slice(1, -1).trim(); break; }
  }
  return t;
}

/**
 * The judge's fix text → { fixes: [{said, should}], notes: [line] }. A line with
 * no arrow is a note; a fix with nothing after the arrow (should "") is a removal.
 */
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

/** A fix back as the judge's line. */
export function fixLine(f) {
  return f.should ? `${f.said} ${ARROW} ${f.should}` : `${f.said} ${ARROW}`;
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

// Whitespace runs to one space, ends trimmed: the reviewer's copy and the
// built text can differ in line breaks and spacing, never in words.
function norm(s) {
  let out = "";
  let gap = false;
  for (const ch of String(s || "")) {
    if (ch.trim() === "") { gap = out.length > 0; continue; }
    if (gap) out += " ";
    out += ch;
    gap = false;
  }
  return out;
}

// lang-regex-ok: a Unicode character class (letter or digit) on one character, structure not meaning
const WORD_CHAR = /[\p{L}\p{N}]/u;
const hasWordChar = (s) => [...String(s)].some((ch) => WORD_CHAR.test(ch));

// ─── marked blocks ─────────────────────────────────────────────────────────

/** Every block between `open` and `close`, in order: [{start, end, html}] (end exclusive, marks included). */
function blocks(body, open, close) {
  const out = [];
  let i = 0;
  for (;;) {
    const a = body.indexOf(open, i);
    if (a < 0) break;
    const b = body.indexOf(close, a + open.length);
    if (b < 0) break;
    const end = b + close.length;
    out.push({ start: a, end, html: body.slice(a, end) });
    i = end;
  }
  return out;
}

/** The body without these [start, end) ranges. */
function cut(body, ranges) {
  let out = "";
  let k = 0;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (a < k) continue;
    out += body.slice(k, a);
    k = b;
  }
  return out + body.slice(k);
}

function itemsOf(body) {
  return blocks(body, ITEM_OPEN, ITEM_CLOSE).map((it) => {
    const text = htmlToText(it.html);
    const first = text.split("\n").find((l) => l.trim()) || "";
    return { ...it, text: norm(text), head: norm(first) };
  });
}

/** The one item whose text holds `s` and nothing outside the items does; -1 when none or more than one. */
function itemHolding(items, outside, s) {
  if (!s || !hasWordChar(s) || outside.includes(s)) return -1;
  let hit = -1;
  for (let j = 0; j < items.length; j++) {
    if (!items[j].text.includes(s)) continue;
    if (hit >= 0) return -1;
    hit = j;
  }
  return hit;
}

/**
 * Removals that name an item take it out whole, an emptied section goes with
 * its heading, and fixes inside what was taken out are done by it.
 * → {body, done: Set<fix index>, held: Set<fix index> (to be noted, not placed), removed: number of items taken out}
 */
function removeItems(body, list) {
  const done = new Set();
  const held = new Set();
  const items = itemsOf(body);
  if (!items.length) return { body, done, held, removed: 0 };
  const outside = norm(htmlToText(cut(body, items.map((it) => [it.start, it.end]))));
  const gone = new Set();
  list.forEach((f, i) => {
    if (f.should) return;
    const s = norm(f.said);
    const j = itemHolding(items, outside, s);
    // Its first line, the title, is the item: copying it takes the item out.
    if (j >= 0 && items[j].head && items[j].text.startsWith(s) && s.startsWith(items[j].head)) { gone.add(j); done.add(i); return; }
    // The same item twice (two link cards that read alike): a removal that
    // copies it takes every copy out, since they are one thing to the reader.
    if (!s || !hasWordChar(s) || outside.includes(s)) return;
    const same = items.map((it, k) => k).filter((k) => items[k].text.includes(s));
    if (same.length > 1 && same.every((k) => items[k].text === items[same[0]].text && items[k].head && items[k].text.startsWith(s) && s.startsWith(items[k].head))) {
      same.forEach((k) => gone.add(k));
      done.add(i);
    }
  });
  if (!gone.size) return { body, done, held, removed: 0 };

  const sections = blocks(body, SECTION_OPEN, SECTION_CLOSE).filter((sec) => {
    const mine = items.map((it, j) => j).filter((j) => items[j].start >= sec.start && items[j].end <= sec.end);
    return mine.length > 0 && mine.every((j) => gone.has(j));
  });
  const ranges = sections.map((s) => [s.start, s.end]).concat(items.filter((it, j) => gone.has(j)).map((it) => [it.start, it.end]));
  const out = cut(body, ranges);
  const removedText = norm(htmlToText(ranges.map(([a, b]) => body.slice(a, b)).join("\n")));
  const keptText = norm(htmlToText(out));
  // A fix whose words were in what was taken out is done by it. A removal is
  // done even when the same words are also in a kept item: the judge copied
  // them from the item that is gone, and after the cut they would otherwise
  // match once, in the kept item, and take out a line nobody named. A
  // correction whose words were in both was ambiguous before the cut, so it
  // stays a note rather than land on the kept copy.
  list.forEach((f, i) => {
    if (done.has(i)) return;
    const s = norm(f.said);
    if (!s || !removedText.includes(s)) return;
    if (!f.should || !keptText.includes(s)) done.add(i);
    else held.add(i);
  });
  return { body: out, done, held, removed: gone.size };
}

/** [prefix, suffix] lengths the two sides share, cut back to whole words. */
function sharedEnds(said, should) {
  const max = Math.min(said.length, should.length);
  let a = 0;
  while (a < max && said[a] === should[a]) a++;
  let b = 0;
  while (b < max - a && said[said.length - 1 - b] === should[should.length - 1 - b]) b++;
  while (a > 0 && said[a - 1].trim() !== "") a--;
  while (b > 0 && said[said.length - b].trim() !== "") b--;
  return [a, b];
}

/** Replace `find` with `repl` where it occurs exactly once in the text of `html` (outside tags and comments). → html or null */
function replaceOnceInText(html, find, repl) {
  if (!find) return null;
  const segs = []; // [isText, string]
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { segs.push([true, html.slice(i)]); break; }
    if (lt > i) segs.push([true, html.slice(i, lt)]);
    const gt = html.indexOf(">", lt);
    if (gt < 0) { segs.push([false, html.slice(lt)]); break; }
    segs.push([false, html.slice(lt, gt + 1)]);
    i = gt + 1;
  }
  let total = 0;
  let at = -1;
  segs.forEach(([isText, s], k) => {
    if (!isText) return;
    const n = occurrences(s, find);
    total += n;
    if (n) at = k;
  });
  if (total !== 1) return null;
  segs[at][1] = segs[at][1].split(find).join(repl);
  return segs.map(([, s]) => s).join("");
}

// ─── blocks of an unmarked report ──────────────────────────────────────────
//
// A builder that marks no items (the morning brief did not until 2026-12-06) still
// has block elements: a line of an event, a list entry, a paragraph. The reviewer
// copies one such line, and the line is rarely one run of text in the HTML: a bold
// title ends before the rest of the line, so the whole line is in no single text
// node and a plain swap finds nothing. A leaf block (a block element with no other
// block element inside) is that line's natural home, so each one stands in as an
// item for the one fix that places by its changed words. Code owns the geometry
// (tags, nesting); nothing here reads language.
const BLOCK_TAGS = new Set(["div", "p", "li", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "dt", "dd", "figcaption"]);
const isNameChar = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9");

/** Every leaf block of the body, in order: [{start, end, html}] (end exclusive). */
function leafBlocks(body) {
  const out = [];
  const stack = [];
  let i = 0;
  while (i < body.length) {
    const lt = body.indexOf("<", i);
    if (lt < 0) break;
    if (body.startsWith("<!--", lt)) {
      const e = body.indexOf("-->", lt + 4);
      if (e < 0) break;
      i = e + 3;
      continue;
    }
    const gt = body.indexOf(">", lt);
    if (gt < 0) break;
    let k = lt + 1;
    const closing = body[k] === "/";
    if (closing) k++;
    let name = "";
    while (k < gt && isNameChar(body[k])) name += body[k++];
    name = name.toLowerCase();
    i = gt + 1;
    if (!closing && (name === "script" || name === "style")) {
      const e = body.toLowerCase().indexOf(`</${name}`, i);
      if (e < 0) break;
      const g2 = body.indexOf(">", e);
      i = g2 < 0 ? body.length : g2 + 1;
      continue;
    }
    if (!BLOCK_TAGS.has(name)) continue;
    if (!closing) {
      if (body[gt - 1] === "/") continue; // self-closed: no content
      if (stack.length) stack[stack.length - 1].hasBlock = true;
      stack.push({ name, start: lt, hasBlock: false });
      continue;
    }
    let at = -1;
    for (let s = stack.length - 1; s >= 0; s--) if (stack[s].name === name) { at = s; break; }
    if (at < 0) continue;
    const el = stack[at];
    stack.length = at; // anything left open above it is not a clean block: dropped
    if (!el.hasBlock) out.push({ start: el.start, end: gt + 1, html: body.slice(el.start, gt + 1) });
  }
  return out;
}

function blockItems(body) {
  return leafBlocks(body).map((b) => {
    const text = htmlToText(b.html);
    const first = text.split("\n").find((l) => l.trim()) || "";
    return { ...b, text: norm(text), head: norm(first) };
  });
}

/** A fix inside one kept item, placed by its changed words. → new body, or null */
function placeInItem(body, f) {
  const items = itemsOf(body);
  if (items.length) {
    const next = placeWithin(body, f, items);
    if (next !== null) return next;
  }
  // No marked item holds it (an unmarked report, or a line outside the marked
  // items): the one leaf block that does. A short copy is too likely to be a
  // fragment to place on its own, as with a plain swap.
  if (norm(f.said).length < MIN_SPAN) return null;
  return placeWithin(body, f, blockItems(body));
}

/** A fix inside the one of `items` that holds it, placed by its changed words. → new body, or null */
function placeWithin(body, f, items) {
  if (!items.length) return null;
  const outside = norm(htmlToText(cut(body, items.map((it) => [it.start, it.end]))));
  const j = itemHolding(items, outside, norm(f.said));
  if (j < 0) return null;
  const [a, b] = sharedEnds(f.said, f.should);
  const find = f.said.slice(a, f.said.length - b);
  const repl = f.should.slice(a, f.should.length - b);
  if (!find.trim() || !hasWordChar(find)) return null;
  if (occurrences(items[j].text, norm(find)) !== 1) return null;
  const it = items[j];
  for (const [v, r] of [[find, repl], [escapeHtmlText(find), escapeHtmlText(repl)], [escapeHtmlAttrSafe(find), escapeHtmlAttrSafe(repl)]]) {
    const html = replaceOnceInText(it.html, v, r);
    if (html !== null) return body.slice(0, it.start) + html + body.slice(it.end);
  }
  return null;
}

/** A span found once in the whole body, swapped. → new body, or null */
function swapOnce(body, f, html) {
  if (f.said.length < MIN_SPAN) return null;
  for (const v of variants(f.said, html)) {
    if (occurrences(body, v) !== 1) continue;
    const repl = html ? (v === f.said || v === escapeHtmlText(f.said) ? escapeHtmlText(f.should) : escapeHtmlAttrSafe(f.should)) : f.should;
    return body.split(v).join(repl);
  }
  return null;
}

/**
 * Place every fix it can, without the note.
 * @returns {{body:string, applied:{said,should}[], unplaced:{said,should}[], removed:number}}
 */
export function placeFixes(body, list, { html = false } = {}) {
  let out = String(body);
  const applied = [];
  const unplaced = [];
  let done = new Set();
  let held = new Set();
  let removed = 0;
  if (html) ({ body: out, done, held, removed } = removeItems(out, list));
  list.forEach((f, i) => {
    if (done.has(i)) { applied.push(f); return; }
    if (held.has(i)) { unplaced.push(f); return; }
    const next = swapOnce(out, f, html) ?? (html ? placeInItem(out, f) : null);
    if (next === null) { unplaced.push(f); return; }
    out = next;
    applied.push(f);
  });
  return { body: out, applied, unplaced, removed };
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
 * @param {string} fixes   the judge's corrections, one "<said> → <should>" per line ("<said> →" removes it)
 * @param {{html?: boolean, notes?: boolean}} opts  notes: head the email with what could not be placed (off by default)
 * @returns {{body:string, applied:{said:string,should:string}[], noted:string[], removed:number}}
 *   applied: done in place (an item taken out counts its fixes here); noted: could not be
 *   placed exactly, left out of the email (only logged) unless opts.notes; removed: items taken out whole
 */
export function applyReportFixes(body, fixes, { html = false, notes: showNotes = false } = {}) {
  const { fixes: list, notes } = parseFixes(fixes);
  const p = placeFixes(body, list, { html });
  const noted = [...notes, ...p.unplaced.map((f) => (f.should ? `Where it says “${f.said}”: ${f.should}` : `Disregard “${f.said}”.`))];
  // The user, 2026-12-10 (a newsletter digest headed by a yellow box of the
  // review's findings): "the intent was to correct the email before it's sent,
  // not to comment on it." So what cannot be placed is NOT put in the email:
  // it is returned in `noted` for the review row and the log. `notes: true`
  // (email-send: SPEAK_GATE_REPORT_NOTES=1) brings the old box back.
  return { body: showNotes ? insertAtTop(p.body, noteBlock(noted, html), html) : p.body, applied: p.applied, noted, removed: p.removed };
}

/**
 * The final check found the report wrong, but its own correction was withdrawn
 * (the rewrite check found it adds a claim nothing shows, or could not run) and
 * nothing of it could be kept, so the report is sent as written. The last
 * fallback: this returns the reviewer's finding, to head the email as a flag,
 * never as the report's own words. Null when there is nothing to flag: no
 * withdrawn correction, a note that opens with ok, or records that contradict
 * the reviewer's own text (its note is not to be trusted then).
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
