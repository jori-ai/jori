// trip-receipt.mjs — the chat receipt for one incoming plan (the bookings from
// one email), written by the travel role from the raw facts.
//
// The user wants the format to be flexible: the agent should get the raw data
// and decide how to present it, not pass it through a rigid template.
// So code gathers the facts — what was read, what the ingest did with it, the
// trip it went into and how that trip moved, the trip app's own checks, what
// else the trip holds, where home is — and a model writes the message in the
// role's voice, deciding what is worth saying. Code keeps only the rules a
// reader would be hurt by breaking:
//   - the receipt always says it was received and which trip it went into
//     (by the trip's name), or that no trip holds it;
//   - every problem or check the app found is accounted for: the model lists
//     each one it raised or judged false (`issues`), and a reply that skips one
//     fails validation;
//   - no card, passport or account numbers: facts are built from a whitelist
//     of booking fields, and any key naming one is dropped on the way in;
//   - it goes to the user alone (the caller sends to the user's own chat).
// The result still goes through the think-before-you-speak gate (intent
// `trip-review`, never held: corrected, not stopped). Before sending, the
// caller asks the gate's judge once; when it objects (any verdict but send,
// with a reason), the objection goes back to the writer for one more draft,
// and that draft is what is sent (through the gate again, as every message is). When no model rung
// answers, the caller sends the plain review text instead (never silence).

import { createRequire } from "node:module";
import { withoutSeatLines } from "./reservation-check.mjs";
const require = createRequire(import.meta.url);

const BOOKING_FIELDS = ["kind", "title", "provider", "confirmation", "status", "starts_local", "start_tz", "ends_local", "end_tz",
  "start_place", "end_place", "details", "cost", "cancellation", "booked_via", "notes", "travellers"];
// Key names that would carry a payment or identity number. Structural (a key
// name), not a reading of the text.
const SECRET_KEY = /card|passport|cvv|cvc|iban|account_?number|routing|ssn/i; // lang-regex-ok: key names, not language

/** A deep copy without empty values and without keys that would carry a secret number. */
export function clean(v) {
  if (Array.isArray(v)) { const a = v.map(clean).filter((x) => x != null); return a.length ? a : undefined; }
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) continue;
      const c = clean(x);
      if (c != null && c !== "") o[k] = c;
    }
    return Object.keys(o).length ? o : undefined;
  }
  return v == null || v === "" ? undefined : v;
}

const localOf = (iso, tz) => {
  if (!iso) return undefined;
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: tz || undefined, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .format(new Date(iso)).replace(",", "");
  } catch { return String(iso).slice(0, 16); }
};

function appRow(rows, id) {
  const r = rows.find((x) => x.id === id);
  if (!r) return {};
  const o = Object.fromEntries(BOOKING_FIELDS.map((k) => [k, r[k]]).filter(([, v]) => v != null));
  o.starts_local = localOf(r.starts_at, r.start_tz);
  o.ends_local = localOf(r.ends_at, r.end_tz || r.start_tz);
  return o;
}

/**
 * The facts for one plan. `review` is reviewEmail's result (its `findings`),
 * `rowsByTrip` the trip app's rows for the trips involved.
 */
export function receiptFacts(plan, { trips = {}, rowsByTrip = {}, created = new Set(), changes = [], review = {}, homeMetros = [], today = null } = {}) {
  const mine = new Set(plan.bookings.map((x) => x.result.id));
  const tripIds = [...new Set(plan.bookings.map((x) => x.result.trip_id).filter(Boolean))];
  return clean({
    email_subject: plan.subject || undefined,
    today: today || undefined,
    home_metros: homeMetros.length ? homeMetros : undefined,
    bookings: plan.bookings.map(({ booking, result }) => {
      // The app's row first (a booking the app already had is sent trimmed to
      // what the email knows better), then what this email says over it.
      const b = { ...appRow(rowsByTrip[result.trip_id] || [], result.id), ...Object.fromEntries(BOOKING_FIELDS.map((k) => [k, booking[k]]).filter(([, v]) => v != null)) };
      return {
        ...b,
        details: withoutSeatLines(b.details, b.kind),
        what_the_app_did: { created: "added", updated: "changed", cancelled: "cancelled", unchanged: "already had it" }[result.action] || result.action,
        trip_id: result.trip_id || null,
      };
    }),
    trips: tripIds.map((id) => {
      const t = trips[id] || { id };
      return {
        name: t.name || id,
        starts: t.starts, ends: t.ends,
        new_trip_started_by_this_booking: created.has(id) || undefined,
        travellers: (t.travellers || []).map((p) => p?.name || p?.id).filter(Boolean),
        date_changes: (changes || []).filter((c) => c && c.trip_id === id && (!c.booking || mine.has(c.booking)))
          .map((c) => ({ change: c.change, from: c.from, to: c.to, note: c.note })),
        everything_else_in_the_trip: (rowsByTrip[id] || []).filter((r) => !mine.has(r.id) && r.status !== "cancelled").slice(0, 40)
          .map((r) => ({ kind: r.kind, title: r.title, starts: localOf(r.starts_at, r.start_tz), ends: localOf(r.ends_at, r.end_tz || r.start_tz) })),
      };
    }),
    no_trip_holds_it: !tripIds.length || undefined,
    app_checks: (review.findings || []).map((f) => ({ id: f.id, trip: f.trip, severity: f.severity, title: f.title, detail: f.detail })),
  }) || {};
}

/** The issues a receipt must account for: problems and checks (a note may be left out). */
export const mustCover = (facts) => (facts.app_checks || []).filter((f) => f.severity === "Problem" || f.severity === "Check").map((f) => f.id);

export function receiptPrompt(facts, { roleName = "Eden", draft = null, objection = null } = {}) {
  const redo = draft && objection ? [
    "",
    "You already wrote a draft, and the reviewer who checks every message before it goes out objected to it.",
    `Your draft: ${JSON.stringify(draft)}`,
    `The objection: ${JSON.stringify(objection)}`,
    "Write the message again with the objection in mind. The reviewer knows the conversation with the user; the facts know what the app holds now. Where they disagree, say what the app shows rather than repeating a point the user has already settled. The receipt itself always goes: still confirm receipt and the trip.",
  ] : [];
  return [
    `You are ${roleName}, the user's travel manager. A booking email was just read and filed into the user's trip app. Write the chat message that tells the user about it. It goes to the user alone.`,
    "",
    "The facts are below as JSON: what was read from the email (times are local to each place), what the app did with each booking, the trip it went into (with any change to the trip's dates, and everything else that trip already holds), where home is, and the app's own automatic checks.",
    "",
    "Write it the way a sharp assistant texts a busy person: short, plain, no headings, no bullet list unless there are several legs. You decide what is worth saying. Always:",
    "- say it was received and filed, and name the trip it went into exactly as the trip's name is given (or say no trip holds its dates);",
    "- give what came in: who, the confirmation code, and the times that matter, in local time;",
    "- say if the trip's dates moved, or if a new trip was started;",
    "- go through every app check marked Problem or Check. The checks are automatic and can be wrong: test each against the facts (a night at home needs no hotel; a flight that night means no bed is needed). Raise the real ones plainly. One you judge false you may leave out of the message, but list it in `issues` with verdict \"false\" and why;",
    "- if nothing needs a look, say so in a few words.",
    "Never include a card, passport or account number. Do not invent anything that is not in the facts.",
    "",
    ...redo,
    "",
    'Reply with JSON only: {"message": "<the chat message>", "issues": [{"id": <app check id>, "verdict": "raised" | "false", "why": "<a few words>"}]}',
    "",
    JSON.stringify(facts, null, 1),
  ].join("\n");
}

/** null when usable, else why not. */
export function validateReceipt(j, facts) {
  const msg = typeof j?.message === "string" ? j.message.trim() : "";
  if (msg.length < 20) return "no message";
  const names = (facts.trips || []).map((t) => String(t.name || "")).filter(Boolean);
  for (const n of names) if (!msg.toLowerCase().includes(n.toLowerCase())) return `the message does not name the trip "${n}"`;
  const seen = new Set((Array.isArray(j.issues) ? j.issues : []).map((i) => Number(i?.id)));
  const missed = mustCover(facts).filter((id) => !seen.has(Number(id)));
  if (missed.length) return `issues not accounted for: ${missed.join(", ")}`;
  return null;
}

async function defaultRungs() {
  const { sonnetRung } = await import("./model-ladder.mjs");
  const { runToolless } = await import("./jev-claude.mjs");
  const { MODELS } = require("./models.cjs");
  const opus = (prompt) => runToolless({ model: MODELS.opus, prompt, timeoutMs: 90000, effort: "low" });
  opus.rungName = "opus";
  return [sonnetRung({ timeoutMs: 90000 }), opus];
}

/** Write the receipt. Resolves {text, issues, rung} or {text: null, errors}. */
export async function writeReceipt(facts, { rungs = null, roleName, draft = null, objection = null } = {}) {
  const { runLadder } = await import("./model-ladder.mjs");
  const r = await runLadder(receiptPrompt(facts, { roleName, draft, objection }), { rungs: rungs || await defaultRungs(), validate: (j) => validateReceipt(j, facts) });
  if (!r.value) return { text: null, errors: r.errors };
  return { text: r.value.message.trim(), issues: r.value.issues || [], rung: r.rung };
}
