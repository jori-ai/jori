"use strict";
// daily-summary-harvest — the day's NON-location facts, harvested and anchored
// to stops by code (2026-10-04).
//
// Until now Steps 2-3 of jobs/daily-summary.md were the forked xhigh session's
// own work: run the jori_messages SQL, `git log` twice, a Gmail connector
// search, an Apple Notes listing, then time-anchor every fact to the stop whose
// [start_ts_ms, end_ts_ms] contains it — in its head. Fetching rows and
// comparing timestamps is arithmetic, so it belongs here; the session now
// reads `manifest.harvest` and spends its effort on what is language (vetting
// chat candidates, writing prose, the review).
//
// Every source is fail-open and reports its own error: a missing source shows
// up as `errors[source]`, never as "nothing happened". Raw facts are cached in
// /tmp/ds-harvest-<date>.json so re-preps (which renumber stops) re-anchor
// without re-fetching.
//
// Chat rows stay inside the jori-model boundary (the user's own, read locally).
// No bank data passes through here.

const fs = require("fs");
const { spawnSync } = require("child_process");
const path = require("path");

const { dayWindow: dayWindowIn, zonedMidnightMs, defaultTz } = require("./day-window.js");
const { autonomousTag, ROUTINE_LOOKBACK_DAYS } = require("./daily-summary-commits.js");
const { privateSubject, readNotes } = require("./fix-commit.cjs");
const { dayMessages, lookbackLinks } = require("./day-messages.js");
const { instance, agentAddresses } = require("./instance.cjs");
const { installRoot, installTools } = require("./root.cjs");

const REPO = installRoot();
const DATA_DIR_FOR_DIGEST = process.env.MESSAGE_DIGEST_DATA_DIR || installTools("data");
// gog: $GOG_BIN, else a package-manager install (launchd's PATH has neither), else PATH.
const GOG = process.env.GOG_BIN || ["/opt/homebrew/bin/gog", "/usr/local/bin/gog"].find((p) => fs.existsSync(p)) || "gog";
const CHAT_TEXT_MAX = 600;
const SNIPPET_MAX = 200;

/**
 * The day's window in the zone the day was cut in — the same boundary
 * resolve-day used (`resolved.path.tz`, see day-window.js `boundaryTzOf`).
 * Defaults to the home zone for a caller with no zone. Cut in the home zone, a
 * day spent seven hours east of home lost its first seven hours of chat,
 * commits, mail and notes and took in the last seven of the previous night.
 */
function dayWindow(date, tz = defaultTz()) {
  return dayWindowIn(date, tz);
}

const inWindow = (ms, w) => Number.isFinite(ms) && ms >= w.startMs && ms < w.endMs;

/** Chat rows (already fetched by prep for the settle loop), trimmed to the day.
 *  `reply_to` is kept when the user used the app's Reply action: it names the
 *  exact Jori message answered, which the review shows beside his message. */
function chatFacts(rows, w) {
  return (rows || [])
    .map((r) => ({ kind: "chat", at: r.created_at, ms: Date.parse(r.created_at), role: r.role,
      id: r.id, ...(r.reply_to ? { reply_to: r.reply_to } : {}), text: String(r.content || "").slice(0, CHAT_TEXT_MAX) }))
    .filter((f) => inWindow(f.ms, w));
}

// Corrections the user sent about this day AFTER the fact, by email.
//
// Chat is the only channel the summary reads for what the user says, and an
// emailed reply to the "Day of ..." mail never reaches it: a note that adds
// an extra stop names a stop that leaves no GPS, photo or card trace
// of its own, so it had nowhere to land. The email-inbound turn records the
// user's words with `bin/day-correction add`; they are read here, not
// interpreted -- which stop they belong to is a window the recording turn (a
// model) decided from what was said, and the narrator (a model) decides what
// they establish. Code only anchors them by time.
const DAY_CORRECTIONS_DIR = process.env.JORI_DAY_CORRECTIONS_DIR
  || installTools("data", "day-corrections");

function readCorrections(date, dir = DAY_CORRECTIONS_DIR) {
  const fs = require("fs");
  let text;
  try { text = fs.readFileSync(path.join(dir, `${date}.jsonl`), "utf8"); } catch (_) { return []; }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line);
      if (c && typeof c.text === "string" && c.text.trim()) out.push(c);
    } catch (_) { /* a torn line is skipped, never fatal */ }
  }
  return out;
}

/**
 * One fact per stop the correction's window touches, each anchored inside that
 * stop; a correction with no window (or none overlapping a stop) is anchored by
 * when it was said and lands as an orphan fact rather than vanishing. Pure.
 */
function correctionFacts(corrections, stops) {
  const out = [];
  for (const c of corrections || []) {
    const base = { kind: "correction", at: c.said_at || null, channel: c.channel || "email",
      text: String(c.text).slice(0, CHAT_TEXT_MAX * 2), window: c.applies_from && c.applies_to
        ? { from: c.applies_from, to: c.applies_to } : null,
      // The recording turn's own reading, kept apart from the user's words.
      ...(c.reading ? { reading: String(c.reading).slice(0, CHAT_TEXT_MAX) } : {}) };
    const from = Date.parse(c.applies_from), to = Date.parse(c.applies_to);
    const touched = Number.isFinite(from) && Number.isFinite(to)
      ? (stops || []).filter((s) => Number.isFinite(s.start_ts_ms) && s.end_ts_ms > from && s.start_ts_ms < to)
      : [];
    if (!touched.length) { out.push({ ...base, ms: Date.parse(c.said_at) }); continue; }
    for (const s of touched) out.push({ ...base, ms: Math.max(from, s.start_ts_ms), stop_id: s.id });
  }
  return out;
}

/**
 * A person's arrival at a long stay, in the user's own words. A stop's header says
 * "(from 1:03pm)" for a person from the first visit row that names them, which is
 * when the phone first logged them: it can run an hour behind the moment they
 * walked in. A recorded correction may carry `arrivals` ({ "<name>": "<ISO with
 * offset>" }, set by the turn that read the sentence: `day-correction add
 * --arrival`); that instant then replaces the row-derived time for a person already
 * on the stop it falls inside, and a person who had arrived before a later stop began
 * loses any join time on it (they were there from its first minute). It never adds a
 * person to a stop (the records do, `location-annotate`) and never touches a stop the
 * instant does not reach. Mutates `stops[].companion_joins`; returns what it set. Pure
 * otherwise.
 */
function applyCorrectionArrivals(stops, corrections, tzFallback) {
  const applied = [];
  const nameOf = (x) => (typeof x === "string" ? x : x && x.name);
  for (const c of corrections || []) {
    if (!c || !c.arrivals || typeof c.arrivals !== "object") continue;
    for (const [name, iso] of Object.entries(c.arrivals)) {
      const at = Date.parse(iso);
      if (!Number.isFinite(at)) continue;
      const key = String(name).trim().toLowerCase();
      for (const s of stops || []) {
        if (!Number.isFinite(s.start_ts_ms) || !Number.isFinite(s.end_ts_ms) || s.end_ts_ms < at) continue;
        const who = (s.companions || []).map(nameOf).filter(Boolean).find((n) => String(n).trim().toLowerCase() === key);
        if (!who) continue;
        const joins = { ...(s.companion_joins || {}) };
        if (at <= s.start_ts_ms) {
          if (!(who in joins)) continue;
          delete joins[who];
        } else {
          joins[who] = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: s.tz || tzFallback || defaultTz() }).format(new Date(at));
        }
        if (Object.keys(joins).length) s.companion_joins = joins; else delete s.companion_joins;
        applied.push({ id: s.id, name: who, at: new Date(at).toISOString(), said_at: c.said_at || null });
      }
    }
  }
  return applied;
}

/**
 * The time of a calendar event, in the user's own words. The timeline prints an
 * event the user was at (a meal, a call, a block the user made) with the
 * calendar's times, so a stated window that differs from the calendar printed
 * the calendar's time instead. A recorded correction may carry `events` ({ "<exact event
 * title>": { from, to } }, ISO with offset, set by the turn that read the
 * sentence: `day-correction add --event`); the day's copies of that event (the
 * busy list, the unmatched list, the one a stop carries) then take the user's
 * window, so they stay one event under one key. Matched on the exact title
 * (trimmed, case-folded) and an event that begins within EVENT_MATCH_SLACK_MS of
 * the stated start, so another event of the same title that day is left alone.
 * The calendar itself is never touched. Mutates `day`; returns what it set. Pure
 * otherwise.
 */
const EVENT_MATCH_SLACK_MS = 3 * 3600e3;
function applyCorrectionEventTimes(day, corrections) {
  const applied = [];
  if (!day) return applied;
  const copies = [...(day.calendar_busy || []), ...(day.unmatched_calendar_events || []),
    ...(day.stops || []).map((s) => s && s.calendar_event)].filter(Boolean);
  for (const c of corrections || []) {
    if (!c || !c.events || typeof c.events !== "object") continue;
    for (const [title, w] of Object.entries(c.events)) {
      const from = Date.parse(w && w.from), to = Date.parse(w && w.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
      const key = String(title).trim().toLowerCase();
      for (const ev of copies) {
        if (String(ev.summary || "").trim().toLowerCase() !== key) continue;
        const was = Date.parse(ev.start);
        if (!Number.isFinite(was) || Math.abs(was - from) > EVENT_MATCH_SLACK_MS) continue;
        if (was === from && Date.parse(ev.end) === to) continue;
        applied.push({ summary: ev.summary, was: { start: ev.start, end: ev.end }, now: { start: w.from, end: w.to }, said_at: c.said_at || null });
        ev.start = w.from;
        ev.end = w.to;
        if (Number.isFinite(ev.duration_min)) ev.duration_min = Math.round((to - from) / 60000);
      }
    }
  }
  return applied;
}

/**
 * A closed task the user asked to keep out of the day's record. The day lists
 * every task closed that day, verbatim, so a task the user said was not to be
 * followed or flagged still printed there. A recorded correction may carry
 * `omit_tasks` (Google task ids, set by the turn that read the user's words:
 * `day-correction add --omit-task <id>`); the matching lines then leave
 * `day.tasks_completed`, and with it the email, the wiki page and every
 * fact anchored from it. A merged line (`also_ids`: copies of one to-do closed
 * together) goes when any of its ids is named. The task in Google Tasks is never
 * touched. Mutates `day`; returns `[{ id, said_at }]` for what it took out.
 */
function applyCorrectionTaskOmissions(day, corrections) {
  const omit = new Map();
  for (const c of corrections || []) {
    if (!c || !Array.isArray(c.omit_tasks)) continue;
    for (const id of c.omit_tasks) if (typeof id === "string" && id.trim()) omit.set(id.trim(), c.said_at || null);
  }
  const applied = [];
  if (!day || !omit.size || !Array.isArray(day.tasks_completed)) return applied;
  day.tasks_completed = day.tasks_completed.filter((t) => {
    const named = [t && t.id, ...((t && t.also_ids) || [])].find((id) => id && omit.has(id));
    if (!named) return true;
    applied.push({ id: t.id || named, said_at: omit.get(named) });
    return false;
  });
  return applied;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} exit ${r.status}: ${(r.stderr || "").slice(0, 200)}`);
  return r.stdout || "";
}

/**
 * The day's commit summaries across the repos under `roots` (each a repo, or a folder whose
 * direct children are repos): hash, time, subject and the opening of the body, newest first,
 * at most `perRepo` a repo. A commit message is a change's own summary and its reason, so the
 * dream reads these where it used to scan whole Claude Code transcripts (large, full of tool
 * output, and the scan failed outright on one over a gigabyte). Repos are matched by real path,
 * so the same checkout named twice, or reached through a link, is read once. One repo that
 * cannot be read is reported in `errors` and never drops the others. Merge commits are left
 * out (they summarise nothing).
 */
function commitSummaries(w, roots = [REPO], { perRepo = 100, bodyMax = 800 } = {}) {
  const isRepo = (d) => { try { fs.statSync(path.join(d, ".git")); return true; } catch { return false; } };
  const real = (d) => { try { return fs.realpathSync.native(d); } catch { return null; } };
  const repos = new Set();
  for (const root of roots) {
    const r = real(root);
    if (!r) continue;
    if (isRepo(r)) { repos.add(r); continue; }
    let kids = [];
    try { kids = fs.readdirSync(r); } catch { /* an unreadable root contributes nothing */ }
    for (const k of kids.sort()) {
      const d = real(path.join(r, k));
      if (d && isRepo(d)) repos.add(d);
    }
  }
  const commits = [];
  const notes = readNotes();
  const errors = {};
  for (const dir of repos) {
    try {
      const out = run("git", ["-C", dir, "log", `--since=${w.start}`, `--until=${w.end}`, "--no-merges",
        "--pretty=format:%h%x1f%cI%x1f%s%x1f%b%x1e"]);
      let n = 0;
      for (const rec of out.split("\x1e")) {
        const [sha, iso, subject, ...body] = rec.replace(/^\n/, "").split("\x1f"); // lang-regex-ok: strips git's own record separator newline
        if (!sha || !sha.trim() || !inWindow(Date.parse(iso), w) || n >= perRepo) continue;
        n += 1;
        const text = body.join("\x1f").trim();
        commits.push({ repo: path.basename(dir), sha: sha.trim(), at: new Date(Date.parse(iso)).toISOString(), subject: privateSubject(subject, notes),
          ...(text ? { body: text.length > bodyMax ? `${text.slice(0, bodyMax)}…` : text } : {}) });
      }
    } catch (e) {
      errors[path.basename(dir)] = String((e && e.message) || e).slice(0, 200);
    }
  }
  commits.sort((a, b) => a.at.localeCompare(b.at));
  return { commits, errors };
}

/** Commits and newly-added files in the jori repo during the day. */
function gitFacts(w, repo = REPO) {
  const commits = [];
  const notes = readNotes(); // a self-improve commit keeps its reason here, not in the message
  const out = run("git", ["-C", repo, "log", `--since=${w.start}`, `--until=${w.end}`,
    "--pretty=format:%h%x09%cI%x09%s"]);
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const [sha, iso, ...subj] = line.split("\t");
    const ms = Date.parse(iso);
    if (inWindow(ms, w)) commits.push({ kind: "commit", at: new Date(ms).toISOString(), ms, sha, subject: privateSubject(subj.join("\t"), notes) });
  }
  const added = [];
  const out2 = run("git", ["-C", repo, "log", `--since=${w.start}`, `--until=${w.end}`,
    "--diff-filter=A", "--name-only", "--pretty=format:@@%h%x09%cI"]);
  let cur = null;
  for (const line of out2.split("\n")) {
    if (line.startsWith("@@")) {
      const [sha, iso] = line.slice(2).split("\t");
      cur = { sha, ms: Date.parse(iso) };
    } else if (line.trim() && cur && inWindow(cur.ms, w)) {
      added.push({ kind: "new_file", at: new Date(cur.ms).toISOString(), ms: cur.ms, sha: cur.sha, file: line.trim() });
    }
  }
  return { commits, added };
}

/**
 * Which autonomous-commit tags (daily-summary-commits.js AUTONOMOUS_TAGS) turned
 * up on each of the ROUTINE_LOOKBACK_DAYS days before the day's window, by the
 * zone's calendar date: [{date, tags: [tag...]}], oldest first. routineTags()
 * reads it to tell what Jori does every day from what it did once.
 */
function priorCommitTags(w, tz = defaultTz(), repo = REPO, days = ROUTINE_LOOKBACK_DAYS) {
  const since = new Date(w.startMs - days * 86400000).toISOString();
  const out = run("git", ["-C", repo, "log", `--since=${since}`, `--until=${new Date(w.startMs).toISOString()}`,
    "--pretty=format:%cI%x09%s"]);
  const dateOf = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const byDate = new Map();
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const [iso, ...subj] = line.split("\t");
    const ms = Date.parse(iso);
    const tag = autonomousTag(subj.join("\t"));
    if (!tag || !Number.isFinite(ms)) continue;
    const d = dateOf.format(new Date(ms));
    if (!byDate.has(d)) byDate.set(d, new Set());
    byDate.get(d).add(tag);
  }
  return [...byDate].sort((a, b) => a[0].localeCompare(b[0])).map(([date, tags]) => ({ date, tags: [...tags] }));
}

/** Mail the user sent from their own mailbox (instance owner_email) that day, not the agent's. */
function sentMailFacts(w) {
  const account = instance().owner_email;
  if (!account) throw new Error("no owner_email in agent/local/instance.json");
  const notAgent = agentAddresses().map((a) => ` -from:${a}`).join("");
  const q = `from:me after:${Math.floor(w.startMs / 1000)} before:${Math.floor(w.endMs / 1000)}${notAgent}`;
  const out = run(GOG, ["gmail", "search", q, "--account", account, "--json", "--results-only",
    "--max", "100", "--timezone", "UTC"]);
  if (!out.trim()) return [];
  const rows = JSON.parse(out);
  if (!Array.isArray(rows)) throw new Error("unexpected gog output shape");
  return rows.map((r) => {
    // gog --timezone UTC prints "YYYY-MM-DD HH:MM"; pin it to UTC.
    const s = String(r.date || "").trim();
    const ms = Date.parse(s.includes("T") || s.endsWith("Z") ? s : `${s.replace(" ", "T")}Z`);
    return { kind: "sent_mail", at: Number.isFinite(ms) ? new Date(ms).toISOString() : null, ms,
      id: r.id, thread_id: r.threadId || r.id, to: r.to || null, subject: r.subject || "",
      snippet: String(r.snippet || "").slice(0, SNIPPET_MAX) };
  }).filter((f) => inWindow(f.ms, w));
}

/** Apple Notes created or edited during the day — titles only, never bodies. */
function notesFacts(w) {
  const now = Date.now();
  const fromAgo = Math.max(0, Math.round((now - w.startMs) / 1000));
  const toAgo = Math.max(0, Math.round((now - w.endMs) / 1000));
  const script = `
tell application "Notes"
  set nowD to current date
  set d1 to nowD - ${fromAgo}
  set d2 to nowD - ${toAgo}
  set out to {}
  repeat with f in every folder
    set fname to name of f
    if fname is not "Recently Deleted" then
      repeat with n in (every note of f whose modification date ≥ d1 and modification date < d2)
        set end of out to fname & tab & (name of n) & tab & ((nowD - (modification date of n)) as integer)
      end repeat
    end if
  end repeat
  set AppleScript's text item delimiters to linefeed
  return out as text
end tell`;
  const out = run("osascript", ["-e", script], { timeout: 45000 });
  return out.split("\n").filter((l) => l.trim()).map((l) => {
    const [folder, title, ago] = l.split("\t");
    const ms = now - Number(ago) * 1000;
    return { kind: "note", at: new Date(ms).toISOString(), ms, folder, title };
  }).filter((f) => inWindow(f.ms, w));
}

/**
 * Anchor each fact to the stop whose [start_ts_ms, end_ts_ms] contains it, else
 * to the travel gap between two consecutive stops, else orphan. Pure.
 */
function anchorFacts(facts, stops) {
  const ordered = (stops || [])
    .filter((s) => Number.isFinite(s.start_ts_ms) && Number.isFinite(s.end_ts_ms))
    .sort((a, b) => a.start_ts_ms - b.start_ts_ms);
  const by_stop = {};
  const legs = new Map();
  const orphan = [];
  for (const f of facts) {
    const strip = { ...f };
    delete strip.ms;
    if (!Number.isFinite(f.ms)) { orphan.push(strip); continue; }
    const stop = ordered.find((s) => f.ms >= s.start_ts_ms && f.ms <= s.end_ts_ms);
    if (stop) { (by_stop[stop.id] = by_stop[stop.id] || []).push(strip); continue; }
    let leg = null;
    for (let i = 0; i < ordered.length - 1; i++) {
      if (f.ms > ordered[i].end_ts_ms && f.ms < ordered[i + 1].start_ts_ms) { leg = [ordered[i].id, ordered[i + 1].id]; break; }
    }
    if (leg) {
      const k = leg.join("→");
      if (!legs.has(k)) legs.set(k, { from: leg[0], to: leg[1], facts: [] });
      legs.get(k).facts.push(strip);
    } else {
      orphan.push(strip);
    }
  }
  return { facts_by_stop: by_stop, facts_by_leg: [...legs.values()], orphan_facts: orphan };
}

// data/message-digests/<date>.json, slimmed to what the narrator uses; null when absent.
function readMessageDigest(date) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(DATA_DIR_FOR_DIGEST, "message-digests", `${date}.json`), "utf8"));
    return { generated_at: d.generated_at, window: d.window, counts: d.counts, errors: d.errors,
      conversations: (d.conversations || []).filter((c) => c.summary).map(({ channel, chat, is_group, messages, summary, needs_you }) => ({ channel, chat, is_group, messages, summary, needs_you })) };
  } catch { return null; }
}

/**
 * Fetch every source (or reuse `cached` raw facts), then anchor.
 * @param {{date:string, chatRows:Array, stops:Array, cached?:object, sources?:object, tz?:string}} a
 *   `tz` is the zone the day was cut in; the raw-fact cache is keyed on it too.
 *   `sources` lets tests stub fetchers: { git, sentMail, notes, messages }.
 */
function harvestDay({ date, chatRows = [], stops = [], cached = null, sources = {}, tz = defaultTz(), tasks = [] }) {
  const w = dayWindow(date, tz);
  // A cache cut in another zone holds a different window's facts: a day cut in
  // the home zone misses the first hours of a day spent far east, so it is
  // refetched, not reused. A cache with no zone was cut in the home zone.
  const fresh = cached && cached.date === date && (cached.tz || defaultTz()) === tz;
  let raw = fresh ? cached.raw : null;
  const errors = (fresh && cached.errors) || {};
  if (!raw) {
    raw = { commits: [], new_files: [], sent_mail: [], notes: [] };
    const tryIt = (name, fn) => { try { return fn(); } catch (e) { errors[name] = String(e.message || e).slice(0, 200); return null; } };
    const g = tryIt("git", () => (sources.git || gitFacts)(w));
    if (g) { raw.commits = g.commits; raw.new_files = g.added; }
    raw.sent_mail = tryIt("sent_mail", () => (sources.sentMail || sentMailFacts)(w)) || [];
    raw.notes = tryIt("notes", () => (sources.notes || notesFacts)(w)) || [];
  }
  // iMessage / WhatsApp / Slack, both directions (2026-10-27). A cache cut
  // before this source existed is topped up once.
  if (raw.messages === undefined) {
    const m = (sources.messages || dayMessages)(w);
    raw.messages = m.facts;
    raw.message_counts = m.counts;
    for (const [k, v] of Object.entries(m.errors || {})) errors[`messages_${k}`] = v;
  }
  // Links sent in the hours before the day opened, each with its page title:
  // "the place Sam sent me" is often a link from the evening before, outside
  // the day window. A cache cut before this existed is topped up once.
  if (raw.lookback_links === undefined) {
    const l = (sources.lookbackLinks || lookbackLinks)(w);
    raw.lookback_links = l.facts;
    for (const [k, v] of Object.entries(l.errors || {})) errors[`lookback_${k}`] = v;
  }
  // The previous days' autonomous tags settle which of today's are routine. Past
  // days do not change, so a cache cut before this existed is topped up once.
  // A failed read leaves null: routineTags(null) hides nothing.
  if (raw.prior_tags === undefined) {
    try { raw.prior_tags = (sources.priorTags || priorCommitTags)(w, tz); }
    catch (e) { raw.prior_tags = null; errors.prior_tags = String(e.message || e).slice(0, 200); }
  }
  const chat = chatFacts(chatRows, w);
  // Read fresh every time, never cached: a correction can land between preps.
  const correctionRows = (sources.corrections || readCorrections)(date);
  const corrections = correctionFacts(correctionRows, stops);
  const withMs = (arr) => arr.map((f) => ({ ...f, ms: Number.isFinite(f.ms) ? f.ms : Date.parse(f.at) }));
  // The tasks the user closed, anchored like everything else. As a day-level
  // list only, the writer never saw them beside the stop they happened at, and
  // called a working morning at one stop a "slow morning" though two tasks
  // closed there and an important email went out from it.
  const taskFacts = (tasks || []).filter((t) => Number.isFinite(t.completed_ts))
    .map((t) => ({ kind: "task", at: t.completed_utc || new Date(t.completed_ts).toISOString(), ms: t.completed_ts, title: t.title }));
  const all = [...chat, ...withMs(raw.commits), ...withMs(raw.sent_mail), ...withMs(raw.notes), ...withMs(raw.messages || []), ...corrections, ...taskFacts]
    .sort((a, b) => (a.ms || 0) - (b.ms || 0));
  const anchored = anchorFacts(all, stops);
  return {
    date,
    window: { start: w.start, end: w.end, boundary_tz: w.tz },
    counts: { chat: chat.length, commits: raw.commits.length, new_files: raw.new_files.length,
      sent_mail: raw.sent_mail.length, notes: raw.notes.length, corrections: correctionRows.length,
      messages: (raw.messages || []).length, message_sources: raw.message_counts || null,
      lookback_links: (raw.lookback_links || []).length },
    new_files: raw.new_files.map(({ ms, ...f }) => f),
    // The flat list `prep` turns into the summary's commits section
    // (daily-summary-commits.js); the anchored copies below are for the prose.
    commits: raw.commits.map(({ ms, ...f }) => f),
    prior_commit_tags: raw.prior_tags,
    // Messages with a link from the 36 h before the day, NOT anchored to a stop:
    // context for "the place Sam sent me" in the user's words or a correction.
    lookback_links: (raw.lookback_links || []).map(({ ms, ...f }) => f),
    errors,
    // The day's conversations summarized by message-digest (2026-10-28), read
    // fresh every prep, never cached: a later digest run supersedes it.
    message_digest: (sources.messageDigest || readMessageDigest)(date),
    ...anchored,
    _cache: { date, tz, raw, errors },
  };
}

/**
 * The count columns `daily_summaries` keeps for the weekly/monthly packets to
 * sum (`lib/period-summary.js` stats()), read off a day's harvest.
 *
 * Commits must be tracked: after a rewrite of the daily summary nothing wrote
 * `commits_count` or `messages_count` (the playbook's bookkeeping SQL stopped
 * naming them), so every day read 0 and a week with 145 commits reported none.
 * `publish` now stamps them from the harvest it already holds.
 *
 * A source that FAILED is left out of the result rather than counted as zero, so
 * a git or mail outage can never overwrite a real count with 0. A harvest cut
 * for another date yields nothing.
 */
function countColumns(harvest, date) {
  if (!harvest || harvest.date !== date || !harvest.counts) return {};
  const errs = harvest.errors || {};
  const c = harvest.counts;
  const cols = {};
  if (!errs.git && Number.isFinite(c.commits)) cols.commits_count = c.commits;
  if (!errs.sent_mail && Number.isFinite(c.sent_mail)) cols.emails_sent_count = c.sent_mail;
  if (Number.isFinite(c.chat)) cols.messages_count = c.chat;
  return cols;
}

module.exports = { countColumns, dayWindow, etMidnightMs: (date, tz = defaultTz()) => zonedMidnightMs(date, tz), chatFacts, gitFacts, commitSummaries, priorCommitTags, sentMailFacts, notesFacts, anchorFacts, harvestDay,
  readCorrections, correctionFacts, applyCorrectionArrivals, applyCorrectionEventTimes, applyCorrectionTaskOmissions, DAY_CORRECTIONS_DIR };
