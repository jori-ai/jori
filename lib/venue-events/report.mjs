// venue-events/report.mjs — a scheduled entertainment REPORT over one metro.
//
// A watch lane (lanes.mjs) mails only what it has never evaluated. A report is
// a standing weekly read of a whole region: what is on in the next days, what
// is worth booking this month, what was newly announced further out, and the
// free events and festivals — every item with date, time, venue, price and a
// booking link. Same store (venue-ingest), same model-for-taste / code-for-
// everything-else split as the lanes:
//
//   store rows for the report's groups (+ ONE capped web-search call over the
//   venues and listing sites no feed covers) → code: drop cancelled, past,
//   dates the travel timeline puts the user elsewhere; collapse repeat
//   listings (one show on many nights = one row with its run) → window
//   buckets → ONE tool-less model call picks per section against the taste
//   profile and drops the routine (club DJ nights, children's shows, a
//   residency already listed) → availability → code renders + delivers.
//
// Config: agent/local/config/venue-report.json
//   reports_file  private JSON file(s) {reports: {...}} (venue names stay out of
//                 the config the kernel guard derives tokens from)
//   reports       {<name>: report config}; per report:
//     metro            the metro every row is gated against (travel in-city)
//     groups[]         store groups to read (venue-events sources' groups)
//     assume_present   true: a date the travel timeline does not know counts as
//                      "in the metro" (the user's base); false: needs a yes
//     profile_files[]  markdown files spliced into the brief as {{profile}}
//     directory_file   the venue directory (markdown or JSON) the web search
//                      covers; spliced into its ask as {{directory}}
//     system           the ranking brief ({{profile}}, {{voice}})
//     web_search       {ask, max_searches} — ONE call; omit for none
//     listing_pages[]  {url, label, follow?, max_chars?} — city event guides and
//                      calendars (Time Out, the alt-weekly's "things to do this
//                      week", a tourism calendar). Each page is opened in the
//                      automation Chrome and ONE tool-less model call per page
//                      reads its events out. `follow` (text in a link) opens
//                      the first link on the page that carries it instead —
//                      for a weekly article whose URL changes every week.
//     windows          {week: 7, month: 30, ahead_from: 31, ahead_to: 180,
//                       free_to: 60, new_since_days: 8}
//     max_per_section  {week, month, ahead, free} (defaults 10/10/8/8)
//     max_candidates   rows the ranking call sees (default 400)
//     state_file       default data/<name>-report.json
//     deliver          {subject, heading, pointer, push, intent, also_to[], label}
//
// Sections (fixed keys; headings overridable in `sections`):
//   week   — next `week` days
//   month  — after that, through `month` days; a show already listed in an
//            earlier report is not listed here again (it comes back once, in
//            `week`, the week it is on)
//   ahead  — newly announced (first seen in the last `new_since_days`, or since
//            the last report) for dates `ahead_from`..`ahead_to` days out
//   free   — free events, festivals and fairs through `free_to` days
//
// While the user is away the report keeps coming, holding only dates the
// travel timeline puts them in the metro (a trip shows as a note in the email).
// Nothing left at all: nothing is sent.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { loadStore, eventsForGroups, readJson, writeJsonAtomic } from "./store.mjs";
import { slug, makeEvent, addDays, todayLocal } from "./normalize.mjs";
import { REPO } from "./fetchers.mjs";
import { readPrivateFiles } from "./config.mjs";
import { judge, SONNET, presenceByDate, availability, candidateRows } from "./watch.mjs";
import { sendHtmlEmail, labelDigest, pointerAndPush, escapeHtml } from "../digest-deliver.mjs";
import { fill, longDate } from "./lanes.mjs";
import { reportItem, SECTION_OPEN, SECTION_CLOSE } from "../report-fixes.mjs";

const require = createRequire(import.meta.url);
const { localConfig } = require("../instance.cjs");

export const SECTION_KEYS = ["week", "month", "ahead", "free"];
const DEFAULT_HEADINGS = {
  week: "This week",
  month: "Next 30 days",
  ahead: "Newly announced, worth booking early",
  free: "Free events and festivals",
};
const DEFAULT_WINDOWS = { week: 7, month: 30, ahead_from: 31, ahead_to: 180, free_to: 60, new_since_days: 8 };
const DEFAULT_MAX = { week: 10, month: 10, ahead: 8, free: 8 };
const DEFAULT_VOICE = "Write each `why` as one short, specific sentence a friend who knows the user's taste would say. No hype words, no exclamation marks, no emojis. Never invent facts that are not in the candidate row or the profile.";

/** The report config: venue-report.json plus its private reports_file(s). */
export function reportConfig() {
  const cfg = localConfig("venue-report", { reports_file: null });
  const files = readPrivateFiles(cfg.reports_file, "venue-report reports_file");
  return {
    voice: cfg.voice ?? files.map((f) => f.voice).find(Boolean) ?? DEFAULT_VOICE,
    reports: Object.assign({}, ...files.map((f) => f.reports || {}), cfg.reports || {}),
  };
}

function readText(file) {
  if (!file) return "";
  try { return fs.readFileSync(path.isAbsolute(file) ? file : path.join(REPO, file), "utf8"); } catch { return ""; }
}

const days = (from, to) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400e3);

/**
 * One show on many nights (a theater run, a weekly residency, a series) is one
 * row: the earliest upcoming date, with the run's last date and night count.
 * Keyed on title + venue (`run_key`, which is what a report remembers, so a
 * run stays known as its first nights pass): two venues with one act stay two rows.
 */
export function collapseRepeats(rows) {
  const by = new Map();
  for (const ev of [...rows].sort((a, b) => String(a.date).localeCompare(String(b.date)))) {
    const k = `${slug(ev.title)}|${slug(ev.venue)}`;
    const cur = by.get(k);
    if (!cur) { by.set(k, { ...ev, run_key: k, run_dates: 1, run_last: ev.date }); continue; }
    cur.run_dates += 1;
    if (ev.date && (!cur.run_last || ev.date > cur.run_last)) cur.run_last = ev.date;
    if (cur.price_min == null && ev.price_min != null) cur.price_min = ev.price_min;
  }
  return [...by.values()];
}

/**
 * Which sections a row may go in, by its date and when it was first seen.
 * `reported` = keys listed in an earlier report (month is skipped for them).
 */
export function windowsFor(ev, { today, w = DEFAULT_WINDOWS, newSince, reported = new Set() }) {
  if (!ev.date) return [];
  const d = days(today, ev.date);
  if (d < 0) return [];
  const known = reported.has(ev.run_key || ev.key);
  const out = [];
  if (d <= w.week) out.push("week");
  else if (d <= w.month && !known) out.push("month");
  const isNew = ev.first_seen && ev.first_seen >= newSince;
  if (d >= w.ahead_from && d <= w.ahead_to && isNew && !known) out.push("ahead");
  if (d <= w.free_to) out.push("free");
  return out;
}

function pickSchema() {
  return {
    type: "object", additionalProperties: false, required: ["picks"],
    properties: { picks: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["id", "section", "why"],
      properties: {
        id: { type: "string", description: "candidate id exactly as given (c1, c2, ...)" },
        section: { type: "string", enum: SECTION_KEYS, description: "one of the candidate's allowed sections" },
        why: { type: "string", description: "one short, specific sentence: why the user would want this one" },
      },
    } } },
  };
}

const RULES = `Sections: "week", "month", "ahead", "free". Each candidate lists the sections it may go in (allowed); put a pick only in one of those, and list each candidate at most once.
- "free" is only for an event that costs nothing to get in (price_min 0, or the row says free), or a festival, fair or street event.
- Leave out: routine nightclub DJ nights, children's and family shows (a morning or sensory-friendly / relaxed performance is usually one), a regular weekly residency or open mic, cover bands at a bar, conventions and trade shows, anything the profile rules out — unless it is genuinely special (a headliner, a one-off, a festival).
- The same show can come twice (a venue feed and a city guide); pick it once, preferring the row with a booking link and a price.
- Prefer variety across concerts, comedy, theater, classical, sports and the unusual.
- Fewer, better picks beat a full list; an empty section is fine.`;

/** Run one report end to end. → {picks, sent, reason} */
export async function runReport(name, rc, { dryRun = false, log = console.error, voice = DEFAULT_VOICE, deps = {} } = {}) {
  const run = deps.judge || judge;
  const presence = deps.presence || presenceByDate;
  const avail = deps.availability || availability;
  const send = deps.send || defaultSend;
  const today = deps.today || todayLocal();
  const w = { ...DEFAULT_WINDOWS, ...(rc.windows || {}) };
  const maxPer = { ...DEFAULT_MAX, ...(rc.max_per_section || {}) };
  const sf = rc.state_file || `data/${name}-report.json`;
  const stateFile = path.isAbsolute(sf) ? sf : path.join(REPO, sf);
  const state = readJson(stateFile, null) || { last_run: null, reported: [] };
  const store = deps.store || loadStore();
  if (!store.updated_at) return { picks: 0, reason: "no venue store yet (venue-ingest has not run)" };

  // 1. Rows: the store's, plus one capped web search over what no feed covers.
  let rows = eventsForGroups(store, rc.groups || [], { today, horizonDays: w.ahead_to })
    .filter((ev) => !["cancelled", "postponed", "offsale", "soldout", "sold_out"].includes(ev.status));
  if (rc.web_search?.ask) rows = rows.concat(await webRows(name, rc, { today, w, run, log }));
  if (rc.listing_pages?.length) rows = rows.concat(await pageRows(name, rc, { today, w, run, log, pageText: deps.pageText || pageText }));

  // 2. Dates the travel timeline puts the user elsewhere are dropped.
  // Every day of the month window is asked too, so the email can name a trip as
  // its own date range (two trips with home days between are two ranges).
  const monthDays = Array.from({ length: w.month + 1 }, (_, i) => addDays(today, i));
  const dates = [...new Set([...monthDays, ...rows.map((r) => r.date).filter(Boolean)])];
  const here = await presence(dates, rc.metro, { failOpen: rc.assume_present !== false });
  const awayDates = dates.filter((d) => !here.get(d)).sort();
  rows = rows.filter((r) => r.date && here.get(r.date));

  // 3. Repeat listings → one row; window buckets.
  const newSince = new Date(Math.min(
    Date.now() - w.new_since_days * 86400e3,
    state.last_run ? Date.parse(state.last_run) : Infinity,
  )).toISOString();
  const reported = new Set((state.reported || []).map((r) => r.key));
  const cands = collapseRepeats(rows)
    .map((ev) => ({ ...ev, allowed: windowsFor(ev, { today, w, newSince, reported }) }))
    .filter((ev) => ev.allowed.length)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .slice(0, rc.max_candidates || 400);
  log(`[${name}] rows ${rows.length}, candidates ${cands.length}, away dates ${awayDates.length}`);
  if (!cands.length) return { picks: 0, reason: "no candidates" };

  // 4. ONE ranking call.
  const crow = candidateRows(cands).map((r, i) => ({
    ...r,
    allowed: cands[i].allowed,
    ...(cands[i].run_dates > 1 ? { run_through: cands[i].run_last } : {}),
    ...(cands[i].area ? { area: cands[i].area } : {}),
    ...(cands[i].price_text ? { price: cands[i].price_text } : {}),
  }));
  const byId = new Map(crow.map((r, i) => [r.id, cands[i]]));
  const system = String(rc.system || "Pick the events the user would most want to hear about.\n\n{{profile}}\n\n{{voice}}")
    .replace(/\{\{profile\}\}/g, (rc.profile_files || []).map(readText).filter(Boolean).join("\n\n---\n\n")) // lang-regex-ok: our own template placeholder
    .replace(/\{\{voice\}\}/g, voice); // lang-regex-ok: our own template placeholder
  const caps = SECTION_KEYS.map((k) => `${k} ≤ ${maxPer[k]}`).join(", ");
  let res;
  try {
    res = await run({ model: rc.model || SONNET, effort: rc.effort || "medium", timeoutMs: 600000, system, schema: pickSchema(),
      prompt: `Today is ${today}. ${RULES}\nAt most: ${caps}.\nCandidates:\n${JSON.stringify(crow)}` });
  } catch (e) {
    log(`[${name}] model call failed: ${e.message}`);
    if (e.fatal) throw e;
    return { picks: 0, reason: `model failed: ${e.message}` };
  }
  const picked = [];
  const count = Object.fromEntries(SECTION_KEYS.map((k) => [k, 0]));
  for (const p of res?.picks || []) {
    const ev = byId.get(p.id);
    if (!ev || !ev.allowed.includes(p.section) || picked.some((x) => x.key === ev.key)) continue;
    if (count[p.section] >= maxPer[p.section]) continue;
    count[p.section]++;
    picked.push({ ...ev, pick: p });
  }

  // 5. Availability: sold out / cancelled out; unclear marked.
  const a = await avail(picked);
  const final = picked
    .filter((ev) => !["sold_out", "cancelled", "postponed"].includes(a.get(ev.key)))
    .map((ev) => ({ ...ev, doubleCheck: a.get(ev.key) === "unclear" }));
  log(`[${name}] picked ${picked.length}, after availability ${final.length}`);
  if (!final.length) return { picks: 0, reason: "nothing survived" };

  const headings = { ...DEFAULT_HEADINGS, ...(rc.sections || {}) };
  const d = rc.deliver || {};
  const vars = { date: longDate(today), n: final.length, s: final.length === 1 ? "" : "s" };
  const subject = fill(d.subject || `${name} — {date}`, vars);
  const html = renderReport(fill(d.heading || subject, vars), SECTION_KEYS.map((k) => ({ heading: headings[k], items: final.filter((p) => p.pick.section === k) })),
    { awayNote: rc.away_note === false ? "" : awayNote(awayDates, { today, w }), intro: rc.intro || "" });
  if (dryRun) return { picks: final.length, reason: "dry run", subject, html, items: final.map((p) => ({ section: p.pick.section, title: p.title, venue: p.venue, date: p.date, time: p.time, price: priceLabel(p), url: p.url, why: p.pick.why })) };

  send.email({ subject, html, alsoTo: (d.also_to || []).join(",") });
  if (d.label !== false) await send.label(subject);
  if (d.pointer) send.pointer({ pointer: fill(d.pointer, { ...vars, ...sectionCounts(final, headings) }), push: fill(d.push || "", vars), intent: d.intent || `${name}-report` });

  const now = new Date().toISOString();
  const keep = (state.reported || []).filter((r) => r.date && r.date >= today);
  writeJsonAtomic(stateFile, { last_run: now, reported: keep.concat(final.map((p) => ({ key: p.run_key || p.key, date: p.run_last || p.date, title: p.title, section: p.pick.section, at: now }))) });
  return { picks: final.length, sent: true, subject, keys: final.map((p) => p.key) };
}

function sectionCounts(final, headings) {
  return { summary: SECTION_KEYS.map((k) => [k, final.filter((p) => p.pick.section === k).length]).filter(([, n]) => n).map(([k, n]) => `${n} ${headings[k].toLowerCase()}`).join(", ") };
}

/** A trip inside the report's near windows, as one line ("You're away Dec 23 – Jan 14, so those dates are left out."). */
export function awayNote(awayDates, { today, w = DEFAULT_WINDOWS }) {
  const near = [...awayDates].filter((d) => days(today, d) <= w.month).sort();
  if (!near.length) return "";
  const fmt = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  // Consecutive days form one trip; a gap of a day or more starts the next.
  const ranges = [];
  for (const d of near) {
    const last = ranges[ranges.length - 1];
    if (last && days(last[1], d) === 1) last[1] = d;
    else ranges.push([d, d]);
  }
  const parts = ranges.map(([a, b]) => (a === b ? fmt(a) : `${fmt(a)} – ${fmt(b)}`));
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  return `By the travel plan you're away ${list}, so shows on those dates are left out.`;
}

export function priceLabel(ev) {
  if (ev.price_text) return ev.price_text;
  if (ev.price_min === 0) return "Free";
  if (ev.price_min != null) return `from $${Math.round(ev.price_min)}`;
  return "price on the booking page";
}

function timeLabel(ev) {
  if (!ev.time) return "";
  const [h, m] = ev.time.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}

function dateLabel(ev) {
  const day = longDate(ev.date);
  if (ev.run_dates > 1 && ev.run_last && ev.run_last !== ev.date) return `${day} (runs through ${longDate(ev.run_last)})`;
  return day;
}

export function renderReport(title, sections, { awayNote: note = "", intro = "" } = {}) {
  const font = "font-family:-apple-system,Segoe UI,Arial,sans-serif";
  const parts = [`<div style="${font};max-width:660px;color:#1a1a1a">`, `<h1 style="font-size:19px;margin:0 0 8px 0">${escapeHtml(title)}</h1>`];
  if (intro) parts.push(`<p style="font-size:13px;color:#555;margin:0 0 10px 0">${escapeHtml(intro)}</p>`);
  if (note) parts.push(`<p style="font-size:13px;color:#555;margin:0 0 10px 0">${escapeHtml(note)}</p>`);
  // Each section and each item is marked (lib/report-fixes.mjs), so the final
  // check's "take this item out" removes the whole item, and a section it
  // empties goes with its heading, instead of a note on top of the email.
  for (const s of sections) {
    if (!s.items.length) continue;
    parts.push(SECTION_OPEN, `<h2 style="font-size:15px;margin:22px 0 4px 0;border-bottom:1px solid #ddd;padding-bottom:3px">${escapeHtml(s.heading)}</h2>`);
    for (const ev of s.items) {
      const when = [dateLabel(ev), timeLabel(ev)].filter(Boolean).join(", ");
      const where = [ev.venue, ev.area].filter(Boolean).join(", ");
      const link = ev.url ? ` · <a href="${escapeHtml(ev.url)}">Book</a>` : "";
      const check = ev.doubleCheck ? " · check availability" : "";
      parts.push(reportItem(`<p style="font-size:14px;margin:12px 0 2px 0"><b>${escapeHtml(ev.title)}</b><br>${escapeHtml(when)} · ${escapeHtml(where)} · ${escapeHtml(priceLabel(ev))}${link}${escapeHtml(check)}</p>
<p style="font-size:13px;color:#444;margin:0 0 4px 0">${escapeHtml(ev.pick.why)}</p>`));
    }
    parts.push(SECTION_CLOSE);
  }
  parts.push("</div>");
  return parts.join("\n");
}

/** ONE capped web-search call over the directory's no-feed venues and the listing sites. */
async function webRows(name, rc, { today, w, run, log }) {
  const ws = rc.web_search;
  const max = ws.max_searches || 12;
  const ask = String(ws.ask).replace(/\{\{directory\}\}/g, readText(rc.directory_file)); // lang-regex-ok: our own template placeholder
  let res;
  try {
    res = await run({
      model: SONNET, effort: "low", webSearch: true, timeoutMs: 900000,
      system: `You look up announced upcoming events. Use at most ${max} web searches in total. Report only events you saw on a page in this session with a specific date and venue: never a guess, an estimated or past date, or an undated rumour. Give the event's booking page (or its own page) as url, and the price as the page states it ("Free", "$25", "$30–$85"), or empty when it gives none.`,
      prompt: `Today is ${today}. Look for events from ${today} through ${addDays(today, w.month)}, plus festivals and newly announced major shows through ${addDays(today, w.ahead_to)}. ${ask}`,
      schema: EVENTS_SCHEMA,
    });
  } catch (e) { log(`[${name}] web search failed: ${e.message}`); if (e.fatal) throw e; return []; }
  return modelRows(res?.events, { key: `web-${name}`, city: rc.metro }, today);
}

export const EVENTS_SCHEMA = { type: "object", additionalProperties: false, required: ["events"], properties: { events: { type: "array", items: {
  type: "object", additionalProperties: false, required: ["title", "date", "time", "venue", "area", "price", "url", "category"],
  properties: { title: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" }, time: { type: "string", description: "HH:MM, or empty" },
    venue: { type: "string" }, area: { type: "string", description: "town or neighborhood" }, price: { type: "string" }, url: { type: "string" },
    category: { type: "string", enum: ["music", "comedy", "theater", "classical", "dance", "sports", "festival", "film", "arts", "other"] } } } } } };

/** A model's event list → store-shaped rows (dated, not past). */
export function modelRows(events, src, today) {
  const now = new Date().toISOString();
  return (events || [])
    .map((x) => {
      const ev = makeEvent(src, { title: x.title, date: x.date, time: x.time || null, venue: x.venue, url: x.url, category: x.category, price_min: /^free$/i.test(String(x.price).trim()) ? 0 : null }, today); // lang-regex-ok: the schema asks the model to write exactly "Free"
      return ev && { ...ev, area: x.area || null, price_text: x.price || null, first_seen: now };
    })
    .filter((ev) => ev && ev.date && ev.date >= today);
}

// In-page action: the page's visible text and its links (text → href).
const PAGE_TEXT_ACTION = `({ execute: async (p) => {
  const links = [...document.querySelectorAll("a[href]")].map((a) => ({ text: (a.innerText || "").trim().slice(0, 140), href: a.href }))
    .filter((l) => l.text && /^https?:/.test(l.href));
  return { text: (document.body.innerText || "").slice(0, p.max), links: links.slice(0, 600) };
} })`;

/** A page's visible text + links, read in the automation Chrome. */
export async function pageText(url, { max = 60000 } = {}) {
  const { runActionCdp } = await import(path.join(REPO, "browsing-skills/tools/cdp-runner.mjs"));
  const res = await runActionCdp({ url, actionBlock: PAGE_TEXT_ACTION, params: { max }, settleMs: 4000, loadTimeoutMs: 25000, evalTimeoutMs: 60000 });
  if (!res?.ok) throw new Error(res?.error || "page read failed");
  const r = res.result;
  const t = r?.content?.[0]?.text;
  return t ? JSON.parse(t) : r;
}

/**
 * The listing pages (city guides, calendars): each page read in the browser,
 * then ONE tool-less model call per page lists its dated events. A page that
 * fails is logged and skipped; the rest still count.
 */
export async function pageRows(name, rc, { today, w, run, log, pageText: read }) {
  const until = addDays(today, w.ahead_to);
  const one = async (pg) => {
    const rows = await readListingPage(pg, { today, until, run, read, metro: rc.metro });
    log(`[${name}] ${pg.label || pg.url}: ${rows === null ? "no link to follow" : `${rows.length} events`}`);
    return rows || [];
  };
  const out = [];
  const pages = rc.listing_pages;
  for (let i = 0; i < pages.length; i += 3) {
    const batch = await Promise.allSettled(pages.slice(i, i + 3).map(one));
    batch.forEach((b, j) => {
      if (b.status === "fulfilled") out.push(...b.value);
      else { log(`[${name}] ${pages[i + j].label || pages[i + j].url} failed: ${b.reason?.message}`); if (b.reason?.fatal) throw b.reason; }
    });
  }
  return out;
}

/**
 * One listing page ({url, label, follow?, max_chars?, venue?}) → its dated
 * events between today and `until`, as store rows. Throws when the page cannot
 * be read or the model call fails; null when `follow` finds no link.
 */
export async function readListingPage(pg, { today, until, run = judge, read = pageText, metro = null, key = null, cityName = null }) {
  let page = await read(pg.url, { max: pg.max_chars || 60000 });
  if (pg.follow) {
    // Navigation, not meaning: the config names the words of the link to open
    // (a weekly article's title), and the first link carrying them is opened.
    const want = String(pg.follow).toLowerCase();
    const hit = (page.links || []).find((l) => l.text.toLowerCase().includes(want));
    if (!hit) return null;
    page = await read(hit.href, { max: pg.max_chars || 60000 });
    page.url = hit.href;
  }
  const pageUrl = page.url || pg.url;
  const links = (page.links || []).map((l) => `${l.text} -> ${l.href}`).join("\n").slice(0, 30000);
  const cityLine = cityName ? ` List only events that take place in ${cityName} or its suburbs; leave out events in any other city, even when the page lists them.` : "";
  const venueLine = pg.venue ? ` This is the calendar of one venue, ${pg.venue}: every event on it is at that venue unless the page says otherwise.` : "";
  const res = await run({
    model: SONNET, effort: "low", timeoutMs: 600000,
    system: `You read an event guide or calendar page and list the events it names that happen between ${today} and ${until}. Only events with a specific date on the page (a run of dates: list its first date in the window, and say "through <date>" in the title only if the page does). Never guess a date or a year: a page about "this week" or "this weekend" dates things in the week it covers. Leave out ads, newsletter boxes and links to other articles. The page may be in any language: write the title as the page gives it, with an English gloss in brackets when it is not in English. url: the event's own or booking link from the link list when one matches, else ${pageUrl}. price as the page states it ("Free", "$25", "¥180"), or empty.${venueLine}${cityLine}`,
    prompt: `Today is ${today}. Page: ${pg.label || ""} ${pageUrl}\n\nPage text:\n${page.text || ""}\n\nLinks on the page:\n${links}`,
    schema: EVENTS_SCHEMA,
  });
  return modelRows(res?.events, { key: key || `page-${slug(pg.label || pg.url)}`, city: metro, venue: pg.venue || null }, today);
}

const defaultSend = {
  email: (m) => sendHtmlEmail(m),
  label: (subject) => labelDigest(subject),
  pointer: (m) => pointerAndPush(m),
};
