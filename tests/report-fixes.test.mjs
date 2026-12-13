// lib/report-fixes.mjs and lib/speak-gate-second.mjs — the final check's
// corrections reach the report that is sent (a removal takes a marked item out
// whole, a correction lands inside its item, only what cannot be placed becomes
// a note), and a part the reviewer did not verify is taken by a second pass.
// All names are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyReportFixes, parseFixes, withdrawnFinding, flagReport, htmlToText, reportItem, SECTION_OPEN, SECTION_CLOSE } from "../lib/report-fixes.mjs";
import { partsLeft, mergeSecond, secondReviewBlock } from "../lib/speak-gate-second.mjs";
import { renderReport } from "../lib/venue-events/report.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HTML = `<html><body><h2>Brief</h2><p>Dana, your host, says the stay ends Friday.</p><ul><li>Pay the Smith &amp; Sons invoice</li><li>Renew the pass</li></ul></body></html>`;

test("a span found once is swapped in place", () => {
  const r = applyReportFixes(HTML, "Dana, your host, says the stay ends Friday. → Dana told Sam, a guest, that the stay ends Friday.", { html: true });
  assert.equal(r.applied.length, 1);
  assert.equal(r.noted.length, 0);
  assert.ok(r.body.includes("<p>Dana told Sam, a guest, that the stay ends Friday.</p>"));
  assert.ok(!r.body.includes("your host"));
  assert.ok(!r.body.includes("Corrections from the final check"));
});

test("a span with an ampersand matches its escaped form and the fix is escaped", () => {
  const r = applyReportFixes(HTML, "Pay the Smith & Sons invoice → Pay the Smith & Sons <final> invoice", { html: true });
  assert.equal(r.applied.length, 1);
  assert.ok(r.body.includes("Pay the Smith &amp; Sons &lt;final&gt; invoice"));
});

test("a span found twice or not at all is reported back, never put in the email (2026-12-10)", () => {
  const twice = `<body><p>Call Sam today</p><p>Call Sam today</p></body>`;
  const r = applyReportFixes(twice, "Call Sam today → Call Sam tomorrow\nNot in the report at all → whatever here", { html: true });
  assert.equal(r.applied.length, 0);
  assert.equal(r.noted.length, 2);
  assert.ok(r.noted[0].includes("Where it says “Call Sam today”: Call Sam tomorrow"));
  assert.equal(r.body, twice, "the body is untouched: no note box");
  const shown = applyReportFixes(twice, "Call Sam today → Call Sam tomorrow", { html: true, notes: true });
  assert.ok(shown.body.startsWith("<body><div ") && shown.body.includes("Corrections from the final check"), "notes: true brings the box back");
});

test("a short span is never swapped blindly", () => {
  const r = applyReportFixes("<body><p>It is on Friday</p></body>", "Friday → Monday", { html: true });
  assert.equal(r.applied.length, 0);
  assert.equal(r.noted.length, 1);
});

test("a line with no arrow is kept as a note; bullets and quotes are tolerated", () => {
  const { fixes, notes } = parseFixes("- “the old line” → “the new line”\nRemove the stray fragment at the end");
  assert.deepEqual(fixes, [{ said: "the old line", should: "the new line" }]);
  assert.deepEqual(notes, ["Remove the stray fragment at the end"]);
});

test("plain text: swapped in place, unplaced fixes reported back (shown only with notes: true)", () => {
  const body = "Hello,\nThe card was updated on Monday.\nThanks";
  const r = applyReportFixes(body, "The card was updated on Monday. → The card was updated on Friday.\nNothing like this → nothing", { html: false });
  assert.equal(r.applied.length, 1);
  assert.ok(r.body.includes("The card was updated on Friday."));
  assert.ok(!r.body.includes("Corrections from the final check"), "what cannot be placed stays out of the text");
  assert.equal(r.noted.length, 1);
  const shown = applyReportFixes(body, "Nothing like this → nothing", { html: false, notes: true });
  assert.ok(shown.body.startsWith("Corrections from the final check before this was sent:\n- Where it says “Nothing like this”: nothing"));
});

test("no fixes leaves the body byte for byte", () => {
  assert.equal(applyReportFixes(HTML, "", { html: true }).body, HTML);
});

test("nothing after the arrow is a removal: the span is taken out, in text and in HTML, with no note", () => {
  assert.deepEqual(parseFixes("Renew the pass at the front desk →").fixes, [{ said: "Renew the pass at the front desk", should: "" }]);
  const t = applyReportFixes("Hello.\nRenew the pass at the front desk.\nBye.", "Renew the pass at the front desk →", { html: false });
  assert.equal(t.body, "Hello.\n.\nBye.");
  assert.equal(t.noted.length, 0);
  const h = applyReportFixes(HTML, "Pay the Smith & Sons invoice →", { html: true });
  assert.ok(h.body.includes("<li></li><li>Renew the pass</li>"));
  assert.equal(h.noted.length, 0);
});

// ─── a built report: marked items and sections ────────────────────────────

// A city report as renderReport builds it: two concerts in the stay's city and
// a free concert whose listing area is in another city (the shape of the
// 2026-12-05 email; an installation replays that email's own lines in a
// -local test).
const ev = (o) => ({ time: "20:00", area: null, price_text: null, price_min: null, ...o });
const SYMPHONY = ev({ title: "Far City Symphony — New Year Concert With A Guest Conductor", date: "2027-01-01", venue: "Riverside Concert Hall, Symphony Hall, Far City",
  url: "https://example.com/riverside/new-year", pick: { why: "A New Year concert by the city's own orchestra." } });
const RECITAL = ev({ title: "Riverside Winter Recital", date: "2027-01-06", venue: "Riverside Concert Hall, Symphony Hall, Far City", price_text: "from US$115",
  url: "https://example.com/riverside/recital", pick: { why: "A recital in the main hall." } });
const ELSEWHERE = ev({ title: "音樂愛好者聚會 - 免費音樂會 - Music Lovers Meetup - Free Concert", date: "2027-01-02", time: "13:00", area: "港灣區", price_text: "Free",
  url: "https://tickets.example.com/e/music-lovers-meetup-free-concert-1234", doubleCheck: true,
  pick: { why: "A free concert in a winter music festival, language-independent and no ticket cost, though the listing's area is Harbourside, so check the location." } });
const CITY_REPORT = renderReport("Far City: events during your stay, Dec 30 – Jan 8", [
  { heading: "This week", items: [] }, { heading: "Coming up in Far City", items: [SYMPHONY, RECITAL] },
  { heading: "Later in your stay", items: [] }, { heading: "Free events and festivals", items: [ELSEWHERE] }],
  { intro: "You're in Far City Dec 30 – Jan 8. These are picked from its venues and event guides; each event is listed once." });
// What the reviewer read (email-send's text of the HTML), and the lines it copied.
const CITY_TEXT = htmlToText(CITY_REPORT);
const line = (part) => CITY_TEXT.split("\n").find((l) => l.includes(part));
// The reviewer's removals: the emptied heading, then each line of the item.
const ELSEWHERE_REMOVALS = [
  "Free events and festivals →",
  "音樂愛好者聚會 - 免費音樂會 - Music Lovers Meetup - Free Concert →",
  "Sat, Jan 2, 1:00 PM · 港灣區 · Free · Book (https://tickets.example.com/e/music-lovers-meetup-free-concert-1234) · check availability →",
  "A free concert in a winter music festival, language-independent and no ticket cost, though the listing's area is Harbourside, so check the location. →",
].join("\n");

test("htmlToText is email-send's own conversion, the text the reviewer copies from", () => {
  const src = readFileSync(path.join(ROOT, "bin", "email-send"), "utf8");
  const a = src.indexOf("function htmlToText(html) {");
  const b = src.indexOf("\n}\n", a);
  assert.ok(a >= 0 && b > a, "email-send still has its htmlToText");
  const theirs = new Function(`${src.slice(a, b + 2)}; return htmlToText;`)();
  const sample = `${CITY_REPORT}<table><tr><td>a &amp; b</td><td>2</td></tr></table><ul><li>x</li></ul><!-- c --><p>&quot;q&quot;&nbsp;&#39;s&#39;</p>`;
  assert.equal(htmlToText(sample), theirs(sample));
});

test("the city report: the reviewer's lines are the report's own text", () => {
  for (const l of ELSEWHERE_REMOVALS.split("\n")) assert.ok(CITY_TEXT.includes(l.slice(0, -2)), l);
});

test("removing an item's title takes the whole item out, an emptied section goes with its heading, and no note is added", () => {
  const r = applyReportFixes(CITY_REPORT, ELSEWHERE_REMOVALS, { html: true });
  assert.equal(r.applied.length, 4);
  assert.deepEqual(r.noted, []);
  assert.equal(r.removed, 1);
  const text = htmlToText(r.body);
  for (const gone of ["Music Lovers Meetup", "港灣區", "tickets.example.com", "winter music festival", "Free events and festivals"]) assert.ok(!text.includes(gone), gone);
  for (const kept of ["Coming up in Far City", SYMPHONY.title, RECITAL.title, "from US$115", "A recital in the main hall."]) assert.ok(text.includes(kept), kept);
  assert.ok(!r.body.includes("Corrections from the final check") && !r.body.includes("Flagged by the final check"));
  assert.ok(!r.body.includes("<h2 style=\"font-size:15px;margin:22px 0 4px 0;border-bottom:1px solid #ddd;padding-bottom:3px\"></h2>"), "no empty heading left");
});

test("the title alone is enough: the item's other lines go with it", () => {
  const r = applyReportFixes(CITY_REPORT, `${ELSEWHERE.title} →`, { html: true });
  assert.equal(r.removed, 1);
  assert.deepEqual(r.noted, []);
  assert.ok(!htmlToText(r.body).includes("winter music festival"));
});

test("a wrong figure in a line with a link is corrected inside its item, by its changed words", () => {
  const was = line("US$115");
  const r = applyReportFixes(CITY_REPORT, `${was} → ${was.replace("from US$115", "from US$95")}`, { html: true });
  assert.equal(r.applied.length, 1);
  assert.deepEqual(r.noted, []);
  assert.ok(r.body.includes("from US$95") && !r.body.includes("US$115"));
  assert.ok(r.body.includes('href="https://example.com/riverside/recital"'), "the link is untouched");
});

test("removing one line of an item keeps the item", () => {
  const r = applyReportFixes(CITY_REPORT, "A recital in the main hall. →", { html: true });
  assert.equal(r.removed, 0);
  assert.deepEqual(r.noted, []);
  const text = htmlToText(r.body);
  assert.ok(text.includes(RECITAL.title) && !text.includes("A recital in the main hall."));
});

test("a fix that cannot be placed is reported back and kept out of the email", () => {
  // Both items share the venue line's words: the span is in two items, so it is not placed.
  const r = applyReportFixes(CITY_REPORT, "Riverside Concert Hall, Symphony Hall, Far City → Riverside Concert Hall, Far City\nNo such line in this report → x", { html: true });
  assert.equal(r.applied.length, 0);
  assert.equal(r.noted.length, 2);
  assert.ok(!r.body.includes("Corrections from the final check"), "no note in the email");
  assert.equal(r.body.split("PM · Riverside Concert Hall, Symphony Hall, Far City ·").length - 1, 2, "both venue lines untouched");
});

test("a line the removed item shares word for word with a kept item stays in the kept item", () => {
  // The judge copies every line of the item it removes; one of them is also another item's line.
  const shared = ev({ title: "Harbour New Year Gala Concert", date: "2027-01-03", venue: "Pier Hall, Far City", url: "https://example.com/pier/gala",
    pick: { why: "A New Year concert by a fine orchestra." } });
  const kept = ev({ title: "Old Town Strings Evening", date: "2027-01-04", venue: "Old Town Hall, Far City", url: "https://example.com/oldtown/strings",
    pick: { why: "A New Year concert by a fine orchestra." } });
  const html = renderReport("Far City", [{ heading: "Coming up", items: [shared, kept] }]);
  const r = applyReportFixes(html, "Harbour New Year Gala Concert →\nA New Year concert by a fine orchestra. →", { html: true });
  assert.equal(r.removed, 1);
  assert.deepEqual(r.noted, []);
  const text = htmlToText(r.body);
  assert.ok(!text.includes("Harbour New Year Gala Concert"));
  assert.ok(text.includes("Old Town Strings Evening\n") && text.includes("A New Year concert by a fine orchestra."), "the kept item keeps its line");
  // A correction of words both items had was ambiguous before the cut: a note, never the kept copy.
  const c = applyReportFixes(html, "Harbour New Year Gala Concert →\nA New Year concert by a fine orchestra. → A New Year concert by a great orchestra.", { html: true });
  assert.equal(c.noted.length, 1);
  assert.ok(htmlToText(c.body).includes("Old Town Strings Evening") && !c.body.includes("<p style=\"font-size:13px;color:#444;margin:0 0 4px 0\">A New Year concert by a great orchestra.</p>"));
});

test("a marked block outside a report: items and sections from reportItem and the section marks", () => {
  const body = `<body><h1>Digest</h1>${SECTION_OPEN}<h2>Shows of the week</h2>${reportItem("<p><b>The Long Rehearsal Play</b><br>Fri · Main Stage</p>")}${reportItem("<p><b>Another Evening Show</b><br>Sat · Main Stage</p>")}${SECTION_CLOSE}</body>`;
  const r = applyReportFixes(body, "The Long Rehearsal Play →", { html: true });
  assert.equal(r.removed, 1);
  assert.ok(r.body.includes("Shows of the week") && r.body.includes("Another Evening Show") && !r.body.includes("Rehearsal"));
});

// ─── a report whose builder marks nothing (the 2026-12-06 morning brief) ───

// The morning brief's own shape: a bold title, then the rest of the line, then a link on its own line.
const BRIEF_LINE = (title, rest) => `<div style="font-size:14px;margin:10px 0 2px 0"><b>${title}</b> — ${rest}</div>\r\n<a href="https://example.com/${title.length}">https://example.com/${title.length}</a>`;
const UNMARKED_BRIEF = `<div style="max-width:640px">\r\n<h2>WEATHER (Springfield)</h2>\r\n<p>Today: 62°F high / 41°F low, MostlyCloudy<br>Now: 42°F, Cloudy<br><br>Rain today: 9pm–12am (rain, peak 76%)</p>\r\n<h2>EVENTS &amp; FESTIVALS</h2>\r\n${BRIEF_LINE("The Hall Choir", "Springfield Hall, 19:30. The Hall Choir's winter concert, 19:30, fits the week.")}\r\n${BRIEF_LINE("The Pier Brothers", "Pier Theatre, 18:00. The Pier Brothers' holiday comedy show at Pier Theatre, 7:00 PM.")}\r\n</div>`;

test("a correction that crosses the bold title of an unmarked line is placed in that line, with no note", () => {
  // The judge copied the whole line (title, rest) and the line is not one run of text in the HTML.
  const fixes = [
    "The Pier Brothers — Pier Theatre, 18:00. The Pier Brothers' holiday comedy show at Pier Theatre, 7:00 PM. → The Pier Brothers — Pier Theatre. The Pier Brothers' holiday comedy show at Pier Theatre.",
    "Today: 62°F high / 41°F low, MostlyCloudy →",
    "Rain today: 9pm–12am (rain, peak 76%) → Rain tonight, starting around 11pm (peak 76%)",
  ].join("\n");
  const r = applyReportFixes(UNMARKED_BRIEF, fixes, { html: true });
  assert.equal(r.applied.length, 3);
  assert.deepEqual(r.noted, []);
  assert.ok(!r.body.includes("Corrections from the final check"));
  assert.ok(r.body.includes("<b>The Pier Brothers</b> — Pier Theatre. The Pier Brothers' holiday comedy show at Pier Theatre.</div>"));
  assert.ok(!r.body.includes("18:00") && !r.body.includes("7:00 PM"));
  assert.ok(r.body.includes("Rain tonight, starting around 11pm (peak 76%)") && !r.body.includes("62°F"));
  assert.ok(r.body.includes("The Hall Choir's winter concert, 19:30"), "the other line is untouched");
  assert.ok(r.body.includes('href="https://example.com/17"'), "the link is untouched");
});

test("a line that is in two blocks of an unmarked report is still not placed", () => {
  const body = `<body><div><b>Hall Choir</b> — Springfield Hall, 19:30. A winter concert, 19:30.</div><div><b>Hall Choir</b> — Springfield Hall, 19:30. A winter concert, 19:30.</div></body>`;
  const r = applyReportFixes(body, "Hall Choir — Springfield Hall, 19:30. A winter concert, 19:30. → Hall Choir — Springfield Hall. A winter concert.", { html: true });
  assert.equal(r.applied.length, 0);
  assert.equal(r.noted.length, 1);
  assert.equal(r.body.split("<div><b>Hall Choir</b> — Springfield Hall, 19:30. A winter concert, 19:30.</div>").length - 1, 2, "both lines untouched");
});

test("a line that crosses two blocks is not placed, and its words are not guessed at", () => {
  const body = `<body><div><b>Hall Choir</b></div><div>Springfield Hall, 19:30. A winter concert, 19:30.</div></body>`;
  const r = applyReportFixes(body, "Hall Choir Springfield Hall, 19:30. A winter concert, 19:30. → Hall Choir Springfield Hall. A winter concert.", { html: true });
  assert.equal(r.applied.length, 0);
  assert.equal(r.noted.length, 1);
});

test("a marked report: a line outside its marked items is placed by its block", () => {
  const body = `<body><p><b>Heads up</b> — the pass renews Friday, 9:00 AM. Bring the card.</p>${SECTION_OPEN}<h2>Shows</h2>${reportItem("<p><b>The Long Play</b><br>Fri · Main Stage</p>")}${SECTION_CLOSE}</body>`;
  const r = applyReportFixes(body, "Heads up — the pass renews Friday, 9:00 AM. Bring the card. → Heads up — the pass renews Monday, 9:00 AM. Bring the card.", { html: true });
  assert.equal(r.applied.length, 1);
  assert.deepEqual(r.noted, []);
  assert.ok(r.body.includes("<b>Heads up</b> — the pass renews Monday, 9:00 AM. Bring the card."));
  assert.ok(r.body.includes("The Long Play"));
});

test("the block scan survives comments, scripts, unclosed and nested tags", () => {
  const body = `<body><!-- <div>not a block</div> --><script>var s = "<div>nope</div>";</script><div><div><b>Outer</b> — Inner line one, 8:00 PM.</div> loose words after<p>never closed</div><div>Done — the final check line, 6:00 PM. Last words.</div></body>`;
  const r = applyReportFixes(body, "Done — the final check line, 6:00 PM. Last words. → Done — the final check line. Last words.", { html: true });
  assert.equal(r.applied.length, 1);
  assert.deepEqual(r.noted, []);
  assert.ok(r.body.includes("<div>Done — the final check line. Last words.</div>"));
  assert.ok(r.body.includes("var s = \"<div>nope</div>\";"), "the script is untouched");
});

// ─── a withdrawn correction still reaches the reader ─────────────────────

const withdrawn = (extra = {}, trueNote = "Overnight line cast the user as the guest; the email shows the user's household is the host.") =>
  ({ verdict: "send", checks: { true: trueNote, rewrite_check: { added_claim: true, added: ["wrote to the guest"], contradicted: [], withdrawn: "old → new", ...extra } } });

test("a withdrawn correction of a line the reviewer found wrong becomes a flag", () => {
  const f = withdrawnFinding(withdrawn());
  assert.ok(f && f.includes("cast the user as the guest"));
  const out = flagReport(HTML, f, { html: true });
  assert.ok(out.startsWith("<html><body><div "));
  assert.ok(out.includes("Flagged by the final check before this was sent (not corrected)"));
  assert.ok(out.includes("<p>Dana, your host, says the stay ends Friday.</p>"), "the report's own text is untouched");
});

test("no flag when nothing was withdrawn, the note is ok, or the records contradict the note", () => {
  assert.equal(withdrawnFinding({ checks: { true: "problem" } }), null);
  assert.equal(withdrawnFinding(withdrawn({}, "ok: all matches")), null);
  assert.equal(withdrawnFinding(withdrawn({ contradicted: ["the claim"] })), null);
  assert.equal(withdrawnFinding(null), null);
  assert.equal(flagReport(HTML, null, { html: true }), HTML);
});

// ─── the second review ────────────────────────────────────────────────────

test("partsLeft keeps clean, non-empty strings", () => {
  assert.deepEqual(partsLeft({ unchecked: [" the overnight email line ", "", null, "weather"] }), ["the overnight email line", "weather"]);
  assert.deepEqual(partsLeft({}), []);
  assert.deepEqual(partsLeft(null), []);
});

test("the second pass's corrections are merged with the first's", () => {
  const first = { verdict: "rewrite", message: "old task → done task", reason: "stale task", checks: { true: "task stale" }, sources: ["chat"], unchecked: ["overnight email"] };
  const second = { verdict: "rewrite", message: "Dana, your host → Dana, hosting a guest", reason: "wrong role", checks: { true: "overnight line cast the user as the guest" }, sources: ["gmail 1"], unchecked: [] };
  const m = mergeSecond(first, second, ["overnight email"]);
  assert.equal(m.verdict, "rewrite");
  assert.equal(m.message, "old task → done task\nDana, your host → Dana, hosting a guest");
  assert.deepEqual(m.sources, ["chat", "gmail 1"]);
  assert.ok(m.checks.true.includes("task stale") && m.checks.true.includes("cast the user as the guest"));
  assert.deepEqual(m.unchecked, []);
  assert.equal(m.checks.second_review.verdict, "rewrite");
});

test("a second pass that finds nothing leaves the first pass's verdict", () => {
  const first = { verdict: "send", reason: "fine", checks: { true: "ok" }, unchecked: ["weather"] };
  const second = { verdict: "send", reason: "weather matches", checks: { true: "ok" }, unchecked: [] };
  const m = mergeSecond(first, second, ["weather"]);
  assert.equal(m.verdict, "send");
  assert.equal(m.message, undefined);
  assert.deepEqual(m.unchecked, []);
});

test("a second pass that could not run keeps the first result and records why", () => {
  const first = { verdict: "rewrite", message: "a → b", reason: "x", checks: { true: "a is wrong" }, unchecked: ["news"] };
  const m = mergeSecond(first, null, ["news"], { error: "no time left" });
  assert.equal(m.verdict, "rewrite");
  assert.equal(m.message, "a → b");
  assert.deepEqual(m.unchecked, ["news"]);
  assert.equal(m.checks.second_review.error, "no time left");
});

test("the second judge is told what to verify and what is already found", () => {
  const b = secondReviewBlock(["the Airbnb line"], { reason: "stale task", checks: { true: "task stale" } });
  assert.ok(b.includes("- the Airbnb line"));
  assert.ok(b.includes("stale task"));
  assert.ok(b.includes("gog gmail get"));
});

// ─── through the gate: a report's rewrite arrives as corrections that apply ──

const dir = mkdtempSync(path.join(tmpdir(), "rfx-"));
process.env.SPEAK_GATE_LIVE = "1";
process.env.SPEAK_GATE_REVIEW_SINK = path.join(dir, "reviews.jsonl");
function fakeJudge(result) {
  const f = path.join(dir, `judge-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(f, `process.stdin.resume();process.stdin.on("end",()=>console.log(${JSON.stringify(JSON.stringify(result))}));`);
  process.env.SPEAK_GATE_BIN = f;
}
const { gateOutbound } = await import("../lib/speak-gate-live.mjs");

test("a report the gate corrects is delivered with the correction applied, never held", async () => {
  fakeJudge({ verdict: "rewrite", message: "Dana, your host, says the stay ends Friday. → Dana told Sam, a guest, that the stay ends Friday.", reason: "wrong role", checks: { true: "wrong role" }, unchecked: [] });
  const g = await gateOutbound({ message: "Dana, your host, says the stay ends Friday.", channel: "email", kind: "report", sender: "chief-of-staff" });
  assert.equal(g.deliver, true);
  assert.equal(g.verdict, "rewrite");
  const fx = applyReportFixes(HTML, g.text, { html: true });
  assert.equal(fx.applied.length, 1);
  assert.ok(fx.body.includes("Dana told Sam, a guest"));
});

test("a removal that copies an item shown twice takes both copies out", () => {
  const card = reportItem("<div>Daily Letter Commentary</div><div>letters.example</div>");
  const body = `<body>${SECTION_OPEN}${reportItem("<h2>Daily Letter</h2><p>Rates rose sharply this week.</p>")}${card}${card}${SECTION_CLOSE}</body>`;
  const r = applyReportFixes(body, "Daily Letter Commentary →", { html: true });
  assert.equal(r.removed, 2);
  assert.deepEqual(r.noted, []);
  const text = htmlToText(r.body);
  assert.ok(!text.includes("Daily Letter Commentary") && text.includes("Rates rose sharply"));
});

test("a second pass that says drop holds the message, even after a first-pass send", () => {
  const first = { verdict: "send", reason: "looks fine", checks: { true: "ok" }, unchecked: ["lodging rows"] };
  const second = { verdict: "drop", reason: "the premise is false: the user is at home", checks: { true: "no lodging needed at home" }, unchecked: [] };
  const m = mergeSecond(first, second, ["lodging rows"]);
  assert.equal(m.verdict, "drop");
  assert.equal(m.message, undefined);
  assert.ok(m.reason.includes("Second review: the premise is false"));
  const r = mergeSecond({ ...first, verdict: "rewrite", message: "a → b" }, { ...second, verdict: "resolve", research_plan: "ask" }, ["x"]);
  assert.equal(r.verdict, "resolve");
  assert.equal(r.research_plan, "ask");
  assert.equal(r.message, undefined);
});
