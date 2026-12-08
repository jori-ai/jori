"use strict";
// commitment-calendars.cjs — read the owner's calendars as ONE calendar.
//
// WHY (2026-12-08, owner): "I use two separate calendars - personal and real
// estate and both should be considered as one." Most readers asked gog for the
// primary calendar only, so a walkthrough booked on the property-work calendar
// was missing from the daily summary, the hum, free/busy checks, follow-ups and
// the rest. The calendars that hold the owner's commitments are the primary
// calendar plus each `conflict_calendars` entry of agent/local/config/
// calendar.json (ids, or {"id", "name"}): the list `jori-calendar`,
// `calendar-conflict-check` and the morning brief already used.
//
// Every reader of the owner's day goes through `readAcross` / `readAcrossAsync`
// (or the `bin/commitment-calendar-events` CLI from Python and shell). They run
// the reader's own `gog calendar list|events` once per commitment calendar and
// print ONE merged list in the shape gog printed for primary, so the caller's
// parsing does not change:
//   - primary is read first; its failure is the reader's failure, exactly as
//     before (exit status, stderr), so nothing that handled "calendar
//     unreadable" changes;
//   - another calendar that cannot be read is left out with a stderr line; it
//     never takes primary down with it;
//   - the same meeting on two calendars (same iCalUID and start: an invitation
//     sent to both, or a copy) is listed once, the primary copy kept;
//   - an event from another calendar carries `calendarId` (gog prints none for
//     a single-calendar read), so a writer can find where it lives.
// Readers that already pass `--all` (every calendar) are left alone. Writes
// stay where they were: this file only reads.
const { spawnSync, execFile } = require("node:child_process");

let localConfig = null, instance = null;
try { ({ localConfig, instance } = require("./instance.cjs")); } catch { localConfig = null; instance = null; }

/** The owner's own addresses (owner_email + the calendar config's self_addresses), lower-cased. */
function ownerAddresses(cfg) {
  const out = new Set();
  try { if (instance && instance().owner_email) out.add(String(instance().owner_email).toLowerCase()); } catch { /* none */ }
  let conf = cfg;
  if (conf === undefined) { try { conf = localConfig ? localConfig("calendar", { self_addresses: [] }) : {}; } catch { conf = {}; } }
  for (const a of (conf && conf.self_addresses) || []) if (a) out.add(String(a).toLowerCase());
  return out;
}

/** [{id:"primary", name:"primary"}, ...the other commitment calendars]. Any failure = primary only. */
function commitmentCalendars(cfg) {
  const out = [{ id: "primary", name: "primary" }];
  let conf = cfg;
  if (conf === undefined) {
    try { conf = localConfig ? localConfig("calendar", { conflict_calendars: [], self_addresses: [] }) : {}; } catch { conf = {}; }
  }
  const selfIds = new Set(["primary", ...((conf && conf.self_addresses) || [])].map((s) => String(s).toLowerCase()));
  if (process.env.JORI_ONE_CALENDAR === "0") return out; // kill switch: primary only, as before
  for (const c of Array.isArray(conf && conf.conflict_calendars) ? conf.conflict_calendars : []) {
    const obj = c && typeof c === "object";
    const id = String(obj ? c.id || "" : c || "").trim();
    if (!id || selfIds.has(id.toLowerCase()) || out.some((x) => x.id === id)) continue;
    out.push({ id, name: obj && c.name ? String(c.name) : id });
  }
  return out;
}

// gog's calendar read verbs. `list` and `ls` are aliases of `events`.
const READ_VERBS = new Set(["list", "ls", "events"]);

/**
 * The argv for one calendar: `gogArgs` is the reader's own argv
 * (["calendar", "list"|"events", ...]) with or without a positional calendar
 * id; the id is put (or replaced) right after the verb. Returns null when the
 * argv is not a plain read of the primary calendar (another calendar named,
 * `--all`, `--cal`/`--calendars`), so the caller runs it unchanged.
 */
function argvFor(gogArgs, calId) {
  const a = [...gogArgs];
  const i = a.indexOf("calendar");
  if (i < 0 || !READ_VERBS.has(a[i + 1])) return null;
  if (a.some((x) => x === "--all" || x === "--cal" || x === "--calendars" || /^--(cal|calendars)=/.test(String(x)))) return null;
  const next = a[i + 2];
  const hasPositional = next !== undefined && !String(next).startsWith("-");
  if (hasPositional && next !== "primary") return null;
  if (hasPositional) a.splice(i + 2, 1, calId); else a.splice(i + 2, 0, calId);
  return a;
}

function parse(stdout) {
  const t = String(stdout || "").trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}
const listOf = (j) => (Array.isArray(j) ? j : (j && (j.events || j.items)) || []);
const startOf = (e) => (e && ((e.originalStartTime && (e.originalStartTime.dateTime || e.originalStartTime.date)) || (e.start && (e.start.dateTime || e.start.date)))) || "";
function sameKey(e) {
  if (!e) return null;
  const s = Date.parse(startOf(e));
  const at = Number.isFinite(s) ? String(s) : startOf(e);
  if (e.iCalUID) return `uid|${e.iCalUID}|${at}`;
  return null;
}
// A copy made by hand onto the other calendar has its own iCalUID: the same
// title at the same instant is the same booking too.
function titleKey(e) {
  const s = Date.parse(startOf(e));
  const t = String((e && e.summary) || "").trim().toLowerCase();
  return t && Number.isFinite(s) ? `title|${t}|${s}` : null;
}

/**
 * Merge per-calendar results (primary first) into the primary's shape.
 * `results` = [{cal:{id,name}, json}] with json already parsed (null = unreadable).
 * On another calendar the owner's attendee row carries no `self` flag, so a
 * meeting they declined there would read as accepted: the row with one of
 * `selfEmails` gets `self: true`.
 */
function merge(results, selfEmails = ownerAddresses()) {
  const first = results[0] && results[0].json;
  const seen = new Map(); // key -> calendar id it was first seen on
  const events = [];
  for (const { cal, json } of results) {
    if (json == null) continue;
    for (const e of listOf(json)) {
      // Only a copy on ANOTHER calendar is dropped: one calendar's own list is
      // kept exactly as gog printed it.
      const keys = [sameKey(e), titleKey(e)].filter(Boolean);
      if (keys.some((k) => seen.has(k) && seen.get(k) !== cal.id)) continue;
      keys.forEach((k) => { if (!seen.has(k)) seen.set(k, cal.id); });
      if (cal.id === "primary" || !e || typeof e !== "object") { events.push(e); continue; }
      const out = e.calendarId ? { ...e } : { ...e, calendarId: cal.id };
      if (Array.isArray(e.attendees) && selfEmails.size && !e.attendees.some((a) => a && a.self)) {
        out.attendees = e.attendees.map((a) => (a && selfEmails.has(String(a.email || "").toLowerCase()) ? { ...a, self: true } : a));
      }
      events.push(out);
    }
  }
  if (results.length > 1) {
    events.sort((x, y) => {
      const a = Date.parse(startOf(x)), b = Date.parse(startOf(y));
      return (Number.isFinite(a) ? a : 0) - (Number.isFinite(b) ? b : 0);
    });
  }
  if (Array.isArray(first)) return events;
  const shape = first && typeof first === "object" ? { ...first } : {};
  delete shape.nextPageToken; // a single token no longer describes the merged list
  if (shape.items && !shape.events) shape.items = events; else shape.events = events;
  return shape;
}

const warn = (msg) => { try { process.stderr.write(`commitment-calendars: ${msg}\n`); } catch { /* ignore */ } };

/**
 * Run `gog <gogArgs>` across every commitment calendar, synchronously.
 * Returns a spawnSync-like {status, stdout, stderr}: primary's status and
 * stderr; stdout = the merged JSON. A non-read or non-primary argv is run once,
 * unchanged. `opts` go to spawnSync.
 */
function readAcross(gog, gogArgs, opts = {}) {
  const cals = commitmentCalendars();
  const argv0 = argvFor(gogArgs, "primary");
  const spawnOpts = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts };
  if (!argv0 || cals.length < 2) return spawnSync(gog, gogArgs, spawnOpts);
  const primary = spawnSync(gog, gogArgs, spawnOpts); // the reader's argv as-is for primary
  if (primary.status !== 0 || primary.error) return primary;
  const pj = parse(primary.stdout);
  if (pj == null) return primary; // not JSON (a table read): leave it as it was
  const results = [{ cal: cals[0], json: pj }];
  for (const cal of cals.slice(1)) {
    const r = spawnSync(gog, argvFor(gogArgs, cal.id), spawnOpts);
    const j = r.status === 0 ? parse(r.stdout) : null;
    if (j == null) warn(`could not read the ${cal.name} calendar (${String(r.stderr || r.error || "").trim().slice(0, 200)})`);
    results.push({ cal, json: j });
  }
  return { ...primary, stdout: JSON.stringify(merge(results)) };
}

/** execFile as a promise that resolves {status, stdout, stderr, error}. */
function run(gog, args, opts) {
  return new Promise((resolve) => {
    execFile(gog, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: stdout || "", stderr: stderr || "", error: error || null });
    });
  });
}

/** Async form of readAcross: resolves {status, stdout, stderr, error}. Calendars are read in parallel. */
async function readAcrossAsync(gog, gogArgs, opts = {}) {
  const cals = commitmentCalendars();
  const argv0 = argvFor(gogArgs, "primary");
  if (!argv0 || cals.length < 2) return run(gog, gogArgs, opts);
  const all = await Promise.all([run(gog, gogArgs, opts), ...cals.slice(1).map((c) => run(gog, argvFor(gogArgs, c.id), opts))]);
  const primary = all[0];
  if (primary.status !== 0) return primary;
  const pj = parse(primary.stdout);
  if (pj == null) return primary;
  const results = [{ cal: cals[0], json: pj }];
  cals.slice(1).forEach((cal, i) => {
    const r = all[i + 1];
    const j = r.status === 0 ? parse(r.stdout) : null;
    if (j == null) warn(`could not read the ${cal.name} calendar (${String(r.stderr || "").trim().slice(0, 200)})`);
    results.push({ cal, json: j });
  });
  return { ...primary, stdout: JSON.stringify(merge(results)) };
}

/**
 * Drop-in for `execFileSync(gog, args, opts)` on a calendar read: returns the
 * merged stdout, throws like execFileSync when primary fails.
 */
function execAcrossSync(gog, gogArgs, opts = {}) {
  const r = readAcross(gog, gogArgs, opts);
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const err = new Error(`Command failed: ${gog} ${gogArgs.join(" ")}\n${r.stderr || ""}`);
    err.status = r.status; err.stdout = r.stdout; err.stderr = r.stderr;
    throw err;
  }
  return r.stdout;
}

module.exports = { commitmentCalendars, ownerAddresses, argvFor, merge, readAcross, readAcrossAsync, execAcrossSync };
