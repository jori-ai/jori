// trip-review — right after reservations-push lands bookings in the trip app,
// read every trip they went into and tell the user what is wrong with it.
//
// One short review per incoming plan (the bookings that came from one email):
// which trip it went into (or that a new trip was started for it, visible only
// to the user), then the trip's issues, most serious first (lib/reservation-check.mjs,
// the app's own checks), or "No issues." Only plans the ingest created, changed
// or cancelled something for are reviewed: a re-sent booking it already had is
// not news. It goes to the user alone, never to anyone else,
// including others on the trip.
//
// Delivery (`review_via`): "email" (default) is one email per plan, `email-send
// --to me`. "chat" is a receipt in the user's chat for EVERY plan (the user
// wants to know that it was received, read correctly, and added to the correct
// trip with no issues or warnings): what came in, the trip it went to and how
// that trip's dates moved, then "No issues." or the issues. It is WRITTEN by
// the travel role from the raw facts (lib/trip-receipt.mjs: the agent gets the
// raw data and decides how to present it); the plain review text below is only
// the fallback when no model answers. It goes through the speak gate as intent
// `trip-review` with the facts as supporting data; the gate may correct it but
// never holds it.
// (Until then chat mode sent nothing for a clean review.)
//
// Pure half: plansFrom, rowFromBooking, reviewEmail. I/O half: reviewAfterPush.
// Config: agent/local/config/reservations-push.json `review: true` turns it on,
// `review_via` picks email or chat, `pet_name` names the pet in its messages.

import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { checkReservations, SEVERITY, dayOf } from "./reservation-check.mjs";
import { offsetsForWallClock } from "./flights-scan.mjs";

const require = createRequire(import.meta.url);
const NEWS = new Set(["created", "updated", "cancelled"]);
// Issues the app shows that are not news in an email about a booking.
const QUIET = new Set(["check_in", "live"]);
const SEV = { [SEVERITY.problem]: "Problem", [SEVERITY.warning]: "Check", [SEVERITY.info]: "Note" };
const MAX_ISSUES = 12;

const utcMs = (iso) => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? t : null; };

/** "2099-12-23 06:00" in `tz` → ISO instant; null when it cannot be read. */
export function zonedToIso(local, tz) {
  const m = String(local || "").match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/); // lang-regex-ok: the contract's local-time structure
  if (!m || !tz) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let offs;
  try { offs = offsetsForWallClock(tz, wall); } catch { return null; }
  const off = offs.length ? offs[0] : 0;
  return new Date(wall - off * 60000).toISOString();
}

/** A booking as sent to the ingest → the tc_reservations row it becomes (enough for the checks). */
export function rowFromBooking(b, result = {}) {
  const startsAt = b.starts_at ? new Date(utcMs(b.starts_at)).toISOString() : zonedToIso(b.starts_local, b.start_tz);
  const endsAt = b.ends_at ? new Date(utcMs(b.ends_at)).toISOString() : zonedToIso(b.ends_local, b.end_tz);
  const row = { ...b, id: result.id || b.id, trip_id: result.trip_id ?? b.trip_id ?? null, starts_at: startsAt, ends_at: endsAt };
  delete row.starts_local; delete row.ends_local;
  return row;
}

/**
 * The incoming plans in one push: bookings grouped by the email they came from,
 * only those the ingest created, changed or cancelled something for.
 */
/** The ingest's reply for each booking sent: by id, else by position. */
export function pairResults(send = [], results = []) {
  const byId = new Map((results || []).filter((r) => r && r.id).map((r) => [r.id, r]));
  return send.map((b, i) => byId.get(b.id) || (results[i] && !results[i].id ? results[i] : null) || null);
}

export function plansFrom(send = [], results = [], { all = false } = {}) {
  const plans = new Map();
  const paired = pairResults(send, results);
  send.forEach((b, i) => {
    const res = paired[i];
    if (!res || !res.ok || !(all || NEWS.has(res.action))) return;
    const key = b.source?.message_id || b.confirmation || res.id || b.id;
    const p = plans.get(key) || { key, subject: b.source?.subject || null, bookings: [] };
    p.bookings.push({ booking: b, result: res });
    plans.set(key, p);
  });
  return [...plans.values()];
}

function when(row) {
  const t = utcMs(row.starts_at);
  if (t == null) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: row.start_tz || undefined, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .format(new Date(t)).replace(",", "");
  } catch { return String(row.starts_at).slice(0, 16).replace("T", " "); }
}

function bookingLine(b, res, rows) {
  const row = rows.find((r) => r.id === res.id) || rowFromBooking(b, res);
  const title = row.title || b.title || res.id;
  const route = ["flight", "train", "ferry", "bus"].includes(row.kind) && row.end_place && (row.start_place?.code || row.start_place?.name) && !String(title).includes("→")
    ? ` ${row.start_place.code || row.start_place.name} → ${row.end_place.code || row.end_place.name}` : "";
  const what = { created: "added", cancelled: "cancelled", updated: "changed" }[res.action] || "already in the app";
  return `  - ${title}${route}${when(row) ? `, ${when(row)}` : ""} (${what})`;
}

/** A note from the app cut to its first sentence, so one issue stays one line. */
function brief(text, max = 160) {
  const t = String(text).replace(/\s+/g, " ").trim(); // lang-regex-ok: whitespace collapse, no meaning read
  const cut = t.indexOf(". ");
  const one = cut > 0 && cut < max ? t.slice(0, cut + 1) : t;
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

const prettyDay = (ymd) => {
  const t = utcMs(`${ymd}T00:00:00Z`);
  return t == null ? ymd : new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(t));
};

/**
 * The email for one plan. trips: {id: {id, name, starts, ends, travellers}};
 * rowsByTrip: {id: [tc_reservations rows]}; created: trip ids the ingest made for it.
 */
/** One line for a trip the ingest stretched, shrank or could not change (its `trip_changes`). */
export function tripChangeLine(c, trips = {}) {
  const name = trips[c.trip_id]?.name || c.trip_id;
  const span = (d) => (Array.isArray(d) && d.length === 2 ? `${prettyDay(d[0])} to ${prettyDay(d[1])}` : "");
  if (c.change === "stretched") return `${name} now runs ${span(c.to)} (was ${span(c.from)}), to hold this booking.`;
  if (c.change === "shrunk") return `${name} now runs ${span(c.to)} (was ${span(c.from)}).`;
  if (c.change === "flagged") return c.note ? `Not moved: ${c.note}` : `${name} is locked, so its dates were left as they are.`;
  return null;
}

export function reviewEmail(plan, { trips = {}, rowsByTrip = {}, created = new Set(), now = Date.now(), petName, isHome = null, changes = [] } = {}) {
  const tripIds = [...new Set(plan.bookings.map((x) => x.result.trip_id).filter(Boolean))];
  const allRows = tripIds.flatMap((id) => rowsByTrip[id] || []);
  const firstRow = allRows.find((r) => r.id === plan.bookings[0].result.id) || {};
  const first = { ...firstRow, ...Object.fromEntries(Object.entries(plan.bookings[0].booking).filter(([, v]) => v != null)) };
  const label = [first.provider, first.confirmation].filter(Boolean).join(" ") || first.title || "A booking";
  const cancelled = plan.bookings.every((x) => x.result.action === "cancelled");
  const lines = [];
  lines.push(`${cancelled ? "Cancelled" : "From"} ${plan.subject ? `"${plan.subject}"` : label}:`);
  for (const { booking, result } of plan.bookings) lines.push(bookingLine(booking, result, allRows));
  let total = 0;
  const findings = []; // the same issues as data, for the receipt writer (lib/trip-receipt.mjs)
  let attention = 0; // problems and checks: what is worth the user's attention (a note alone is not)
  const names = [];
  if (!tripIds.length) {
    lines.push("", "No trip holds these dates, so it was saved without one.");
  }
  for (const id of tripIds) {
    const t = trips[id] || { id, name: id };
    names.push(t.name || id);
    lines.push("", `Trip: ${t.name || id}${t.starts ? `, ${prettyDay(t.starts)} to ${prettyDay(t.ends)}` : ""}.`);
    if (created.has(id)) lines.push("This is a new trip, started from this booking. Only you can see it until you share it.");
    const mine = new Set(plan.bookings.map((x) => x.result.id));
    for (const c of changes || []) if (c && c.trip_id === id && (!c.booking || mine.has(c.booking))) { const l = tripChangeLine(c, trips); if (l) lines.push(l); }
    const issues = checkReservations(rowsByTrip[id] || [], {
      starts: t.starts, ends: t.ends, travellers: (t.travellers || []).filter((p) => p && p.id).map((p) => ({ id: p.id, name: p.name || p.id })), now, petName, isHome,
    }).filter((i) => !QUIET.has(i.kind));
    // trip_id, kind, sev, date and reservation_ids are for the app's review row (reviewRows);
    // the receipt writer sees only id, trip, severity, title and detail (receiptFacts).
    for (const i of issues) findings.push({ id: findings.length + 1, trip: t.name || id, severity: SEV[i.severity], title: i.title, detail: i.detail || undefined,
      trip_id: id, kind: i.kind, sev: i.severity, date: i.date || null, reservation_ids: i.reservation_ids || [] });
    total += issues.length;
    attention += issues.filter((i) => i.severity >= SEVERITY.warning).length;
    if (!issues.length) { lines.push("No issues."); continue; }
    lines.push(issues.length === 1 ? "One thing to look at:" : `${issues.length} things to look at, most serious first:`);
    issues.slice(0, MAX_ISSUES).forEach((i, n) => lines.push(`  ${n + 1}. ${SEV[i.severity]}: ${i.title}${i.detail ? `. ${brief(i.detail)}` : ""}`));
    if (issues.length > MAX_ISSUES) lines.push(`  …and ${issues.length - MAX_ISSUES} more in the app's Reservations tab.`);
  }
  const where = names.length ? ` → ${names.join(", ")}` : "";
  const verdict = !tripIds.length ? "no trip" : total ? `${total} issue${total === 1 ? "" : "s"}` : "no issues";
  return { subject: `${cancelled ? "Cancelled" : "Booking"}: ${label}${where} (${verdict})`, text: lines.join("\n") + "\n", trips: tripIds, issues: total, attention, findings };
}

/** In chat mode: does this review need the user? A problem or a check, or a booking no trip holds. */
export function needsAttention(mail) {
  return !mail.trips.length || mail.attention > 0;
}

/** A place → is it one of the user's home metros (agent/local/config/travel.json
 *  `home_metros`, read through lib/presence.js)? null when no home is set. */
export function homeCheck(presence = null) {
  let P = presence;
  try { P = P || require("./presence.js"); } catch { return null; }
  if (!P || !P.HOME_METROS || !P.HOME_METROS.size) return null;
  return (place) => {
    if (!place) return false;
    const metros = [P.metroFromAirport(place.code), P.normalizeMetro(place.city), P.normalizeMetro(place.name)].filter(Boolean);
    return metros.some((m) => P.HOME_METROS.has(m));
  };
}

// ── I/O ─────────────────────────────────────────────────────────────────────

/**
 * After a push: read the affected trips (a dry run reads the app as it is and
 * lays the planned bookings over it), write one email per plan and send it to
 * the user, or print it when dryRun / print. Returns [{subject, text, sent}].
 * Never throws: the caller only logs.
 */
export async function reviewAfterPush(out, { dryRun = false, print = false, sources = null, now = Date.now(), fetchImpl = fetch, log = () => {}, sendEmail = sendToUser, sendChat = sendToChat, config = null, writeReceipt = null, judge = null } = {}) {
  try {
    const { localConfig, supabaseUrl } = require("./instance.cjs");
    const cfg = config || localConfig("reservations-push", { review: false, review_via: "email", pet_name: "" });
    const viaChat = cfg.review_via === "chat";
    if (!cfg.review && !dryRun && !print) return [];
    // Asked about particular emails (--sources): reviewed even when the app already had them.
    let plans = plansFrom(out?.plan?.send, out?.results, { all: !!sources });
    if (sources) plans = plans.filter((p) => sources.has(p.key) || p.bookings.some((x) => sources.has(x.booking.source?.message_id)));
    if (!plans.length) return [];
    const created = new Set((out.trips_created || []).filter((t) => t && t.id && !t.error).map((t) => t.id));
    const tripIds = [...new Set(plans.flatMap((p) => p.bookings.map((x) => x.result.trip_id)).filter(Boolean))];
    const trips = Object.fromEntries((out.trips || []).map((t) => [t.id, t]));
    for (const t of out.trips_created || []) if (t?.id && !trips[t.id]) trips[t.id] = { id: t.id, name: t.name, starts: t.starts, ends: t.ends, travellers: [] };
    const rowsByTrip = {};
    const known = tripIds.filter((id) => !created.has(id) || !dryRun); // a trip a dry run would start is not in the app yet
    const db = appDb({ fetchImpl, supabaseUrl });
    if (known.length) {
      const get = db.get;
      const list = known.map(encodeURIComponent).join(",");
      for (const t of await get(`tc_trips?select=id,name,starts,ends,travellers&id=in.(${list})`)) trips[t.id] = t;
      const rows = await get(`tc_reservations?select=*&trip_id=in.(${list})&deleted=is.false`);
      for (const id of known) rowsByTrip[id] = rows.filter((r) => r.trip_id === id);
    }
    if (dryRun) {
      // Nothing was written: lay what the ingest would do over the app as it is.
      const paired = pairResults(out.plan.send, out.results);
      out.plan.send.forEach((b, i) => {
        const res = paired[i];
        // An unchanged booking changes nothing, and must not bring back a row the user deleted.
        if (!res?.ok || !res.trip_id || res.action === "unchanged") return;
        const list = (rowsByTrip[res.trip_id] = rowsByTrip[res.trip_id] || []);
        const at = list.findIndex((r) => r.id === res.id);
        const row = rowFromBooking(b, res);
        for (const k of Object.keys(row)) if (row[k] == null) delete row[k];
        if (at >= 0) list[at] = { ...list[at], ...row, title: list[at].title };
        else list.push(row);
      });
    }
    const mails = [];
    const write = writeReceipt || (viaChat ? (await import("./trip-receipt.mjs")).writeReceipt : null);
    const homeMetros = homeMetroList();
    for (const plan of plans) {
      const mail = reviewEmail(plan, { trips, rowsByTrip, created, now, petName: cfg.pet_name || undefined, isHome: homeCheck(), changes: out.trip_changes || [] });
      if (viaChat && write) await composeReceipt(mail, plan, { write, judge: judge || (!dryRun && !print ? (await import("./speak-gate-live.mjs")).judgeDry : null),
        trips, rowsByTrip, created, changes: out.trip_changes || [], homeMetros, now, log, show: dryRun || print });
      let sent = false;
      const quiet = false;
      if (dryRun || print) {
        log(`review (not sent${viaChat ? ", would go to chat" : ""}): ${viaChat ? chatText(mail) : `${mail.subject}\n${mail.text}`}`);
        if (viaChat && judge && mail.redrafted) {
          // The speak gate's judge on the redraft, as the send would ask it; nothing is delivered or recorded.
          const g = await judge({ message: chatText(mail), intent: "trip-review", channel: "chat", kind: "proactive", supporting_data: gateFacts(mail) }).catch(() => null);
          log(`gate (dry run): ${g ? `${g.verdict}${g.reason ? ` — ${String(g.reason).slice(0, 300)}` : ""}${g.verdict === "rewrite" && g.message ? `\n--- gate's version ---\n${g.message}` : ""}` : "no answer"}`);
        }
      }
      else if (viaChat) {
        sent = sendChat(mail);
        log(`review ${sent ? "sent to chat" : "NOT sent to chat (jori-send-curl failed)"}: ${mail.subject}`);
      } else {
        sent = sendEmail(mail);
        log(`review ${sent ? "emailed" : "NOT emailed (email-send failed)"}: ${mail.subject}`);
      }
      // The app's "Needs attention" list for each trip: what this review kept (reviewRows).
      const rows = reviewRows(mail, plan, { now });
      if (dryRun || print) for (const r of rows) log(`review row (not written): ${r.trip_id}: ${r.summary}${r.changes[0].to.length ? `\n${r.changes[0].to.map((x) => `  - ${x.severity}: ${x.title}`).join("\n")}` : ""}`);
      else if (rows.length) log(await writeReviewRows(rows, db).catch((e) => `review rows NOT written: ${String(e?.message || e).slice(0, 200)}`));
      mails.push({ ...mail, sent, quiet });
    }
    return mails;
  } catch (e) {
    log(`review failed: ${String(e?.message || e).slice(0, 300)}`);
    return [];
  }
}

/** The trip app's database (Supabase REST, service role): get(path) and post(table, rows). */
function appDb({ fetchImpl = fetch, supabaseUrl = null } = {}) {
  require("./load-env.js").loadEnv();
  const base = process.env.SUPABASE_URL || (supabaseUrl || require("./instance.cjs").supabaseUrl)();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  return {
    async get(p) {
      const res = await fetchImpl(`${base}/rest/v1/${p}`, { headers });
      if (!res.ok) throw new Error(`GET ${p.split("?")[0]}: HTTP ${res.status}`);
      return res.json();
    },
    async post(table, rows) {
      const res = await fetchImpl(`${base}/rest/v1/${table}`, { method: "POST", headers: { ...headers, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(rows) });
      if (!res.ok) throw new Error(`POST ${table}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    },
  };
}

/**
 * The receipt for one plan (chat mode): the writer reads the facts and judges each app
 * check (raised or false), the gate's judge reads the draft, and one redraft follows an
 * objection. Sets mail.facts, mail.receipt, mail.receiptIssues and mail.redrafted.
 */
export async function composeReceipt(mail, plan, { write, judge = null, trips, rowsByTrip, created, changes = [], homeMetros = [], now = Date.now(), log = () => {}, show = false }) {
  const { receiptFacts } = await import("./trip-receipt.mjs");
  mail.facts = receiptFacts(plan, { trips, rowsByTrip, created, changes, review: mail, homeMetros, today: new Date(now).toISOString().slice(0, 10) });
  const r = await write(mail.facts).catch((e) => ({ text: null, errors: [String(e?.message || e)] }));
  if (r.text) { mail.receipt = r.text; mail.receiptIssues = r.issues; log(`receipt written (${r.rung})`); }
  else log(`receipt: no model wrote it (${(r.errors || []).join("; ").slice(0, 200)}), sending the plain review`);
  // One redraft when the gate's judge objects: its reason goes back to the writer.
  if (mail.receipt && judge) {
    const g = await judge({ message: mail.receipt, intent: "trip-review", channel: "chat", kind: "proactive", supporting_data: gateFacts(mail) }).catch(() => null);
    const objection = g && g.verdict && g.verdict !== "send" && !String(g.reason || "").startsWith("gate_error") ? String(g.reason || g.message || "").trim() : "";
    log(`gate on the draft: ${g ? g.verdict : "no answer"}${objection ? ` — ${objection.slice(0, 300)}` : ""}`);
    if (show) log(`first draft:\n${mail.receipt}`);
    if (objection) {
      const r2 = await write(mail.facts, { draft: mail.receipt, objection }).catch(() => ({ text: null }));
      if (r2.text) { mail.receipt = r2.text; mail.receiptIssues = r2.issues; mail.redrafted = true; log(`receipt redrafted after the gate's objection (${r2.rung})`); }
    }
  }
  return mail;
}

// Checks the app has no kind for: it would show one as a clash. They stay in the receipt, not in its list.
const NOT_IN_APP = new Set(["time_unknown"]);
const camel = (s) => String(s).replace(/_([a-z])/g, (_, c) => c.toUpperCase()); // lang-regex-ok: snake_case id to the app's camelCase kind
const SEV_WORD = { [SEVERITY.problem]: "problem", [SEVERITY.warning]: "warning", [SEVERITY.info]: "info" };

/**
 * The issues this review keeps, per trip: every app check except one the receipt's
 * writer judged false (a night at home, a cancelled booking…), so the app's "Needs
 * attention" and the chat message agree. When no writer ran, the checks as they are.
 * Returns {tripId: {kept: [app issue], setAside: [{title, why}]}}.
 */
export function keptIssues(mail) {
  const verdicts = new Map((mail.receiptIssues || []).map((i) => [Number(i?.id), i]));
  const out = Object.fromEntries((mail.trips || []).map((id) => [id, { kept: [], setAside: [] }]));
  for (const f of mail.findings || []) {
    const t = out[f.trip_id];
    if (!t || NOT_IN_APP.has(f.kind)) continue;
    const v = verdicts.get(f.id);
    if (v && String(v.verdict) === "false") { t.setAside.push({ title: f.title, why: v.why ? String(v.why) : null }); continue; }
    t.kept.push({ key: [f.kind, f.date, ...(f.reservation_ids || [])].filter(Boolean).join(":"), kind: camel(f.kind), severity: SEV_WORD[f.sev] || "warning",
      title: f.title, detail: f.detail ?? null, date: f.date ?? null, reservation_ids: f.reservation_ids || [] });
  }
  return out;
}

/** One tc_reservation_events row of type "review" per trip the plan touched: the trip's whole
 *  "Needs attention" list (trip app, app/server/RESERVATIONS.md). */
export function reviewRows(mail, plan, { now = Date.now() } = {}) {
  const kept = keptIssues(mail);
  return Object.entries(kept).map(([tripId, { kept: list, setAside }]) => {
    const booking = plan.bookings.find((x) => x.result.trip_id === tripId)?.result.id || null;
    const n = list.length;
    const aside = setAside.length ? `; set aside ${setAside.map((a) => `${a.title}${a.why ? ` (${a.why})` : ""}`).join("; ")}` : "";
    return { trip_id: tripId, reservation_id: booking, at: new Date(now).toISOString(), source: "review", type: "review",
      summary: `Reviewed: ${n ? `${n} issue${n === 1 ? "" : "s"}` : "no issues"}${aside}`.slice(0, 1000), changes: [{ field: "issues", to: list }] };
  });
}

/** Insert the review rows. Resolves a log line; throws on an HTTP error. */
export async function writeReviewRows(rows, db) {
  await db.post("tc_reservation_events", rows);
  return `review rows written: ${rows.map((r) => `${r.trip_id} (${r.changes[0].to.length})`).join(", ")}`;
}

/**
 * Review whole trips with no booking email (a first fill, or after the rules change):
 * the same checks, writer and gate as an import, with nothing sent to chat. Writes each
 * trip's review row unless dryRun (`requireWriter`: and unless a model read the checks). Resolves [{trip_id, row, receipt, written}].
 */
export async function reviewTrips(ids, { dryRun = true, now = Date.now(), fetchImpl = fetch, log = () => {}, writeReceipt = null, judge = null, petName, requireWriter = false } = {}) {
  const db = appDb({ fetchImpl });
  const write = writeReceipt || (await import("./trip-receipt.mjs")).writeReceipt;
  const ask = judge === false ? null : judge || (await import("./speak-gate-live.mjs")).judgeDry;
  const out = [];
  for (const id of ids) {
    const [t] = await db.get(`tc_trips?select=id,name,starts,ends,travellers&id=eq.${encodeURIComponent(id)}`);
    if (!t) { log(`${id}: no such trip`); continue; }
    const rows = await db.get(`tc_reservations?select=*&trip_id=eq.${encodeURIComponent(id)}&deleted=is.false`);
    // No email here: the trip's latest-starting live booking stands in as "the booking".
    const anchor = rows.filter((r) => r.status !== "cancelled").sort((a, b) => String(b.starts_at || "").localeCompare(String(a.starts_at || "")))[0];
    const plan = { key: `review:${id}`, subject: `Review of ${t.name || id}`, bookings: [{ booking: {}, result: { ok: true, id: anchor?.id || null, trip_id: id, action: "unchanged" } }] };
    const ctx = { trips: { [id]: t }, rowsByTrip: { [id]: rows }, created: new Set(), changes: [] };
    const mail = reviewEmail(plan, { ...ctx, now, petName, isHome: homeCheck() });
    await composeReceipt(mail, plan, { write, judge: ask, ...ctx, homeMetros: homeMetroList(), now, log, show: dryRun });
    const [row] = reviewRows(mail, plan, { now });
    log(`${id}: ${row.summary}${row.changes[0].to.map((x) => `\n  - ${x.severity}: ${x.title}`).join("")}`);
    // requireWriter: with no model reading the checks, the list would be the raw checks (a night at home, a clash the reader would
    // set aside), so the trip keeps its last reviewed list rather than getting a noisier one.
    if (!dryRun && requireWriter && !mail.receipt) { log(`${id}: review row NOT written: no model read the checks`); out.push({ trip_id: id, row, receipt: null, written: false }); continue; }
    if (!dryRun) log(await writeReviewRows([row], db));
    out.push({ trip_id: id, row, receipt: mail.receipt || null, written: !dryRun });
  }
  return out;
}

/** To the user's own address only (`me`, resolved by email-send), never anyone else. */
export function sendToUser(mail) {
  const { installRoot } = require("./root.cjs");
  const r = spawnSync(path.join(installRoot(), "bin", "email-send"), ["--to", "me", "--subject", mail.subject, "--body", mail.text],
    { encoding: "utf8", timeout: 120000 });
  return r.status === 0;
}

/** The chat message: the receipt the travel role wrote, else the plain review (chatPlain). */
export function chatText(mail) {
  return mail.receipt || chatPlain(mail);
}

/** The facts the receipt was written from, flat, for the speak gate (--gate-facts-json). */
export function gateFacts(mail) {
  const f = mail.facts || {};
  const flat = {};
  for (const [k, v] of Object.entries(f)) flat[k] = typeof v === "object" ? JSON.stringify(v) : v;
  if (mail.receiptIssues) flat.writer_issue_verdicts = JSON.stringify(mail.receiptIssues);
  // The gate's memory may still hold the older quiet rule; the standing ask that replaced it.
  flat.standing_request = "When a new itinerary is ingested from email, alert me in chat every time: that it was received, read correctly and added to the correct trip with no issues or warnings, and any potential issues. (This replaces the earlier rule of staying quiet when a review is clean.)";
  return flat;
}

/** The home metros (agent/local/config/travel.json), for the receipt writer. */
function homeMetroList() {
  try { const P = require("./presence.js"); return [...(P.HOME_METROS || [])]; } catch { return []; }
}

/** The plain receipt: a first line that says it was read and filed, then the review. */
export function chatPlain(mail) {
  const head = !mail.trips.length ? "Booking received and read, but no trip holds its dates."
    : mail.issues ? "Booking received, read and filed. Worth a look:" : "Booking received, read and filed. No issues.";
  return `${head}\n${mail.subject}\n\n${mail.text}`.trim();
}

/** To the user's chat: the receipt (chatText), for every plan. */
export function sendToChat(mail) {
  const { installRoot } = require("./root.cjs");
  const r = spawnSync(path.join(installRoot(), "bin", "jori-send-curl"),
    ["--intent", "trip-review", "--evidence-as-of", "live", ...(mail.facts ? ["--gate-facts-json", JSON.stringify(gateFacts(mail))] : []), chatText(mail)],
    { encoding: "utf8", timeout: 120000 });
  return r.status === 0;
}

export { dayOf };
