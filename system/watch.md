# Watches — standing trigger → action instructions

**Status:** live 2026-10-23 (MVP). Engine `lib/watches.mjs`, CLI `bin/watch`, tests `tests/watches.test.mjs`. **Policy (same day):** every request for something to happen later — conditional, trip-relative or a plain time — is a watch, from any agent or channel (`agent/CLAUDE.md` § Reminders & Future Actions); how well it works is tracked (§ Tracking) and reviewed weekly (`jobs/watch-review.md`). **"Do X when Y happens" waits on Y (2026-12-05):** a watch says what moment it waits on, and when that moment moves, is late, vanishes or has passed, the engine re-checks the plan with a model instead of keeping a stale guess (§ Waiting on Y).

## Why it exists

The user wanted a trigger/action mechanism: something tied to a flight booking or any other event, that watches quietly in the background and, when the event happens, performs an action (an email, a task, anything Jori can do), linked to memory.

Before this, "remind me when X" had nowhere to live. A chat turn could write a wiki page saying "when a Japan trip is booked, remind me", but nothing ever read that page when a Japan trip appeared. One-off cron reminders cover a fixed time, not a condition.

(Not to be confused with the shows **watchlist** (`watchlist`, `watch_titles`) or the venue **`*-watch`** lanes (`lib/venue-events/watch.mjs`).)

## The shape

```
 sources                         engine (`watch tick`)                         actions
┌──────────────────────┐        ┌──────────────────────────────────┐        ┌────────────────────┐
│ hum-sense sensors    │─tap──▶ │ spool → events                   │        │ notify  (chat, via │
│  (every event)       │        │   × event rules (type glob)      │        │   jori-send-curl│
│ mailbox (gog, 2 min) │──────▶ │   → Jev watch-match / Sonnet     │──fire─▶│   precheck on)     │
│  + USPS mail scans   │        │ travel timeline → trips          │        │ task    (Google    │
│  (on-device OCR)     │        │   × anchor rules → fire time     │        │   Tasks)           │
│ `watch emit`         │        │ clock × at rules                 │        │ agent   (ops-light │
└──────────────────────┘        │ unclear → hum-ask question       │        │   jobs/watch-action│
                                │ reply → Jev watch-answer         │        └────────────────────┘
                                └──────────────────────────────────┘                 │
                                     ▲ watch_rules / watch_matches                   ▼
                                     │ (memory-index.db)                 "## Watch log" line on
                                     └──────── the watch's wiki page ◀──── the watch's wiki page
```

## A watch = a memory page + a rule row

| | where | what |
|---|---|---|
| **The instruction** | wiki page, `type: watch`, `watch_id: <id>` in frontmatter | the user's words verbatim, why it matters, `[[links]]` to the people/places/projects it touches, and a `## Watch log` the engine appends to on every firing. This is how recall, the chat agent and the dream jobs know the watch exists and what it already did. |
| **The compiled rule** | `watch_rules` row in `data/memory-index.db` (same DB as the wiki; `page_id` points at the page) | the typed form the engine evaluates every tick without reading prose: trigger kind, event-type globs, the condition string the model reads, anchor offset, action, recurrence, expiry, `context_pages` (memory handed to an `agent` action). |
| **Every decision** | `watch_matches` row, `UNIQUE(rule_id, subject_key)` | one per (watch, candidate): verdict `match` / `no_match` / `unclear` / `asked` / `confirmed` / `rejected` / `ask_skipped` / `missed`, who decided (`jev` / `legacy` = Sonnet / the owner's `owner_id`), `fire_at`, `fired_at`, the question id. A candidate is judged **once**; verdicts are never re-asked. |

## Trigger kinds

| kind | fires when | example |
|---|---|---|
| `event` | an event whose `type` matches one of `listens` (structural glob: `email.*`, `mail.piece`, `travel.metro_change`) arrives AND the model says it satisfies `condition` | "when the letter from the bank arrives" — listens `email.received`, `mail.piece` |
| `anchor` | a trip on the travel timeline matches `condition`; fire time = the trip's `leave` (takeoff of the inbound flight) or `arrive`, plus `offset_min`, optionally snapped to `local_time` in the user's timezone. No `offset_min` = as soon as the trip is on the timeline | "two days before I leave for a trip" — `field: leave, offset_min: -2880, local_time: 09:00` |
| `at` | a fixed time | "on a set day remind me…" |

Any kind may carry **`when`**: the moment it really waits on (Y), in the user's words ("when we pack to leave: the evening before departure"). On an `at` watch, `when` marks the time as a **stand-in** for Y, which the engine re-checks (§ Waiting on Y); an `at` watch without it is a plain clock reminder. **`expect_by`** (event or anchor) is when Y is expected at the latest; past it with nothing fired, the watch gets a look.

**Trips** come from `travel list --json` (`buildTrips`): every real stay (not `transit`, not an undecided `a|b` Schrodinger stay) with the flight leading into it. A trip already over is never considered. Anchored rules re-read the timeline every 10 min, so a moved flight moves the fire time; a once-matched trip keeps its verdict. A trip's timing is **firm** when a booked flight leads into it (`via`); a stay with no flight is an estimate. The timeline re-creates a trip's record when it re-syncs, so a matched trip that leaves the timeline while a trip of the same place at about the same time (within 2 days of its fire time) is still on it was re-written, not cancelled: its match is set aside as `gone` without a model call (and restored if the record comes back); a recurring (`each`) watch lets any vanished occurrence go the same way. A trip record whose occurrence already fired under an earlier record (same place, fire times within 2 days) is set aside the same way, so a re-sync never fires a watch twice for one trip. An empty timeline read is never taken as evidence that a trip vanished.

## Event sources

- **hum-sense** — `bin/hum-sense` taps every event it sees into `data/watch-spool.jsonl` (whatever hum's gate does with it) and kicks a detached `watch tick` at most once a minute, or within 10 s when there are fresh events. The engine's model calls never run inside hum's tick.
- **Google Alerts** — A subject or saved search alone cannot trigger a question or action. The engine fetches the exact Gmail message, verifies its sender and Google authentication, then checks the linked results.
  - **Evidence** — Each listing ends with a Google redirect to one web destination on its own line. Blank lines or the account footer separate listings. The parser excludes search headings and account controls. It keeps line breaks, venue shorthand and dotted names in the watch. Publisher names alone cannot establish a match. Extra links, incomplete paragraphs or missing section boundaries can make a listing ambiguous. The parser withholds affected text and keeps other intact results eligible.
  - **Decisions** — Jori makes two tool-free calls per batch. Automatic delivery requires agreement on the same listing, the same message and an unchanged watch definition. An agreed but incomplete result can prompt a question. The snippets stay out of the watch database, actions and retry queue.
  - **Limits** — Bodies above 4 MiB defer. The parser withholds results over 2,048 lines or 64 KiB and those containing tokens longer than 1,024 characters. Each batch contains up to 32 results and 64 KiB of serialized data.
  - **Retries** — The engine continues past failed batches to find later matches and retries failed batches in smaller groups. Conflicting decisions and unreadable digests can expire unresolved after two days. The engine rechecks header-only decisions that return through the queue without replaying historical mail.
- **Mailbox** — polled only while some active rule listens to `email.*` / `mail.piece`: `gog gmail messages search "in:inbox newer_than:2d" --max 100` every 2 min → one `email.received` per new **message**, carrying that message's own from + subject + labels, plus `message_id` and `thread_id` (`subject_key` `email:<message id>`). It is message-level on purpose (since 2026-11-25): the thread-level `gog gmail search` reports a thread's *first* message's sender, subject and labels, so a contractor's reply in a thread the owner started read as the owner's own sent mail and no reply-tracking watch matched it. Messages labelled `SENT` (the owner's own, e.g. a copy to self) are never candidates. Cold start, and state left by the old thread-keyed poll, records a watermark and replays nothing. An installation that files a class of mail out of the inbox on arrival (a Gmail filter that labels and archives it) names those labels in `agent/local/config/watches.json` `mailbox_labels`, and the poll reads them too (`mailboxQuery`: `{in:inbox label:"…"} newer_than:2d`), so a watch still sees that mail.
- **Physical mail** — a USPS Informed Delivery digest (sender domain `informeddelivery.usps.com`) is unpacked: each `mailer-*.jpg` envelope scan is downloaded to `data/watch-mail/` and OCR'd on-device (`data/.bin/photo-ocr`, Apple Vision) → one `mail.piece` event whose summary carries the envelope text. `content-*.jpg` (ride-along ads) are ignored.
- **A virtual mailbox** (Anytime Mailbox; its label in summaries is `agent/local/config/watches.json` `virtual_mailbox_label`) — read-only from `data/anytime-mail-state.json`, which `bin/anytime-mail-check` writes after it OCRs and judges each new envelope (sender, recipient, important/junk). Each new envelope → one `mail.piece` event. Read every tick while a rule listens to `mail.piece`; the first read replays only envelopes from the last 3 days.
- **`watch emit --type T --summary S`** — anything else (a script, a test).

New sources: spool an event with `spoolEvents()` (`{type, subject_key, summary, data}`), or add a hum-sense sensor — the tap picks it up with no watch change.

## Who decides (Rule #0b)

- **Does this candidate satisfy the condition?** Jev, site `watch-match` (`data/jev-questions/watch-match.json`, choice match / no_match / unclear, threshold 0.85) through `decide()`; below threshold, tool-less Sonnet with the same question. At most 4 Sonnet fallbacks per tick; the rest wait for the next tick.
- **Unclear → a hum question.** `hum-ask --id watch-<match id> --lane watch` (one per tick, only when hum's question slot is free and they're awake). The user's reply lands in `hum-responses.jsonl` through the normal `hum-answer` path; Jev site `watch-answer` reads it: yes → fire, no → rejected for good, unclear → stays asked (the open-questions lane re-asks).
- Code owns only structure: type globs, trip geometry, fire times, whether the owner is asleep (the sleep signal).

## Waiting on Y — when the moment moves, is late, or never comes

The user, 2026-12-05: "do X when Y happens" means wait on Y and take the action; if Y is delayed or does not happen, think about how best to handle it from the current situation. No special-case rules for packing, flights or any other kind of moment: one generic mechanism.

**Code notices that the plan and the situation disagree** (structure only):

| reason | when |
|---|---|
| `situation_changed` | an `at` watch with `when`: the trips near its time (±7 days; by place and times, not record id) differ from when its time was set. Only within 45 days of the time, at most once per 3 h per watch. The first look records a baseline and asks nothing. |
| `due_soon` | a stand-in time (an `at` watch with `when`, or an anchor on a trip with no booked flight) is due within 24 h and its plan was set before that window opened: one look. |
| `trip_passed` | a "before the trip" anchor (negative offset) whose trip began less than 3 days ago without it firing (it used to be marked `missed` silently; older still is). An anchor at or after its moment (offset ≥ 0) is no longer dropped when the moment arrives; one more than 6 h late, or first seen after its time (a stay already under way when the watch or the trip record appeared), gets this look instead of firing blindly. Left as it is while a question about it is open or a `wait` runs. |
| `trip_gone` | a one-time anchor watch's trip left the timeline with nothing like it left, absent from two reads at least 15 min apart, and its fire time is still ahead. |
| `overdue` | `expect_by` passed and the watch never fired. |
| `recheck` / `owner_answered` / `no_answer` / `requested` | a `wait` is up; the user answered a re-check question, or did not within 3 h; `watch recheck <id>`. |

**A model decides how to handle it** (Rule #0b): it reads the user's own words (`request`), what the watch waits on, the action, the planned time and whether it is an estimate, the travel timeline around it (each trip marked flight booked or estimate), the calendar from the day before to 3 days after, the watch's page and its last re-checks, and answers one of: `keep` · `retime` (a new local time) · `act_now` · `ask` (one question through hum, the action held until the user answers) · `wait` (hold, look again at a time) · `skip` (let this occurrence go; the watch keeps waiting for the next) · `retire` (end the watch). It may add a one-line `note` that goes out with the reminder ("your flight leaves at 2:20 tomorrow afternoon"); a note belongs to the decision that wrote it, and a later re-check replaces or drops it. Rungs: tool-less Sonnet, then Opus when Sonnet's answer fails validation (`lib/model-ladder.mjs`); code validates the shape (a time in the future, under a year out; a question only when none was answered; a choice from the set). A moved anchor time follows its trip: if the flight moves again, the time moves by the same amount without another model call.

**Limits and failure:** one re-check per tick, and none started once the tick has run 5 min (each holds its occurrence until its turn; a tick stays well inside its 15-min lock); one re-check per occurrence per reason; at most 2 questions per occurrence, and a question that could not go out for 3 h, or got no answer in 3 h, is decided without the user; a `wait` looks again no sooner than 30 min out and at most 5 times in a row. A re-check that fails leaves the plan as it was (it fires on its time) and is retried after 30 min, given up after 3 tries. Re-adding a watch (`watch add` with the same id) starts its plan fresh, dropping a time a re-check moved; a `watch add` or `watch recheck` made while a tick runs is not overwritten by it. `watch tick --dry-run` lists the re-checks it would run (`rechecks_pending`) without calling the model.

**What the user sees:** the reminder at the right moment, sometimes with the model's one line on why it came then; a question only when the model can't tell whether or when Y will happen and a wrong guess matters. Every re-check is a `reconsidered` event and a line on the watch's page log (`re-checked (<why>): <what was decided>`), and `watch show` lists them.

State: `watch_rules.review` (JSON per watch: per occurrence the baseline, the done flags, a moved time, a hold, an open question, the last 10 re-checks). New columns `when_text`, `expect_by`, `review` are added in place on first open.

## Firing

- Only while the owner is **awake**, decided from sleep data and the phone's lock/unlock rows, never the clock (since 2026-11-21: `awakeNow()` → `lib/sleep-night.js` `holdForSleep`, the sleep plugin's live `asleep_now`). Awake means any hour; a match while they sleep is held and fires on the first tick after they are up; nothing is dropped for timing. With no usable signal (no recent phone lock/unlock rows, a stale or unreadable reading, sensing off) it falls back to **08:00–21:59 local** (`AWAKE`, `quiet-hours.json`). An installation that sets `fire_any_time: true` in `agent/local/config/watches.json` fires even while the owner sleeps (asking about an unclear match still waits until they are awake).
- A match is also held while its re-check waits its turn, while a re-check question is open, during a `wait`, or until a re-check's later time (§ Waiting on Y).
- **notify** → `jori-send-curl --intent watch:<id> --evidence-as-of live` on chat; the precheck stays on. The message is the rule's `notify` text, a re-check's `note` when there is one, plus one line naming what set it off. A failed send is retried next tick (the match stays unfired).
- **email** → `bin/email-send` to the owner (Jori's identity, straight into the inbox). `{"subject": "…"}` sets the subject; `{"subject_from": "event"}` uses the triggering event's summary, so the inbox line says what happened. The body is `email.body` (or `notify`) plus the event summary. A failed email with no other action sent is retried next tick, like a failed chat send.
- **task** → `gog tasks add @default`, unless the task this watch's last firing added is still open under the same title: then that task is reused (`openTaskOf`; the page log says `task already open`). Ticked off or deleted, the next firing adds a new one.
- **agent** → a `task` POST to ops-light (job-routing `watch-action`) that points at `jobs/watch-action.md` and carries the watch, its memory pages, the trigger and the instruction. Use it when the action needs judgment or tools beyond a reminder.
- `recurrence: once` → the rule goes `done` after its first firing; `each` → it stays armed (one firing per distinct candidate) until retired or `expires_at`.
- Every firing appends `- <local time> — fired (<actions>): <what happened>` to the page's `## Watch log`.

## Writing a watch (chat agent, or by hand)

1. Write or reuse the wiki page (the user's words, the why, links).
2. **Model the moment the user named, not a guess at its time.** "Do X when Y happens" waits on Y:
   - Y is something that arrives (a letter, an email, a sensor reading) → `event`.
   - Y is tied to a trip (packing for it, leaving, landing, the day before, the first morning there) → `anchor` on that trip, even when the flight isn't booked yet: the stay on the timeline is enough, and once the flight is booked the anchor follows it. Put the user's phrasing of the moment in `when` ("when we pack: the evening before the flight" → `field: leave, offset_min: -1440, local_time: "19:00"`).
   - Y is a plain clock time ("Friday at 4") → `at` with no `when`.
   - Y is anything else whose time you can only estimate → `at` at your best estimate, with `when` saying what Y really is. The engine treats that time as a stand-in and re-checks it against the timeline, bookings and calendar.
   - Y might never come → add `expect_by` (event or anchor).
3. Write a spec and run `watch add --file spec.json [--page-body body.md] --by <chat|ops|email|job> --request "<the user's exact words>"` (`--by`/`--request` are how the weekly review audits coverage):

```json
{
  "id": "passport-check-before-trip",
  "title": "Check the passport's expiry two days before leaving on the trip",
  "page_id": "watch_passport_check_before_trip",
  "trigger": { "kind": "anchor", "condition": "the user leaves for the trip (a trip abroad)",
               "when": "two days before we fly",
               "anchor": { "source": "travel", "field": "leave", "offset_min": -2880, "local_time": "09:00" } },
  "action": { "notify": "…", "task": { "title": "…", "notes": "…" } },
  "recurrence": "once",
  "context_pages": ["watch_passport_check_before_trip"]
}
```

`condition` is read by a model, so write it the way the user said it, specific enough to reject near-misses. `watch test <id> --type T --summary S` shows the verdict for a hypothetical candidate without storing anything; `watch trips` shows what anchor rules see.

Manage: `watch list [--all] [--own [--untold]]` (shows what each waits on, and a stand-in time a re-check moved), `watch recheck <id> [--subject <key>]` (have the engine look at its timing again on the next tick, e.g. when the user says the plans changed), `watch show <id>` (every decision + firing; a watch that is no longer active also shows its last status change, who made it and why, and an unfired match on it reads `never fired (<status> first)`: `retire` and a once-watch's own firing both leave status `done`, so without that line a watch retired before its time looks like one whose firing went missing), `watch pause|resume|retire <id> [--reason] [--by]`, `watch confirm|reject <id> <subject_key>` (settle a match by hand).

## Jori's own watches

Most watches are the user's: they asked for something later, and `request` holds their words. **Jori also sets watches for itself**: when a task is one Jori can finish or move forward, only not yet, it sets a watch for the date or event and does the work then. Example: a reply is due by a set date, so Jori looks the day after, confirms it, and drafts the chase if it has not come.

| | a watch the user asked for | Jori's own watch |
|---|---|---|
| Carries | `request`: their exact words | `own`: what Jori will do then and why, plus the project task it serves (`own_task`) |
| Action | anything | `agent` only: Jori does the work. `notify`, `task` and `email` are refused, since a reminder to the user is not Jori's own work |
| Ends | as the user said | an `event` or `anchor` one needs `expires_at` |
| Who may move or retire it | the user | Jori: `watch rearm` (looks again later, also after it fired; 12 times at most) and `watch retire` |
| The user knows because | they asked | Jori **tells them once**, in the chat reply or email already going out |

**When to set one.** Jori can do or check the thing itself, and it can only be done, or is only worth doing, on a date or after an event: a refund, a payment or points posting, a delivery, a reply that should have come, bookings opening, a charge that should have stopped. Prefer a fixed time (`at`, with `when` naming the moment it stands for) shortly after the thing is due (the engine does not re-check that time as it does for the user's watches: the agent reads the situation when it fires, and re-arms if it is too early); use an `event` only when the moment cannot be dated. If it can be done now, do it now. If only the user can do it, it is their task, not a watch; a check that helps them can still be a watch beside it ("did the payment post?").

**How.** For a project task, one command writes the watch and links the two:

```bash
P=~/Dev/jori/plugins/projects/bin/projects
$P task watch <pt-id> --at 2027-01-21T14:00:00Z --when "the day after the due date" \
  --do "Look for the reply in the mail and the account. Arrived: close the task with the date. Not arrived: draft the chase and tell the user." \
  --why "The reply is due by a set date; I will confirm it or chase it." --by <who> [--told "<chat | the email>"]
$P task watch <pt-id> --file <spec.json> --why "…"     # event or anchor
$P task watch <pt-id> --link <watch id>                # an existing watch already covers it
```

Without a project task: `watch add --file <spec.json> --own "<what Jori will do then, and why>" --by <who>`. While a linked watch is armed, the overnight lane (`project-work`) leaves the task alone; once the watch is over and the task is still open, the lane picks it up, so nothing is lost if a firing fails.

**Scope.** The same as Jori's own project work: check, read, look up, draft, record. Messages to other people, money, bookings and anything else outward still need the user's yes when the watch fires (`jobs/watch-action.md` § Jori's own watch).

**Telling the user.** One short clause in the message being sent anyway: "I'll check the day after the due date that the reply came, and chase it if it hasn't." Then `--told "chat"` on the command, or `watch told <id> --in "<chat | the email's subject>"`. Never a separate ping for it. `watch list --own --untold` is what nobody has mentioned yet: the overnight work email and the Sunday review carry those.

Both kinds run through the same engine, log and review. `watch stats` counts Jori's own apart (`own`).

## Tracking — how well it works

How well the engine works is tracked, so it can be improved:

- **`watch_events`** (memory-index.db, append-only) records every step: `created`/`updated` (with `origin`), `reconsidered` (reason, decision, new time, rung, the model's reason), `review_failed`, `review_asked`, `trip_gone` (a vanished trip set aside, `replaced` or not), `recheck_requested`, `decided` (verdict, `jev`/`legacy`, ms), `decide_failed`, `asked`, `ask_skipped`, `answered` (yes/no/unclear, minutes to answer), `fired` (actions, delivery `sent`/`suppressed` + the precheck's reason, chat `message_id`, Google `task_id`, minutes late vs `fire_at`), `fire_failed`, `status:*` (retired/paused/expired, by whom, why), `manual:confirmed|rejected`, `feedback` (the user's words), `missed` (a reminder the user says never came).
- **The user's side** is captured by the chat agent: `watch feedback <id> "<the user's words>"` on any reaction to a reminder, `watch miss "<what>"` when one never came, `watch reject` when it fired on the wrong thing. Emoji reactions and task completion are read live from `jori_messages.reaction` and Google Tasks.
- **`watch stats [--days N] [--json]`**: the scorecard. Engine liveness, coverage (`created_by`, active watches missing a `request` quote; Jori's own are counted apart under `own`: armed, fired, moved, not told yet), decision mix, questions, firings (delivered vs suppressed, lateness, never delivered), re-checks (`rechecks`: by reason and decision, failed, asked, trips set aside), reactions, tasks done, feedback, misses, corrections, per-watch next fire.
- **Liveness:** `watchdog.sh` pages the system channel when `last_tick` is over 30 min old while watches are armed (two runs, once a day).
- **Weekly review** (`jobs/watch-review.md`, ops-light): a **coverage audit** reads every message the user sent that week for reminder-type requests and checks each became a watch (creating any missing one), plus a **quality review** of the scorecard. It ships up to 3 fixes through the self-improve tools, appends a trend line to `data/watch-review/history.jsonl`, and emails a short scorecard only when something happened.

## Operations

- Log: `agent/logs/watch.log` (firings, failures, expiries). State: `data/watch-state.json` (mail watermark, travel cache, retry list). Both gitignored with the spool, lock and `watch-mail/`.
- The tick is single-flight (`data/.watch-tick.lock`, stale after 15 min or a dead pid).
- `watch tick --dry-run` runs a pass without acting (decisions are still recorded).
- Backups: the rows live in `memory-index.db`, covered by the hourly `wiki-db-snapshot`; the pages also sync to Supabase via `wiki-cloud-sync`.

## Not yet (deliberately outside the MVP)

- Calendar-anchored rules ("the morning of the dentist") and a `wiki.write` event source.
- Rules proposed from memory ("you usually need a dog sitter when you both travel — want a watch?").
- A per-rule quiet-hours override for genuinely urgent watches.
