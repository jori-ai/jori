"use strict";
// daily-summary-render — deterministic renderer for the daily-summary location
// SPINE. The report agent kept silently dropping photos and merging distinct
// stops (a restaurant lumped into the neighborhood around it). The rule is:
// determine the steps programmatically first, enrich with calendar, only then
// produce the report. So the location spine — stop headers, per-stop photos,
// travel legs, the unmatched-calendar + corrections lists — is now built by
// CODE from resolve-day's output. The agent fills ONLY prose into named slots
// and cannot restructure, rename, relocate, or drop photos.
//
// Three pure functions:
//   buildManifest(resolved)               -> { date, h1, stops:[...], ... }   (for the agent)
//   buildSkeleton(resolved, photoHtmlById) -> HTML string with {{PROSE:id}} / {{ASIDE:id}} / {{QUESTION:id:default}} / {{NIGHT:default}} / {{SECTION}} slots
//   assemble(skeleton, prose)             -> final HTML (slots substituted)
//
// `prose.questions[unknown_stop.id]` and `prose.night` are the two slots that
// override a CODE default rather than filling a blank one (the night one only
// when its times check out — see nightTimesOk). See the {{QUESTION:}} handling in
// assemble() and the matching branch in buildMarkdown(). Everything else about
// the "Corrections & follow-ups" list (which stops appear, their coordinates,
// their candidates[]) stays code-owned; only the sentence asking about them is
// eligible for a model's context-aware phrasing (a model's phrasing reads better
// than an automatic multiple choice).

const { money } = require("./daily-summary-transactions.js");
const { tzAtMs, tzAbbr, crossesZones } = require("./geo-timezone.js");
const { commitLines, placeCommits, PRE_GROUPS } = require("./daily-summary-commits.js");
const { defaultTz, dayWindow } = require("./day-window.js");
const { haversineMeters } = require("./known-stops.js");
const { shortDate } = require("./journeys.js");
const { _consts: STEP_CONSTS, stepsInWindow } = require("./day-steps.js");

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// Carries the deterministic default question through the skeleton/assemble
// split (see {{QUESTION:id:...}} below) without duplicating the near/candidates
// logic at assemble-time. Base64 because the default text is free-form HTML
// (an address, an em-dash, a candidate name) that could otherwise collide with
// the placeholder's own `:` / `}` delimiters.
function b64(s) { return Buffer.from(String(s), "utf8").toString("base64"); }

// Calendar event titles are reproduced verbatim and can carry an em/en dash
// (e.g. "Drive home — Old Port → Hill Town"); email-send hard-blocks
// those in the outbound body, so swap for a comma at render time only — the
// underlying calendar event is never touched.
function escNoDash(s) {
  return esc(s).replace(/\s*[—–]\s*/g, ", ");
}

// The calendar date itself, named: noon UTC of the date read in UTC is that date
// in every zone's sense, so no zone enters it.
function dayTitle(dateStr) {
  const d = new Date(dateStr + "T12:00:00Z");
  const dayName = d.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
  const monthDay = d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  return { dayName, monthDay, h1: `Day of ${dayName}, ${monthDay}` };
}

// unmatched_calendar_events carry their raw ISO offset (the calendar's home
// zone for most Google Calendar events) -- rendering that substring directly
// reads correct only when the day's display tz also happens to be the home
// zone. On a travel day (a day abroad showed "08:40-11:15" for a 2:40pm-local
// flight) it's off by the tz difference and
// visibly contradicts times stated elsewhere in the same report. Convert to
// the day's actual display tz before rendering.
function hhmmInTz(iso, tz) {
  if (!iso) return "";
  if (!tz) return String(iso).slice(11, 16);
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso).slice(11, 16);
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

// The local date (YYYY-MM-DD) of an ISO instant: in `tz` when given, else the
// date the ISO string spells in its own offset (hhmmInTz's raw-digits case).
function ymdInTz(iso, tz) {
  if (!iso) return "";
  if (!tz) return String(iso).slice(0, 10);
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso).slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

// An event's clock times for a one-line listing. An end on a later date than the
// start (a flight's arrival) is left out: printed bare it reads as ending before
// it began ("9:05am-3:42am"). t1 is "" then.
function eventClock(ev, tz) {
  const t0 = hhmmInTz(ev.start, tz);
  const sameDay = ev.end && ymdInTz(ev.end, tz) === ymdInTz(ev.start, tz);
  return { t0, t1: sameDay ? hhmmInTz(ev.end, tz) : "" };
}

// A day that crossed zones (resolve-day's `tzs` has more than one) labels
// every clock with the zone it was read in — each stop is in the local time of
// where the user was (the local time at each location, when the user was
// there), so without the label the clock would jump unexplained. A
// single-zone day gets no label: it renders exactly as before.
function isMultiTz(day) {
  return !!day && crossesZones(day.tzs, day.tz);
}
function tzTag(day, obj) {
  return isMultiTz(day) && obj && obj.tz_abbr ? ` ${obj.tz_abbr}` : "";
}
// An unmatched calendar event has an instant but no position; read it in the
// zone of the stop the user was at when it started (resolve-day's tzAtMs rule).
function eventTz(day, iso) {
  if (!isMultiTz(day)) return { tz: day.tz, abbr: "" };
  const ms = Date.parse(iso);
  const tz = tzAtMs(day.stops, ms, day.tz) || day.tz;
  return { tz, abbr: ` ${tzAbbr(tz, ms)}` };
}

function fmtDur(min) {
  if (min == null) return "";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60), m = min % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// A person whose first visit row began well after the stay did (resolve-day
// annotateCompanionJoins) reads "Sam (from 1:03pm)", so a long stay does not say
// they were there from its first minute. Only when that time is after the stop's own start.
function companionsStr(stop) {
  const joins = stop.companion_joins || {};
  const c = (stop.companions || []).map(x => (typeof x === "string" ? x : x && x.name)).filter(Boolean)
    .map(n => (joins[n] && String(joins[n]) > String(stop.start || "") ? `${n} (from ${fmt12(joins[n])})` : n));
  return c.length ? ` · with ${esc(c.join(" + "))}` : "";
}

// Trailing parentheticals are provenance notes the writer appended, not part of
// the place name: "(confirmed by the user)", "(already reported)",
// "(photo-inferred)". They belong to the tier, not to the venue.
function stripProvenance(n) {
  return String(n || "").replace(
    /\s*\((?:confirmed by [^)]*|already reported|photo[- ]inferred|inferred|guess|unconfirmed)\)\s*$/i,
    "").trim();
}

function placeNameRaw(stop) {
  // The settled day JSON decides identity (daily-summary-day.settleDay ->
  // provenance.title); this file only formats it. Falling through to the
  // resolver's own name is the pre-settle path (a caller that skipped the day
  // builder entirely) and the coordinate fallback is the last resort.
  const p = stop.provenance;
  if (p && p.title) return p.title;
  // A window the user answered as "not a stop" has no venue to name — falling
  // through to the resolver's guess would put the guess back in the manifest
  // (and so in the agent's prose) after the header correctly dropped it.
  if (p && p.non_stop) return "not a stop";
  if (stop.place && stop.place.name) return stop.place.name;
  // A span the phone never saw while the steps say the user was out
  // (lib/day-steps.js splitStopsOnMovedSilence): no position to print.
  if (stop.moved_place_unknown) return "place unknown";
  const la = (typeof stop.lat === "number") ? stop.lat.toFixed(3) : "?";
  const lo = (typeof stop.lon === "number") ? stop.lon.toFixed(3) : "?";
  return `unknown near ${la}, ${lo}`;
}
function placeName(stop) { return stripProvenance(placeNameRaw(stop)); }

// A wake signal (often just "first chat message of the day") can land long
// after GPS shows the user already having left the day's first stop — attaching
// that stop's name to the wake line then asserts the user was still there at a time
// the user demonstrably wasn't (2026-08-06: "Woke 10:17 at Terre de Café" when GPS
// had that stop ending at 09:52). Only name the place when the wake time
// actually falls inside it.
// Compared on instants when both sides have them — on a zone-crossing day the
// wake line and the first stop can be stated in different zones, so their
// HH:MM strings aren't on one axis. Falls back to the strings otherwise.
// What the wake/sleep line may claim (a woke/went-to-sleep line read from weak
// evidence was entirely inaccurate). Only the phone seeing itself used says
// "Woke"; a message, a photo or leaving the flat only proves the user was up BY then.
// The evidence is named so the line can be judged.
const WAKE_EVIDENCE = {
  first_user_message: "first message", phone_context: "first phone check-in", first_photo: "first photo",
  left_overnight_place: "left where you slept", phone_lock_event: "phone unlocked", phone_usage: "phone in use",
  phone_unlocks: "phone unlocked",
};
const SLEEP_EVIDENCE = {
  last_user_message: "last message", phone_context: "last phone check-in", last_photo: "last photo",
  phone_lock_event: "last unlock", phone_usage: "phone last in use",
};
const PHONE_USE = new Set(["phone_unlocks", "phone_lock_event", "phone_usage"]);
const sawPhone = (x) => !!(x.phone_use || PHONE_USE.has(x.source));
// The night record (sleep_nights, 2026-10-08) speaks for itself: the Watch
// measured sleep; the phone saw itself go down / come up.
const NIGHT_WAKE = { night_watch: { verb: "Woke", note: " (Watch)" }, night_phone_up: { verb: "Woke", note: "" } };
const NIGHT_SLEEP = {
  night_watch: { verb: "Fell asleep", note: " (Watch)" },
  night_phone_down: { verb: "Phone down", note: "" },
  "night_phone_down+typical_latency": { verb: "Asleep around", note: " (phone down + usual reading time)" },
};
function wakeWords(w) {
  if (NIGHT_WAKE[w.source]) return NIGHT_WAKE[w.source];
  const ev = WAKE_EVIDENCE[w.source];
  return { verb: sawPhone(w) ? "Woke" : "Up by", note: ev && !sawPhone(w) ? ` (${ev})` : "" };
}
function sleepWords(sl) {
  if (NIGHT_SLEEP[sl.source]) return NIGHT_SLEEP[sl.source];
  const ev = SLEEP_EVIDENCE[sl.source];
  return { verb: sawPhone(sl) ? "Phone last used" : "Last seen up", note: ev && !sawPhone(sl) ? ` (${ev})` : "", weak: true };
}

// A weak sleep reading ("Last seen up", "Phone last used") is a time of day with no date, so on the
// day's own page it reads as the day's own evening. When the reading's instant is before the day's
// midnight in the day's own zone, the line says so. The Watch and phone-down readings keep their
// wording (they say "fell asleep"). JORI_SLEEP_LINE_DAY=0 turns it off.
function sleepReadingBeforeDay(day) {
  if (process.env.JORI_SLEEP_LINE_DAY === "0") return false;
  const ms = day && day.sleep && day.sleep.ts_ms;
  const tz = day && ((day.path && day.path.tz) || day.tz);
  if (!Number.isFinite(ms) || !day.date || !tz) return false;
  const w = dayWindow(day.date, tz);
  return Number.isFinite(w && w.startMs) && ms < w.startMs;
}

// The day's opening line: the night that led into it — when the user went to sleep
// the evening before, when the user woke, and how long the Watch had the user asleep.
// "Fell asleep 11:48pm (Watch) · Woke 6:52am (Watch) · 6h 54m asleep".
function nightLine(day, stops, fmt) {
  const parts = [];
  if (day.sleep && day.sleep.at) {
    const sw = sleepWords(day.sleep);
    const when = sw.weak && sleepReadingBeforeDay(day) ? " the evening before" : "";
    parts.push(`${sw.verb} ${fmt(day.sleep.at)}${tzTag(day, day.sleep)}${when}${sw.note}`);
  }
  if (day.wake && day.wake.at) {
    const w0 = wakeCoherentWithFirstStop(day.wake, stops[0]) ? placeName(stops[0]) : "";
    const ww = wakeWords(day.wake);
    parts.push(`${ww.verb} ${fmt(day.wake.at)}${tzTag(day, day.wake)}${w0 ? ` at ${w0}` : ""}${ww.note}`);
    if (day.wake.asleep_min) parts.push(`${fmtDur(day.wake.asleep_min)} asleep`);
  }
  return parts.length ? parts.join(" · ") : null;
}

// ---------- the night, in words ----------
// The Watch's sleep segments read accurately, so the summary includes them.
// When the Watch recorded the night (resolve-day's `night`), the summary opens
// with it as a sentence instead of the stat line above: when the user fell
// asleep, when the user woke,
// roughly how long, and any wake-up worth naming. Every time and length in it
// is CODE's (sleep-night.js, read in the night's own zone). The narrator may
// say it better in `prose.night`, but only with times it was given — see
// nightTimesOk. Sleep is health data: it lives in this self-addressed email
// and the private day page, nowhere else.
const COUNT = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const countWord = (k) => COUNT[k] || String(k);
function roughMin(m) {
  return m < 10 ? `${m} minute${m === 1 ? "" : "s"}` : `about ${Math.round(m / 5) * 5} minutes`;
}
function roughHours(min) {
  if (min < 60) return `${min} minutes`;
  const q = Math.round(min / 15), h = Math.floor(q / 4), f = ["", "¼", "½", "¾"][q % 4];
  return `${h}${f} hour${h === 1 && !f ? "" : "s"}`;
}

function nightSentence(n, fmt = fmt12) {
  const t = (hm) => `${fmt(hm)}${n.tz_abbr ? ` ${n.tz_abbr}` : ""}`;
  const ups = n.wakeups || [];
  const lastUp = ups.length && ups[ups.length - 1].final_doze ? ups[ups.length - 1] : null;
  const during = lastUp ? ups.slice(0, -1) : ups;
  const notable = during.filter(w => w.notable);
  const brief = during.length - notable.length;
  const stirrings = `${countWord(brief)} brief stirring${brief === 1 ? "" : "s"}`;
  let lead;
  if (n.woke_range) {
    const r = n.woke_range;
    lead = r.from === r.to
      ? `You fell asleep around ${t(n.fell_asleep)} and were up some time after ${t(r.to)}`
      : `You fell asleep around ${t(n.fell_asleep)} and woke somewhere between ${t(r.from)} and a little after ${t(r.to)}`;
    lead += `; the Watch's last stretch of sleep has no end time, so that's as close as it gets.`
      + ` That's at least ${roughHours(n.asleep_min)} of sleep.`;
  } else if (lastUp) {
    lead = `You fell asleep around ${t(n.fell_asleep)}, surfaced at ${t(lastUp.at)} for ${roughMin(lastUp.min)},`
      + ` dozed a little longer and were up for good at ${t(n.woke)}: about ${roughHours(n.asleep_min)} of actual sleep.`;
  } else {
    lead = `You fell asleep around ${t(n.fell_asleep)} and woke at ${t(n.woke)}: about ${roughHours(n.asleep_min)} of actual sleep.`;
  }
  let rest;
  if (!notable.length && !brief) rest = lastUp ? "Before that it was an unbroken night." : "It was an unbroken night.";
  else if (!notable.length) rest = `${lastUp ? "Before that, a" : "A"} settled night, with just ${stirrings}.`;
  else {
    const plus = brief ? `, plus ${stirrings}` : "";
    rest = notable.length === 1
      ? `You were awake for ${roughMin(notable[0].min)} around ${t(notable[0].at)}${plus}.`
      : `You were up ${countWord(notable.length)} times in the night (${notable.map(w => `${t(w.at)} for ${roughMin(w.min)}`).join(", ")})${plus}.`;
  }
  return `${lead} ${rest}`;
}

// The facts the narrator writes `prose.night` from: every time already in the
// email's 12-hour form (never a zone for it to convert), plus code's sentence.
function nightForNarrator(n) {
  const t = (hm) => `${fmt12(hm)}${n.tz_abbr ? ` ${n.tz_abbr}` : ""}`;
  return {
    fell_asleep: t(n.fell_asleep),
    woke: n.woke ? t(n.woke) : null,
    woke_range: n.woke_range ? { from: t(n.woke_range.from), to_a_little_after: t(n.woke_range.to) } : null,
    asleep: `${n.woke_range ? "at least" : "about"} ${roughHours(n.asleep_min)}`,
    wakeups: (n.wakeups || []).map(w => ({ at: t(w.at), min: w.min,
      ...(w.notable ? { notable: true } : {}), ...(w.final_doze ? { final_doze: true } : {}) })),
    default_sentence: nightSentence(n),
  };
}

// Every clock time the narrator's night paragraph states must be one the code
// computed. A "7:36am" must be one of the night's times exactly; a bare "2am"
// must be within half an hour of one. The chat answer this paragraph comes
// from first called a 04:11Z wake-up 6:11am when it was 7:11am IDT, so the
// narrator quotes and never converts — and a paragraph with a time it wasn't
// given ships code's sentence instead.
const toMin = (h, m, mer) => ((h % 12) + (mer.toLowerCase() === "p" ? 12 : 0)) * 60 + m;
function nightTimesOk(text, n) {
  const allowed = [n.fell_asleep, n.woke, n.woke_range && n.woke_range.from, n.woke_range && n.woke_range.to,
    ...(n.wakeups || []).map(w => w.at)].filter(Boolean)
    .map(hm => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; });
  if (!text || !allowed.length) return false;
  const near = (min, tol) => allowed.some(a => { const d = Math.abs(a - min) % 1440; return Math.min(d, 1440 - d) <= tol; });
  let seen = 0;
  // lang-regex-ok: clock times in our own narrator's paragraph, each checked against the code-computed set; decides nothing about what the user meant
  for (const m of String(text).matchAll(/\b(\d{1,2}):(\d{2})(?:\s*([ap])\.?m\b\.?)?/gi)) {
    const h = +m[1], mm = +m[2];
    const ok = m[3] ? near(toMin(h, mm, m[3]), 0)
      : (h > 12 ? [h * 60 + mm] : [h * 60 + mm, toMin(h, mm, "a"), toMin(h, mm, "p")]).some(x => near(x, 0));
    if (!ok) return false;
    seen++;
  }
  // lang-regex-ok: bare "2am"-style clock times in our own narrator's paragraph, checked against the code-computed set
  for (const m of String(text).matchAll(/(?<![\d:.])(\d{1,2})\s*([ap])\.?m\b\.?/gi)) {
    if (!near(toMin(+m[1], 0, m[2]), 30)) return false;
    seen++;
  }
  return seen > 0;
}

// What the night paragraph says: the narrator's version when every time in it
// is one of the night's, else code's sentence. A night with only a wake RANGE
// always gets code's sentence: "woke at 7:46am" would pass the time check while
// claiming the precision the range exists to deny.
function nightText(written, n, fallback) {
  const w = typeof written === "string" ? written.trim() : "";
  if (!w) return fallback;
  if (!n.woke_range && nightTimesOk(w, n)) return w;
  process.stderr.write(n.woke_range
    ? "[daily-summary] prose.night ignored: the Watch's last stretch has no end time, so the code's range sentence ships\n"
    : "[daily-summary] prose.night states a time the night's facts don't have; using the code's sentence\n");
  return fallback;
}

function wakeCoherentWithFirstStop(wake, stop) {
  const wakeAt = wake && typeof wake === "object" ? wake.at : wake;
  if (!stop || !stop.start || !stop.end || !wakeAt) return false;
  const ms = wake && typeof wake === "object" ? wake.ts_ms : null;
  if (Number.isFinite(ms) && Number.isFinite(stop.start_ts_ms) && Number.isFinite(stop.end_ts_ms)) {
    return ms >= stop.start_ts_ms && ms <= stop.end_ts_ms;
  }
  return wakeAt >= stop.start && wakeAt <= stop.end;
}


// True when the day's geometry is straight lines between fixes rather than the
// street-matched path — the map-matcher was unreachable (2026-09-01: the public
// Valhalla instance timed out and OSRM returned nothing). Straight lines are a
// FLOOR on the real distance, never the real distance, so every number derived
// from them is marked as approximate rather than stated.
function geometryEstimated(resolved) {
  return ((resolved && resolved.path && resolved.path.stats) || {}).geometry_source
    === "straight_line_fallback";
}

// A walk's own measurements: how far it went, taken from the street-matched
// path. The duration is already in the header's time range, so only distance
// goes here — and only when it's enough to be worth stating.
//
// A block whose route the matcher never drew (a hole over its window: the block
// then measured only the one point of the stops it absorbed, 0 m, or a straight
// line between a few of them, a floor) still has the steps taken in its minutes.
// Its distance is then the steps times the day's stride (excursionDistance), said
// "about" and counted in the header like a step-only walk line; a route the
// matcher did draw is never replaced. JORI_EXCURSION_STEPS_DISTANCE=0: the route
// or nothing, as before.
//
// A loop out and back over a stretch the phone was silent (`loop_in_gap`) has a route the
// router drew between the points it did see: the least the walk covered, not what was
// walked (2026-11-22: a 28-minute walk printed "0.3 mi · 2,122 steps", 0.26 m a step,
// which no walker has, and the reviewer held the day). When its steps reach farther than
// that route at the shortest stride a walker has (STRIDE_MIN_M), the steps' floor is the
// distance, said "at least", as for a bridged walk line (movementHtml). A route the steps
// do not outrun, and every block the phone traced, keeps its route.
// JORI_GAP_LOOP_STEPS_FLOOR=0: the route, as before.
function excursionDistance(stop, resolved) {
  const ex = stop && stop.excursion;
  if (!ex) return null;
  const routed = ex.routed_m != null && ex.routed_m / M_PER_MILE >= 0.1 ? ex.routed_m : null;
  const floorOnly = ex.geometry === "straight_line_fallback";
  if (routed != null && !floorOnly && ex.loop_in_gap === true && process.env.JORI_GAP_LOOP_STEPS_FLOOR !== "0"
      && ex.mode !== "driving" && ex.steps >= 100 && ex.steps * STRIDE_MIN_M > routed) {
    return { m: ex.steps * STRIDE_MIN_M, estimated: true, floor: true };
  }
  if (routed != null && !floorOnly) return { m: routed, estimated: false };
  const byStepsOn = process.env.JORI_EXCURSION_STEPS_DISTANCE !== "0" && ex.mode !== "driving" && ex.steps >= 100;
  const est = byStepsOn ? walkMeters(resolved, { steps: ex.steps }) : null;
  if (est != null && (routed == null || est > routed)) return { m: est, estimated: true };
  return routed != null ? { m: routed, estimated: false } : null;
}
function excursionMetaHtml(stop, resolved) {
  const d = excursionDistance(stop, resolved);
  const mi = d ? d.m / M_PER_MILE : null;
  const st = stop.excursion && stop.excursion.steps >= 100 ? `${stepsWords(stop.excursion.steps)}` : "";
  if (mi == null && !st) return "";
  const approx = d && d.estimated ? (geometryEstimated(resolved) || d.floor ? "at least " : "about ")
    : geometryEstimated(resolved) ? "at least " : "";
  const parts = [mi != null ? `${approx}${mi.toFixed(1)} mi` : null, st || null].filter(Boolean);
  return ` <span style="color:#999;">· ${parts.join(" · ")}</span>`;
}

// -------- steps (lib/day-steps.js, 2026-11-05) --------
// Counts are measurements, printed by code like the miles; the narrator may
// mention a walk, never invent a count.
function stepsWords(n) { return `${Math.round(n).toLocaleString("en-US")} steps`; }
function msToHHMM(ms, tz) { return hhmmInTz(new Date(ms).toISOString(), tz); }
// Walks the step readings found inside a stop the spine kept whole (the evening
// walk while the day says "Home"). A walk inside a stop this email doesn't draw
// is listed under the drawn stop it overlaps most.
function stopWalks(resolved, stop, drawn) {
  const walks = ((resolved.steps && resolved.steps.walks) || []).filter(w => w.kind === "in_stop");
  return walks.filter(w => {
    // a block of a stop split on a meeting (splitOnMeetings) takes its stop's walks by time. A walk filed
    // under the stop can begin before the stop does (on the way in): the stop's first block takes it
    // (clipped to the block below), or it matches no block and its line is lost.
    if (stop._piece_of && w.stop_id === stop._piece_of) {
      const first = drawn.reduce((m, d) => (d._piece_of === stop._piece_of ? Math.min(m, d.start_ts_ms) : m), stop.start_ts_ms);
      return (w.start_ms >= stop.start_ts_ms || stop.start_ts_ms <= first) && w.start_ms < stop.end_ts_ms;
    }
    if (w.stop_id === stop.id) return true;
    if (drawn.some(d => d.id === w.stop_id)) return false;
    return w.start_ms >= stop.start_ts_ms && w.start_ms < stop.end_ts_ms;
  }).map(w => clipWalkToStop(w, stop)).filter(Boolean);
}
// A walk printed under a stop is the part of it inside the stop. A sustained walk
// is filed under the stop holding most of it, so it can begin on the way in (or run
// on past the stop's end), and its line then read "Walk 7:48 to 8:04am" under a stop
// that began at 7:52, beside a "3 min between stops" line for the same minutes
// (2026-11-07). The part outside belongs to the travel line; the part inside keeps
// its share of the steps, and is dropped when too little is left to be a walk.
// JORI_WALK_CLIP_TO_STOP=0: the whole walk, as before.
function clipWalkToStop(w, stop) {
  if (process.env.JORI_WALK_CLIP_TO_STOP === "0") return w;
  if (!Number.isFinite(stop.start_ts_ms) || !Number.isFinite(stop.end_ts_ms)) return w;
  const a = Math.max(w.start_ms, stop.start_ts_ms), b = Math.min(w.end_ms, stop.end_ts_ms);
  if (a === w.start_ms && b === w.end_ms) return w;
  if (!(b > a) || !(w.end_ms > w.start_ms)) return null;
  const steps = Math.round(w.steps * ((b - a) / (w.end_ms - w.start_ms)));
  const mins = Math.round((b - a) / 60000);
  const { WALK_MIN_MIN, WALK_MIN_TOTAL } = STEP_CONSTS;
  return mins >= WALK_MIN_MIN && steps >= WALK_MIN_TOTAL ? { ...w, start_ms: a, end_ms: b, mins, steps, clipped_to_stop: true } : null;
}
// A walk the readings found inside a stop has a count and no route, so its
// distance is the count times the day's stride: the metres per step of the
// day's mapped walks. Walk blocks measure it best (route and count over the
// same window); walking legs stand in only on a day with none. A mapped walk
// whose own stride no walker has (a route the user rode most of, a count that
// missed most of it) is left out, and a day with nothing to measure keeps the
// line without a distance.
const STRIDE_MIN_M = 0.45, STRIDE_MAX_M = 0.95, STRIDE_MIN_STEPS = 500;
// Fewest steps in a line's minutes that can say a distance is too far to have been walked.
const STEPS_CEILING_MIN = 50;
// Fewest steps a minute, over the minutes between two stops, for the step readings to be a walk there.
const GAP_WALK_MIN_SPM = 25;
// A walk between two stops this close, over a route this short, is movement at one place.
const SAME_PLACE_WALK_M = 60, SAME_PLACE_WALK_MAX_M = 250;
function dayStrideM(resolved) {
  const pool = (pairs) => {
    let m = 0, n = 0;
    for (const [meters, steps] of pairs) {
      if (!(meters > 0) || !(steps >= STRIDE_MIN_STEPS)) continue;
      const s = meters / steps;
      if (s < STRIDE_MIN_M || s > STRIDE_MAX_M) continue;
      m += meters; n += steps;
    }
    return n >= 2 * STRIDE_MIN_STEPS ? m / n : null;
  };
  // A block measured by straight lines between a few points is a floor, not a route:
  // its metres over its steps is no stride, and the steps' own estimate would lean on it.
  const floorBlock = s => process.env.JORI_EXCURSION_STEPS_DISTANCE !== "0" && s.excursion.geometry === "straight_line_fallback";
  const blocks = ((resolved && resolved.stops) || []).filter(s => s.excursion && !floorBlock(s))
    .map(s => [s.excursion.routed_m, s.excursion.steps]);
  const legs = (((resolved && resolved.path) || {}).spine || []).filter(l => l.type === "leg" && l.mode === "walking")
    .map(l => [l.walked_m != null ? l.walked_m : l.routed_m, l.steps]);
  return pool(blocks) ?? pool(legs);
}
// Under a tenth of a mile prints nothing, as for a walk block.
function walkMeters(resolved, w) {
  const stride = w && w.steps > 0 ? dayStrideM(resolved) : null;
  const m = stride != null ? w.steps * stride : null;
  return m != null && m / M_PER_MILE >= 0.1 ? m : null;
}
function walkLineText(resolved, stop, w) {
  const tz = stop.tz || resolved.tz;
  const wm = walkMeters(resolved, w);
  const dist = wm != null ? ` · ${geometryEstimated(resolved) ? "at least" : "about"} ${(wm / M_PER_MILE).toFixed(1)} mi` : "";
  return `Walk ${span12(msToHHMM(w.start_ms, tz), msToHHMM(w.end_ms, tz))} · ${fmtDur(w.mins)}${dist} · ${stepsWords(w.steps)}`;
}
// A walk under a stop joins the stop's list in time order with its commits and calls:
// printed above them, a 10pm walk sat over the 5pm work lines of the same stop
// (2026-11-07). JORI_WALK_IN_LIST=0 prints the walks as paragraphs above the list.
function walkItemHtml(resolved, stop, w) {
  return `<li class="walk" style="list-style:none;margin-left:-20px;color:#888;font-style:italic;font-size:13px;">`
    + `${esc(walkLineText(resolved, stop, w))}</li>`;
}
function stopWalksHtml(resolved, stop, drawn) {
  return stopWalks(resolved, stop, drawn).map(w =>
    `<p class="walk" style="color:#888;font-style:italic;margin:0 0 6px;font-size:13px;">${esc(walkLineText(resolved, stop, w))}</p>`).join("\n");
}
// Walks the step readings found in a stop this email does not draw, on a gap between two stops it does where a journey
// is drawn: the journey is that gap's whole line, so a walk round the block after the car was left, in a dwell too
// short to draw, printed nowhere (a 16-minute walk of 1,318 steps, while the header counted the steps). Each prints
// after the journey as its own line, the part of the walk inside its own stop's window (the minutes before belong to
// the journey). JORI_JOURNEY_GAP_WALKS=0 leaves them out.
function gapWalks(resolved, a, b, drawn) {
  if (process.env.JORI_JOURNEY_GAP_WALKS === "0" || !a || !b) return [];
  const all = resolved.stops || [];
  return ((resolved.steps && resolved.steps.walks) || [])
    .filter(w => w.kind === "in_stop" && !drawn.some(d => d.id === w.stop_id))
    .map(w => { const h = all.find(x => x.id === w.stop_id); return h ? clipWalkToStop(w, h) : null; })
    .filter(w => w && w.start_ms >= a.end_ts_ms && w.end_ms <= b.start_ts_ms + 60_000);
}
function gapWalksHtml(resolved, a, b, drawn) {
  return gapWalks(resolved, a, b, drawn).map(w =>
    `<p class="walk" style="color:#888;font-style:italic;margin:0 0 6px;font-size:13px;">${esc(walkLineText(resolved, a, w))}</p>`).join("\n");
}
// Steps over the spine legs a "Walked N miles" line prints, or "" when any of
// them has no reading (a partial count would read as the whole walk's). A leg
// that holds a walk the readings found carries the whole walk's count only when
// that walk sits inside the stretch the line times (lib/day-steps.js: the steps
// start before GPS sees the user leave and end after it sees them arrive). A
// walk running well past the stretch spills into the stops beside it, and its
// count beside the line's distance and minutes reads as a walk nobody takes,
// so the line keeps the leg's own steps.
function legsStepsTxt(spineLegs, fromMs = null, toMs = null, resolved = null) {
  if (!spineLegs.length || spineLegs.some(l => l.steps == null)) return "";
  // The steps in the very minutes the line prints, when the day carries its minutes
  // (lib/day-steps.js stepsInWindow). The legs' own counts leave out every stretch of
  // those minutes no leg holds: a pass the email does not draw (a visit row the phone
  // wrote on the way) or a dwell's tail past its stop's edge. A 9-minute line over 0.7
  // miles printed 441 steps, the 4 minutes its two legs held, while the 6-minute pass
  // between them held over 600 more. JORI_WALK_STEPS_WINDOW=0: the legs' counts.
  if (resolved && fromMs != null && toMs != null && process.env.JORI_WALK_STEPS_WINDOW !== "0") {
    const w = stepsInWindow(resolved.steps, fromMs, toMs);
    if (w != null) return w >= 100 ? `, ${stepsWords(w)}` : "";
  }
  // Legs cut at a stop the spine has no dwell for (cutLegsAtStops): the line's
  // count is the walking in its own minutes, not shares of the legs' counts.
  if (resolved && fromMs != null && toMs != null && spineLegs.some(l => l.cut_at_stop)) {
    const w = walkStepsBetween(resolved, fromMs, toMs);
    if (w != null) return w >= 100 ? `, ${stepsWords(w)}` : "";
  }
  const slack = 3 * 60000;
  const inside = l => fromMs != null && toMs != null && (l.walks || []).every(w => w.start_ms >= fromMs - slack && w.end_ms <= toMs + slack);
  const n = spineLegs.reduce((t, l) => t + (l.walk_steps != null && inside(l) ? Math.max(l.walk_steps, l.steps) : l.steps), 0);
  return n >= 100 ? `, ${stepsWords(n)}` : "";
}

// Format the settled title. Certainty is visible at a glance: an answered/known venue is bold; a guess is muted and marked;
// a weak guess is shown as approximate with its competing alternatives, never
// asserted as fact.
//
// This function makes NO identity decisions — `title`, `certainty`, `title_kind`
// and `alternatives` are settled upstream in the day JSON (see
// lib/daily-summary-day.js). It only chooses the styling. That's the
// 2026-07-27 split: deciding at render time is what let a title disagree with
// the prose written against a different snapshot of the same day.
function venueHeaderHtml(stop, resolved) {
  const p = stop.provenance;
  if (!p) return `<b>${esc(placeName(stop))}</b>`;
  const name = esc(placeName(stop));

  // A walk from the base and back. Not a hedge and not an absence — it is the
  // slot, so it asserts like any other title, with the distance it covered.
  if (p.excursion) {
    return `<b>${name}</b>${excursionMetaHtml(stop, resolved)}`;
  }

  // A stretch the user told us wasn't a stop: the user's words, else an honest area label,
  // else just "not a stop" — never the nearest POI, never alternatives.
  if (p.non_stop || p.title_kind === "movement") {
    // The title names the PLACE; this marker carries what the user was doing there —
    // the user's own verb when the user gave one, an honest "moving" when we inferred the
    // walk from drift and pace.
    const doing = p.movement_verb || (p.merged_walk ? "moving" : "not a stop");
    // `doing` already IS "not a stop" when there's no verb — don't say it twice
    // (2026-10-07 shipped "9:28am · not a stop, not a stop").
    if (p.certainty === "none" || !p.title) return `<span style="color:#999;">${esc(doing === "not a stop" ? doing : `${doing}, not a stop`)}</span>`;
    return `<span style="color:#555;">${name}</span> <span style="color:#999;">· ${esc(doing)}</span>`;
  }
  // The phone logged nothing and the steps say the user was out: the place is
  // unknown, and that is all the header says (never a count).
  if (p.moved_place_unknown && !p.title) return `<span style="color:#999;">place unknown · steps show movement</span>`;
  if (p.certainty === "none" || !p.title) return `<span style="color:#999;">unlabeled</span>`;
  // An unanswered card's default (2026-10-22): a guess, said as one.
  if (p.probable) return `<span style="color:#999;">probably</span> <span style="color:#555;">${name}</span>`;

  switch (p.certainty) {
    case "answered":
    case "known":
    case "corroborated":
      return `<b>${name}</b>`;
    case "weak_guess": {
      const alts = (p.alternatives || []).filter(Boolean).slice(0, 2);
      const altStr = alts.length
        ? ` <span style="color:#999;">· unconfirmed (also: ${esc(alts.join(", "))})</span>`
        : ` <span style="color:#999;">· unconfirmed</span>`;
      return `<span style="color:#555;">~${name}?</span>${altStr}`;
    }
    case "guess":
    default:
      // An honest area label (neighborhood) isn't hedged — it isn't pretending
      // to be a venue. A single-signal venue guess gets a muted "likely".
      return p.title_kind === "area"
        ? `<b>${name}</b>`
        : `<span style="color:#555;">${name}</span> <span style="color:#999;">· likely</span>`;
  }
}

function normCalWords(s, minLen = 4) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(w => w.length >= minLen);
}

// Gate for printing "· cal: X" on a stop header. Calendar events (all-day or timed) are background cues resolve-day attaches
// to every overlapping stop, never asserted verbatim unless another signal
// confirms them — GPS (the event's own `location` field independently agrees
// with this stop's resolved place, computed as `location_match` in
// enrichStopsWithCalendar) or an answer (chat/txn already confirmed this
// stop's identity and it names the same thing as the event). Plain time
// overlap — which is all `calendar_event` used to require — is not
// corroboration by itself (that's what tagged a multi-day "Stay at ..."
// accommodation block onto every single stop).
// A TIMED event this stop barely overlaps is one the user passed through, not
// one attended — an 11-minute pause on the drive home carried a concert's
// "cal:" line because it fell inside the concert's 2.5h window, 20 km from
// the venue. Long container events (a multi-day stay) are exempt: a 5-hour stop
// can only ever be a sliver of a 9-day block, and that one IS corroboration.
// At the event's own place the bar is lower: the share test exists for a
// stop somewhere else that merely overlaps the event's hours, and a calendar block is
// usually padded past the errand it holds. A 24-minute stop at the place an hour-long
// block names covers 36% of it, and was listed as "not matched" right beside the stop
// that was that event. A quarter of the event at its own place is still required, so
// a short pause by a venue during a long show is not taken for attending it.
const CAL_TIMED_MAX_MIN = 12 * 60;
const CAL_MIN_EVENT_SHARE = 0.4;
const CAL_MIN_EVENT_SHARE_AT_PLACE = 0.25;

function calendarSharesEnough(cal) {
  if (!cal || cal.duration_min == null || cal.duration_min > CAL_TIMED_MAX_MIN) return true;
  if (cal.event_share == null) return true;
  return cal.event_share >= (cal.location_match ? CAL_MIN_EVENT_SHARE_AT_PLACE : CAL_MIN_EVENT_SHARE);
}

// People, as well as places: an event with no location of its own whose title
// names someone the user's record puts at this stop is that stop. A "Sam and
// Alex" event, 8-9pm, sat inside a dinner; the user confirmed they were there,
// the visit row carried them, and the event was still listed as "not matched to
// a location" right under "Restaurant · with Sam + Alex". The
// names are the stop's own companions, compared word for word, the same test
// the venue name gets below. An event placed somewhere else is never matched by
// who was there.
// Names are compared down to three letters: the four-letter floor that keeps
// "with" and "the" out of the venue comparison also dropped every three-letter
// name, so an event titled with one never matched the person on the stop.
const CAL_NAME_MIN_LEN = 3;
function calendarNamesCompanion(stop, cal) {
  if (cal.location) return false;
  const words = new Set(normCalWords(cal.summary, CAL_NAME_MIN_LEN));
  if (!words.size) return false;
  return (stop.companions || []).some((c) => {
    const nameWords = normCalWords(typeof c === "string" ? c : c && c.name, CAL_NAME_MIN_LEN);
    return nameWords.length > 0 && nameWords.every((w) => words.has(w));
  });
}

// A place-less event that missed every stop by minutes. Its hours are the plan:
// "Pick up Sam", 17:30-18:00, for a flight that landed at 17:25, and the pickup
// the user described ("Picking up Sam at the airport now", 6:09pm) was
// 18:06-18:12, listed as "not matched" right beside its own stop. Such an event goes
// on the nearest stop within CAL_NEAR_MISS_MIN of it that has no event of its own
// and that someone its title names JOINS the user at (on that stop, not on the one
// before it; for a stop just before the event, someone who is gone by the one after),
// stamped near_miss_min; calendarCorroborated takes it on that person. "Dinner
// with <partner>" cannot land this way: the partner is on every stop. An event a stop overlaps is
// left alone. Run by prep on the resolved day. JORI_CAL_NEAR_MISS=0 turns it off.
const CAL_NEAR_MISS_MIN = 15;
function attachNearMissEvents(day) {
  if (process.env.JORI_CAL_NEAR_MISS === "0") return [];
  const stops = (day && day.stops) || [];
  const nameOf = (c) => (typeof c === "string" ? c : c && c.name);
  const timed = (ev) => ev && ev.summary && String(ev.start || "").includes("T");
  // A place-less event on a stop it no longer overlaps is not that stop's: a stop cut
  // into pieces hands its event to every piece ("Pick up Sam" once rode on two
  // pieces of a 14:12-17:35 blend, ending 17:28). It is unmatched.
  const pool = [...((day && day.unmatched_calendar_events) || [])];
  const key = (ev) => `${ev.summary}|${ev.start}`;
  const pooled = new Set(pool.map(key));
  let released = 0;
  for (const s of stops) {
    const c = s.calendar_event;
    if (!timed(c) || c.location || c.near_miss_min != null) continue;
    if (s.start_ts_ms < Date.parse(c.end) && s.end_ts_ms > Date.parse(c.start)) continue;
    s.calendar_event = null;
    released += 1;
    if (!pooled.has(key(c))) {
      pooled.add(key(c));
      pool.push({ summary: c.summary, location: null, start: c.start, end: c.end,
                  duration_min: Math.round(c.duration_min), physical: false });
    }
  }
  const left = [], out = [];
  for (const ev of pool) {
    const sMs = Date.parse(ev && ev.start), eMs = Date.parse(ev && ev.end);
    let best = null;
    if (timed(ev) && !ev.location
        && Number.isFinite(sMs) && Number.isFinite(eMs)
        && !stops.some((s) => s.start_ts_ms < eMs && s.end_ts_ms > sMs)) {
      stops.forEach((s, i) => {
        if (s.calendar_event || !Number.isFinite(s.start_ts_ms) || !Number.isFinite(s.end_ts_ms)) return;
        const gap = Math.max(s.start_ts_ms - eMs, sMs - s.end_ts_ms);
        if (gap <= 0 || gap > CAL_NEAR_MISS_MIN * 60000) return;
        // After the event: the person is new since the stop before. Before it: gone
        // by the stop after. No stop on that side, no way to tell: left alone.
        const other = stops[s.start_ts_ms >= eMs ? i - 1 : i + 1];
        if (!other) return;
        const there = new Set((other.companions || []).map(nameOf));
        const joined = (s.companions || []).filter((c) => !there.has(nameOf(c)));
        if (!calendarNamesCompanion({ companions: joined }, ev)) return;
        if (!best || gap < best.gap) best = { s, gap };
      });
    }
    if (!best) { left.push(ev); continue; }
    const min = Math.round(best.gap / 60000);
    best.s.calendar_event = { summary: ev.summary, location: null, location_match: false,
      start: ev.start, end: ev.end, duration_min: ev.duration_min, physical: false,
      event_share: 0, near_miss_min: min };
    out.push({ stop_id: best.s.id, event: ev.summary, near_miss_min: min });
  }
  if (out.length || released) day.unmatched_calendar_events = left;
  return out;
}

// And the user's words (2026-10-21): "hilton hotel for the AI conference", the user's answer
// for the 10:30 stop, while "Future of AI 2026 conference" (8am-4pm, no location)
// was listed as not matched right under it. A model read the user's words and said they
// name the event (lib/calendar-in-words.mjs, run by prep): the event is that
// stop, however little of a long event the stop covers, since the user said the user went.
// A stop the event itself named (resolve-day gave it the event's own title, or the venue and address the event
// holds, as its place: source calendar_corroborated) IS that event, however little of the event's hours the day
// left it. The share test below is for a stop somewhere else that merely overlaps the hours; a stop cut at the
// day's end keeps only the part of a late block that fell inside the day (a third of a 45-minute pickup began
// 15 minutes before midnight), fell under the bar and printed the event a second time under "Events not
// matched" beside the stop built from it. JORI_CAL_NAMED_STOP=0 restores the share test for it.
function stopNamedByEvent(stop, cal) {
  if (process.env.JORI_CAL_NAMED_STOP === "0") return false;
  const p = stop && stop.place;
  if (!p || p.source !== "calendar_corroborated" || !p.name || !cal) return false;
  const same = (a, b) => !!a && !!b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  return same(p.name, cal.summary) || same(p.address, cal.location);
}
function calendarCorroborated(stop) {
  const cal = stop.calendar_event;
  if (!cal || !cal.summary) return false;
  if (cal.in_his_words && !cal.location) return true;
  // A near miss (attachNearMissEvents) is that stop on the person who joined the user there.
  if (cal.near_miss_min != null) return calendarNamesCompanion(stop, cal);
  if (stopNamedByEvent(stop, cal)) return true;
  if (!calendarSharesEnough(cal)) return false;
  if (cal.location_match) return true;
  if (calendarNamesCompanion(stop, cal)) return true;
  const p = stop.provenance;
  const confirmedName = p && (p.tier === "CONFIRMED" || p.tier === "CORROBORATED")
    ? (p.confirmed_name || p.display_name) : null;
  if (!confirmedName) return false;
  const calWords = new Set([...normCalWords(cal.summary), ...normCalWords(cal.location)]);
  if (calWords.size === 0) return false;
  return normCalWords(confirmedName).some(w => calWords.has(w));
}

// The header is time, place, duration, companions. No `cal:` line — a corroborating calendar event is evidence FOR the title, not
// something to print beside it. When it corroborates, the title is already
// right; restating the event just repeats the stop in machine words. It stays
// in the manifest (`calendar_event.corroborated`), where it does its real job:
// telling the agent what it may state in the prose.
// "12:30pm Lunch at Bistro Example" -- a START time, not a range (start times
// are enough; exact start and end times for events are not needed). GPS stops
// emitting the moment the user sits down, so an end
// time is frequently invented precision. The approximate length belongs in the
// prose, where it can be hedged.
function fmt12(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ""));
  if (!m) return String(hhmm || "");
  let h = parseInt(m[1], 10);
  const suffix = h >= 12 ? "pm" : "am";
  h = h % 12 || 12;
  return `${h}:${m[2]}${suffix}`;
}

// The follow-up for a stop nobody named, in the email's own words: 12-hour
// times like every other time in it, and the shortlist as names only. It used to
// read "~17:21-17:31 — <a bar> (21m), <a café> (37m), ... or somewhere else?",
// the one line in the email in 24-hour time and metres.
function span12(a, b) {
  const x = fmt12(a), y = fmt12(b);
  const sameHalf = x.length > 2 && y.length > 2 && x.slice(-2) === y.slice(-2);
  return sameHalf ? `${x.slice(0, -2)} to ${y}` : `${x} to ${y}`;
}
function namesOr(names) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}
function unknownStopQuestion(u, tz, escape, bold, tellMe = "") {
  const cands = (u.candidates || []).filter(c => c && c.name);
  // The phone logged nothing here and the steps say the user was out
  // (resolve-day splitStopsOnMovedSilenceForDay): no position to cite, and
  // never a count. The shortlist is places the user named near there at that hour.
  if (u.source === "moved_place_unknown") {
    const when = `Around ${span12(u.start, u.end)}${escape(tz)} your phone logged no location and your steps show movement.`;
    return cands.length ? `${when} Were you at ${namesOr(cands.map(c => bold(c.name)))}, or somewhere else?` : `${when} Where were you?`;
  }
  const where = u.hint || (cands.length ? null : `${(u.lat || 0).toFixed(3)}, ${(u.lon || 0).toFixed(3)}`);
  const when = `Around ${span12(u.start, u.end)}${escape(tz)}`;
  if (cands.length) {
    return `${when}${u.hint ? `, near ${escape(u.hint)}` : ""}, were you at ${namesOr(cands.map(c => bold(c.name)))}, or somewhere else?`;
  }
  return `${when} you were near ${escape(where)}, but I didn't capture a label.${tellMe}`;
}

// The stay a meeting interrupted, drawn after it (splitOnMeetings), says it is the same stay:
// repeating the header alone read as a second stop at the same place, and the reviewer flagged an
// afternoon aboard a ship as two stops. The first block of the split keeps the stop's own id;
// each later stay block has `<id>~N` and `_piece_of`. JORI_STAY_CONTINUED_TAG=0: the bare header.
function stayContinuesTag(stop) {
  return process.env.JORI_STAY_CONTINUED_TAG !== "0" && stop._piece_of && stop.id !== stop._piece_of && !stop._meeting
    ? ` <span style="font-weight:normal;font-size:13px;color:#888;">· continued</span>` : "";
}
function stopHeaderHtml(stop, resolved) {
  return `<h3 style="margin:0 0 6px;font-size:16px;">${stop._start_is_plan ? "about " : ""}${esc(fmt12(stop.start) + tzTag(resolved, stop))} · `
    + `${venueHeaderHtml(stop, resolved)}${companionsStr(stop)}${stayContinuesTag(stop)}</h3>`;
}

// When a walk is not its own block it lives here, in the line between two stops
// -- and a line with no clock on it cannot be placed in the day (the walk has
// its start time next to it). The walk starts when the previous stop ended,
// which is a time we observed: the user was there, then wasn't. Every stop header already carries its own start time this way, so
// the movement between them now reads on the same axis.
function legTimeHtml(fromStop, day) {
  const t = fromStop && fromStop.end;
  return t ? `${esc(fmt12(t) + tzTag(day, fromStop))} · ` : "";
}

// Faster than any road or rail average, in km/h: a leg at this pace was flown.
const FLIGHT_KMH = 350;
const FLIGHT_MIN_KM = 100;
function legFlew(l) {
  if (!l || !Number.isFinite(l.start_ms) || !Number.isFinite(l.end_ms) || l.end_ms <= l.start_ms) return false;
  const km = (l.straight_m || 0) / 1000;
  return km >= FLIGHT_MIN_KM && km / ((l.end_ms - l.start_ms) / 3600000) >= FLIGHT_KMH;
}

function travelHtml(leg, fromStop, toStop, day) {
  if (!leg) return "";
  // A walk block abuts the base stops on both sides, so the derived legs around
  // it are zero minutes long and their straight-line distance is an artefact of
  // the walk's own turnaround coordinate ("0 min (722 m) to next."). There is no
  // journey to describe between two moments that are the same moment.
  if ((leg.duration_min || 0) < 1) return "";
  // A hop no vehicle makes between two places the user named is the phone's position jumping (a ship
  // at sea), not a journey: the resolver marks it (buildTravelLegs `position_jump`) and no line is drawn
  // for it, where it read "42 min (at least 162.1 km) to next." under a night aboard.
  if (leg.position_jump) return "";
  // A journey (resolve-day journeys[], lib/journeys.js) replaces this leg's line: it is drawn as its own event.
  if (leg.journey && journeysOf(day).some(j => j.id === leg.journey)) return "";
  // The distance is the trace's, not the straight line between the two stops'
  // points (2026-10-16: the airport pickup read "56 min (233 m) to next." for
  // 34.6 km driven out and back, both ends being the flat). Where the spine has
  // the leg, its metres are the figure and its mode the verb; a leg that could
  // not be street-matched is a floor ("at least").
  // A spine leg that began before this stop began, or ends after the next one
  // ended, runs through that stop: it is two journeys, and this gap is only one
  // of them (a drive home, 22:11-23:08, ran through a drop-off at a friend's,
  // 22:29-22:34, a stop the user named that the spine never saw; the 22:34-23:08
  // half held 60% of the leg and printed all of it, "at least 24.0 km"). It is then read like a leg a stop sits inside
  // (spineLegsAround below). JORI_TRAVEL_THROUGH_STOP=0 claims it whole again.
  const through = (n) => process.env.JORI_TRAVEL_THROUGH_STOP !== "0"
    && ((Number.isFinite(fromStop.start_ts_ms) && n.start_ms < fromStop.start_ts_ms - 60_000)
      || (Number.isFinite(toStop.end_ts_ms) && n.end_ms > toStop.end_ts_ms + 60_000));
  const spineLegs = day && fromStop && toStop
    ? spineLegsBetween(day, fromStop.end_ts_ms, toStop.start_ts_ms).filter(n => !through(n)) : [];
  // A street match that came back far shorter than the leg's own straight line
  // matched only part of it (4.9 km between fixes, printed "Drove 9 min (623 m)"), so it is a floor at the straight line, like an
  // unmatched leg. JORI_TRAVEL_PARTIAL_FLOOR=0 trusts any match again.
  const partial = (l) => l.geometry !== "map_matched"
    || (process.env.JORI_TRAVEL_PARTIAL_FLOOR !== "0" && (l.routed_m || 0) < 0.8 * (l.straight_m || 0));
  const legM = (l) => (partial(l) ? Math.max(l.routed_m || 0, l.straight_m || 0) : (l.routed_m || l.straight_m || 0));
  const traced = spineLegs.reduce((t, l) => t + legM(l), 0);
  // A stop inside one leg (the airport pickup inside the drive out and back)
  // leaves each half under half of it, so neither half claims the leg; the leg
  // still says how the user moved, and the straight line between the stops is a floor.
  const around = !spineLegs.length && day && fromStop && toStop
    ? spineLegsAround(day, fromStop.end_ts_ms, toStop.start_ts_ms) : [];
  const km = traced > 0 ? traced / 1000 : leg.distance_km;
  const floor = (traced > 0 && spineLegs.some(partial)) || (traced === 0 && around.length && leg.distance_km) ? "at least " : "";
  const moved = spineLegs.length ? spineLegs : around;
  // The spine's pace words (walking / riding / driving) have no flight, so the
  // hop between two airports arrives as `driving` at flight pace and the line
  // read "Drove 2h 42m (at least 1888.6 km)". No road or rail average reaches
  // FLIGHT_KMH: a leg at that pace is a flight, and its straight line is the
  // distance, not a floor. JORI_TRAVEL_FLIGHT=0 restores the old wording.
  // The gap over a hidden stop holds the flight and a few minutes of walking either side of it (a 4 min, 231 m
  // leg at the airport): it was flown when the legs at flight pace carry most of the minutes, not only when
  // every one of them does (a gap printed "9:48am · 2h 55m (at least 1821.0 km) to next." with no "Flew").
  const legMs = (l) => (Number.isFinite(l.start_ms) && Number.isFinite(l.end_ms) ? Math.max(0, l.end_ms - l.start_ms) : 0);
  const flownMs = moved.filter(legFlew).reduce((t, l) => t + legMs(l), 0);
  const flew = process.env.JORI_TRAVEL_FLIGHT !== "0" && moved.length > 0
    && (moved.every(legFlew) || (process.env.JORI_TRAVEL_FLIGHT_MOST !== "0" && flownMs > 0 && flownMs >= 0.8 * moved.reduce((t, l) => t + legMs(l), 0)));
  const drove = !flew && moved.length && moved.every(l => l.mode === "driving" && !l.mode_uncertain);
  const dist = km != null ? ` (${flew ? "" : floor}${km < 1 ? Math.round(km * 1000) + " m" : km.toFixed(1) + " km"})` : "";
  const dur = leg.duration_min != null ? `${flew ? "Flew " : drove ? "Drove " : ""}${fmtDur(leg.duration_min)}` : "";
  // mode is left null by resolve-day; the agent may refine in prose, but the
  // deterministic line just states duration+distance to next.
  const body = [dur, dist].filter(Boolean).join("");
  if (!body) return "";
  return `<p class="travel" style="color:#999;font-style:italic;margin:4px 0 14px;font-size:13px;">${legTimeHtml(fromStop, day)}${esc(body)} to next.</p>`;
}

// -------- journeys: a flight, train, ferry or long drive is an event of its own --------
// resolve-day `journeys[]` (lib/journeys.js): each is drawn between the stops it joins, in place of the
// generic "N min to next." line of its leg, and is not a stop (the count and header are the stops').
// "Skyline Air 72 · AAA to BBB · 9:43am to 12:34pm · 2h 51m"; a trace-derived one adds its distance.
function journeysOf(day) {
  return process.env.JORI_JOURNEYS === "0" ? [] : (day && Array.isArray(day.journeys) ? day.journeys : []);
}
function journeyClock(day, j, which) {
  const hm = j[`${which}_hm`];
  if (!hm) return null;
  const abbr = isMultiTz(day) ? j[`${which}_tz_abbr`] : null;
  const dayKey = j[`${which}_day`];
  return `${fmt12(hm)}${abbr ? ` ${abbr}` : ""}${dayKey && day.date && dayKey !== day.date ? ` (${shortDate(dayKey)})` : ""}`;
}
// The facts of the line, in order; html and markdown only differ in how they join and quote them.
function journeyParts(day, j) {
  const dep = journeyClock(day, j, "depart"), arr = journeyClock(day, j, "arrive");
  const dist = j.source === "trace" && j.distance_km != null
    ? `${j.distance_floor ? "at least " : ""}${j.distance_km < 1 ? Math.round(j.distance_km * 1000) + " m" : j.distance_km.toFixed(1) + " km"}` : null;
  return { title: j.title || "Journey", route: j.route || null, times: dep && arr ? `${dep} to ${arr}` : (dep || arr || null),
    dur: j.duration_min != null ? fmtDur(j.duration_min) : null, dist };
}
function journeyText(day, j) {
  const p = journeyParts(day, j);
  return [p.title, p.route, p.times, p.dur, p.dist].filter(Boolean).join(" · ");
}
// The calendar events a journey carries that the email prints beside it: not the booking's own event (that
// IS the journey), not one a stop already holds, a call's, or a meeting with a record (those have their own
// lines). `claimed` is every event the journey accounts for, so "Events not matched" does not list it again.
function journeyCalendar(day) {
  const printed = {}, claimed = new Set();
  const js = journeysOf(day);
  if (!js.length) return { printed, claimed };
  const key = (ev) => `${ev.summary}|${ev.start}`;
  const held = new Set();
  for (const s of day.stops || []) { const h = heldCalendarEvent(day, s); if (h) held.add(key(h)); }
  const attended = attendedEvents(day).keys;
  for (const j of js) {
    printed[j.id] = [];
    for (const ev of j.calendar_events || []) {
      if (!ev || !ev.summary || isCallEvent(day, ev) || recordFor(day, ev)) continue;
      claimed.add(key(ev));
      if (ev.own || held.has(key(ev)) || attended.has(evKey(ev))) continue;
      printed[j.id].push(ev);
    }
  }
  return { printed, claimed };
}
// Every journey (a flight, a train or ferry ride, a drive or a ride of more than half an hour, and a hand-made
// "in transit" row of the travel timeline) is an event on the spine, drawn like a stop (the user, 2026-12-06: first
// that a flight is a major, separate event on the spine, then that it gets no special highlight and that a long
// drive or ride is an event on the spine just like the places): a block of its own with the header a stop has
// (clock, bold name, route), no coloured box and no thin grey line, whatever the kind.
// JORI_JOURNEY_MAJOR=0 draws them all as thin lines again.
function isMajorJourney(j) {
  return process.env.JORI_JOURNEY_MAJOR !== "0" && !!j;
}
function journeyEventHtml(day, ev, style) {
  const { tz: evTz, abbr } = eventTz(day, ev.start);
  const { t0, t1 } = eventClock(ev, evTz);
  return `<p class="journey-event" style="${style}"><b>${fmt12(t0)}${t1 ? `\u2013${fmt12(t1)}` : ""}${esc(abbr)}</b> ${escNoDash(ev.summary)} \u00b7 on your calendar</p>`;
}
// A booked journey's arrival clock is the booking's, not what the trace saw. When the user's own trace has the user
// at the stop the journey ends at before that clock, the booked time cannot be when the user arrived (a flight in
// early, with the user already walking through the airport), so the line says what the booking said:
// "Scheduled to arrive", never "Arrives". JORI_JOURNEY_SCHEDULED=0 restores "Arrives".
function arrivalBeatsSchedule(j) {
  if (process.env.JORI_JOURNEY_SCHEDULED === "0") return false;
  return !!j && j.source === "booking" && !!j.actual && Number.isFinite(j.actual.arrived_ms)
    && Number.isFinite(j.end_ms) && j.actual.arrived_ms < j.end_ms;
}
function journeyBlockHtml(day, j, jcal) {
  const p = journeyParts(day, j);
  if (isMajorJourney(j)) {
    // The same block a stop is (`visit`, a bold 16px header with the clock first): "9:43am · Skyline Air 72 · AAA to BBB"
    // as the header, "Arrives 12:34pm · 2h 51m" under it in the plain size of a stop's own text. The header is an h4,
    // like a meeting's, so the reviewer and the A/B script (which read every h3 as a stop) do not count it as a stop.
    const dep = journeyClock(day, j, "depart"), arr = journeyClock(day, j, "arrive");
    const head = [dep && esc(dep), `<b>${esc(p.title)}</b>`, p.route && esc(p.route), !dep && p.times && esc(p.times)].filter(Boolean).join(" \u00b7 ");
    const sub = [arr ? `${arrivalBeatsSchedule(j) ? "Scheduled to arrive" : "Arrives"} ${esc(arr)}` : null, p.dur && esc(p.dur), p.dist && esc(p.dist)].filter(Boolean).join(" \u00b7 ");
    const out = [`<div class="visit journey" style="margin:0 0 4px;">`, `<h4 class="journey-head" style="margin:0 0 6px;font-size:16px;">${head}</h4>`];
    if (sub) out.push(`<p class="journey-sub" style="margin:0 0 6px;">${sub}</p>`);
    for (const ev of (jcal.printed[j.id] || [])) out.push(journeyEventHtml(day, ev, "margin:0 0 6px;color:#888;font-style:italic;font-size:13px;"));
    out.push(`</div>`);
    return out.join("\n");
  }
  const line = [`<b>${esc(p.title)}</b>`, p.route && esc(p.route), p.times && esc(p.times), p.dur && esc(p.dur), p.dist && esc(p.dist)].filter(Boolean).join(" \u00b7 ");
  const out = [`<p class="journey" style="margin:8px 0 14px;padding-left:10px;border-left:3px solid #bbb;font-size:14px;color:#333;">${line}</p>`];
  for (const ev of (jcal.printed[j.id] || [])) out.push(journeyEventHtml(day, ev, "margin:-8px 0 12px 13px;color:#888;font-style:italic;font-size:13px;"));
  return out.join("\n");
}
function journeyBlockMd(day, j, jcal) {
  const p = journeyParts(day, j);
  const facts = [p.route, p.times, p.dur, p.dist].filter(Boolean);
  // a journey is a heading like a stop's (the same level), unless JORI_JOURNEY_MAJOR=0 turns it back into a bold line
  const out = [isMajorJourney(j) ? `### ${[p.title, ...facts].join(" \u00b7 ")}` : [`**${p.title}**`, ...facts].join(" \u00b7 "), ""];
  for (const ev of (jcal.printed[j.id] || [])) out.push(heldCalendarMd(day, ev), "");
  return out;
}
// A journey drawn in the gap between two stops (its anchor, the stop it leaves from, falls in the first stop's
// span): that gap's line is the journey, and nothing else prints there.
function journeyInGap(day, a, b) {
  return journeysOf(day).some(j => {
    const at = Number.isFinite(j.anchor_ms) ? j.anchor_ms : j.start_ms;
    return at >= a.start_ts_ms && at < b.start_ts_ms;
  });
}
// Where each journey sits among the blocks the email draws: after the block of the stop it leaves from (the
// last piece of it, when a meeting split the stay); a stop the email hides is placed by time, after the last
// block that began by then; one before every block comes first. `before` precedes the first block.
function placeJourneys(day, blocks) {
  const after = new Map(), before = [];
  for (const j of journeysOf(day)) {
    let idx = -1;
    // the last block of the stop it leaves from, a meeting piece included: the journey follows the whole stay
    for (let i = 0; i < blocks.length; i++) if ((blocks[i]._piece_of || blocks[i].id) === j.from_stop) idx = i;
    if (idx < 0) {
      const at = Number.isFinite(j.anchor_ms) ? j.anchor_ms : j.start_ms;
      for (let i = 0; i < blocks.length; i++) if (!blocks[i]._meeting && Number.isFinite(blocks[i].start_ts_ms) && blocks[i].start_ts_ms <= at + 60_000) idx = i;
    }
    if (idx < 0) before.push(j); else { if (!after.has(idx)) after.set(idx, []); after.get(idx).push(j); }
  }
  return { before, after };
}

// Shape a standout transaction for the manifest. `amount_usd` is the
// code-computed string the agent must quote VERBATIM into prose — the agent
// never does the money math (the finance review's rule: quote figures verbatim).
function txnForManifest(t) {
  return {
    merchant: t.merchant,
    amount_usd: money(t.amount),
    category: t.category_label || null,
    payment_channel: t.payment_channel || null,
    pending: !!t.pending,
    stop_id: t.stop_id || null,
  };
}

// -------- the agent-facing manifest --------
// txnData = { standouts:[...], byStopId:{<stop_id>:[...]} } from
// daily-summary-transactions.selectStandouts (optional — empty when no bank
// rows / Plaid unavailable; the spine still builds).
// A `riding` leg the pace could not name is bus, cab or subway -- never a
// bike unless a micromobility charge or the user's own words say so (2026-09-08: the
// narrator wrote "biked home" over a riding/uncertain leg with an MTA tap in
// mobility[]). Plaid carries no intra-day time, so a tap settles the mode only
// when the day has exactly ONE such leg to settle; otherwise the taps ride
// along as evidence and the candidates stay listed.
const RIDE_CANDIDATES = ["subway", "bus", "cab"];
const TAP_MODE = { subway: "subway", rideshare: "cab", micromobility: "bike", rail: "train" };
function settleLegModes(spine, mobility) {
  const legs = spine.filter(n => n.type === "leg");
  const uncertain = legs.filter(l => l.mode === "riding" && l.mode_uncertain);
  const taps = (mobility || []).filter(m => TAP_MODE[m.mode]);
  const tapModes = [...new Set(taps.map(m => TAP_MODE[m.mode]))];
  return spine.map(n => {
    if (n.type !== "leg" || !(n.mode === "riding" && n.mode_uncertain)) return n;
    const evidence = taps.map(m => `${m.merchant} ${m.amount_usd || (m.amount != null ? money(m.amount) : "")}`.trim());
    if (uncertain.length === 1 && tapModes.length === 1) {
      return { ...n, mode: tapModes[0], mode_uncertain: false, mode_evidence: evidence, mode_candidates: [] };
    }
    return { ...n, mode_candidates: [...new Set([...tapModes, ...RIDE_CANDIDATES])], mode_evidence: evidence };
  });
}

function buildManifest(resolved, txnData = {}) {
  const { h1 } = dayTitle(resolved.date);
  const byStopId = txnData.byStopId || {};
  const attendedByStop = attendedEvents(resolved).byStop;
  const standouts = txnData.standouts || [];
  const continuation = continuationBlocks(resolved);
  return {
    date: resolved.date,
    h1,
    wake: resolved.wake || null,
    sleep: resolved.sleep || null,
    // The Watch's night, for `prose.night` (Step 4.2): quote these, never convert.
    night: resolved.night ? nightForNarrator(resolved.night) : null,
    // >1 = a zone-crossing day: each stop's start/end is in ITS OWN local
    // zone (tz_abbr), and any time the prose states must be too.
    ...(isMultiTz(resolved) ? { tzs: resolved.tzs } : {}),
    stops: (resolved.stops || []).map(s => ({
      id: s.id,
      start: s.start, end: s.end,
      ...(isMultiTz(resolved) && s.tz_abbr ? { tz: s.tz, tz_abbr: s.tz_abbr } : {}),
      place_name: placeName(s),
      place_source: s.place && s.place.source,
      // Provenance tier gates the narrator's LANGUAGE: assert a CONFIRMED /
      // CORROBORATED venue; HEDGE a GUESS ("around X"); for a WEAK_GUESS hedge
      // hard, name the alternatives, never add encyclopedic colour. The H3 is
      // already rendered to match — prose must not contradict it.
      // The SETTLED title — this exact string is what the email header shows.
      // Write prose that agrees with it; if you can't, the title is wrong and
      // belongs back in the confirmed map for another settle pass.
      title: s.provenance ? s.provenance.title : null,
      title_certainty: s.provenance ? s.provenance.certainty : null,
      title_kind: s.provenance ? s.provenance.title_kind : null,
      needs_review: s.needs_review || null,
      // Several browse clusters resolve-day joined into one walk (with the POI
      // guesses it dropped). Describe the stretch, never a venue.
      merged_walk: s.merged_walk || null,
      // What the trace measured under this stop: `witnessed_min` is how much of
      // its span the fixes actually SAW, as against inferred from the phone
      // going quiet, and `corroborated_by` names what agreed the user had stopped
      // besides the GPS positions. Thin witnessing is normal for a still phone,
      // not a defect — but a stop whose fixes saw a small slice of it is one to
      // describe rather than to assert a duration for.
      rest_verified: s.rest_verified || null,
      // A walk out from the nightly base and back with nothing named in it.
      // This IS the slot: write about the walk — where it
      // went, who came, what the weather was — and never invent a venue for it.
      // `routed_m` and `away_m` are measured; state them as given, don't round
      // them into a different claim.
      excursion: s.excursion || null,
      // What the user actually said about the stretch, verbatim. The title is only the
      // place out of it — this is the sentence to draw the prose from.
      movement_note: s.provenance ? (s.provenance.movement_note || null) : null,
      // Named from the trip's lodging record rather than a reverse-geocode.
      accommodation: s.accommodation || null,
      provenance: s.provenance
        ? {
            tier: s.provenance.tier,
            hedge: s.provenance.hedge,
            // The user answered "not a stop" for this window: describe the
            // movement, never a venue — and never re-ask about it.
            non_stop: !!s.provenance.non_stop,
            confirmed_name: s.provenance.confirmed_name || null,
            alternatives: s.provenance.alternatives || [],
            sentiment: s.provenance.sentiment || null,
            signals: s.provenance.signals || [],
          }
        : null,
      duration_min: s.duration_min,
      // A raw-GPS silence inside this dwell that's both long and bracketed by
      // real movement (resolve-day's flagUnloggedExcursions) — a possible trip
      // out and back the phone's own visit detection never split into its own
      // stop. Deterministic fact only; phrase it in prose, don't assert it as
      // certain (the gap could just be a dead phone).
      possible_unlogged_excursion: s.possible_unlogged_excursion || null,
      companions: (s.companions || []).map(x => (typeof x === "string" ? x : x && x.name)).filter(Boolean),
      // An event here cleared the GPS/answer bar (see calendarCorroborated
      // above), so prose may name it. Only an event that corroborates this stop
      // rides on it. One that merely
      // overlapped it is in unmatched_calendar_events below, exactly as the email
      // lists it (eventsNotMatched), so the narrator and the reviewer read the
      // same split the reader sees (the reviewer once saw a contractor's visit to
      // another property on three stops and in the email's unmatched list).
      calendar_event: s.calendar_event && calendarCorroborated(s) ? { ...s.calendar_event, corroborated: true } : null,
      // Printed under this stop as "on your calendar" (heldCalendarEvent): it was
      // on the calendar while the user was here. Prose may say it was planned, never that it happened.
      calendar_held: (() => { const h = heldCalendarEvent(resolved, s); return h ? { summary: h.summary, start: h.start, end: h.end } : null; })(),
      // Busy calendar events the user was at during this stop (attendedEvents).
      // The skeleton prints each as its own line at its time, like a call; prose
      // may say it took place but does not re-list it.
      calendar_attended: (attendedByStop[s.id] || []).map(ev => ({ summary: ev.summary, start: ev.start, end: ev.end, location: ev.location || null,
        ...(ev._record ? { record: manifestRecord(ev._record) } : {}) })),
      photo_count: (s.photos || []).length,
      lat: s.lat, lon: s.lon,
      // Standout purchases matched to THIS stop (by merchant↔place name). The
      // agent weaves these into the stop's prose with the amount quoted verbatim
      // ("had lunch at Bistro Example and spent $120"). A confident merchant name here
      // also names a stop the GPS resolver only guessed.
      transactions: (byStopId[s.id] || []).map(txnForManifest),
    })),
    // Flights, trains, ferries and drives of more than half an hour to a new place, drawn by code between the
    // stops they join (one line each, `line`). Not stops, and never written into a stop's prose as one:
    // a stop's prose says what the user did at the stop, the journey line says how they got between two.
    journeys: journeysOf(resolved).map(j => ({ id: j.id, kind: j.kind, major: isMajorJourney(j), line: journeyText(resolved, j) })),
    unmatched_calendar_events: eventsNotMatched(resolved),
    // What really happened at each meeting of the day (bin/meeting-record): the
    // render draws a meeting block only from a record that says it happened, at
    // its times and place. Prose and the review hold to these, never the calendar.
    meeting_records: meetingRecords(resolved) ? { status: meetingRecords(resolved).status, records: meetingRecords(resolved).records.map(manifestRecord) } : null,
    // Calls (prep's `calls`: the user's recurring calls and the call log). The skeleton prints each as its own line at
    // its time, exactly as `line` reads; do NOT re-list them in prose. A stop's
    // prose may mention one as context (it counts toward the 25% non-location
    // share) but must not retell what was discussed: `talk` is the paragraph code
    // prints under the line (2026-10-21), so prose neither repeats nor adds to it, and a `status: "scheduled"` call
    // (nothing read whether it took place) is never said to have happened. They
    // are not stops: no venue, no visit, no place in the stop count.
    calls: (resolved.calls || []).map(c => {
      const p = callParts(resolved, c);
      return { who: c.who, local_time: p.range, minutes: c.minutes, status: c.status, source: c.source,
        where: p.where || null, line: [p.range, p.title, p.len, p.where, p.meta].filter(Boolean).join(" · "),
        ...(c.talk ? { talk: c.talk, talk_source: c.talk_source || null } : {}),
        ...(c.talk_points ? { talk_points: c.talk_points } : {}) };
    }),
    // Instances on the calendar that did not happen (cancelled, declined, inside
    // a flight, or the user's notes/words say so). Not printed; never narrate them as calls.
    calls_left_out: (resolved.calls_left_out || []).map(x => ({ local_time: callParts(resolved, x).range, why: x.why })),
    unknown_stops: resolved.unknown_stops || [],
    corrections: resolved.corrections || [],
    // Google Tasks CLOSED on this day, chronological, with the local time each
    // was checked off. The skeleton already prints them as their own section —
    // do NOT re-list them in prose. They are here because a closed task often
    // explains a stop ("Install 2-way switches" at 09:40 == the hardware-store
    // run), and because prose may reference one that mattered. What it must
    // never do is contradict or omit the list below it.
    tasks_completed: resolved.tasks_completed || [],
    // Set only when the Google Tasks read itself failed — the section says so
    // rather than showing an empty list, because "closed nothing" and "couldn't
    // look" are different days.
    tasks_completed_error: resolved.tasks_completed_error || null,
    // The day's decisions, from the installation's day-decisions hook: printed
    // by the skeleton as their own "Decisions" section, verbatim. Prose may
    // refer to one; it never re-lists, contradicts or adds to them.
    decisions: (resolved.decisions || []).map(({ area, line, source, time }) => ({ area: area || null, line, source: source || null, time: time || null })),
    decisions_error: resolved.decisions_error || null,
    // Messages the speak gate held for this summary (printed verbatim, email only).
    held_digests: (resolved.held_digests || []).map(({ judged_at, sender, from, text }) => ({ judged_at, sender: sender || null, from: from || null, text })),
    // Every standout purchase of the day (matched + unmatched). Unmatched ones
    // (online buys, merchant≠place label) carry stop_id=null — the agent places
    // them on the most plausible activity using calendar/email context (e.g. a
    // "Disclosure Day" movie event → "two tickets for $66"), else a one-line
    // "Other purchases" anchor. Money math is done; quote `amount_usd` verbatim.
    standout_transactions: standouts.map(txnForManifest),
    // Mobility taps (MTA/tolls/rideshare/parking/fuel) — CONFIRMED travel-mode
    // evidence to reflect in the relevant travel leg ("took the subway down"),
    // NOT a purchase to weave in. Empty when no transit charges that day.
    mobility: (txnData.mobility || []).map(m => ({ merchant: m.merchant, mode: m.mode, amount_usd: money(m.amount), pending: !!m.pending })),
    // Volunteered venue statements mined from the day's chat ("we went to Ping's,
    // disappointing"). Each {stop_id, name, sentiment, quote, at}. The agent VETS
    // these: a clean one promotes its stop to CONFIRMED (the H3 already shows the
    // confirmed name) and should be written back via `daily-summary-build
    // confirm-venue` so the permanent location record self-corrects.
    chat_venue_candidates: txnData.chat_venue_candidates || [],
    // Answers to the day's OWN location-enrich asks, mined from the transcript
    // and already applied to the titles above ({stop_id, kind, label, method}).
    // Listed so you can see WHY a stop is titled the way it is — and catch a
    // mis-bound one before it ships.
    ask_answers: txnData.ask_answers || [],
    // ONE reply that answered SEVERAL asks — the shape a catch-up reply takes
    // after a stretch offline. Deterministic attribution of the pieces would
    // invent facts, so each is listed with every candidate ask + its stop and
    // left to you: read it, decide which part answers which stop, and write them
    // into the confirmed map. The stops it covers are flagged `needs_review`.
    multi_answer_replies: txnData.multi_answer_replies || [],
    // Things the user said while a location ask was open that couldn't be bound to
    // one. Surfaced rather than dropped — a silently lost answer is the failure
    // this whole pass exists to prevent.
    unattributed_replies: txnData.unattributed_replies || [],
    // What each settle pass changed. A title that only appeared on pass 3 got
    // there through a cascade; this is where you check that cascade was right.
    settle_passes: txnData.settle_passes || [],
    // The agent writes ONE prose line per slot id (meaning-first, second-person,
    // <=2 sentences) into prose[id], an optional one-line aside into asides[id]
    // (stop ids only), and the cross-cutting sections. A stop a meeting split has
    // a slot for each stay after the meeting too (`<stop id>~N`, `prose_blocks`
    // gives its window): write it only from what happened inside that window.
    prose_slots: [...(resolved.stops || []).map(s => s.id), ...continuation.map(b => b.id)],
    prose_blocks: continuation.map(b => ({ id: b.id, continues: b._piece_of, start: b.start, end: b.end })),
    section_slots: ["other_anchors"],
    // The day's spine (2026-09-07): dwell -> leg -> dwell, in order, from the
    // GPS trace reconciled against the visit rows. The frame the narrative
    // hangs on. A dwell's `tier` gates language exactly as `title_certainty`
    // does above: assert `user-confirmed`/`corroborated`, describe a
    // `stay-point` by where it is ("stopped 20 min near 8th & 34th"), and
    // never assert a duration for a dwell whose `witnessed_min` is a sliver
    // of its span. A leg's `confidence` says how much of it the phone saw:
    // "partly inferred" legs carry `holes` -- don't narrate the routed guess,
    // and don't narrate the holes either (no "the phone lost you": GPS
    // silence is never prose). `mode` is what the pace says
    // (walking / riding / driving); `mode_uncertain` means bus, cab or subway
    // could each fit. `his_words` on any node are the user's own statements about
    // that stop or stretch, bound by the model that read them.
    spine: settleLegModes(((resolved.path && resolved.path.spine) || []), txnData.mobility || []).map(n => n.type === "dwell"
      ? { type: "dwell", id: n.id, place: n.place.name, tier: n.place.tier, start: n.start, end: n.end,
          mins: n.mins, witnessed_min: n.witnessed_min, major: n.major, his_words: n.his_words || [] }
      : { type: "leg", id: n.id, from: n.from_name, to: n.to_name, start: n.start, end: n.end, mins: n.mins,
          first_fix: n.first_fix, last_fix: n.last_fix, mode: n.mode, mode_uncertain: !!n.mode_uncertain,
          mode_candidates: n.mode_candidates || [], mode_evidence: n.mode_evidence || [],
          miles: Math.round(((n.routed_m || n.straight_m || 0) / M_PER_MILE) * 10) / 10,
          streets: (n.streets || []).slice(0, 4), confidence: n.confidence,
          holes: (n.holes || []).map(h => ({ from: h.t0, to: h.t1, min: h.min })), his_words: n.his_words || [],
          steps: n.steps ?? null, steps_per_min: n.steps_per_min ?? null, mode_by_pace: n.mode_by_pace || null }),
    // The day's step readings (lib/day-steps.js). `walks` are sustained walking
    // the readings found; kind "in_stop" ones are walks the spine never saw and
    // the email prints them as their own line under `stop_id` ("Walk 5:42 to
    // 6:10pm · 28 min · 2,960 steps"). Counts and times are code's: quote them,
    // never compute or round your own.
    steps: resolved.steps ? {
      total: resolved.steps.total ?? null, error: resolved.steps.error || null,
      walks: (resolved.steps.walks || []).map(w => {
        const tz = resolved.tz;
        return { kind: w.kind, stop_id: w.stop_id, leg_id: w.leg_id, from: hhmmInTz(new Date(w.start_ms).toISOString(), tz),
          to: hhmmInTz(new Date(w.end_ms).toISOString(), tz), mins: w.mins, steps: w.steps };
      }),
      legs_remoded: resolved.steps.legs_remoded || [],
    } : null,
    // Visit rows the trace never supported (a departed_at written a day
    // late, a geocode of somewhere the user only passed). Not on the map, not in
    // the spine: do not narrate them.
    records_set_aside: ((resolved.path && resolved.path.unsupported_records) || [])
      .map(u => ({ name: u.name, claimed: u.claimed, reason: u.reason })),
  };
}

// -------- the deterministic skeleton --------
// Only MAJOR dwells are listed as stops: the major dwells, 30 minutes or more,
// not every stop. Everything shorter is movement, and movement belongs BETWEEN
// stops -- "walked 1.5 miles around the old town" -- not as a visit block of its own.
const MAIN_STOP_MIN = 30;
const M_PER_MILE = 1609.344;

// A stop whose identity is SETTLED is a main stop no matter what its GPS
// duration says (a known restaurant meal was longer than the GPS data shows).
// The phone stops emitting fixes the moment the user sits still, so a known
// venue's recorded duration is a LOWER BOUND, not a measurement -- a restaurant
// resolved to 6 minutes and was dropped by the 30-minute threshold, which
// punished exactly the stops the user had already told us about.
//
// This originally accepted only `user_confirmed`, and that gap deleted a
// neighborhood store from a day: resolve-day had it at 15 min, `known_recurring`,
// confidence 0.92, provenance tier CONFIRMED / certainty "known" -- and the
// half-hour bar took it out anyway, folding its 15 minutes into a "26 min
// between stops" line. Worse, the `movement_spared_reason` escape hatch below
// could not save it: that flag is only ever set on stops that were CANDIDATES
// for pace-demotion, and markMovementByPace skips `known_recurring` outright.
// Being confidently named was what disqualified it from the rescue written for
// exactly this case. Meanwhile a 1-minute unlabeled sliver with certainty
// "none" kept its block, because it HAD been a demotion candidate.
// Sources where the resolver holds user-grade truth about WHICH PLACE this
// is — the same set daily-summary-confirm calls RESOLVER_CONFIRMED and
// resolve-day calls isSettledIdentity. All of them mean the name is not a
// guess, which is what the duration bar below is actually screening for.
const SETTLED_SOURCES = new Set([
  "user_confirmed", "user_confirmed_via_transcript", "named_location",
  "known_recurring", "confirmed_stop", "wifi_ssid", "accommodation",
  // One of the user's own saved places, rest-verified — see nameFromSavedPlaces.
  // A 20-minute coffee at a place the user saved must not fall to the bar above
  // for the same reason the 15-minute store should not have.
  "saved_place",
  // The sign in the user's own photo (photo-place-name.js), and a physical calendar
  // event whose location matched the place — both settled by evidence, not
  // proximity; a 126-minute movie must not be judged by its GPS duration.
  "photo_text", "calendar_corroborated",
]);
// The user ANSWERED for this window. No floor of any kind applies: the user's
// word is the measurement, and the GPS duration underneath it is frequently a fiction.
// A confirm-venue write can fail to find a backing location_history "visit" row
// (e.g. the underlying samples were classified "transit"), which left a stop
// the user named in chat — provenance.certainty "answered", settled by `prep` —
// with no way to clear the checks below (two named restaurants were both
// silently dropped from the narrative this way).
function isAnswered(s) {
  const src = (s.place && s.place.source) || "";
  return src === "user_confirmed" || src === "user_confirmed_via_transcript"
    || src === "confirmed_stop"
    || (s.provenance && s.provenance.certainty === "answered");
}
// The RESOLVER knows the name (home, a known-recurring venue, the wifi, the
// lodging). Trustworthy, but not the user's word, so it still has to clear the bar the
// rest of the pipeline uses for "was this even a stop" — 10 minutes, the same
// SHORT_STOP_MIN resolve-day drops guesses at. That keeps a 15-minute store
// while still refusing to make a block out of walking past your own front door.
const KNOWN_STOP_MIN = 10;
// How long the user stayed, for that bar: the stop's own span, or the phone's own
// visit record behind it when that is plainly this stop's row (no more than a few
// minutes longer than the stop). The rests re-cut takes the minutes of walking in
// off a stop's start, so a 12-minute stay at home came out as 9 and fell under the
// bar though the phone had it at 12 (2026-11-07). The resolver already trusts the
// row as the better bound (widenToBackingVisits); a row far longer than the stop
// is a container (the overnight row behind a step out of the door) and counts for
// nothing. JORI_STOP_OWN_VISIT=0: the stop's span alone.
const OWN_VISIT_SLACK_MIN = 5;
function stayMin(s) {
  const own = s.duration_min || 0;
  const r = s.confirmed_row;
  if (process.env.JORI_STOP_OWN_VISIT === "0" || !r) return own;
  if (!Number.isFinite(r.start_ms) || !Number.isFinite(r.end_ms) || r.end_ms <= r.start_ms) return own;
  const row = (r.end_ms - r.start_ms) / 60000;
  // A stop that gave a silent tail back to the walk after it (resolve-day
  // leaveRoomToTravel: its row's departure ran past the user's) is measured against
  // its span before that, or the trim that corrects its end would also hide it.
  const span = Number.isFinite(s.travel_trimmed_from_ms) && Number.isFinite(s.start_ts_ms)
    ? Math.max(own, (s.travel_trimmed_from_ms - s.start_ts_ms) / 60000) : own;
  return row <= span + OWN_VISIT_SLACK_MIN ? Math.max(own, row) : own;
}
function isConfirmed(s) {
  if (isAnswered(s)) return true;
  return SETTLED_SOURCES.has((s.place && s.place.source) || "")
    && stayMin(s) >= KNOWN_STOP_MIN;
}
function isMainStop(s) {
  if (isConfirmed(s)) return true;     // the name is settled — overrides pace/duration guesses
  // A walk out from the base and back IS the slot when nothing named claimed it.
  // It is movement by construction, so it has to be
  // admitted before the is_movement test below.
  if (s.excursion) return true;
  if (s.user_non_stop) return false;   // the user told us this was NOT a stop
  // A pause between two drives that the phone's own visit detector logged (resolve-day
  // vehicle_pause, lib/vehicle-pause.cjs): a destination at any length. Before the
  // pace test, because the car's own pace on either side is why it looked like movement.
  if (s.vehicle_pause) return true;
  if (s.is_movement) return false;     // routed pace says the user was walking through
  // A span the user was out where the phone never saw (lib/day-steps.js): shown
  // whatever its length, or the day would run the stop it was cut from on into it.
  if (s.moved_place_unknown) return true;
  // A dwell the half-hour bar would hide that a queued "what was this?" question
  // is still open about (resolve-day loadUnaskedPendingEnrich): shown, hedged by its
  // tier, so the question has a stop to point at and the travel line before it an end.
  if (s.open_question_dwell) return true;
  // An errand is short by definition. `movement_spared_reason` is only set on a
  // window that moved at walking pace AND that the routed path proved was a
  // destination — the user ended it where the user started it, or the user arrived and left by
  // car. Both of the stops that went missing on 2026-08-14/15 were exactly this
  // and both sat under the half-hour bar (Target 23 min, the beach 18), which
  // made the duration test the last of three rules to delete them. Direction is
  // better evidence of a destination than duration is.
  if (s.movement_spared_reason) return true;
  return (s.duration_min || 0) >= MAIN_STOP_MIN;
}
// True when the recorded duration is a floor rather than a figure.
function durationIsFloor(s) {
  return isConfirmed(s) && (s.duration_min || 0) < MAIN_STOP_MIN;
}

// Routed metres between two moments, taken from the street-matched path -- real
// distance along streets, not centroid to centroid.
//
// Summed per LEG. Apportioning a segment's total by elapsed time was wrong
// whenever a day collapsed into one coarse segment, and it does that routinely:
// on 2026-08-31 the whole day was a single `observed` segment of 2,590 m
// spanning 00:00-21:12, so a 26-minute walk was credited 26/1272 of it -- 53 m,
// under the 0.1-mile floor -- and the missing 2.5 km was charged to the hours the user
// spent sitting at home. Legs carry their own metres and their own endpoints,
// which is the only honest way to ask "how far did the user go in this window".
// `matched_m` apportionment stays as the fallback for pre-2026-08-16 paths,
// whose legs were written without endpoints.
function routedMetersBetween(resolved, fromMs, toMs) {
  const segs = (resolved.path && resolved.path.segments) || [];
  let m = 0, sawLeg = false;
  for (const seg of segs) {
    for (const leg of seg.legs || []) {
      if (leg.t1 <= fromMs || leg.t0 >= toMs) continue;
      if (!leg.m) continue;
      sawLeg = true;
      const span = leg.t1 - leg.t0;
      if (span <= 0) { m += leg.m; continue; }
      const ov = Math.min(toMs, leg.t1) - Math.max(fromMs, leg.t0);
      if (ov > 0) m += leg.m * (ov / span);
    }
  }
  if (sawLeg) return m;
  for (const seg of segs) {
    if (!seg.matched_m || !seg.start_ms || !seg.end_ms) continue;
    const span = seg.end_ms - seg.start_ms;
    if (span <= 0) continue;
    const ov = Math.min(toMs, seg.end_ms) - Math.max(fromMs, seg.start_ms);
    if (ov <= 0) continue;
    m += seg.matched_m * (ov / span);
  }
  return m;
}

// routes[] (resolve-day's GPS-speed/straightness mode classifier) is the
// authority on HOW a gap was covered; it's keyed by raw pre-consolidation
// stop ids rather than the final stop ids used here, so legs are matched by
// time overlap instead. Returns the dominant non-walk mode (flew/drove/
// cycled/train/e_scooter_likely) when it outweighs any walked distance in
// the same window, else null.
function dominantNonWalkMode(resolved, fromMs, toMs) {
  let walkedKm = 0, bestMode = null, bestKm = 0;
  for (const r of resolved.routes || []) {
    for (const leg of r.legs || []) {
      const legStart = Date.parse(leg.start), legEnd = Date.parse(leg.end);
      if (!(legStart <= toMs && legEnd >= fromMs)) continue;
      const km = leg.distance_km || 0;
      if (leg.mode === "walked") walkedKm += km;
      else if (km > bestKm) { bestKm = km; bestMode = leg.mode; }
    }
  }
  return bestKm > 1 && bestKm > walkedKm ? bestMode : null;
}

// The spine legs that fall inside a window between two stops (2026-09-07).
// day-path's dwells and resolve-day's stops are cut from the same rows but
// not always at the same minute, so a leg counts when most of it lies in
// the window. Legs carry their own streets, metres and holes: nothing here
// apportions a whole-day segment by elapsed time any more.
function spineLegsBetween(resolved, fromMs, toMs) {
  const spine = (resolved.path && resolved.path.spine) || [];
  return spine.filter(n => {
    if (n.type !== "leg" || !n.start_ms || !n.end_ms) return false;
    const span = Math.max(1, n.end_ms - n.start_ms);
    const ov = Math.min(toMs, n.end_ms) - Math.max(fromMs, n.start_ms);
    return ov / span >= 0.5;
  });
}

// The spine legs between two stops, read along the spine itself (2026-10-24).
// A stop and the dwell it was cut from can begin minutes apart, so a leg can lie
// just inside the next stop's window, and the time test above drops it: on Oct 24
// the walk back from the café ended in a 509 m leg that began 5 s after the flat's
// stop did, and the 247 m walk home from the wedding lunch began as the flat's
// stop began, so the lines said "Walked 0.4 miles" and "3 min between stops"
// while the header, summing every walking leg, said 2.2 miles over lines adding
// to 1.7. The gap is every leg after the last dwell that is `a` and before the
// first dwell that is `b`. A stop the spine has no dwell for (a drop-off it never
// saw) keeps the time test, with any leg that runs through it cut there
// (cutLegsAtStops).
function dwellIsStop(n, s) {
  if (n.type === "leg" || !n.start_ms || !n.end_ms) return false;
  if (!Number.isFinite(s.start_ts_ms) || !Number.isFinite(s.end_ts_ms)) return false;
  const ov = Math.min(s.end_ts_ms, n.end_ms) - Math.max(s.start_ts_ms, n.start_ms);
  // half of the shorter: the night's dwell is the morning's stop though the stop is 50 min of its 8 h
  const shorter = Math.max(1, Math.min(n.end_ms - n.start_ms, s.end_ts_ms - s.start_ts_ms));
  return ov > 0 && ov >= 0.5 * shorter;
}
function spineNodesBetweenStops(resolved, a, b) {
  const spine = (resolved.path && resolved.path.spine) || [];
  let i = -1;
  spine.forEach((n, k) => { if (dwellIsStop(n, a)) i = k; });
  const j = i < 0 ? -1 : spine.findIndex((n, k) => k > i && dwellIsStop(n, b));
  return i < 0 || j < 0 ? null : spine.slice(i, j + 1);
}
function spineLegsBetweenStops(resolved, a, b) {
  const nodes = spineNodesBetweenStops(resolved, a, b);
  const legs = !nodes
    ? cutLegsAtStops(resolved, a, b, spineLegsBetween(resolved, a.end_ts_ms, b.start_ts_ms))
    : nodes.slice(1, -1).filter(n => n.type === "leg");
  return legsOutsideWalkBlocks(resolved, legs, a, b);
}

// A walk block's distance is the path's routed metres inside its own window
// (day-excursions: routedMetersIn over the block's start and end), so a spine leg that
// lies inside that window is ground the block already prints and the header already
// sums. A walk from the house with a turnaround the phone briefly rested at has a
// pass-through dwell inside the block, and that dwell is the block's: the way home from
// it is the block's last leg, not the walk between the block and the stay after it
// (a block headed "0.3 mi" followed by "Walked 0.3 miles along ..." for the same
// 458 m, and a header of "at least 0.6 miles walked" over a 0.3 mile walk). A leg
// that mostly (half of its own minutes) lies inside a block that prints a walked
// distance is left out of the lines between that block and its neighbours; a block
// that prints no distance of its own, and a driven block, leave the legs where they were.
// JORI_WALK_BLOCK_LEGS=0: the old lines.
function legsOutsideWalkBlocks(resolved, legs, ...stops) {
  if (process.env.JORI_WALK_BLOCK_LEGS === "0" || !legs.length) return legs;
  const blocks = stops.filter(s => s && s.excursion && s.excursion.mode !== "driving"
    && Number.isFinite(s.start_ts_ms) && Number.isFinite(s.end_ts_ms) && excursionDistance(s, resolved));
  if (!blocks.length) return legs;
  return legs.filter(l => {
    if (!Number.isFinite(l.start_ms) || !Number.isFinite(l.end_ms)) return true;
    const span = Math.max(1, l.end_ms - l.start_ms);
    return !blocks.some(s => (Math.min(s.end_ts_ms, l.end_ms) - Math.max(s.start_ts_ms, l.start_ms)) / span >= 0.5);
  });
}

// A drawn stop the spine has no dwell for, inside a leg that runs on through it: a
// quick stop the user named on a walk (a shop on the way home) where the phone never
// saw a rest. The time test hands that whole leg, its metres and its steps, to the
// side that holds most of its minutes, and the other side keeps only the legs before
// it, so one line printed a third of a mile and a few hundred steps for a 14-minute
// walk between places half a mile apart, and the next one twice the steps its own
// minutes held. The leg is cut at the stop instead: each side takes the share of the
// leg's moving minutes (the stop's own minutes count for neither) that lies between
// its two stops, and that share of its metres and steps. The line's steps then come
// from the walking in its own minutes (walkStepsBetween), and its distance is at
// least the straight line between its stops (cutLineFloorMeters).
// JORI_WALK_CUT_AT_STOP=0: the old lines.
function cutLegsAtStops(resolved, a, b, legs) {
  if (process.env.JORI_WALK_CUT_AT_STOP === "0") return legs;
  const spine = (resolved.path && resolved.path.spine) || [];
  const bare = [a, b].filter(s => Number.isFinite(s.start_ts_ms) && Number.isFinite(s.end_ts_ms)
    && !spine.some(n => dwellIsStop(n, s)));
  if (!bare.length) return legs;
  const runsThrough = (l, s) => l.start_ms < s.start_ts_ms && s.end_ts_ms < l.end_ms;
  const heldIn = l => bare.filter(s => runsThrough(l, s)).reduce((t, s) => t + (s.end_ts_ms - s.start_ts_ms), 0);
  // Only a leg still walked at a walker's pace in the minutes the stop leaves it: a
  // stop that takes most of a leg's time (a drop-off on a quick stretch) does not fit
  // the leg, and cutting it would print a pace no one walks, so it keeps the time test.
  const fits = l => {
    const mins = (l.end_ms - l.start_ms - heldIn(l)) / 60000;
    return mins >= 1 && walkPaceOk(l.walked_m != null ? l.walked_m : (l.routed_m || l.straight_m || 0), mins);
  };
  const through = spine.filter(n => n.type === "leg" && n.start_ms && n.end_ms
    && bare.some(s => runsThrough(n, s)) && fits(n));
  if (!through.length) return legs;
  const from = a.end_ts_ms, to = b.start_ts_ms;
  const out = legs.filter(l => !through.includes(l));
  for (const l of through) {
    const ov = Math.min(to, l.end_ms) - Math.max(from, l.start_ms);
    if (ov <= 0) continue;
    const f = Math.min(1, ov / Math.max(1, l.end_ms - l.start_ms - heldIn(l)));
    const part = v => (v == null ? v : Math.round(v * f));
    out.push({ ...l, start_ms: Math.max(from, l.start_ms), end_ms: Math.min(to, l.end_ms),
      routed_m: part(l.routed_m), straight_m: part(l.straight_m), walked_m: part(l.walked_m),
      hole_m: part(l.hole_m), steps: part(l.steps), walk_steps: undefined, walks: undefined, cut_at_stop: true });
  }
  return out.sort((x, y) => x.start_ms - y.start_ms);
}

// The steps the walking held between two times: each sustained walk's count spread
// evenly over its minutes (a walk is minutes at a walker's cadence with no gap over
// a few minutes, so even is close). A walk under a stop or a walk excursion prints
// its own count, so it is not counted here. null when no walk touches the window.
function walkStepsBetween(resolved, fromMs, toMs) {
  let n = 0, any = false;
  for (const w of (resolved.steps && resolved.steps.walks) || []) {
    if (w.kind === "in_stop" || w.kind === "excursion" || !(w.end_ms > w.start_ms) || !(w.steps >= 0)) continue;
    const ov = Math.min(toMs, w.end_ms) - Math.max(fromMs, w.start_ms);
    if (ov <= 0) continue;
    n += (w.steps * ov) / (w.end_ms - w.start_ms);
    any = true;
  }
  return any ? Math.round(n) : null;
}

// A line cut at a stop holds only shares of legs, and between them can lie ground no
// leg holds (a stay the spine drew where the user kept walking). The straight line
// between the line's two stops is a floor on what was walked; what it adds beyond the
// legs counts like an unseen hop (only at a walker's pace, and the line says "at least").
function cutLineFloorMeters(a, b, spineLegs, m) {
  if (!spineLegs.some(l => l.cut_at_stop)) return 0;
  if (![a.lat, a.lon, b.lat, b.lon].every(Number.isFinite)) return 0;
  return Math.max(0, haversineMeters(a.lat, a.lon, b.lat, b.lon) - m);
}

// Ground the spine never joined. Two dwells in a row on the spine, with no leg
// between them, mean the phone took no fix on the way from one to the other, so
// the spine holds no distance there while the stops' edges and the steps time all
// of it: a walk line printed a half mile beside a half hour and thousands of
// steps, its legs holding a fifth of those minutes. The straight line between the
// two dwells is a floor on what was walked, and the line says "at least". The
// dwells between two drawn stops are ones the email does not draw (a pass-through
// the rests test dropped), so no stop's own stay is counted.
// JORI_WALK_UNSEEN_HOPS=0: the old line.
function unseenHopMeters(resolved, a, b) {
  if (process.env.JORI_WALK_UNSEEN_HOPS === "0") return 0;
  const nodes = spineNodesBetweenStops(resolved, a, b);
  if (!nodes) return 0;
  let m = 0;
  for (let k = 0; k + 1 < nodes.length; k++) {
    const p = nodes[k], q = nodes[k + 1];
    if (p.type !== "dwell" || q.type !== "dwell") continue;
    const pl = p.place || {}, ql = q.place || {};
    if (![pl.lat, pl.lon, ql.lat, ql.lon].every(Number.isFinite)) continue;
    m += haversineMeters(pl.lat, pl.lon, ql.lat, ql.lon);
  }
  return m;
}

// The metres day-path scaled a leg's walked_m from (its walk_metres): the street
// match, or the straight line where the match is faster than a walk over the
// leg's time and the straight line is not, the router's detour. Measuring walked_m
// against the street match instead called a detoured walk mostly ridden (2026-10-24:
// lunch to the flat, 247 m walked of a 502 m match in 4 min, printed "3 min
// between stops" under a header that counted it).
const WALK_MAX_KMH = 7;   // day-path's WALK_PAIR_MAX_KMH
function walkBasisM(l) {
  const h = (l.end_ms - l.start_ms) / 3_600_000;
  if (l.routed_m && l.straight_m && h > 0 && l.routed_m > l.straight_m
      && l.routed_m / 1000 / h > WALK_MAX_KMH && l.straight_m / 1000 / h <= WALK_MAX_KMH) return l.straight_m;
  return l.routed_m || l.straight_m || 0;
}

// The spine leg a whole gap sits inside (a minute's slack either side).
function spineLegsAround(resolved, fromMs, toMs) {
  const spine = (resolved.path && resolved.path.spine) || [];
  return spine.filter(n => n.type === "leg" && n.start_ms && n.end_ms
    && n.start_ms <= fromMs + 60_000 && n.end_ms >= toMs - 60_000);
}

// The minutes a walk line prints are the gap between the two stops' edges, not
// the walk's own time, and a stop held through a silence leaves only a sliver of
// it. When the distance over that gap is a pace no one walks (over WALK_MAX_KMH),
// the distance stands and the duration is left out ("Walked 0.3 miles ... about
// 4 min" read as 7 km/h, 2026-10-28).
function walkPaceOk(metres, mins) {
  return !(mins > 0 && metres / 1000 / (mins / 60) > WALK_MAX_KMH);
}

// A stop too short for a block of its own still took its minutes. A 26-minute
// pause between the dog run and home sat under the 30-minute bar, so the walk
// line spanning it read "Walked 0.7 miles ..., about 43 min" while the
// follow-ups asked where the user had paused for 26 of those minutes. The
// minutes such a stop held (KNOWN_STOP_MIN or more, inside the gap) come off the
// walk's and are said. JORI_WALK_PAUSES=0: the old line.
function hiddenPauseMin(resolved, a, b) {
  if (process.env.JORI_WALK_PAUSES === "0") return 0;
  let total = 0;
  for (const s of resolved.stops || []) {
    if (s.id === a.id || s.id === b.id || isMainStop(s)) continue;
    if (s.is_movement || s.user_non_stop || s.excursion) continue;
    if (!Number.isFinite(s.start_ts_ms) || !Number.isFinite(s.end_ts_ms)) continue;
    const min = Math.round((Math.min(s.end_ts_ms, b.start_ts_ms) - Math.max(s.start_ts_ms, a.end_ts_ms)) / 60000);
    if (min >= KNOWN_STOP_MIN) total += min;
  }
  return total;
}
function pauseWords(min) {
  return min < 60 ? `a ${min}-minute pause` : `a pause of ${fmtDur(min)}`;
}

// Walking belongs BETWEEN stops, not as a stop of its own.
// `acc`, when given, collects the metres a "Walked N miles" line prints (acc.m),
// so the header can be the sum of the lines under it (printedWalkMeters).
function movementHtml(resolved, a, b, acc = null) {
  const mins = Math.round((b.start_ts_ms - a.end_ts_ms) / 60000);
  if (mins < 1) return "";
  // A gap actually covered by a flight/drive/etc. is not a walk, no matter
  // what the street-matched path guesses (2026-08-13: "Walked 1090.8 miles
  // ... about 7h 44m" for a Paris->Lisbon flight leg). Defer to travelHtml's
  // mode-neutral duration+distance line instead of asserting the wrong mode.
  // The spine's mode is measured on the leg's own fixes (median pace over
  // ~10 fixes up 8th Avenue); routes[] is location-segment's coarser
  // classifier, which on 2026-09-06 spanned one "drove" leg from a 10:11 fix
  // at home to a 13:38 fix near the theatre -- across the three-hour stint at
  // home -- and silenced the walk. When the spine covers the window, it is the
  // authority; routes[] only speaks for windows the spine has no leg in.
  const spineLegs = spineLegsBetweenStops(resolved, a, b);
  if (!spineLegs.length && dominantNonWalkMode(resolved, a.end_ts_ms, b.start_ts_ms)) return "";
  if (spineLegs.length) {
    // The pace on the spine says how the gap was covered; a riding/driving
    // leg is not a walk and gets the mode-neutral line.
    if (spineLegs.some(l => l.mode && l.mode !== "walking")) return "";
    // Only the metres covered at walking pace (walked_m, 2026-10-13). A leg
    // that was mostly covered faster than a walk was ridden or driven, even
    // when its median fix pace says walking (Mamilla → the National Library,
    // 2.8 km in 11 min, printed "Walked 1.8 miles").
    const full = spineLegs.reduce((t, l) => t + walkBasisM(l), 0);
    let m = spineLegs.reduce((t, l) => t + (l.walked_m != null ? l.walked_m : (l.routed_m || l.straight_m || 0)), 0);
    if (full > 0 && m < 0.5 * full) return "";
    // The router's detour, judged over the minutes this line prints (walkBasisM
    // judges it over the leg's own time, which the stops' edges can shorten).
    // A short walk between two stops 245 m apart, with no fix on the way, was
    // routed at 408 m; over the 3 minutes between the stops that is 8 km/h, so
    // the line read "Walked 0.3 miles" in 3 minutes. When no fix was taken on
    // the way (every leg bridged by the router alone), the street route is a
    // guess; where the straight line between them is a walk over that time and
    // the route is not, the straight line is the distance. A walk the fixes
    // traced keeps its distance (JORI_WALK_GAP_STRAIGHT=0: always the route).
    const straight = spineLegs.reduce((t, l) => t + (l.straight_m || 0), 0);
    const unwitnessed = spineLegs.every(l => l.fixes === 0);
    const pause = hiddenPauseMin(resolved, a, b);
    const walkMins = Math.max(0, mins - pause);
    if (process.env.JORI_WALK_GAP_STRAIGHT !== "0" && unwitnessed && straight > 0 && straight < m
        && !walkPaceOk(m, walkMins) && walkPaceOk(straight, walkMins)) m = straight;
    // Ground between two dwells the spine never joined with a leg (unseenHopMeters):
    // a floor, kept only while the whole stretch is still a pace someone walks.
    // ...and the router's route is a floor on a walk nobody's phone traced, as the steps
    // taken in the same minutes are another: 1,154 steps printed beside "Walked 0.2 miles"
    // is 0.3 m a step, which no walker has (2026-11-08, the walk home from a café, bridged
    // 350 m with no fix on it). Where the steps reach farther at the shortest stride a
    // walker takes, that is the distance, said as "at least". JORI_WALK_STEPS_FLOOR=0: the route.
    let stepFloored = false;
    if (process.env.JORI_WALK_STEPS_FLOOR !== "0" && unwitnessed) {
      const n = stepsInWindow(resolved.steps, a.end_ts_ms, b.start_ts_ms);
      if (n != null && n * STRIDE_MIN_M > m) { m = n * STRIDE_MIN_M; stepFloored = true; }
    }
    // The steps can contradict the route as the clock does. A distance nobody walks in the minutes
    // between the stops, which the steps taken in those same minutes could not have covered at the
    // longest stride a walker has (STRIDE_MAX_M, with a quarter's slack), is the street router's
    // detour on a short walk: 0.6 miles printed beside 5 minutes and 432 steps (2 m a step). The
    // line then keeps its minutes and steps and prints no distance, and the header's total does not
    // count it. JORI_WALK_STEPS_CEILING=0: the route's distance, as before.
    let stepsContradict = false;
    if (process.env.JORI_WALK_STEPS_CEILING !== "0" && !stepFloored && m > 0 && !walkPaceOk(m, walkMins)) {
      const n = stepsInWindow(resolved.steps, a.end_ts_ms, b.start_ts_ms);
      stepsContradict = n != null && n >= STEPS_CEILING_MIN && n * STRIDE_MAX_M < 0.75 * m;
    }
    // Two stops at one place (the same berth, the same plaza) with a short walk between them: the
    // fixes there are the place itself, and the street router puts that stroll on the streets
    // beside it ("Walked 0.1 miles along <a street ashore>" for a walk on a ship's deck as it left
    // the dock). Under SAME_PLACE_WALK_M apart and a route under SAME_PLACE_WALK_MAX_M, the line keeps
    // its minutes and steps and names no streets and no distance. A real loop around the block, longer
    // than that, keeps its line. JORI_WALK_SAME_PLACE=0: the line as before.
    const samePlaceStroll = !stepsContradict && process.env.JORI_WALK_SAME_PLACE !== "0" && m > 0 && m < SAME_PLACE_WALK_MAX_M
      && [a.lat, a.lon, b.lat, b.lon].every(Number.isFinite) && haversineMeters(a.lat, a.lon, b.lat, b.lon) < SAME_PLACE_WALK_M;
    const noDistance = stepsContradict || samePlaceStroll;
    const hop = noDistance ? 0 : unseenHopMeters(resolved, a, b) + cutLineFloorMeters(a, b, spineLegs, m);
    const hopped = hop > 0 && walkPaceOk(m + hop, walkMins);
    if (hopped) m += hop;
    const miles = noDistance ? 0 : m / M_PER_MILE;
    const streets = [];
    for (const l of spineLegs) for (const st of l.streets || []) if (!streets.includes(st)) streets.push(st);
    const where = streets.length ? ` along ${esc(streets.slice(0, 2).join(" and "))}` : "";
    // A leg's holes are not said (no sentence about missing GPS, anywhere). This
    // line once printed "the phone lost you for 8 min of it" after the prose rule
    // had banned it everywhere else.
    const est = spineLegs.some(l => l.geometry !== "map_matched") || hopped || stepFloored ? "at least " : "";
    if (acc && miles >= 0.1) { acc.m += m; if (stepFloored) acc.floor = true; if (hopped) { acc.floor = true; acc.hop_m = (acc.hop_m || 0) + hop; } }
    const pauseTxt = pause ? `, plus ${pauseWords(pause)} on the way` : "";
    const body = miles >= 0.1
      ? `Walked ${est}${miles.toFixed(1)} miles${where}${walkMins >= 1 && walkPaceOk(m, walkMins) ? `, about ${fmtDur(walkMins)}` : ""}${pauseTxt}${legsStepsTxt(spineLegs, a.end_ts_ms, b.start_ts_ms, resolved)}.`
      : `${fmtDur(mins)} between stops${pause ? `, with ${pauseWords(pause)}` : ""}${noDistance ? legsStepsTxt(spineLegs, a.end_ts_ms, b.start_ts_ms, resolved) : ""}.`;
    return `<p class="travel" style="color:#888;font-style:italic;margin:6px 0 14px;">${legTimeHtml(a, resolved)}${body}</p>`;
  }
  const miles = routedMetersBetween(resolved, a.end_ts_ms, b.start_ts_ms) / M_PER_MILE;
  const streets = [];
  const legSpanMs = Math.max(b.start_ts_ms - a.end_ts_ms, 1);
  for (const seg of (resolved.path && resolved.path.segments) || []) {
    if (!seg.start_ms || seg.end_ms < a.end_ts_ms || seg.start_ms > b.start_ts_ms) continue;
    // A day-path segment sometimes spans the whole day as one coarse blob
    // (sparse GPS collapses everything into a single street-matched run) —
    // its `streets[]` is then a flat aggregate with no per-leg timing, so
    // "first two streets" is really "first two streets of the whole day",
    // repeated identically on every leg regardless of where it actually ran
    // (2026-08-06: "around Rue du Temple and Rue des Haudriettes" printed for
    // a Bastille-to-Rue-de-la-Roquette leg that never went near either). Only
    // trust a segment's street list when it's reasonably scoped to this leg.
    const segSpanMs = seg.end_ms - seg.start_ms;
    if (segSpanMs > legSpanMs * 3 && segSpanMs > 2 * 60 * 60 * 1000) continue;
    // Nor when most of the segment ran before or after this gap: its list has
    // no times, so its first streets are those of the other stretch.
    const insideMs = Math.min(seg.end_ms, b.start_ts_ms) - Math.max(seg.start_ms, a.end_ts_ms);
    if (process.env.JORI_WALK_STREETS_INSIDE !== "0" && insideMs < 0.5 * segSpanMs) continue;
    for (const st of seg.streets || []) if (!streets.includes(st)) streets.push(st);
  }
  const where = streets.length ? ` around ${esc(streets.slice(0, 2).join(" and "))}` : "";
  if (acc && miles >= 0.1) acc.m += miles * M_PER_MILE;
  const pause = hiddenPauseMin(resolved, a, b);
  const walkMins = Math.max(0, mins - pause);
  const pauseTxt = pause ? `, plus ${pauseWords(pause)} on the way` : "";
  // A gap the trace never saw (the phone left at a repair counter while the user walked home, its steps
  // read afterwards) has no leg and no route, so the line said "22 min between stops" and the header
  // "0.7 miles walked" over 11,930 steps. With no distance from the trace, the step readings in the
  // gap's own minutes are the measure, as for a walk under a stop: the count times the day's stride,
  // said "about". A gap under GAP_WALK_MIN_SPM steps a minute is not a walk and keeps its plain line,
  // and so does a day with no stride to measure by. JORI_WALK_GAP_STEPS=0: the plain line, as before.
  if (miles < 0.1 && process.env.JORI_WALK_GAP_STEPS !== "0" && walkMins >= 1) {
    const n = stepsInWindow(resolved.steps, a.end_ts_ms, b.start_ts_ms);
    const wm = n != null && n >= STEP_CONSTS.WALK_MIN_TOTAL && n / walkMins >= GAP_WALK_MIN_SPM ? walkMeters(resolved, { steps: n }) : null;
    if (wm != null && walkPaceOk(wm, walkMins)) {
      if (acc) { acc.m += wm; acc.estimated_m = (acc.estimated_m || 0) + wm; }
      return `<p class="travel" style="color:#888;font-style:italic;margin:6px 0 14px;">${legTimeHtml(a, resolved)}Walked ${geometryEstimated(resolved) ? "at least" : "about"} ${(wm / M_PER_MILE).toFixed(1)} miles, about ${fmtDur(walkMins)}${pauseTxt}, ${stepsWords(n)}.</p>`;
    }
  }
  const body = miles >= 0.1
    ? `Walked ${geometryEstimated(resolved) ? "at least " : ""}${miles.toFixed(1)} miles${where}${walkMins >= 1 && walkPaceOk(miles * M_PER_MILE, walkMins) ? `, about ${fmtDur(walkMins)}` : ""}${pauseTxt}.`
    : `${fmtDur(mins)} between stops${pause ? `, with ${pauseWords(pause)}` : ""}.`;
  return `<p class="travel" style="color:#888;font-style:italic;margin:6px 0 14px;">${legTimeHtml(a, resolved)}${body}</p>`;
}

// The metres the email prints as walked: every "Walked N miles" line between two
// of `stops` (the stops it draws) plus every walk block's own "· N mi". The
// header's "miles walked" is this sum, so the two can never disagree (2026-10-25:
// "1.0 miles walked" over lines adding to 2.0, the beach walk's leg being moded
// riding and so left out of a header that summed the spine's walking legs, while
// the walk block over it printed its mile). Plus the "about N mi" each step-only
// walk line prints (walkMeters); `info.estimated_m`, when given, collects those,
// so the header can say its total is partly an estimate. `info.floor` is set when a
// line holds straight-line ground between dwells no leg joined, and `info.hop_m`
// is that ground in metres (the path's own travel totals do not carry it).
function printedWalkMeters(resolved, stops, info = null) {
  let m = 0;
  // a walk line with a distance adds it; one with only a step count (the day has no stride to measure it by) is
  // ground the header's total leaves out, so the total is a floor
  const addWalk = (w) => {
    const wm = walkMeters(resolved, w);
    if (wm == null) {
      if (info && w && w.steps > 0 && dayStrideM(resolved) == null && process.env.JORI_WALK_UNMEASURED_FLOOR !== "0") info.unmeasured_walk = true;
      return;
    }
    m += wm;
    if (info) info.estimated_m = (info.estimated_m || 0) + wm;
  };
  for (const s of stops) {
    // A drive out and back is headed with its own distance, but it is not walking: its
    // routed length must not reach the "miles walked" total (a short drive up the road and back
    // read as that many miles walked, over a day with far fewer steps than that distance
    // takes on foot). JORI_WALKED_COUNTS_DRIVES=1 counts it again.
    if (s.excursion && s.excursion.mode === "driving" && process.env.JORI_WALKED_COUNTS_DRIVES !== "1") continue;
    const ex = excursionDistance(s, resolved);
    if (!ex) continue;
    m += ex.m;
    if (info && ex.estimated) info.estimated_m = (info.estimated_m || 0) + ex.m;
    if (info && ex.floor) info.floor = true;
  }
  for (let i = 0; i + 1 < stops.length; i++) {
    // a gap a journey is drawn in prints no movement line, so it adds nothing to the figure the lines make; the
    // walks its hidden stops held print after it (gapWalks), and count like a walk under a stop
    if (journeyInGap(resolved, stops[i], stops[i + 1])) {
      for (const w of gapWalks(resolved, stops[i], stops[i + 1], stops)) addWalk(w);
      continue;
    }
    const acc = { m: 0 };
    movementHtml(resolved, stops[i], stops[i + 1], acc);
    m += acc.m;
    if (info && acc.floor) { info.floor = true; info.hop_m = (info.hop_m || 0) + (acc.hop_m || 0); }
    // a gap line measured by its step readings (movementHtml), so the header says its total is partly an estimate
    if (info && acc.estimated_m) info.estimated_m = (info.estimated_m || 0) + acc.estimated_m;
  }
  for (const s of stops) {
    for (const w of stopWalks(resolved, s, stops)) addWalk(w);
  }
  return m;
}

// A day of one stop has no lines between stops for the header to sum, so it keeps the
// spine's walking legs (`legsM`). The walk lines the stop prints under it are ground that
// sum can leave out: steps the readings found where the phone's trace stayed at one place,
// of which a loop around the house is only the part a few fixes drew (a header of "0.2 miles
// walked" over "Walk 7:55 to 8:15am · 20 min · 1,422 steps", the same 20 minutes). A line
// with a step count and no distance (the day has no measured stride) makes the figure a
// floor, as printedWalkMeters does for a day of several stops; a line that does print one,
// when it outruns the legs, is the larger figure (the lines cover the legs' minutes, so the
// two are not added). `info` takes the same flags printedWalkMeters sets, so the review's
// facts read the figure the way the header does. JORI_WALK_ONE_STOP_LINES=0: the legs' sum.
function oneStopWalkMeters(resolved, stops, legsM, info = null) {
  if (process.env.JORI_WALK_ONE_STOP_LINES === "0") return legsM;
  let linesM = 0;
  for (const s of stops || []) {
    for (const w of stopWalks(resolved, s, stops)) {
      const wm = walkMeters(resolved, w);
      if (wm == null) {
        if (info && w && w.steps > 0 && dayStrideM(resolved) == null && process.env.JORI_WALK_UNMEASURED_FLOOR !== "0") info.unmeasured_walk = true;
        continue;
      }
      linesM += wm;
    }
  }
  if (linesM > legsM) {
    if (info) info.estimated_m = (info.estimated_m || 0) + linesM;
    return linesM;
  }
  return legsM;
}

// -------- calendar events no stop accounts for --------
// Every calendar event appears (daily-summary.md Step 2). One that no stop
// overlapped is `unmatched_calendar_events`; one a stop overlapped but whose
// place did not match it (not `corroborated`) is never printed at the stop, by
// design, so it belongs here too. It once vanished: a contractor's 5-8pm visit
// to another property overlapped three stops and appeared nowhere. Timed events on the day only; an event that
// corroborates any stop is that stop. One a model read as the trip to the stop it
// ends at (`trip_to`, lib/calendar-in-words.mjs markCalendarTrips: "Drive to the
// airport" and the airport stop) is the way there, so it is not listed either.
// A place-less timed event one stop the email draws holds from start to end, that
// nothing corroborates (calendarCorroborated) and that is neither a trip nor a
// call: it was on the calendar while the user was at that stop. It prints under
// that stop as a calendar line ("7:30pm-8:30pm Pack · on your calendar"), never
// as something that happened, and leaves "Events not matched to a location",
// where a block like that was listed right below the stop that held it. An event
// with a place of its own, or one a stop only partly covers, stays in that list.
// JORI_CAL_HELD=0 turns it off.
function heldCalendarEvent(day, stop) {
  if (process.env.JORI_CAL_HELD === "0") return null;
  const cal = stop && stop.calendar_event;
  if (!cal || !cal.summary || cal.location || cal.trip_to || cal.near_miss_min != null) return null;
  if (!String(cal.start || "").includes("T") || String(cal.start).slice(0, 10) !== day.date) return null;
  const es = Date.parse(cal.start), ee = Date.parse(cal.end);
  if (!Number.isFinite(es) || !Number.isFinite(ee) || ee <= es) return null;
  if (!(stop.start_ts_ms <= es && stop.end_ts_ms >= ee)) return null;
  if (!isMainStop(stop) || calendarCorroborated(stop) || isCallEvent(day, cal)) return null;
  // a busy event the user was at is its own line (attendedEvents), not "on your calendar"
  if (attendedEvents(day).keys.has(evKey(cal))) return null;
  // a meeting with a record: the record says what happened (meetingRecords)
  if (recordFor(day, cal)) return null;
  return cal;
}

function heldCalendarHtml(day, ev) {
  const { tz: evTz, abbr } = eventTz(day, ev.start);
  const { t0, t1 } = eventClock(ev, evTz);
  return `<p style="margin:0 0 6px;color:#666;font-size:13px;"><b>${fmt12(t0)}${t1 ? `–${fmt12(t1)}` : ""}${esc(abbr)}</b> `
    + `${escNoDash(ev.summary)} · on your calendar</p>`;
}

function heldCalendarMd(day, ev) {
  const { tz: evTz, abbr } = isMultiTz(day) ? eventTz(day, ev.start) : { tz: null, abbr: "" };
  const { t0, t1 } = eventClock(ev, evTz);
  return `- **${t0}${t1 ? `-${t1}` : ""}${abbr}** ${String(ev.summary || "").replace(/\s*[—–]\s*/g, ", ")} · on your calendar`;
}

// An event is on the day when it starts inside the day's own window, in the zone
// the day was cut in. The calendar is read by the home zone's dates, so abroad
// its "date" digits are another zone's: a flight leaving 00:05 local the next
// morning spells the day before in the home offset. A day with no zone keeps
// the date the event's own string spells.
function startsOnDay(day, ev) {
  const iso = String(ev.start || "");
  const tz = (day.path && day.path.tz) || day.tz;
  if (!tz) return iso.slice(0, 10) === day.date;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10) === day.date;
  const w = dayWindow(day.date, tz);
  return ms >= w.startMs && ms < w.endMs;
}

function eventsNotMatched(day) {
  const key = (ev) => `${ev.summary}|${ev.start}`;
  const onDay = (ev) => ev && ev.summary && String(ev.start || "").includes("T") && startsOnDay(day, ev);
  const stops = day.stops || [];
  const matched = new Set(stops.filter(s => s.calendar_event && calendarCorroborated(s)).map(s => key(s.calendar_event)));
  for (const ev of [...stops.map(s => s.calendar_event), ...(day.unmatched_calendar_events || [])]) {
    if (ev && ev.trip_to) matched.add(key(ev));
  }
  for (const s of stops) { const held = heldCalendarEvent(day, s); if (held) matched.add(key(held)); }
  const drawn = attendedEvents(day);
  const attended = drawn.keys;
  // a record no block draws (attendedFromRecords: held where the day has no stop) is listed, whichever stop
  // carries its calendar event: that stop is where the plan put it, not where it was held.
  // JORI_RECORD_UNPLACED_LISTED=0 restores the old silence.
  const undrawn = process.env.JORI_RECORD_UNPLACED_LISTED === "0" ? new Set() : (drawn.unplaced || new Set());
  // an event a journey carries (the drive to the airport, the booking itself) is drawn beside it
  for (const k of journeyCalendar(day).claimed) matched.add(k);
  const mr = meetingRecords(day);
  const twinKeys = twinEventKeys(day);
  const seen = new Set(), listedRecs = new Set(), out = [];
  // an event that IS its stop (its place corroborates the stop) is that stop's header, record or not
  for (const s of stops) {
    if (s.calendar_event && calendarCorroborated(s)) { const r = recordFor(day, s.calendar_event); if (r && !undrawn.has(r)) listedRecs.add(r); }
  }
  const add = (ev) => {
    // a meeting with a record: the record says whether it is listed, and why (meetingRecords)
    const rec = recordFor(day, ev);
    if (!onDay(ev) || seen.has(key(ev)) || (matched.has(key(ev)) && !(rec && undrawn.has(rec))) || attended.has(evKey(ev)) || twinKeys.has(evKey(ev)) || isCallEvent(day, ev)) return;
    if (rec) {
      // drawn as a block already (another copy of it carried the calendar's earlier time)
      if (listedRecs.has(rec) || attended.has(evKey({ summary: rec.summary, start: rec.calendar.start }))) return;
      listedRecs.add(rec);
      seen.add(key(ev));
      // the call reader says the other side never joined: listed as that, at the plan's own time
      const left = leftOutCallFor(day, rec);
      if (left) {
        out.push({ ...ev, _note: `did not take place as a call${left.why ? ` (${String(left.why).slice(0, 140)})` : ""}` });
        return;
      }
      // a record that gives a start and no end is not paired with the calendar's end: that end belongs to the
      // plan's own start (a 10:00-10:30am call moved to 3:32pm printed "3:32pm-10:30am"). A calendar end that
      // does not come after the printed start is dropped as well. JORI_RECORD_END_PLAN=0 restores the pairing.
      const happened = HAPPENED_YES.has(rec.happened.value);
      const start = rec.start && happened ? rec.start : ev.start;
      let end = rec.end && happened ? rec.end : (rec.start && happened && process.env.JORI_RECORD_END_PLAN !== "0" ? null : ev.end);
      if (end && process.env.JORI_RECORD_END_PLAN !== "0" && !(Date.parse(end) > Date.parse(start))) end = null;
      out.push({ ...ev, start, end, _note: recordNote(rec),
        // it happened and the day does not show when: the calendar's hour is the plan's, so no clock is printed
        _untimed: HAPPENED_YES.has(rec.happened.value) && !rec.start });
      return;
    }
    seen.add(key(ev));
    out.push(ev);
  };
  for (const ev of day.unmatched_calendar_events || []) add(ev);
  for (const s of stops) if (s.calendar_event && !calendarCorroborated(s)) add(s.calendar_event);
  if (mr) {
    // a record no calendar copy above carried (the stop it overlapped took it for its own), and,
    // with no reading at all, the day's busy events: listed, never drawn
    for (const rec of mr.records) add({ summary: rec.summary, start: rec.calendar.start, end: rec.calendar.end, location: rec.calendar.location || null });
    if (mr.status !== "ok") {
      for (const ev of day.calendar_busy || []) {
        if (!recordFor(day, ev) && !seen.has(key(ev)) && onDay(ev) && !isCallEvent(day, ev) && !matched.has(key(ev))) { seen.add(key(ev)); out.push({ ...ev, _note: "scheduled, not confirmed" }); }
      }
    }
  }
  return out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}
// -------- busy calendar events the user was at: their own line --------
// A busy event on the user's calendar that took place is an event of the day,
// and it gets its own line in the timeline at its time, under the stop the
// user was at, even when that stop is the same place as the hours around it
// (a meeting at home is still a meeting). Before 2026-11-27 a stop carried one
// calendar event: a home stop with three meetings showed one at most, worded
// "on your calendar", and the others sat in "Events not matched to a location"
// although the user was at the place they were held.
//
// Busy is resolve-day's `calendar_busy` (not free, not declined, not
// cancelled, a meeting and not a status block). It took place when one stop
// the email draws holds at least half of it and the place agrees: the event
// names no place, or a meeting link, or the stop's own place. An event placed
// somewhere else while GPS has the user here did not happen here (GPS wins), so
// it stays in "Events not matched". A call is its own call line already; a
// call the call reader left out (it did not take place) is not listed; an
// event a model read as the trip to a stop is the way there; and an event
// that is the stop itself (it corroborates the stop and spans most of it) is
// that stop's header. A day resolved before calendar_busy existed lists none.
// JORI_CAL_ATTENDED=0 turns it off.
const ATTENDED_MIN_SHARE = 0.5;        // of the event, held by one stop
const ATTENDED_IS_STOP_SHARE = 0.6;    // of the stop's window, for an event that is the stop
const VIRTUAL_LOC_RE = /^(https?:\/\/|zoom\.|meet\.google)|zoom\.us\/|teams\.microsoft|\b(zoom|google meet|microsoft teams|teams meeting|webex|facetime)\b/i;
const evKey = (ev) => `${ev.summary}|${Date.parse(ev.start)}`;

function attendedEvents(day, stops = (day.stops || []).filter(isMainStop)) {
  const byStop = {}, keys = new Set();
  if (process.env.JORI_CAL_ATTENDED === "0") return { byStop, keys };
  const mr = meetingRecords(day);
  if (mr) return attendedFromRecords(day, stops, mr);
  if (!Array.isArray(day.calendar_busy)) return { byStop, keys };
  const copies = [...(day.stops || []).map(s => s.calendar_event), ...(day.unmatched_calendar_events || [])].filter(Boolean);
  const isTrip = (ev) => copies.some(c => c.trip_to && c.summary === ev.summary && Date.parse(c.start) === Date.parse(ev.start));
  const leftOut = (s0, s1) => (day.calls_left_out || []).some(c => {
    const c0 = Date.parse(c.start), c1 = Date.parse(c.end);
    return Math.abs(c0 - s0) <= CALL_EVENT_START_SLACK_MS && Math.min(c1, s1) > Math.max(c0, s0);
  });
  for (const ev of day.calendar_busy) {
    if (!ev || !ev.summary || !String(ev.start || "").includes("T") || !startsOnDay(day, ev)) continue;
    const s0 = Date.parse(ev.start), s1 = Date.parse(ev.end);
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || s1 <= s0 || keys.has(evKey(ev))) continue;
    if (isCallEvent(day, ev) || leftOut(s0, s1) || isTrip(ev)) continue;
    let holder = null, best = 0;
    for (const s of stops) {
      const ov = Math.min(s1, s.end_ts_ms) - Math.max(s0, s.start_ts_ms);
      if (ov > best) { best = ov; holder = s; }
    }
    if (!holder || best < ATTENDED_MIN_SHARE * (s1 - s0)) continue;
    const own = holder.calendar_event && holder.calendar_event.summary === ev.summary
      && Date.parse(holder.calendar_event.start) === s0 ? holder.calendar_event : null;
    const stopMs = holder.end_ts_ms - holder.start_ts_ms;
    if (own && calendarCorroborated(holder) && stopMs > 0 && best >= ATTENDED_IS_STOP_SHARE * stopMs) continue;
    if (!attendedHere(ev, holder, own)) continue;
    keys.add(evKey(ev));
    (byStop[holder.id] = byStop[holder.id] || []).push(ev);
  }
  for (const id of Object.keys(byStop)) byStop[id].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return { byStop, keys };
}

// -------- meeting records: what really happened at each calendar meeting --------
// A calendar event is a plan, not a record (2026-11-27, the user: "calendar
// meetings do not accurately reflect real life. We can't place them in the
// spine automatically."). `prep` reads bin/meeting-record's records into
// `day.meeting_records` (lib/meeting-record.mjs): for each meeting or
// engagement of the day, whether it happened, where and how, its real start
// and end, who took part and what took place, each settled from the day's
// signals and the user's own word, never from the calendar alone. When a day
// carries them they replace the calendar-and-GPS placement above:
//   - a record that says it happened (yes / partly) is a meeting block at its
//     own times, under the stop it was held at (a virtual one under the stop
//     the user was at while on it, labelled with the platform), with the people
//     who took part and the "what took place" line;
//   - one that did not happen is listed under "Events not matched to a
//     location" with the reason; one whose record is unknown is listed there as
//     scheduled; neither is drawn on the timeline;
//   - an event the records left out (not a meeting: a flight, a reminder, a
//     hold) keeps the calendar paths below it (its stop's event, "on your
//     calendar", the unmatched list), and is never a meeting block.
// A failed reading (status "failed") carries only what the user's corrections
// settle; everything else is listed as scheduled. A day built before the records
// existed, or with JORI_MEETING_RECORDS=0, keeps the calendar-and-GPS placement.
const RECORD_MATCH_MS = 3 * 3600e3;
const SPREAD_STOP_SHARE = 0.15;   // a stop holding this share of a record's window is a place it was held at
const PLATFORM_NAME = { zoom: "Zoom", meet: "Google Meet", teams: "Teams", phone: "the phone", facetime: "FaceTime", other: "a call" };
const HAPPENED_YES = new Set(["yes", "partly"]);
const foldTitle = (t) => String(t || "").trim().toLowerCase();

// A record that is a second entry for an occasion another record keeps (`duplicate_of`, set by
// meeting-record's markTwins from the reading's own `same_visit_as`) is not a meeting of its own:
// it is neither drawn nor listed, and the keeper's `same_as` entries (the other copies of the
// occasion, free or declined ones the reading left out included) are not listed either.
// 2026-12-10: a contractor's invitation and the user's own entry for the same walkthrough, on two
// calendars under different titles, were drawn as two meetings and counted as two.
// JORI_RECORD_TWINS=0 draws every record, as before.
function meetingRecords(day) {
  const m = day && day.meeting_records;
  if (!m || typeof m !== "object" || process.env.JORI_MEETING_RECORDS === "0") return null;
  const all = Array.isArray(m.records) ? m.records.filter(r => r && r.summary && r.calendar) : [];
  return { status: m.status || "ok", records: process.env.JORI_RECORD_TWINS === "0" ? all : all.filter(r => !r.duplicate_of) };
}

/** The calendar entries (evKey) that are another entry's occasion, whether or not they have a record. */
function twinEventKeys(day) {
  const keys = new Set();
  const m = day && day.meeting_records;
  if (!m || !Array.isArray(m.records) || process.env.JORI_MEETING_RECORDS === "0" || process.env.JORI_RECORD_TWINS === "0") return keys;
  for (const r of m.records) {
    if (!r || !r.summary || !r.calendar) continue;
    if (r.duplicate_of) keys.add(`${r.summary}|${Date.parse(r.calendar.start)}`);
    for (const t of r.same_as || []) if (t && t.summary) keys.add(`${t.summary}|${Date.parse(t.start)}`);
  }
  return keys;
}

/** The record of a calendar copy of an event: same title, planned (or real) start within 3 hours. */
function recordFor(day, ev) {
  const mr = meetingRecords(day);
  if (!mr || !ev || !ev.summary) return null;
  const t = foldTitle(ev.summary), s = Date.parse(ev.start);
  if (!Number.isFinite(s)) return null;
  let best = null, bd = Infinity;
  for (const r of mr.records) {
    if (foldTitle(r.summary) !== t) continue;
    const d = Math.min(Math.abs(Date.parse(r.calendar.start) - s), r.start ? Math.abs(Date.parse(r.start) - s) : Infinity);
    if (d <= RECORD_MATCH_MS && d < bd) { bd = d; best = r; }
  }
  return best;
}

/** The record's window: its own times, the plan's where it has none (layout only; the header says so). */
function recordWindow(rec) {
  return { s0: Date.parse(rec.start || rec.calendar.start), s1: Date.parse(rec.end || rec.calendar.end) };
}

// The call a calendar meeting's record is about: the call line the day already carries for it, when
// that call took place (a call only on the calendar, "scheduled", is no record of it).
// 2026-12-01, the user, on the Nov 30 summary: a recurring call "should have been on the spine (it's on
// the calendar)". A call drawn as a bullet inside a stop was not on the day's timeline the way the
// Google Meet call of Nov 27 was (a meeting block of its own); a call whose record says it happened is
// now that block, carrying the call's own talk points. JORI_CALL_BLOCKS=0: calls stay bullets.
function recordedCall(day, cal) {
  if (process.env.JORI_CALL_BLOCKS === "0") return null;
  const t = Date.parse(cal && cal.start);
  const c = (day.calls || []).find(x => x && x.status !== "scheduled" && ((x.calendar && x.calendar.summary === cal.summary
    && Date.parse(x.calendar.start) === t) || callCoversEvent(x, cal)));
  return c && Number.isFinite(Date.parse(c.start)) && Number.isFinite(Date.parse(c.end)) ? c : null;
}

// A meeting its record puts at another door of the address the phone has the user at (a visit in the
// unit next door, in the same building as the stop). The phone cannot tell the two doors apart, so it
// cannot contradict the user, who named the place and its hours: the record has a start and an end of
// its own, one stop holds at least half of that window, and the place it names carries the house
// number of that stop's street line and one of the street's own words (never a street type, a zip or
// a city, which another building shares). The block then says "at <that place>". Without this such a
// visit was drawn nowhere and, because the stop carried its calendar event, listed nowhere either
// (eventsNotMatched). JORI_RECORD_SAME_ADDRESS=0 lists it as a place the day has no stop for, as before.
const STREET_TYPE_WORDS = new Set(["street", "avenue", "ave", "road", "drive", "lane", "boulevard", "blvd", "court", "place",
  "plaza", "terrace", "highway", "hwy", "parkway", "pkwy", "square", "circle", "trail", "way", "row", "apartment", "suite",
  "building", "floor"]);
function sameStreetLine(placeText, address) {
  const line = String(address || "").split(",")[0];
  const lineTok = normCalWords(line, 2);
  // lang-regex-ok: tests an address token for digits (the address's own structure); decides no meaning
  const digits = (t) => /^\d+$/.test(t), hasDigit = (t) => /\d/.test(t);
  const house = lineTok.find(digits);
  const placeTok = new Set(normCalWords(placeText, 2));
  if (!house || !placeTok.has(house)) return false;
  return lineTok.some(t => t !== house && (t.length >= 3 || hasDigit(t)) && !STREET_TYPE_WORDS.has(t) && placeTok.has(t));
}
function heldAtStopsAddress(rec, stops, ov, s0, s1) {
  if (process.env.JORI_RECORD_SAME_ADDRESS === "0" || !rec.start || !rec.end) return false;
  let held = null, best = 0;
  for (const s of stops) { const o = ov(s); if (o > best) { best = o; held = s; } }
  if (!held || best < 60000 || best < 0.5 * (s1 - s0)) return false;
  const place = rec.where && rec.where.place;
  return [held.place && held.place.address, held.primary && held.primary.address].some(a => a && sameStreetLine(place, a));
}

function attendedFromRecords(day, stops, mr) {
  const byStop = {}, keys = new Set(), unplaced = new Set(), calls = new Set();
  for (const rec of mr.records) {
    if (!HAPPENED_YES.has(rec.happened && rec.happened.value)) continue;
    if (leftOutCallFor(day, rec)) continue;   // listed under "Events not matched" with the call reader's note
    const cal = { summary: rec.summary, start: rec.calendar.start, end: rec.calendar.end };
    if (!startsOnDay(day, cal)) continue;
    // a call the day carries: it is that call's block when the record says it happened, else its bullet
    const call = isCallEvent(day, cal) ? recordedCall(day, cal) : null;
    if (isCallEvent(day, cal) && !call) continue;
    const { s0, s1 } = call ? { s0: Date.parse(call.start), s1: Date.parse(call.end) } : recordWindow(rec);
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || s1 <= s0) continue;
    const ov = (s) => Math.min(s1, s.end_ts_ms) - Math.max(s0, s.start_ts_ms);
    const w = rec.where || {};
    // held somewhere the day has no stop for (another place, a stretch the phone missed), listed.
    // Held at another door of the address the stop is at (the user's own place and times for it, the
    // stop holding the window), it is drawn in that stop under its own place (heldAtStopsAddress).
    if (w.mode === "in_person" && !w.stop_id && w.place && w.elsewhere && !heldAtStopsAddress(rec, stops, ov, s0, s1)) { unplaced.add(rec); continue; }
    let holder = stops.find(s => s.id === w.stop_id && ov(s) > 0) || null;
    // a call goes in the stop it began in (placeCalls' rule), not the one holding most of it: one that
    // straddles two stops would otherwise take the later stop's start, and that stop's own header with it
    // (2026-12-01: a call 4:35 to 5:04pm began in the stay at the port and ended at sea, which then opened at 5:04pm)
    if (!holder && call && process.env.JORI_CALL_BLOCK_AT_START !== "0") {
      holder = stops.find(s => s.start_ts_ms <= s0 && s0 < s.end_ts_ms && ov(s) >= 60000) || null;
    }
    if (!holder) {
      let best = 0;
      for (const s of stops) { const o = ov(s); if (o > best) { best = o; holder = s; } }
    }
    if (!holder || ov(holder) < 60000) { unplaced.add(rec); continue; }
    // A record that runs across several stops (an afternoon out: a mall, a lunch, the mall again) is held by
    // none of them: its window covers several stops by the clock, or the reading cites the GPS of two or
    // more stops for it (the stop it names is then only the biggest slice, or the first). Drawn in that one
    // stop it covered the stop whole and took its header with it (2026-12-11: a 2h26m outing replaced a
    // restaurant's header at the 54 minutes the restaurant held, and printed the outing at that stop's hour;
    // read again it named the mall for the mall's hour while its place said both). It is listed under
    // "Events not matched" at its own window, and the stops keep their headers.
    // JORI_RECORD_SPREAD=0 restores the placement in the biggest stop.
    if (!call && w.mode === "in_person" && rec.start && rec.end && process.env.JORI_RECORD_SPREAD !== "0") {
      const win = s1 - s0;
      // the evidence ids are our own ("gps:<stop id>"), not the user's words
      const cited = new Set((Array.isArray(w.by) ? w.by : []).filter(id => typeof id === "string" && id.startsWith("gps:")));
      const bySlices = ov(holder) < 0.5 * win && stops.filter(s => ov(s) >= SPREAD_STOP_SHARE * win).length >= 2;
      if (cited.size >= 2 || bySlices) { unplaced.add(rec); continue; }
    }
    // The plan's clock alone does not put an in-person meeting at the stop the user was at then:
    // a record with no start of its own, no stop of its own, and a place (the plan's and the
    // record's, each one named) that is not this stop's is one the user did get to, at a time
    // the day does not show, so it is listed, not drawn at the calendar's hour (an errand planned
    // for midday at a shop was drawn there while the phone had the user at home through that hour).
    // JORI_RECORD_PLAN_CLOCK_PLACE=0: placed by the plan's clock, as before.
    if (!rec.start && w.mode === "in_person" && !w.stop_id && process.env.JORI_RECORD_PLAN_CLOCK_PLACE !== "0") {
      // the venue or street part of each (before its first comma), so a shared city name is not "the same place"
      const named = [rec.calendar.location, w.place].map(p => String(p || "").split(",")[0].trim()).filter(Boolean);
      const heldOwn = holder.calendar_event && foldTitle(holder.calendar_event.summary) === foldTitle(rec.summary) ? holder.calendar_event : null;
      if (named.length && named.every(p => !attendedHere({ location: p }, holder, heldOwn))) { unplaced.add(rec); continue; }
    }
    // the event that IS the stop (its place corroborates the stop and it spans most of it): the stop's header
    const own = holder.calendar_event && foldTitle(holder.calendar_event.summary) === foldTitle(rec.summary) ? holder.calendar_event : null;
    const stopMs = holder.end_ts_ms - holder.start_ts_ms;
    if (!call && own && calendarCorroborated(holder) && stopMs > 0 && ov(holder) >= ATTENDED_IS_STOP_SHARE * stopMs) {
      keys.add(evKey(cal)); keys.add(evKey({ summary: rec.summary, start: rec.start || rec.calendar.start }));
      continue;
    }
    // a call is the user's own measured window (Zoom's), titled the way its call line is
    const ev = call
      ? { summary: callParts(day, call).title, start: call.start, end: call.end,
          location: rec.calendar.location || null, _record: rec, _call: call }
      : { summary: rec.summary, start: rec.start || rec.calendar.start, end: rec.end || rec.calendar.end,
          location: rec.calendar.location || null, _record: rec };
    keys.add(evKey(ev));
    keys.add(evKey(cal));
    if (call) calls.add(call);
    (byStop[holder.id] = byStop[holder.id] || []).push(ev);
  }
  for (const id of Object.keys(byStop)) byStop[id].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return { byStop, keys, unplaced, calls };
}

/** A record as the manifest carries it, for the narrator and the review. */
function manifestRecord(r) {
  const w = r.where || {};
  return { summary: r.summary, planned: { start: r.calendar.start, end: r.calendar.end }, happened: r.happened && r.happened.value,
    where: w.mode === "virtual" ? `on ${PLATFORM_NAME[w.platform] || "a call"}` : w.mode === "in_person" ? `at ${w.place || "a stop"}` : "unknown",
    start: r.start || null, end: r.end || null, participants: (r.participants && r.participants.names) || [],
    what: (r.what && r.what.text) || null, reason: r.reason || null, user_said: !!(r.corrected_by && r.corrected_by.length) };
}

// A record that says a meeting only PARTLY happened (the room was open and nobody else was in it, one of
// three came) is not worded as a meeting that took place. 2026-12-02: a Zoom room open 21 minutes with
// only the user in it read "took place on Zoom" and the review rejected the day. The line says only what
// the record's structure settles, that it happened in part; the record's own explanation is the
// narrator's to use in prose, since the review's fact sheet does not carry it for a meeting that
// happened and a line it cannot check reads as invented.
// JORI_RECORD_PARTLY_NOTE=0 restores the plain wording.
function partlyOnly(rec) {
  return process.env.JORI_RECORD_PARTLY_NOTE !== "0" && !!rec && !!rec.happened && rec.happened.value === "partly";
}

/** What "Events not matched to a location" says of an event its record does not draw. */
function recordNote(rec) {
  const h = rec.happened && rec.happened.value;
  if (h === "no") return `didn't happen${rec.reason ? ` (${String(rec.reason).slice(0, 140)})` : ""}`;
  if (HAPPENED_YES.has(h)) {
    const w = rec.where || {};
    const took = partlyOnly(rec) ? "only partly took place" : "took place";
    if (w.mode === "virtual") return `${took} on ${PLATFORM_NAME[w.platform] || "a call"}`;
    // a record with no start of its own: the line prints no clock (the calendar's hour is the plan's, not a moment)
    const when = rec.start ? "" : "; the day does not show when";
    return w.place ? `${took} at ${w.place}${when}` : `${took}, place not recorded${when}`;
  }
  return "scheduled, not confirmed";
}

/** The line under a meeting block: what took place, and for a partly-held one that only part of it did. */
function recordLine(rec) {
  const what = rec && rec.what && rec.what.text ? String(rec.what.text) : "";
  return partlyOnly(rec) ? [what, "Only partly took place."].filter(Boolean).join(" ") : what;
}

// A call the call reader left out because the other side never joined (Zoom's own list of who was in
// the room) is measured evidence. A meeting record that reads the same slot as "partly" (the room open
// with only the user in it) must not draw it as a meeting beside that note: the day printed the block
// while its own fact sheet said the call did not take place and the notes said nobody joined. The
// older calendar path already leaves such a call out (attendedEvents' leftOut); this is the same rule
// for the records path, for a partly record only, and the user's own word on the record outranks it.
// JORI_RECORD_LEFT_OUT=0 restores drawing it.
function leftOutCallFor(day, rec) {
  if (process.env.JORI_RECORD_LEFT_OUT === "0") return null;
  if (!rec || !rec.happened || rec.happened.value !== "partly" || !rec.calendar) return null;
  if (rec.corrected_by && rec.corrected_by.length) return null;
  const c0 = Date.parse(rec.calendar.start), c1 = Date.parse(rec.calendar.end);
  if (!Number.isFinite(c0) || !Number.isFinite(c1)) return null;
  return (day.calls_left_out || []).find(c => {
    const a = Date.parse(c.start), b = Date.parse(c.end);
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - c0) <= CALL_EVENT_START_SLACK_MS && Math.min(b, c1) > Math.max(a, c0);
  }) || null;
}

/** The meeting block's words from its record: length, where and how, who, what. */
function recordBits(day, s, rec, p) {
  // a line listed under its stop has no block of its own: the stop's header already names the place
  const stopPlace = s && (s.place || s.provenance) ? placeName({ ...s, _meeting: null }) : "";
  const w = rec.where || {};
  const names = ((rec.participants && rec.participants.names) || []).filter(Boolean);
  const withText = names.length ? `with ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]}` : "";
  let where;
  if (w.mode === "virtual") where = `on ${PLATFORM_NAME[w.platform] || "a call"}${stopPlace ? `, while at ${stopPlace}` : ""}`;
  else if (w.mode === "in_person") where = `at ${w.place || stopPlace}`;
  else where = stopPlace ? `while at ${stopPlace}` : "";
  const len = rec.start && rec.end ? p.len : rec.start ? "" : `on the calendar for ${p.len}`;
  // a time the evidence bounds but does not state (the record's confidence under 0.7) is "about"
  const about = !!rec.start && Number(rec.time && rec.time.confidence) < 0.7;
  return { len, where, withText, about, what: recordLine(rec) };
}

// The place agrees: none named, a meeting link, or the stop's own place (the
// resolver's location_match for the event the stop carries, else the shared
// words the resolver's own test uses).
function attendedHere(ev, stop, own) {
  const loc = String(ev.location || "").trim();
  if (!loc || VIRTUAL_LOC_RE.test(loc)) return true;
  if (own && own.location_match) return true;
  const evWords = new Set(normCalWords(loc));
  if (!evWords.size) return true;
  const place = [placeName(stop), stop.place && stop.place.name, stop.place && stop.place.address,
    stop.primary && stop.primary.name, stop.primary && stop.primary.address].filter(Boolean).join(" ");
  return normCalWords(place).some(w => evWords.has(w));
}

function attendedParts(day, ev, fmt = fmt12) {
  const { tz, abbr } = eventTz(day, ev.start);
  const z = tz || day.tz || defaultTz();
  const t0 = hhmmInTz(ev.start, z), t1 = hhmmInTz(ev.end, z);
  const min = Math.round((Date.parse(ev.end) - Date.parse(ev.start)) / 60000);
  return { key: t0, range: `${fmt(t0)}-${fmt(t1)}${abbr}`, len: fmtDur(min),
    // lang-regex-ok: strips dashes from the event's own title for the email-send gate; decides no meaning
    title: String(ev.summary || "").replace(/\s*[—–]\s*/g, ", ") };
}

function attendedItemHtml(day, ev) {
  // a call listed under its stop (too short to split it) keeps its call line and talk points
  if (ev._call) return callItemHtml(day, ev._call, { inStop: true });
  const p = attendedParts(day, ev);
  if (ev._record) {
    const b = recordBits(day, {}, ev._record, p);
    const rest = [b.len, b.where, b.withText].filter(Boolean).join(" · ");
    return `<li class="event"><b>${esc(p.range)}</b> ${esc(p.title)}${rest ? ` · ${esc(rest)}` : ""}${b.what ? ` <span style="color:#555;">(${esc(b.what)})</span>` : ""}</li>`;
  }
  return `<li class="event"><b>${esc(p.range)}</b> ${esc(p.title)} · ${esc(p.len)}</li>`;
}

function attendedLineMd(day, ev) {
  if (ev._call) return callLineMd(day, ev._call, { inStop: true });
  const p = attendedParts(day, ev, (hm) => hm);
  if (ev._record) {
    const b = recordBits(day, {}, ev._record, p);
    const rest = [b.len, b.where, b.withText].filter(Boolean).join(" · ");
    return `- **${p.range}** ${p.title}${rest ? ` · ${rest}` : ""}${b.what ? ` (${b.what})` : ""}`;
  }
  return `- **${p.range}** ${p.title} · ${p.len}`;
}

// A meeting splits the place into blocks (2026-11-27, the user: "Let's split
// into separate blocks"): Home 7:00am, Dan catch-up 11:00am at Home, Home
// 12:00pm. Each attended event (above) becomes its own block of the stop it
// was held at, and the stop's time around it the blocks before and after,
// so a day at home with three meetings reads as seven blocks in time order.
// Display only: the day JSON, the map, the stop count and the manifest keep
// the one stop. The block that keeps the stop's id (its prose, aside,
// photos, held line) is the first that is not a meeting. Calls, commits and
// walks fall into the block their time is in. A sliver of the stop under
// SPLIT_MIN_PIECE_MS before or after a meeting is part of the meeting block,
// and a meeting that overlaps the one before stays a line in the block it
// starts in. JORI_CAL_SPLIT=0: every attended event is a line under its stop.
const SPLIT_MIN_PIECE_MS = 5 * 60000;
// A meeting whose record has no end of its own is drawn to the calendar's end time (layout
// only, the header says "on the calendar for"). That plan end is not a boundary the user crossed:
// a stay that goes on for up to this long after it is the meeting running over, so it stays in
// the meeting's block instead of opening a separate block at the planned end time.
// JORI_CAL_OPEN_END_TAIL_MIN=0: every stretch over SPLIT_MIN_PIECE_MS after it is its own block.
const OPEN_END_TAIL_MS = (Number.isFinite(Number(process.env.JORI_CAL_OPEN_END_TAIL_MIN)) && process.env.JORI_CAL_OPEN_END_TAIL_MIN !== undefined
  ? Number(process.env.JORI_CAL_OPEN_END_TAIL_MIN) : 30) * 60000;

// The stop's photos go to the block their time falls in (2026-11-27, the user:
// "The photos are not distributed correctly by time between spine events"): the
// split left every photo on the block that keeps the stop's id, so Thursday's
// 19 photos from a day of cooking and dinner all printed under the morning
// block. A photo is the block whose window holds its time (the last block takes
// its own end); one before the first block or after the last goes to that end
// block, and one with no usable time stays on the keeper. `photos` (uuids, `ts`)
// feed the email; `photo_items` ({url, taken_at}, stamped at publish beside
// `photo_urls`) feed the wiki page. A stored day with `photo_urls` only keeps
// them all on the keeper, as before.
function photoMs(p) { return Date.parse(p && (p.ts || p.taken_at)); }
function distributePhotos(stop, pieces, keeper) {
  const at = (t) => {
    if (!Number.isFinite(t)) return keeper;
    if (t < pieces[0].start_ts_ms) return pieces[0];
    for (let i = 0; i < pieces.length; i++) {
      if (t >= pieces[i].start_ts_ms && (t < pieces[i].end_ts_ms || i === pieces.length - 1)) return pieces[i];
    }
    return pieces[pieces.length - 1];
  };
  const items = Array.isArray(stop.photo_items) ? stop.photo_items : null;
  for (const x of pieces) Object.assign(x, { photos: [], photo_urls: [], ...(items ? { photo_items: [] } : {}) });
  for (const p of stop.photos || []) at(photoMs(p)).photos.push(p);
  if (items) {
    for (const it of items) { const x = at(photoMs(it)); x.photo_items.push(it); x.photo_urls.push(it.url); }
  } else {
    keeper.photo_urls = stop.photo_urls || [];
  }
}

// The blocks the skeleton prints, so the builder can embed each block's own photos.
function skeletonBlocks(resolved) {
  return splitOnMeetings(resolved, (resolved.stops || []).filter(isMainStop)).stops;
}

// The stay a meeting leaves behind (2026-11-28): the first block of a split stop that is not
// a meeting keeps the stop's id, prose and aside; each later one (the stay after a meeting)
// has an id of its own, `<stop id>~N`, and its own prose slot. Without it the block printed
// as a bare header, which the reviewer read as the same stay twice, and what the user did
// after the meeting had no block to be written under.
function continuationBlocks(resolved) {
  return skeletonBlocks(resolved).filter(b => b._piece_of && b.id !== b._piece_of && !b._meeting);
}

function splitOnMeetings(day, stops) {
  const att = attendedEvents(day, stops.filter(isMainStop)).byStop;
  if (process.env.JORI_CAL_SPLIT === "0") return { stops, listed: att };
  const out = [], listed = {};
  for (const s of stops) {
    const evs = att[s.id];
    if (!evs || !evs.length || !Number.isFinite(s.start_ts_ms) || !Number.isFinite(s.end_ts_ms)) { out.push(s); continue; }
    const tz = s.tz || day.tz || defaultTz();
    const piece = (a, b, extra = {}) => ({ ...s, start: msToHHMM(a, tz), end: msToHHMM(b, tz), start_ts_ms: a, end_ts_ms: b,
      duration_min: Math.round((b - a) / 60000), _piece_of: s.id, ...extra });
    const pieces = [];
    let cur = s.start_ts_ms;
    for (const ev of evs) {
      const e0 = Math.max(Date.parse(ev.start), s.start_ts_ms), e1 = Math.min(Date.parse(ev.end), s.end_ts_ms);
      const last = pieces[pieces.length - 1];
      if (e0 < cur || e1 - e0 < 60000) {
        const at = last || null;
        if (at) (listed[at._tmp] = listed[at._tmp] || []).push(ev);
        else (listed[s.id] = listed[s.id] || []).push(ev);
        continue;
      }
      const lead = e0 - cur >= SPLIT_MIN_PIECE_MS;
      // each piece knows its key when it is made, so a meeting overlapping it is filed under it
      if (lead) pieces.push(piece(cur, e0, { _tmp: `${s.id}~${pieces.length}` }));
      pieces.push(piece(lead ? e0 : cur, e1, { _meeting: ev, _tmp: `${s.id}~${pieces.length}` }));
      cur = e1;
    }
    // after a meeting whose end is only the plan's, a short stretch is the meeting running over
    const lastMeeting = pieces.length ? pieces[pieces.length - 1]._meeting : null;
    const planEnd = !!(lastMeeting && lastMeeting._record && !lastMeeting._record.end);
    const tailMin = planEnd ? Math.max(SPLIT_MIN_PIECE_MS, OPEN_END_TAIL_MS) : SPLIT_MIN_PIECE_MS;
    // a block that opens at a plan-only end starts when the calendar said, not when the user crossed anything: it says "about"
    if (s.end_ts_ms - cur >= tailMin) pieces.push(piece(cur, s.end_ts_ms, { _tmp: `${s.id}~${pieces.length}`, ...(planEnd ? { _start_is_plan: true } : {}) }));
    else if (pieces.length) { const l = pieces[pieces.length - 1]; Object.assign(l, piece(l.start_ts_ms, s.end_ts_ms, { _meeting: l._meeting, _tmp: l._tmp })); }
    const keeper = pieces.find(x => !x._meeting) || pieces[0];
    pieces.forEach((x, i) => { x._tmp = x._tmp || `${s.id}~${i}`; });
    distributePhotos(s, pieces, keeper);
    // lines filed under a piece before its id was settled
    const ids = new Map(pieces.map((x, i) => [`${s.id}~${i}`, x === keeper ? s.id : `${s.id}~${i}`]));
    for (const [k, v] of Object.entries(listed)) if (ids.has(k) && ids.get(k) !== k) { listed[ids.get(k)] = [...(listed[ids.get(k)] || []), ...v]; delete listed[k]; }
    pieces.forEach((x, i) => { x.id = x === keeper ? s.id : `${s.id}~${i}`; delete x._tmp; });
    out.push(...pieces);
  }
  return { stops: out, listed };
}

// The meeting as the stop held it: the part of the event inside the block's own
// window. An event that began before the user arrived (the stop opens at 7:13pm,
// the event began at 7:00pm) is headed with the arrival and the time from then,
// not its own start and length, or its line sorts before the stop's own walk in.
function meetingHeld(s) {
  const ev = s._meeting;
  const a = Math.max(Date.parse(ev.start), s.start_ts_ms), b = Math.min(Date.parse(ev.end), s.end_ts_ms);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return ev;
  return { ...ev, start: new Date(a).toISOString(), end: new Date(b).toISOString() };
}

// The meeting's block header: its start, its title, where it was held.
// A call's own block: its measured start and length (Zoom's, not the part inside this stop), where and
// how it was held, and what was talked about under it (the call's talk points, else the record's line).
function callBlockBits(day, s, call, rec) {
  const p = callParts(day, call);
  const w = (rec && rec.where) || {};
  const how = w.mode === "virtual" ? `on ${PLATFORM_NAME[w.platform] || "a call"}`
    : call.source === "zoom" ? "on Zoom" : "";
  return { key: p.key, title: p.title, rest: [p.len, how, p.meta].filter(Boolean),
    what: recordLine(rec) };
}

function meetingHeaderHtml(day, s) {
  const call = s._meeting && s._meeting._call;
  if (call) {
    const b = callBlockBits(day, s, call, s._meeting._record);
    const talk = callTalkHtml(call);
    return `<h4 class="meeting" data-call="1" style="margin:0 0 6px;font-size:16px;">${esc(fmt12(b.key) + tzTag(day, s))} · <b>${esc(b.title)}</b>`
      + `${b.rest.length ? ` <span style="color:#999;">· ${b.rest.map(esc).join(" · ")}</span>` : ""}</h4>`
      + (talk || (b.what ? `<p class="meeting-what" style="margin:0 0 6px;color:#555;font-size:13px;">${escNoDash(b.what)}</p>` : ""));
  }
  const p = attendedParts(day, meetingHeld(s));
  const rec = s._meeting && s._meeting._record;
  if (rec) {
    // From the meeting's record: its real length (or the plan's, said as such), where and how, who, what.
    const b = recordBits(day, s, rec, p);
    const rest = [b.len, b.where, b.withText].filter(Boolean).map(esc).join(" · ");
    return `<h4 class="meeting" style="margin:0 0 6px;font-size:16px;">${b.about ? "about " : ""}${esc(fmt12(p.key) + tzTag(day, s))} · <b>${esc(p.title)}</b>`
      + `${rest ? ` <span style="color:#999;">· ${rest}</span>` : ""}</h4>`
      + `${b.what ? `<p class="meeting-what" style="margin:0 0 6px;color:#555;font-size:13px;">${escNoDash(b.what)}</p>` : ""}`;
  }
  const where = placeName({ ...s, _meeting: null });
  return `<h4 class="meeting" style="margin:0 0 6px;font-size:16px;">${esc(fmt12(p.key) + tzTag(day, s))} · <b>${esc(p.title)}</b>`
    + ` <span style="color:#999;">· ${esc(p.len)}${where ? ` · at ${esc(where)}` : ""}</span></h4>`;
}

function meetingHeaderMd(day, s) {
  const call = s._meeting && s._meeting._call;
  if (call) {
    const b = callBlockBits(day, s, call, s._meeting._record);
    const title = call.who_md ? `Call with ${call.who_md}` : b.title;
    const pts = (call.talk_points || []).filter(Boolean);
    const body = pts.length ? `\n\n${pts.map(t => `- ${t}`).join("\n")}` : call.talk ? `\n\n${call.talk}` : b.what ? `\n\n_${b.what}_` : "";
    return `### ${b.key} · **${title}**${b.rest.map(x => ` · ${x}`).join("")}${body}`;
  }
  const p = attendedParts(day, meetingHeld(s), (hm) => hm);
  const rec = s._meeting && s._meeting._record;
  if (rec) {
    const b = recordBits(day, s, rec, p);
    const head = rec.start && rec.end ? p.range : p.range.split("-")[0];
    return `### ${b.about ? "about " : ""}${head} · **${p.title}**${[b.len, b.where, b.withText].filter(Boolean).map(x => ` · ${x}`).join("")}`
      + `${b.what ? `\n\n_${b.what}_` : ""}`;
  }
  const where = placeName({ ...s, _meeting: null });
  return `### ${p.range} · **${p.title}** · ${p.len}${where ? ` · at ${where}` : ""}`;
}

// -------- calls: their own line in the timeline --------
// The user's calls (a recurring call, when it happens, and the call log) are in
// the daily summary. `day.calls` is settled by prep (the installation's call
// reader: the calendar instance, screened, then Zoom's record of the other side
// in the user's room, else a model's reading of whether it took place). This
// file only places and words it. A call is not a visit: it is never a stop, an
// <h3>, a map point or part of the stop count, and no prose slot can rename or
// drop it. Its calendar event is that line, so it leaves "Events not matched".
// Matched on the instant, not the ISO string, so an offset difference can't
// list it twice.
function isCallEvent(day, ev) {
  const t = Date.parse(ev && ev.start);
  return (day.calls || []).some(c => (c.calendar && c.calendar.summary === ev.summary
    && Date.parse(c.calendar.start) === t) || callCoversEvent(c, ev));
}

// A call from the call log (Zoom's record, with no calendar instance of its own)
// is the meeting a timed, non-physical event booked when the two start within 15
// minutes of each other and the call covers at least half the event. Listed both
// as the call line and under "Events not matched", one meeting read as two
// (a 9:32-10:34 Zoom call and its 9:30-10:30 invite).
const CALL_EVENT_START_SLACK_MS = 15 * 60000;
function callCoversEvent(c, ev) {
  if (!c || c.calendar || !ev || ev.physical === true || ev.physical === "true") return false;
  const cs = Date.parse(c.start), ce = Date.parse(c.end);
  const es = Date.parse(ev.start), ee = Date.parse(ev.end);
  if (![cs, ce, es, ee].every(Number.isFinite) || ce <= cs || ee <= es) return false;
  if (Math.abs(cs - es) > CALL_EVENT_START_SLACK_MS) return false;
  return Math.min(ce, ee) - Math.max(cs, es) >= 0.5 * (ee - es);
}

// Where the user took it: the stop the user spent most of the call at. With none, the last
// stop before it when the day's path shows nothing between (no stop, no leg,
// under 3 hours): a still phone stops emitting, so the flat the user was last seen in
// is likely where the call was taken, and it is worded "likely". Without a path
// to check for movement, nowhere.
const CALL_STAYED_MAX_MS = 3 * 3600 * 1000;
function callWhere(day, call) {
  const stops = day.stops || [];
  const s0 = Date.parse(call.start), s1 = Date.parse(call.end);
  let best = null, bestOv = 0;
  for (const s of stops) {
    const ov = Math.min(s1, s.end_ts_ms) - Math.max(s0, s.start_ts_ms);
    if (ov > bestOv) { bestOv = ov; best = s; }
  }
  if (best) return { stop: best, basis: "overlap" };
  const before = stops.filter(s => s.end_ts_ms <= s0).sort((a, b) => b.end_ts_ms - a.end_ts_ms)[0];
  if (!before || !day.path || s0 - before.end_ts_ms > CALL_STAYED_MAX_MS) return null;
  const between = (t) => t >= before.end_ts_ms && t < s1;
  const moved = stops.some(s => s !== before && between(s.start_ts_ms))
    || ((day.path && day.path.spine) || []).some(n => n.type === "leg" && between(n.start_ms));
  return moved ? null : { stop: before, basis: "stayed" };
}

// The place, worded with the certainty its header carries; a walk or a stretch
// that was not a stop names nothing.
function callWhereText(day, call) {
  const w = callWhere(day, call);
  if (!w) return "";
  const s = w.stop, p = s.provenance;
  if (s.excursion || (p && (p.excursion || p.non_stop || p.title_kind === "movement"))) return "";
  if (!p) return SETTLED_SOURCES.has((s.place && s.place.source) || "") ? `${w.basis === "overlap" ? "" : "likely "}at ${placeName(s)}` : "";
  if (!p.title) return "";
  const settled = ["answered", "known", "corroborated"].includes(p.certainty) || p.title_kind === "area";
  if (settled && w.basis === "overlap") return `at ${placeName(s)}`;
  return settled || p.certainty === "guess" ? `likely at ${placeName(s)}` : "";
}

// The line's parts, every clock in the zone the user was in (resolve-day's day tz, or
// the stop's on a zone-crossing day). Calendar times are the slot, not a
// measurement, and say so; with no reading of whether it took place, it is
// worded as on the calendar, never as a fact. Zoom times are measured (the other
// side's time in the user's room), so they read "ran 38 min" and carry no
// caveat. A call from the call log (every call, not only the recurring one) says
// where its points came from ("from Zoom's AI summary"), since Zoom's AI can
// get them wrong.
function callParts(day, call, fmt = fmt12) {
  const { tz, abbr } = eventTz(day, call.start);
  const z = tz || day.tz || defaultTz();
  return {
    key: hhmmInTz(call.start, z),
    range: `${fmt(hhmmInTz(call.start, z))}-${fmt(hhmmInTz(call.end, z))}${abbr}`,
    title: call.who ? `Call with ${call.who}` : "Call",
    len: call.source === "zoom" ? `ran ${fmtDur(call.minutes)}` : fmtDur(call.minutes),
    // lang-regex-ok: strips dashes from our own line for the email-send gate; decides no meaning
    where: callWhereText(day, call).replace(/\s*[—–]\s*/g, ", "),
    meta: call.status === "scheduled" ? "on your calendar, not confirmed"
      : call.source === "calendar" ? "calendar times" : (call.ai_note || ""),
  };
}

// A call is a bullet in the work list, set like the work lines (bold time,
// then plain text), with what was discussed as short sub-bullets: a bullet
// under the stop, a very short one-liner for each topic discussed. Under a
// stop it joins that stop's work list in time order (assemble merges them) and
// drops the "at <place>" its header already says; a call outside any stop gets
// a one-item list of its own. The points are the model's (prep's call reader);
// with none, the paragraph prints under the bullet instead.
function callItemHtml(day, call, { inStop = false } = {}) {
  const p = callParts(day, call);
  const where = inStop ? "" : p.where;
  return `<li class="call"><b>${esc(p.range)}</b> ${esc(p.title)} · ${esc(p.len)}${where ? ` · ${esc(where)}` : ""}`
    + `${p.meta ? ` <span style="color:#999;">· ${esc(p.meta)}</span>` : ""}`
    + callTalkHtml(call) + `</li>`;
}

function callLineHtml(day, call) {
  return `<ul class="worked" style="margin:6px 0 12px;padding-left:20px;color:#444;font-size:14px;">${callItemHtml(day, call)}</ul>`;
}

// What was talked about (the daily summary includes a paragraph on it): written
// by a model from Zoom's transcript or summary, else the user's notes for the
// call, and attached by prep as `call.talk_points` (one-liners) and `call.talk`.
function callTalkHtml(call) {
  const pts = (call.talk_points || []).filter(Boolean);
  if (pts.length) {
    return `<ul class="call-talk" style="margin:2px 0 4px;padding-left:18px;color:#555;">`
      + pts.map(t => `<li>${esc(t)}</li>`).join("") + `</ul>`;
  }
  if (!call.talk) return "";
  return `<p class="call-talk" style="margin:2px 0 4px;color:#555;line-height:1.5;">${esc(call.talk)}</p>`;
}

function callLineMd(day, call, { inStop = false } = {}) {
  const p = callParts(day, call, (hm) => hm);
  // the call log's calls name the person's wiki page (`who_md`, a [[link]]), so the day page links to them
  const title = call.who_md ? `Call with ${call.who_md}` : p.title;
  // a bullet like the work lines (commitsMd), the points as sub-bullets
  const line = `- **${p.range}** ${[title, p.len, inStop ? "" : p.where, p.meta].filter(Boolean).join(" · ")}`;
  const pts = (call.talk_points || []).filter(Boolean);
  if (pts.length) return [line, ...pts.map(t => `  - ${t}`)].join("\n");
  return call.talk ? `${line}\n\n  ${call.talk}` : line;
}

// Each call goes right after the stop it began in (before the walk or drive to
// the next one), after that walk or drive when it began between stops, and
// before the first stop when it began before any. `stops` = the ones shown.
function placeCalls(day, stops) {
  const before = [], inStop = {}, afterLeg = {};
  // a call its record placed as a meeting block (attendedFromRecords) is that block, not also a line
  const drawn = attendedEvents(day).calls || new Set();
  const calls = (day.calls || []).filter(c => !drawn.has(c)).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  for (const c of calls) {
    const t = Date.parse(c.start);
    let anchor = null;
    for (const s of stops) if (s.start_ts_ms <= t && (!anchor || s.start_ts_ms >= anchor.start_ts_ms)) anchor = s;
    if (!anchor) { before.push(c); continue; }
    const slot = t < anchor.end_ts_ms ? inStop : afterLeg;
    (slot[anchor.id] = slot[anchor.id] || []).push(c);
  }
  return { before, inStop, afterLeg };
}

// Where it was, as far as the event says: a place, "(virtual)" for a link, and
// nothing at all when it gives no location (it used to say "(virtual)" there).
function eventWhere(ev, escape = (x) => x) {
  if (ev.location) return ev.physical ? escape(ev.location) : "(virtual)";
  return ev.physical === false ? "(virtual)" : "";
}

// -------- closed tasks: one line each, chronological --------
// A task closed on a day is a first-class fact about that day, so it is emitted by CODE into its own section rather than left
// to prose, where it could be summarized away. `due` is shown only when it
// differs from the day it was closed — that gap is the interesting part.
function taskLineParts(t, date) {
  const bits = [];
  if (t.list && t.list !== "My Tasks") bits.push(t.list);
  if (t.due && t.due !== date) bits.push(`due ${t.due}`);
  return { time: t.completed_at || "", title: String(t.title || "").trim(), meta: bits.join(" · ") };
}

// travel_legs join each stop to the next one in the whole day, but the email
// prints only the main stops. Two printed stops with a short dwell between them
// (a halt in traffic) had no leg between them, so the gap printed nothing: a
// 2h 41m drive between an afternoon at the flat and an evening stop had no line
// at all (2026-10-29). The leg over the hidden stops runs from the end of one
// printed stop to the start of the next, and its distance is the sum of the legs
// it spans; travelHtml then reads the trace over the same window as for any gap.
// JORI_TRAVEL_OVER_HIDDEN=0 prints nothing there again.
function legOverHidden(allStops, legs, fromId, toId) {
  if (process.env.JORI_TRAVEL_OVER_HIDDEN === "0") return undefined;
  const i = allStops.findIndex(s => s.id === fromId);
  const j = allStops.findIndex(s => s.id === toId);
  if (i < 0 || j <= i + 1) return undefined;
  const chain = [];
  for (let k = i; k < j; k++) {
    const l = legs.find(x => x.from === allStops[k].id && x.to === allStops[k + 1].id);
    if (!l) return undefined;
    chain.push(l);
  }
  const a = allStops[i], b = allStops[j];
  const mins = Number.isFinite(a.end_ts_ms) && Number.isFinite(b.start_ts_ms)
    ? Math.round((b.start_ts_ms - a.end_ts_ms) / 60_000)
    : chain.reduce((t, l) => t + (l.duration_min || 0), 0);
  const km = chain.every(l => l.distance_km != null) ? chain.reduce((t, l) => t + l.distance_km, 0) : null;
  return { from: fromId, to: toId, duration_min: mins, distance_km: km, mode: null, over_hidden: j - i - 1 };
}

function buildSkeleton(resolved, photoHtmlById = {}) {
  const { h1 } = dayTitle(resolved.date);
  const allStops = resolved.stops || [];
  // Short dwells are not dropped from the day -- they are on the map, and their
  // time is inside the movement line that spans them.
  const stops = allStops.filter(isMainStop);
  const legs = resolved.travel_legs || [];
  const legBetween = (fromId, toId) => legs.find(l => l.from === fromId && l.to === toId)
    || legOverHidden(allStops, legs, fromId, toId);

  const out = [];
  out.push(`<div style="max-width:600px;margin:0 auto;font-family:-apple-system,Helvetica,Arial,sans-serif;color:#222;line-height:1.5;">`);
  out.push(`<h1 style="font-size:22px;margin:0 0 4px;">${esc(h1)}</h1>`);

  // The map is the first thing in the summary. It is a
  // static PNG because email cannot run Leaflet; `day-path --png --upload`
  // renders the same HTML the interactive view uses and stores it in Supabase.
  if (resolved.map_url) {
    const st = (resolved.path && resolved.path.stats) || {};
    // path.stats.walked_km is actually the day's total street-MATCHED distance
    // (every mode included, mislabeled) -- on a flight day it reads "1161
    // miles walked" (2026-08-13). Rebuild it the same way the per-leg travel
    // lines do: sum routedMetersBetween() over consecutive stop gaps, but only
    // where routes[] doesn't say the gap was actually flown/driven/cycled --
    // keeps the caption consistent with the "Walked N miles" lines below it.
    let walkedKm = null;
    const walkInfo = {};
    const spineLegs = ((resolved.path && resolved.path.spine) || []).filter(n => n.type === "leg");
    if ((spineLegs.length || (resolved.routes && resolved.routes.length)) && stops.length >= 2
        && process.env.JORI_WALKED_FROM_LINES !== "0") {
      // what the lines and walk blocks below print, summed (printedWalkMeters);
      // a day of one stop has no lines to agree with and keeps the legs' sum
      walkedKm = printedWalkMeters(resolved, stops, walkInfo) / 1000;
    } else if (spineLegs.length) {
      // one sum, from the same nodes the header and the travel lines read
      walkedKm = spineLegs.filter(l => l.mode === "walking")
        // walked_m (2026-10-13): only the metres covered at walking pace — a
        // leg moded "walking" by its median can still hold a drive.
        .reduce((t, l) => t + (l.walked_m != null ? l.walked_m : (l.routed_m || l.straight_m || 0)), 0) / 1000;
      // a one-stop day: the walk lines under its stop count too (oneStopWalkMeters)
      if (stops.length < 2) walkedKm = oneStopWalkMeters(resolved, stops, walkedKm * 1000, walkInfo) / 1000;
    } else if (resolved.routes && resolved.routes.length) {
      walkedKm = 0;
      for (let i = 0; i < stops.length - 1; i++) {
        const a = stops[i], b = stops[i + 1];
        if (dominantNonWalkMode(resolved, a.end_ts_ms, b.start_ts_ms)) continue;
        walkedKm += routedMetersBetween(resolved, a.end_ts_ms, b.start_ts_ms) / 1000;
      }
    } else {
      walkedKm = st.walked_km;
    }
    // ...and a figure that rounds to nothing is not a measurement. The user once
    // walked from the flat to two cafés and back, about 500 m inside one spine
    // dwell, so no leg was moded walking and the caption
    // said "0.0 miles walked". Walking the spine never saw is not no walking.
    if (walkedKm != null && walkedKm / 1.609344 < 0.05) walkedKm = null;
    // The timeline below draws each meeting the user was at as a block of its own inside a stop;
    // the count names them, so "3 stops" beside six headers reads as 3 stops plus 3 meetings.
    const meetingBlocks = splitOnMeetings(resolved, stops).stops.filter(x => x._meeting).length;
    const cap = [
      walkedKm != null
        ? `${geometryEstimated(resolved) || walkInfo.floor || walkInfo.unmeasured_walk ? "at least " : walkInfo.estimated_m ? "about " : ""}${(walkedKm / 1.609344).toFixed(1)} miles walked`
        : null,
      resolved.steps && resolved.steps.total != null ? stepsWords(resolved.steps.total) : null,
      stops.length ? `${stops.length} stop${stops.length === 1 ? "" : "s"}` : null,
      meetingBlocks ? `${meetingBlocks} meeting${meetingBlocks === 1 ? "" : "s"}` : null,
      st.dwell_h_reconciled != null ? `${st.dwell_h_reconciled}h at stops` : null,
    ].filter(Boolean).join(" · ");
    // The map is re-rendered to the SAME storage path on every rebuild, and
    // Gmail's image proxy caches by URL — a regenerated summary showed the
    // morning's map (2026-09-07). A version query makes each build's map a
    // new URL to the proxy while the object stays one file.
    const mapVersion = Date.parse(resolved.generated_at || "") || Date.now();
    const mapSrc = `${resolved.map_url}${resolved.map_url.includes("?") ? "&" : "?"}v=${mapVersion}`;
    out.push(`<img src="${esc(mapSrc)}" width="600" alt="Map of the day" style="width:100%;max-width:600px;height:auto;border-radius:8px;margin:10px 0 4px;display:block;">`);
    if (cap) out.push(`<p style="color:#999;font-size:12px;margin:0 0 16px;">${esc(cap)}</p>`);
  } else if (resolved.steps && resolved.steps.total != null) {
    out.push(`<p style="color:#999;font-size:12px;margin:0 0 16px;">${esc(stepsWords(resolved.steps.total))}</p>`);
  }

  if (resolved.night) {
    // Code's sentence and the facts that judge the narrator's, carried to
    // assemble() like a {{QUESTION:}} default.
    const slot = b64(JSON.stringify({ text: nightSentence(resolved.night), night: resolved.night }));
    out.push(`<p style="margin:0 0 16px;">{{NIGHT:${slot}}} {{SLEEP}} {{WAKE}}</p>`);
  } else {
    const night = nightLine(resolved, stops, (hm) => fmt12(hm));
    if (night) out.push(`<p style="color:#555;margin:0 0 16px;">${esc(night)}. {{SLEEP}} {{WAKE}}</p>`);
  }
  // What the user worked on before the first stop (and what Jori did while the user
  // slept): a diary runs in time order, so it sits here, ahead of the first
  // stop's header, and not under it. Filled at assemble from the commits slot.
  out.push(`{{COMMITS_PRE}}`);

  // Calls, each its own line at its time — never a stop (see placeCalls).
  // A meeting the user was at is its own block (splitOnMeetings): from here the
  // timeline walks the blocks, not the stops.
  const split = splitOnMeetings(resolved, stops);
  const attended = { byStop: split.listed };
  const blocks = split.stops;
  const calls = placeCalls(resolved, blocks);
  const jplace = placeJourneys(resolved, blocks);
  const jcal = journeyCalendar(resolved);
  for (const c of calls.before) out.push(callLineHtml(resolved, c));
  for (const j of jplace.before) out.push(journeyBlockHtml(resolved, j, jcal));
  blocks.forEach((s, i) => {
    const own = !s._piece_of || s.id === s._piece_of;   // the block that carries the stop's id and prose
    out.push(`<div class="${s._meeting ? "visit meeting" : "visit"}" style="margin:0 0 4px;">`);
    out.push(s._meeting ? meetingHeaderHtml(resolved, s) : stopHeaderHtml(s, resolved));
    if (own) {
      out.push(`<p style="margin:0 0 6px;">{{PROSE:${s.id}}}</p>`);
      out.push(`{{ASIDE:${s.id}}}`);
    } else if (!s._meeting) {
      // the stay after a meeting: its own prose, no aside (continuationBlocks)
      out.push(`<p style="margin:0 0 6px;">{{PROSE:${s.id}}}</p>`);
    }
    const walksInList = process.env.JORI_WALK_IN_LIST !== "0";
    const walksHtml = walksInList ? "" : stopWalksHtml(resolved, s, blocks);
    if (walksHtml) out.push(walksHtml);
    const held = own ? heldCalendarEvent(resolved, s) : null;
    if (held) out.push(heldCalendarHtml(resolved, held));
    out.push(`{{WORKED:${s.id}}}`);
    const inStop = (calls.inStop[s.id] || []).map(c => ({ key: callParts(resolved, c).key, html: callItemHtml(resolved, c, { inStop: true }) }));
    for (const ev of attended.byStop[s.id] || []) inStop.push({ key: attendedParts(resolved, ev).key, html: attendedItemHtml(resolved, ev) });
    if (walksInList) {
      for (const w of stopWalks(resolved, s, blocks)) {
        inStop.push({ key: msToHHMM(w.start_ms, s.tz || resolved.tz), html: walkItemHtml(resolved, s, w) });
      }
    }
    if (inStop.length) out.push(`{{CALLITEMS:${s.id}:${Buffer.from(JSON.stringify(inStop), "utf8").toString("base64")}}}`);
    const ph = photoHtmlById[s.id];
    if (ph && ph.trim()) out.push(`<div class="photos">${ph}</div>`);
    out.push(`</div>`);
    const next = blocks[i + 1];
    // two blocks of one stop: no journey between them
    const sameStop = next && s._piece_of && s._piece_of === next._piece_of;
    const journeysHere = jplace.after.get(i) || [];
    if (journeysHere.length) {
      // the journey is this gap's line: it replaces the generic "N min to next." and never doubles it
      for (const j of journeysHere) out.push(journeyBlockHtml(resolved, j, jcal));
      if (next && !sameStop) { const gw = gapWalksHtml(resolved, s, next, blocks); if (gw) out.push(gw); }
    } else if (next && !sameStop) {
      const mv = movementHtml(resolved, s, next);
      out.push(mv || travelHtml(legBetween(s._piece_of || s.id, next._piece_of || next.id), s, next, resolved));
    }
    // Work that landed after this stop ended: after its travel line (placeCommits).
    out.push(`{{WORKED_AFTER:${s.id}}}`);
    for (const c of calls.afterLeg[s.id] || []) out.push(callLineHtml(resolved, c));
  });

  // The day's commits — what the user worked on — go under the stop the user was at
  // ({{WORKED:id}} above). Which commits and where is code's (placed again here
  // against the stops this email shows); the plain-language words are the
  // narrator's prose.commits, so the lists are filled at assemble time.
  if ((resolved.commits || []).length || resolved.commits_error) {
    const commits = placeCommits(resolved.commits, split.stops);
    const slot = Buffer.from(JSON.stringify({ commits, multi: isMultiTz(resolved),
      error: resolved.commits_error || null }), "utf8").toString("base64");
    out.push(`{{COMMITS:${slot}}}`);
  }

  const closedTasks = resolved.tasks_completed || [];
  if (closedTasks.length || resolved.tasks_completed_error) {
    out.push(`<h2 style="font-size:17px;margin:22px 0 6px;">Tasks closed today</h2>`);
    if (resolved.tasks_completed_error) {
      out.push(`<p style="color:#a00;font-size:13px;margin:0 0 6px;">Couldn't read Google Tasks for this day (${esc(String(resolved.tasks_completed_error).slice(0, 120))}) — this list may be incomplete.</p>`);
    }
    if (closedTasks.length) {
      out.push(`<ul style="margin:0;padding-left:20px;">`);
      for (const t of closedTasks) {
        const { time, title, meta } = taskLineParts(t, resolved.date);
        // 12-hour like every other time in the email (2026-10-08 review note).
        out.push(`<li><b>${esc((time ? fmt12(time) : "") + tzTag(resolved, t))}</b> ${esc(title)}`
          + (meta ? ` <span style="color:#999;">· ${esc(meta)}</span>` : "") + `</li>`);
      }
      out.push(`</ul>`);
    }
  }

  out.push(...decisionsHtml(resolved));
  out.push(...heldDigestsHtml(resolved));

  // resolve-day's calendar fetch window is wider than the target day (it
  // covers the sleep tail past midnight), so unmatched_calendar_events can
  // include events dated the NEXT day — scope this section to the target
  // date only, or a "tomorrow" event reads as if scheduled for today.
  const unmatched = eventsNotMatched(resolved);
  if (unmatched.length) {
    out.push(`<h2 style="font-size:17px;margin:22px 0 6px;">Events not matched to a location</h2><ul style="margin:0;padding-left:20px;">`);
    for (const ev of unmatched) {
      const { tz: evTz, abbr } = eventTz(resolved, ev.start);
      const { t0, t1 } = eventClock(ev, evTz);
      const loc = eventWhere(ev, esc);
      const clock = ev._untimed ? "" : `<b>${fmt12(t0)}${t1 ? `–${fmt12(t1)}` : ""}${esc(abbr)}</b> `;
      out.push(`<li>${clock}${escNoDash(ev.summary)}${loc ? ` · ${loc}` : ""}${ev._note ? ` · <span style="color:#888;">${escNoDash(ev._note)}</span>` : ""}</li>`);
    }
    out.push(`</ul>`);
  }

  out.push(`{{OTHER_ANCHORS}}`);

  const unknown = resolved.unknown_stops || [];
  const corr = resolved.corrections || [];
  if (unknown.length || corr.length) {
    out.push(`<h2 style="font-size:17px;margin:22px 0 6px;">Corrections &amp; follow-ups</h2><ul style="margin:0;padding-left:20px;">`);
    for (const u of unknown) {
      // A named shortlist the user can answer with one word beats "Tell me?" — the
      // 2026-09-02 Mama's TOO! line offered nothing to pick from. With a
      // shortlist, the "near ..." clause is dropped unless we have a real place
      // to name: coordinates tell the user nothing the list doesn't.
      const defaultLi = unknownStopQuestion(u, tzTag(resolved, u), esc, (n) => `<b>${esc(n)}</b>`, " Tell me?");
      out.push(`<li>{{QUESTION:${u.id}:${b64(defaultLi)}}}</li>`);
    }
    for (const c of corr) {
      const snip = esc(String(c.text || c.body || "").slice(0, 80));
      out.push(`<li>Your message said "${snip}". Is that a correction? I'll update memory if you confirm.</li>`);
    }
    out.push(`</ul>`);
  }

  out.push(`</div>`);
  return out.join("\n");
}

// -------- markdown: the same day, rendered for the wiki --------
//
// The resulting JSON is stored in the database and the wiki renders from it.
//
// The wiki page used to be produced by converting the EMAIL HTML back to
// markdown (`lib/episode-html-to-md.js`), which made a presentation format
// the source of truth and every wiki page a lossy derivative of it. Worse, it
// froze history: a renderer improvement applied only to days rendered after it
// shipped. Rendering markdown from the same settled JSON the HTML comes from
// means one set of decisions, two outputs, and a re-render that can be replayed
// over stored days.
//
// Deliberately NOT a markdown-ification of the HTML — it reads the same fields
// and re-decides nothing, exactly like buildSkeleton.

function mdTitle(stop, day = null) {
  const p = stop.provenance;
  const name = placeName(stop);
  if (!p) return `**${name}**`;
  if (p.excursion) {
    const d = excursionDistance(stop, day);
    const mi = d ? d.m / M_PER_MILE : null;
    // a distance taken from the steps is said "about", as the email says it
    const approx = d && d.estimated ? (geometryEstimated(day) || d.floor ? "at least " : "about ") : "";
    return `**${name}**${mi == null ? "" : ` · ${approx}${mi.toFixed(1)} mi`}`;   // day-level estimate note lives in the caption
  }
  if (p.non_stop || p.title_kind === "movement") {
    const doing = p.movement_verb || (p.merged_walk ? "moving" : "not a stop");
    if (p.certainty === "none" || !p.title) return doing === "not a stop" ? doing : `${doing}, not a stop`;
    return `${name} · ${doing}`;
  }
  if (p.moved_place_unknown && !p.title) return "place unknown · steps show movement";
  if (p.certainty === "none" || !p.title) return "unlabeled";
  if (p.probable) return `probably ${name}`;
  switch (p.certainty) {
    case "answered":
    case "known":
    case "corroborated":
      return `**${name}**`;
    case "weak_guess": {
      const alts = (p.alternatives || []).filter(Boolean).slice(0, 2);
      return `~${name}?` + (alts.length ? ` · unconfirmed (also: ${alts.join(", ")})` : " · unconfirmed");
    }
    case "guess":
    default:
      return p.title_kind === "area" ? `**${name}**` : `${name} · likely`;
  }
}

/**
 * Render the settled day + the agent's prose as wiki markdown.
 *   day    the settled day JSON (stops carry `provenance` and, for photos to
 *          appear, `photo_urls` — stamped at publish time by `daily-summary-build
 *          publish`, since the JSON itself only holds photo uuids).
 *   prose  the agent's slots: { prose: {stop_id: text}, asides, other_anchors, … }
 */
function buildMarkdown(day, prose = {}) {
  const { h1 } = dayTitle(day.date);
  const p = prose.prose || {};
  const a = prose.asides || {};
  const stops = day.stops || [];
  const legs = day.travel_legs || [];
  const out = [`# ${h1}`, ""];
  if (day.steps && day.steps.total != null) out.push(`*${stepsWords(day.steps.total)}*`, "");

  const caveats = [prose.sleep_caveat, prose.wake_caveat].filter(Boolean).join(" ");
  if (day.night) {
    out.push(`${nightText(prose.night, day.night, nightSentence(day.night))}${caveats ? " " + caveats : ""}`, "");
  } else {
    const night = nightLine(day, stops, (hm) => hm);
    if (night) out.push(`${night}.${caveats ? " " + caveats : ""}`, "");
  }

  const split = splitOnMeetings(day, stops);
  const blocks = split.stops;
  const calls = placeCalls(day, blocks);
  const jplace = placeJourneys(day, blocks);
  const jcal = journeyCalendar(day);
  const attendedMd = split.listed;
  const worked = commitsMd(day, prose.commits, blocks);
  out.push(...worked.pre);
  for (const c of calls.before) out.push(callLineMd(day, c), "");
  for (const j of jplace.before) out.push(...journeyBlockMd(day, j, jcal));
  blocks.forEach((s, i) => {
    const own = !s._piece_of || s.id === s._piece_of;
    const dur = s.duration_min != null ? ` · ${fmtDur(s.duration_min)}` : "";
    const comps = (s.companions || []).map(x => (typeof x === "string" ? x : x && x.name)).filter(Boolean);
    out.push(s._meeting ? meetingHeaderMd(day, s)
      : `### ${s._start_is_plan ? "about " : ""}${s.start}-${s.end}${tzTag(day, s)} · ${mdTitle(s, day)}${dur}${comps.length ? ` · with ${comps.join(" + ")}` : ""}`, "");
    if ((own || !s._meeting) && p[s.id]) out.push(p[s.id], "");
    if (own && a[s.id]) out.push(`*${a[s.id]}*`, "");
    for (const w of stopWalks(day, s, blocks)) out.push(`*${walkLineText(day, s, w)}*`, "");
    const heldEv = own ? heldCalendarEvent(day, s) : null;
    if (heldEv) out.push(heldCalendarMd(day, heldEv), "");
    const callMd = [
      ...(calls.inStop[s.id] || []).map(c => ({ t: Date.parse(c.start), md: callLineMd(day, c, { inStop: true }) })),
      ...(attendedMd[s.id] || []).map(ev => ({ t: Date.parse(ev.start), md: attendedLineMd(day, ev) })),
    ].sort((x, y) => x.t - y.t).map(x => x.md);
    const workedMd = worked.byStop[s.id] || [];
    if (workedMd.length || callMd.length) out.push(...workedMd, ...callMd, "");
    for (const url of (s.photo_urls || [])) out.push(`![](${url})`);
    if ((s.photo_urls || []).length) out.push("");
    const next = blocks[i + 1];
    const leg = next && legs.find(l => l.from === (s._piece_of || s.id) && l.to === (next._piece_of || next.id));
    const journeysHere = jplace.after.get(i) || [];
    for (const j of journeysHere) out.push(...journeyBlockMd(day, j, jcal));
    if (journeysHere.length && next) for (const w of gapWalks(day, s, next, blocks)) out.push(`*${walkLineText(day, s, w)}*`, "");
    // Same zero-length-leg artefact travelHtml suppresses — see there.
    if (!journeysHere.length && leg && (leg.duration_min || 0) >= 1 && !leg.position_jump) {
      const dist = leg.distance_km != null
        ? ` (${leg.distance_km < 1 ? Math.round(leg.distance_km * 1000) + " m" : leg.distance_km.toFixed(1) + " km"})` : "";
      const d = leg.duration_min != null ? fmtDur(leg.duration_min) : "";
      if (d || dist) out.push(`${s.end}${tzTag(day, s)} · ${d}${dist} to next.`, "");
    }
    for (const c of calls.afterLeg[s.id] || []) out.push(callLineMd(day, c), "");
  });

  out.push(...worked.rest);

  const closedTasks = day.tasks_completed || [];
  if (closedTasks.length || day.tasks_completed_error) {
    out.push("## Tasks closed today", "");
    if (day.tasks_completed_error) {
      out.push(`_Couldn't read Google Tasks for this day (${String(day.tasks_completed_error).slice(0, 120)}) — this list may be incomplete._`, "");
    }
    for (const t of closedTasks) {
      const { time, title, meta } = taskLineParts(t, day.date);
      out.push(`- **${time}${tzTag(day, t)}** ${title}${meta ? ` · ${meta}` : ""}`);
    }
    out.push("");
  }

  out.push(...decisionsMd(day));

  const unmatched = eventsNotMatched(day);
  if (unmatched.length) {
    out.push("## Events not matched to a location", "");
    for (const ev of unmatched) {
      // Raw ISO digits on a single-zone day (unchanged); a zone-crossing day
      // converts like the email does — see eventTz.
      const { tz: evTz, abbr } = isMultiTz(day) ? eventTz(day, ev.start) : { tz: null, abbr: "" };
      const { t0, t1 } = eventClock(ev, evTz);
      const loc = eventWhere(ev);
      const clock = ev._untimed ? "" : `**${t0}${t1 ? `-${t1}` : ""}${abbr}** `;
      out.push(`- ${clock}${String(ev.summary || "").replace(/\s*[—–]\s*/g, ", ")}${loc ? ` · ${loc}` : ""}${ev._note ? ` · ${String(ev._note).replace(/\s*[—–]\s*/g, ", ")}` : ""}`);
    }
    out.push("");
  }

  if (prose.other_anchors) {
    out.push("## Day's other anchors", "", String(prose.other_anchors).replace(/<[^>]+>/g, "").trim(), "");
  }

  const unknown = day.unknown_stops || [];
  const corr = day.corrections || [];
  const q = prose.questions || {};
  if (unknown.length || corr.length) {
    out.push("## Corrections & follow-ups", "");
    for (const u of unknown) {
      // The agent's context-aware hypothesis overrides the coordinate-dump
      // default when supplied — see buildSkeleton's {{QUESTION:}} slot and
      // jobs/daily-summary.md Step 4.2.
      if (q[u.id]) { out.push(`- ${q[u.id]}`); continue; }
      out.push(`- ${unknownStopQuestion(u, tzTag(day, u), (x) => x, (n) => n)}`);
    }
    for (const c of corr) {
      out.push(`- Your message said "${String(c.text || c.body || "").slice(0, 80)}". Is that a correction?`);
    }
    out.push("");
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

// -------- the day's commits (daily-summary-commits.js) --------
// Listed under the stop where the user worked; only a day with no stop to hang them
// on (or a git read that failed) gets a section of its own.
const COMMITS_H2 = "What you worked on";

// `calls` = the stop's call items ({key: "HH:MM", html: "<li ...>"}), merged
// into the list in time order.
function workedListHtml(lines, multi, calls = []) {
  if (!lines.length && !calls.length) return "";
  const items = lines.map(l => ({ key: l.time || "",
    html: `<li><b>${esc(fmt12(l.time) + (multi && l.tz_abbr ? ` ${l.tz_abbr}` : ""))}</b> ${esc(l.text)}</li>` }))
    .concat(calls).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return `<ul class="worked" style="margin:0 0 6px;padding-left:20px;color:#444;font-size:14px;">`
    + items.map(i => i.html).join("") + `</ul>`;
}

// -> { byStop: {stop_id: html}, pre: html for the sections ahead of the first
//      stop, rest: html for lines with no stop at all + the error note }
function commitsHtml(d, written, stopIds, afterIds = new Set()) {
  const { lines, parts } = commitLines(d.commits, written);
  const byStop = {}, afterStop = {}, preLines = {}, loose = [];
  for (const l of lines) {
    if (l.stop_id && l.after_stop && afterIds.has(l.stop_id)) (afterStop[l.stop_id] = afterStop[l.stop_id] || []).push(l);
    else if (l.stop_id && stopIds.has(l.stop_id)) (byStop[l.stop_id] = byStop[l.stop_id] || []).push(l);
    else if (l.pre) (preLines[l.pre] = preLines[l.pre] || []).push(l);
    else loose.push(l);
  }
  const html = {}, after = {};
  for (const [id, ls] of Object.entries(byStop)) html[id] = workedListHtml(ls, d.multi);
  for (const [id, ls] of Object.entries(afterStop)) after[id] = workedListHtml(ls, d.multi);
  const pre = PRE_GROUPS.filter(g => (preLines[g.key] || []).length)
    .map(g => `<h2 style="font-size:17px;margin:22px 0 6px;">${esc(g.label)}</h2>${workedListHtml(preLines[g.key], d.multi)}`).join("");
  const rest = [];
  if (loose.length || d.error) {
    rest.push(`<h2 style="font-size:17px;margin:22px 0 6px;">${COMMITS_H2}</h2>`);
    if (d.error) rest.push(`<p style="color:#a00;font-size:13px;margin:0 0 6px;">Couldn't read the day's commits (${esc(String(d.error).slice(0, 120))}) — this list may be incomplete.</p>`);
    const looseSet = new Set(loose);
    for (const p of parts) {
      const ls = p.lines.filter(l => looseSet.has(l));
      if (ls.length) rest.push(`<p style="margin:8px 0 2px;color:#666;font-size:13px;">${esc(p.label)}</p>${workedListHtml(ls, d.multi)}`);
    }
  }
  return { byStop: html, lines: byStop, after, multi: d.multi, pre, rest: rest.length ? `<div class="commits">${rest.join("")}</div>` : "" };
}

function commitsMd(day, written, stops = day.stops || []) {
  const commits = placeCommits(day.commits, stops);
  const { lines } = commitLines(commits, written);
  const tag = (l) => `- **${l.time}${isMultiTz(day) && l.tz_abbr ? ` ${l.tz_abbr}` : ""}** ${l.text}`;
  const byStop = {}, preLines = {}, loose = [];
  for (const l of lines) {
    if (l.stop_id) (byStop[l.stop_id] = byStop[l.stop_id] || []).push(tag(l));
    else if (l.pre) (preLines[l.pre] = preLines[l.pre] || []).push(tag(l));
    else loose.push(tag(l));
  }
  const pre = [];
  for (const g of PRE_GROUPS) if ((preLines[g.key] || []).length) pre.push(`## ${g.label}`, "", ...preLines[g.key], "");
  const rest = [];
  if (loose.length || day.commits_error) {
    rest.push(`## ${COMMITS_H2}`, "");
    if (day.commits_error) rest.push(`_Couldn't read the day's commits (${String(day.commits_error).slice(0, 120)}) — this list may be incomplete._`, "");
    if (loose.length) rest.push(...loose, "");
  }
  return { byStop, pre, rest };
}

// -------- assemble: substitute the agent's prose into the skeleton --------
function assemble(skeleton, prose = {}) {
  let html = skeleton;
  const p = prose.prose || {};
  const a = prose.asides || {};
  const q = prose.questions || {};
  // per-stop prose
  html = html.replace(/\{\{PROSE:([^}]+)\}\}/g, (_, id) => esc(p[id] || "").replace(/&lt;br&gt;/g, "<br>") || "");
  // per-stop aside (optional italic line)
  html = html.replace(/\{\{ASIDE:([^}]+)\}\}/g, (_, id) => {
    const t = a[id];
    return t ? `<p class="aside" style="margin:0 0 6px;"><em style="color:#666;">${esc(t)}</em></p>` : "";
  });
  // per-unknown-stop follow-up question: the agent's context-aware hypothesis
  // ("did you visit Dominick again at Bellevue hospital before the show?")
  // overrides the deterministic coordinate-dump default when supplied — see
  // jobs/daily-summary.md Step 4.2. The default is carried base64-encoded
  // rather than recomputed here so this file doesn't duplicate the
  // near/candidates logic in buildSkeleton.
  html = html.replace(/\{\{QUESTION:([^:}]+):([^}]+)\}\}/g, (_, id, b64default) => {
    const override = q[id];
    if (override) return esc(override);
    try { return Buffer.from(b64default, "base64").toString("utf8"); }
    catch { return ""; }
  });
  html = html.replace(/\{\{NIGHT:([^}]+)\}\}/g, (_, slot) => {
    let d;
    try { d = JSON.parse(Buffer.from(slot, "base64").toString("utf8")); } catch { return ""; }
    return esc(nightText(prose.night, d.night, d.text));
  });
  // The day's commits: read the data slot first, then fill each stop's list.
  let worked = { byStop: {}, pre: "", rest: "" };
  const cm = /\{\{COMMITS:([^}]+)\}\}/.exec(html);
  if (cm) {
    try {
      const d = JSON.parse(Buffer.from(cm[1], "base64").toString("utf8"));
      const ids = new Set([...html.matchAll(/\{\{WORKED:([^}]+)\}\}/g)].map(m => m[1]));
      const afterIds = new Set([...html.matchAll(/\{\{WORKED_AFTER:([^}]+)\}\}/g)].map(m => m[1]));
      worked = commitsHtml(d, prose.commits, ids, afterIds);
    } catch {}
  }
  // A stop's calls join its work list (callItemHtml); the slot is our own.
  const callItems = {};
  html = html.replace(/\{\{CALLITEMS:([^:}]+):([^}]+)\}\}/g, (_, id, slot) => {
    try { callItems[id] = JSON.parse(Buffer.from(slot, "base64").toString("utf8")); } catch {}
    return "";
  });
  html = html.replace(/\{\{WORKED:([^}]+)\}\}/g, (_, id) => (callItems[id]
    ? workedListHtml((worked.lines || {})[id] || [], worked.multi, callItems[id])
    : worked.byStop[id] || ""));
  html = html.replace(/\{\{WORKED_AFTER:([^}]+)\}\}/g, (_, id) => (worked.after || {})[id] || "");
  html = html.replace(/\{\{COMMITS:([^}]+)\}\}/g, () => worked.rest);
  html = html.replace(/\{\{COMMITS_PRE\}\}/g, () => worked.pre);
  html = html.replace(/\{\{WAKE\}\}/g, esc(prose.wake_caveat || ""));
  html = html.replace(/\{\{SLEEP\}\}/g, esc(prose.sleep_caveat || ""));
  html = html.replace(/\{\{OTHER_ANCHORS\}\}/g,
    prose.other_anchors ? `<h2 style="font-size:17px;margin:22px 0 6px;">Day's other anchors</h2>${prose.other_anchors}` : "");
  return html;
}

/**
 * Which of a stop's photos `photos embed-uuids` could not show, from its exit
 * status and stderr: one `[embed-uuids] thumb failed <uuid>: <reason>` line per
 * photo it dropped, or every photo when the step itself failed. Until
 * 2026-10-17 those lines went to the build's stderr and nowhere else, so two of
 * Friday Oct 16's photos (Milk Bakery, August) were in the day and silently
 * absent from both emails. Pure.
 */
function photosNotShown(stop, run) {
  const photos = ((stop && stop.photos) || []).filter((p) => p && p.uuid);
  if (!photos.length) return [];
  const row = (p, reason) => ({ uuid: p.uuid, taken_at: p.ts || p.taken_at || null, reason });
  if (!run || run.status !== 0) return photos.map((p) => row(p, "the photo embed step failed"));
  const byUuid = new Map(photos.map((p) => [p.uuid, p]));
  const out = [];
  for (const line of String(run.stderr || "").split("\n")) {
    const m = line.match(/^\[embed-uuids\] thumb failed (\S+): (.*)$/); // lang-regex-ok: bin/photos' own stderr line
    if (m && byUuid.has(m[1])) out.push(row(byUuid.get(m[1]), m[2].trim().slice(0, 160)));
  }
  return out;
}

// The day's decisions (lib/_ext/day-decisions.mjs, via prep): a deterministic
// list like "Tasks closed today". Nothing to show and no error → no section; a
// failed read says so, because "decided nothing" and "couldn't look" differ.
function decisionLines(day) {
  return (day.decisions || []).filter((d) => d && typeof d.line === "string" && d.line.trim());
}
function decisionsHtml(day) {
  const list = decisionLines(day);
  if (!list.length && !day.decisions_error) return [];
  const out = [`<h2 style="font-size:17px;margin:22px 0 6px;">Decisions</h2>`];
  if (day.decisions_error) {
    out.push(`<p style="color:#a00;font-size:13px;margin:0 0 6px;">Decisions not captured for this day (${esc(String(day.decisions_error).slice(0, 120))}) — this list may be incomplete.</p>`);
  }
  if (list.length) {
    out.push(`<ul style="margin:0;padding-left:20px;">`);
    for (const d of list) {
      out.push(`<li>${d.area ? `<b>${esc(d.area)}</b> · ` : ""}${esc(d.line.trim())}`
        + (d.source ? ` <span style="color:#999;">· ${esc(d.source)}</span>` : "") + `</li>`);
    }
    out.push(`</ul>`);
  }
  return out;
}
// Messages the speak gate held for this summary (bin/daily-summary-build
// attachHeldDigests): printed verbatim, in the order held, with who wrote them.
// HTML only (the email); the wiki day page does not carry them. The list is
// class "held-digest" so the review's money check leaves its amounts alone:
// they are the messages' own words, not prose.
function heldTime(iso, tz) {
  try {
    return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz || undefined });
  } catch { return ""; }
}
function heldDigestsHtml(day) {
  const list = (day.held_digests || []).filter((h) => h && String(h.text || "").trim());
  if (!list.length && !day.held_digests_error) return [];
  const out = [`<h2 style="font-size:17px;margin:22px 0 6px;">Held for this summary</h2>`,
    `<p style="color:#999;font-size:13px;margin:0 0 6px;">Messages the review before delivery judged not worth interrupting you for.</p>`];
  if (day.held_digests_error) {
    out.push(`<p style="color:#a00;font-size:13px;margin:0 0 6px;">Couldn't read the held messages (${esc(String(day.held_digests_error).slice(0, 120))}) — this list may be incomplete.</p>`);
  }
  if (list.length) {
    out.push(`<ul class="held-digest" style="margin:0;padding-left:20px;">`);
    for (const h of list) {
      const when = heldTime(h.judged_at, day.tz);
      out.push(`<li style="margin-bottom:6px;">${when ? `<b>${esc(when)}</b> ` : ""}${h.from ? `<span style="color:#666;">${esc(h.from)}</span> · ` : ""}${esc(String(h.text).trim()).replace(/\n/g, "<br>")}</li>`); // lang-regex-ok: newline to <br> in our own markup
    }
    out.push(`</ul>`);
  }
  return out;
}

function decisionsMd(day) {
  const list = decisionLines(day);
  if (!list.length && !day.decisions_error) return [];
  const out = ["## Decisions", ""];
  if (day.decisions_error) out.push(`_Decisions not captured for this day (${String(day.decisions_error).slice(0, 120)}) — this list may be incomplete._`, "");
  for (const d of list) out.push(`- ${d.area ? `**${d.area}** · ` : ""}${d.line.trim()}${d.source ? ` · ${d.source}` : ""}`);
  out.push("");
  return out;
}

module.exports = { buildManifest, buildSkeleton, buildMarkdown, assemble, dayTitle, photosNotShown, attachNearMissEvents, skeletonBlocks, _internal: { journeysOf, isMajorJourney, journeyText, journeyParts, journeyCalendar, journeyBlockHtml, journeyBlockMd, placeJourneys, legFlew, attendedEvents, attendedParts, splitOnMeetings, continuationBlocks, meetingRecords, recordFor, recordNote, manifestRecord, decisionsHtml, decisionsMd, heldDigestsHtml, stopWalks, gapWalks, gapWalksHtml, walkLineText, dayStrideM, walkMeters, legsStepsTxt, stepsWords, settleLegModes, nightLine, nightSentence, nightForNarrator, nightTimesOk, nightText, esc, placeName, stopHeaderHtml, geometryEstimated, taskLineParts, calendarCorroborated, eventsNotMatched, heldCalendarEvent, eventWhere, isCallEvent, callCoversEvent, eventClock, walkPaceOk, callWhere, callWhereText, callParts, fmtDur, callLineHtml, callItemHtml, callTalkHtml, callLineMd, placeCalls, isMainStop, isConfirmed, isAnswered, routedMetersBetween, movementHtml, printedWalkMeters, oneStopWalkMeters, excursionDistance, travelHtml, legOverHidden, mdTitle, unknownStopQuestion, MAIN_STOP_MIN, KNOWN_STOP_MIN } };
