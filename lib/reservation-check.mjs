// reservation-check — what is worth a look in one trip's bookings: a night with
// no bed, two stays on the same night, no transport between two cities, no way
// there or home, a booking still pending / waitlisted / to book, a seat not
// assigned, a tight connection or a clash, a free-cancellation deadline inside
// a week, a pet not confirmed with the carrier or not cleared to enter.
//
// A port of the trip app's own check (the companion app's ReservationCheck), so
// the review the assistant emails after an ingest says what the app's Reservations
// tab shows. Pure: rows as tc_reservations stores them (snake_case), the trip's
// dates and travellers, and `now`. Two deliberate differences: a rental car is a
// leg between stays (as in the app) but never a bed, so a week-long car does
// not hide a night with nowhere to stay; and a car is not a leg in the
// connection and clash check, where a car kept for days would "clash" with
// every flight and train taken while it is rented.
//
// Home: with `isHome(place)` ({city, code, name} → true where the user lives), a
// night spent at home needs no bed. Where the user sleeps is read from the legs:
// the place the last leg before that night arrived at, else where the first leg
// left from. A trip between two homes then has no "nowhere to stay" at all.
//
// A start or end that is only a date (an airline's reminder, read as 00:00) is not a time:
// the leg is left out of the clash, tight-connection and check-in checks, and a
// `time_unknown` note says so instead (the app has no such kind: lib/trip-review.mjs keeps it
// out of the app's list and tells the user in the receipt). Seats typed as text on the row
// ("Seats: 50A Ann, 50C Bob") count as seats: only a flight with none at all is flagged.
//
//   checkReservations(rows, { starts, ends, travellers: [{id, name}], now, petName, isHome })
//     → [{ kind, severity: 0 info | 1 warning | 2 problem, title, detail, date, reservation_ids }]
//       most serious first, then by date.

import { isPlaceholderTime, placeholderDay } from "./booking-time.mjs";

export const SEVERITY = { info: 0, warning: 1, problem: 2 };
const DAY = 86400e3;
const TRANSPORT = new Set(["flight", "train", "ferry", "bus", "transfer", "car"]);
const LODGING = new Set(["hotel", "rental"]);
const STATUS_LABEL = { confirmed: "Confirmed", pending: "Pending", waitlisted: "Waitlisted", to_book: "To book", cancelled: "Cancelled" };

const ms = (iso) => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? t : null; };
const isActive = (r) => !r.deleted && r.status !== "cancelled";
const start = (r) => ms(r.starts_at);
const end = (r) => ms(r.ends_at);

const FMT = new Map();
function fmt(tz, opts) {
  const key = `${tz || ""}|${JSON.stringify(opts)}`;
  let f = FMT.get(key);
  if (!f) {
    try { f = new Intl.DateTimeFormat("en-GB", { ...opts, ...(tz ? { timeZone: tz } : {}) }); }
    catch { f = new Intl.DateTimeFormat("en-GB", opts); }
    FMT.set(key, f);
  }
  return f;
}

/** yyyy-MM-dd of an instant in a zone (null zone → this machine's). */
export function dayOf(t, tz) {
  const p = Object.fromEntries(fmt(tz, { year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function offsetMin(tz, t) {
  const p = Object.fromEntries(fmt(tz, { hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const at = Math.floor(t / 1000) * 1000;
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - at) / 60000);
}

/** The instant local midnight starts the day holding `t` in `tz`. */
export function startOfDay(t, tz) {
  const [y, m, d] = dayOf(t, tz).split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d);
  let guess = wall - offsetMin(tz, wall) * 60000;
  guess = wall - offsetMin(tz, guess) * 60000;
  return guess;
}

const ymdMs = (ymd) => { const t = Date.parse(`${ymd}T00:00:00Z`); return Number.isFinite(t) ? t : null; };
export const nextDay = (ymd) => { const t = ymdMs(ymd); return t == null ? ymd : new Date(t + DAY).toISOString().slice(0, 10); };
/** "Thu 25 Mar" */
export function pretty(ymd) {
  const t = ymdMs(ymd);
  return t == null ? ymd : fmt("UTC", { weekday: "short", day: "numeric", month: "short" }).format(new Date(t)).replace(",", "");
}
/** The nights from `from` to the night before `to` (yyyy-MM-dd). */
export function nights(from, to) {
  const out = [];
  let d = ymdMs(from);
  const e = ymdMs(to);
  if (d == null || e == null) return out;
  while (d < e && out.length < 400) { out.push(new Date(d).toISOString().slice(0, 10)); d += DAY; }
  return out;
}

const short = (p) => (p ? p.code || p.name || p.city || "?" : "?");
function route(r) {
  const s = r.start_place;
  if (!s) return null;
  if (!r.end_place || !TRANSPORT.has(r.kind)) return s.city || s.name || null;
  return `${short(s)} → ${short(r.end_place)}`;
}
const detailMap = (r, k) => (r.details && typeof r.details[k] === "object" && r.details[k] ? r.details[k] : {});
const SEAT_LABELS = new Set(["seat", "seats"]);
/** A booking's details as they should be kept and shown: a flight whose seats are structured (details.seats =
 *  {traveller: seat}) has no use for a free-text "Seat"/"Seats" line, which can only repeat or contradict them. */
export function withoutSeatLines(details, kind) {
  const seats = details?.seats;
  if (kind !== "flight" || !seats || typeof seats !== "object" || !Object.keys(seats).length) return details;
  return Object.fromEntries(Object.entries(details).filter(([k, v]) => !(typeof v === "string" && SEAT_LABELS.has(String(k).trim().toLowerCase()))));
}
const hasSeatText = (r) => Object.entries(r.details || {}).some(([k, v]) => SEAT_LABELS.has(String(k).trim().toLowerCase()) && typeof v === "string" && v.trim());
/** Only a date, or 00:00: the day is known, the time is not. */
const startKnown = (r) => start(r) != null && !isPlaceholderTime(r.starts_at, r.start_tz);
const endKnown = (r) => end(r) != null && !isPlaceholderTime(r.ends_at, r.end_tz || r.start_tz);

export function checkReservations(reservations, { starts, ends, travellers = [], now = Date.now(), petName = "the pet", isHome = null } = {}) {
  const all = (reservations || []).filter(Boolean);
  // Cancelled bookings never count, and the same booking twice (one confirmation, same
  // kind and start: an email read twice) is one booking, never flagged against itself.
  const twice = new Set();
  const active = all.filter(isActive).filter((r) => {
    if (!r.confirmation) return true;
    const k = `${r.kind}|${r.confirmation}|${r.starts_at || ""}`;
    if (twice.has(k)) return false;
    twice.add(k);
    return true;
  });
  const people = travellers.length ? travellers : [{ id: "*", name: "Everyone" }];
  const includes = (r, who) => who === "*" || !Array.isArray(r.travellers) || !r.travellers.length || r.travellers.includes(who);
  const names = (ids) => {
    if (ids.length === people.length || (ids.length === 1 && ids[0] === "*")) return "";
    const n = ids.map((id) => people.find((p) => p.id === id)?.name).filter(Boolean);
    return n.length <= 1 ? n[0] || "" : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
  };
  const forWhom = (ids) => { const n = names(ids); return n ? ` (${n})` : ""; };
  const issue = (kind, severity, title, detail, date, ids = []) => ({ kind, severity, title, detail: detail ?? null, date, reservation_ids: ids });
  const out = [];

  // ── Nights ──
  const nightSpan = (r) => {
    const s = start(r), e = end(r);
    if (s == null || e == null) return null;
    const a = dayOf(s, r.start_tz), b = dayOf(e, r.end_tz || r.start_tz);
    return a < b ? { from: a, to: b } : null;
  };
  const covers = (r, n) => { const s = nightSpan(r); return !!s && s.from <= n && n < s.to; };
  const tripNights = nights(starts, ends);
  if (tripNights.length) {
    const stays = active.filter((r) => LODGING.has(r.kind));
    const overnight = active.filter((r) => TRANSPORT.has(r.kind) && r.kind !== "car");
    const gaps = new Map(), doubles = new Map();
    // Where p sleeps on night n, read from the legs (see the header): the arrival of
    // the last leg landing by that evening, else the departure of the first leg.
    const sleepsAt = (p, n) => {
      const legs = overnight.filter((r) => includes(r, p.id) && start(r) != null).sort((a, b) => start(a) - start(b));
      if (!legs.length) return null;
      const before = legs.filter((r) => dayOf(end(r) ?? start(r), r.end_tz || r.start_tz) <= n);
      return before.length ? before[before.length - 1].end_place || null : legs[0].start_place || null;
    };
    const atHome = (p, n) => {
      if (typeof isHome !== "function") return false;
      const at = sleepsAt(p, n);
      try { return !!at && !!isHome(at); } catch { return false; }
    };
    for (const p of people) for (const n of tripNights) {
      const beds = stays.filter((r) => includes(r, p.id) && covers(r, n));
      const moving = overnight.some((r) => includes(r, p.id) && covers(r, n));
      if (!beds.length && !moving && !atHome(p, n)) gaps.set(n, [...(gaps.get(n) || []), p.id]);
      // Two rows of one stay (same confirmation, e.g. a changed booking) are not two places to stay.
      if (beds.length > 1 && new Set(beds.map((b) => b.confirmation || b.id)).size > 1) {
        const key = beds.map((b) => b.id).sort().join("\u0000");
        const v = doubles.get(key) || { ids: beds.map((b) => b.id).sort(), nights: [], who: [] };
        if (!v.nights.includes(n)) v.nights.push(n);
        if (!v.who.includes(p.id)) v.who.push(p.id);
        doubles.set(key, v);
      }
    }
    let run = null;
    const flush = () => {
      if (!run) return;
      const count = nights(run.start, nextDay(run.end)).length;
      const when = count === 1 ? `the night of ${pretty(run.start)}` : `${count} nights, ${pretty(run.start)} to ${pretty(run.end)}`;
      out.push(issue("night_gap", SEVERITY.problem, `Nowhere to stay${forWhom(run.who)}`, `No hotel or rental for ${when}.`, run.start));
      run = null;
    };
    for (const n of tripNights) {
      const who = gaps.get(n);
      if (who) {
        if (run && run.who.join() === who.join() && nextDay(run.end) === n) run.end = n;
        else { flush(); run = { start: n, end: n, who }; }
      } else flush();
    }
    flush();
    for (const v of doubles.values()) {
      const titles = v.ids.map((id) => stays.find((s) => s.id === id)?.title).filter(Boolean);
      const first = [...v.nights].sort()[0], count = v.nights.length;
      out.push(issue("overlap", SEVERITY.warning, `Two places to stay${forWhom(v.who)}`,
        `${titles.join(" and ")} overlap on ${count === 1 ? `the night of ${pretty(first)}` : `${count} nights from ${pretty(first)}`}. Cancel one?`, first, v.ids));
    }
  }

  // ── Legs between stays ──
  const city = (r) => String(r.start_place?.city || r.start_place?.name || "").trim().toLowerCase() || null;
  const seen = new Set();
  for (const p of people) {
    const stays = active.filter((r) => LODGING.has(r.kind) && includes(r, p.id) && start(r) != null && end(r) != null).sort((a, b) => start(a) - start(b));
    const legs = active.filter((r) => TRANSPORT.has(r.kind) && includes(r, p.id) && start(r) != null);
    if (!stays.length) continue;
    for (let i = 0; i + 1 < stays.length; i++) {
      const a = stays[i], b = stays[i + 1];
      const ca = city(a), cb = city(b);
      if (!ca || !cb || ca === cb || start(b) < end(a)) continue;
      const from = startOfDay(end(a), a.end_tz || a.start_tz);
      const until = Math.min(startOfDay(start(b), b.start_tz) + DAY, end(b));
      if (legs.some((l) => start(l) >= from && start(l) < until)) continue;
      const key = `${a.id}>${b.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const day = dayOf(end(a), a.end_tz || a.start_tz);
      out.push(issue("missing_leg", SEVERITY.problem, `No transport to ${b.start_place?.city || b.title}`,
        `Nothing booked from ${a.start_place?.city || a.title} after checking out of ${a.title} on ${pretty(day)}.`, day, [a.id, b.id]));
    }
    const first = stays[0], last = stays[stays.length - 1];
    const tripStart = startOfDay(ymdMs(starts) ?? start(first), first.start_tz) - 2 * DAY;
    if (!legs.some((l) => (end(l) ?? start(l)) <= start(first) + 12 * 3600e3 && start(l) >= tripStart) && !seen.has(`in:${first.id}`)) {
      seen.add(`in:${first.id}`);
      const day = dayOf(start(first), first.start_tz);
      out.push(issue("missing_arrival", SEVERITY.warning, "No way there booked", `Nothing arrives before checking in to ${first.title} on ${pretty(day)}.`, day, [first.id]));
    }
    const home = startOfDay(end(last), last.end_tz || last.start_tz);
    if (!legs.some((l) => start(l) >= home) && !seen.has(`out:${last.id}`)) {
      seen.add(`out:${last.id}`);
      const day = dayOf(end(last), last.end_tz || last.start_tz);
      out.push(issue("missing_departure", SEVERITY.warning, "No way home booked", `Nothing leaves after checking out of ${last.title} on ${pretty(day)}.`, day, [last.id]));
    }
  }

  // ── Booking state ──
  for (const r of all.filter((x) => !x.deleted)) {
    const day = start(r) != null ? dayOf(start(r), r.start_tz) : starts;
    const status = r.status || "confirmed";
    if (["to_book", "pending", "waitlisted"].includes(status)) {
      out.push(issue("not_booked", status === "to_book" ? SEVERITY.warning : SEVERITY.info, `${STATUS_LABEL[status]}: ${r.title}`, r.notes, day, [r.id]));
    } else if (status === "confirmed") {
      const c = ms(r.cancel_by);
      if (c != null && c > now && c - now <= 7 * DAY) {
        out.push(issue("cancel_soon", SEVERITY.info, `Free cancellation ends ${fmt(r.start_tz, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(c)).replace(",", "")}`,
          r.title, day, [r.id]));
      }
    }
    const live = r.live;
    if (live && isActive(r) && ["delayed", "cancelled", "diverted"].includes(live.status)) {
      const late = live.delay_minutes != null ? ` by ${live.delay_minutes} min` : "";
      out.push(issue("live", live.status === "delayed" ? SEVERITY.warning : SEVERITY.problem, `${r.title} ${live.status}${live.status === "delayed" ? late : ""}`, null, day, [r.id]));
    }
  }

  // ── Flights ──
  const flights = active.filter((r) => r.kind === "flight" && start(r) != null).sort((a, b) => start(a) - start(b));
  for (const f of flights.filter((x) => start(x) > now)) {
    const known = startKnown(f);
    const day = known ? dayOf(start(f), f.start_tz) : (placeholderDay(f.starts_at, f.start_tz) || dayOf(start(f), f.start_tz));
    const seats = detailMap(f, "seats");
    const on = people.filter((p) => includes(f, p.id)).map((p) => p.id).filter((id) => id !== "*");
    const missing = hasSeatText(f) ? [] : on.length ? on.filter((id) => !seats[id]) : (Object.keys(seats).length ? [] : ["*"]);
    if (missing.length) {
      out.push(issue("no_seat", SEVERITY.warning, `No seat${missing.length > 1 ? "s" : ""} on ${f.title}${forWhom(missing)}`, route(f), day, [f.id]));
    }
    if (!known || !endKnown(f)) {
      out.push(issue("time_unknown", SEVERITY.info, `${f.title}: ${known ? "arrival" : "departure"} time not known yet`,
        `Only the date (${day}) is on the booking, so it is left out of the clash and connection checks until a time is filled in.${route(f) ? ` ${route(f)}.` : ""}`, day, [f.id]));
    }
    if (known && now >= start(f) - DAY) {
      out.push(issue("check_in", SEVERITY.info, `Check in for ${f.title}`, f.confirmation ? `Confirmation ${f.confirmation}` : null, day, [f.id]));
    }
  }
  const minConnection = (a, b) => {
    if (!a.confirmation || a.confirmation !== b.confirmation) return 120;
    const intl = a.start_place?.country != null && a.start_place?.country !== b.end_place?.country;
    return intl ? 90 : 60;
  };
  for (const p of people) {
    const legs = active.filter((r) => TRANSPORT.has(r.kind) && r.kind !== "car" && includes(r, p.id) && startKnown(r) && endKnown(r)).sort((a, b) => start(a) - start(b));
    for (let i = 0; i + 1 < legs.length; i++) {
      const a = legs[i], b = legs[i + 1];
      const landed = ms(a.live?.arr_estimated) ?? end(a);
      const leaves = ms(b.live?.dep_estimated) ?? start(b);
      const gap = (leaves - landed) / 60000;
      const key = `${a.id}>${b.id}`;
      const day = dayOf(start(b), b.start_tz);
      if (gap < 0 && !seen.has(`c${key}`)) {
        seen.add(`c${key}`);
        out.push(issue("clash", SEVERITY.problem, `${b.title} leaves before ${a.title} arrives`, forWhom([p.id]).trim() || null, day, [a.id, b.id]));
      } else if (gap >= 0 && a.kind === "flight" && b.kind === "flight" && gap < minConnection(a, b) && gap < 8 * 60 && !seen.has(`t${key}`)) {
        seen.add(`t${key}`);
        const same = a.confirmation && a.confirmation === b.confirmation;
        out.push(issue("tight_connection", SEVERITY.warning, `Tight connection at ${short(b.start_place)}: ${Math.floor(gap)} min`,
          `${a.title} → ${b.title}. ${same ? "Same booking, so the airline rebooks you if you miss it." : "Separate bookings: a missed connection is on you."}`, day, [a.id, b.id]));
      }
    }
  }

  // ── The pet ──
  for (const r of active.filter((x) => x.pet && x.pet.joining === true)) {
    const pet = r.pet, name = pet.name || petName;
    const day = start(r) != null ? dayOf(start(r), r.start_tz) : starts;
    if (pet.carrier_status !== "confirmed") {
      out.push(issue("pet_carrier", pet.carrier_status === "denied" ? SEVERITY.problem : SEVERITY.warning, `${name} not confirmed on ${r.title}`,
        `${r.provider || "The carrier"}: ${String(pet.carrier_status || "not_requested").replaceAll("_", " ")}.`, day, [r.id]));
    }
    if (TRANSPORT.has(r.kind) && pet.entry_status && !["approved", "not_needed"].includes(pet.entry_status)) {
      out.push(issue("pet_entry", SEVERITY.problem, `${name} not cleared to enter ${pet.entry_country || r.end_place?.country || "the destination"}`,
        `Entry: ${pet.entry_status.replaceAll("_", " ")}.`, day, [r.id]));
    }
    for (const q of pet.requirements || []) {
      if (q.done === true || !q.due_by) continue;
      const late = q.due_by < dayOf(now, r.start_tz);
      out.push(issue("pet_task", late ? SEVERITY.problem : SEVERITY.info, `${name}: ${q.name}`,
        `${late ? "Was due" : "Due"} by ${pretty(q.due_by)}${q.not_before ? `, not before ${pretty(q.not_before)}` : ""}.`, q.due_by, [r.id]));
    }
  }

  return out.sort((a, b) => (b.severity - a.severity) || a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
}
