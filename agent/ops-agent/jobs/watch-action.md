# watch-action — carry out a watch that just fired

**Dispatched by** `lib/watches.mjs` (`watch tick`, kicked by the hum-sense daemon) when a watch whose action includes `agent` fires. Routed to ops-light (`job-routing.json` → `watch-action`, Sonnet). The task text carries the watch id, its memory pages, the condition, what happened, and the instruction. System design: `system/watch.md`.

A watch is a standing instruction the user gave ("when X happens, do Y"), or one Jori set for itself: then the task text says `Set by: Jori itself`, and § Jori's own watch applies on top of these steps. The engine already decided that X happened (Jev / Sonnet, or the user confirmed it). Your job is Y.

## Steps

1. **Read memory first.** The dispatch opens with a `<memory-brief>` (the user's recent answers, the live projects by page id, the standing rules for watches): use it before any search. Then `wiki_read` every page listed under "Memory pages". The watch page holds the user's exact words; the linked pages hold the context the instruction assumes (who, where, which addresses, what was already done). Run `recall "<topic>"` if the instruction refers to something the pages don't cover.
2. **Check it is still needed.** If the records show the thing is already done (a sent email, a closed case, a cancelled trip), do not act. Say so in one line to the user only if they'd otherwise expect something, and stop.
3. **Do the instruction**, within every rule in `agent/CLAUDE.md`:
   - Messages to the user: `jori-send-curl --intent watch:<watch id> --evidence-as-of live "<text>"` (precheck stays on). Write it as a person (Rule #0): what happened, why it matters, the one next step.
   - **Anything outward-facing on the user's behalf (an email to a third party, a message to anyone else, a purchase, a calendar invite) needs the user's explicit ask.** A watch instruction that says "remind me to send X" is a reminder, not permission to send X. If the instruction itself explicitly says to send something on the user's behalf, that quote is the authorization; otherwise draft it and ask.
   - Tasks: the user's list holds only what only they can do, what they asked for, and what they put there. Add one only when the watch's words ask for it. First look for the same to-do still open (`gog tasks list @default -a "$(node ~/Dev/jori/lib/instance.cjs owner_email)" --json`) and don't add it twice; a watch can fire many times. Then `gog tasks add @default -a "$(node ~/Dev/jori/lib/instance.cjs owner_email)" --title "…" --notes "…"`.
4. **Log back to memory.** The engine already appended a "fired" line to the watch page. If you did something beyond that, append one more line to the page's `## Watch log` (`wiki save`), dated, saying what you did.
5. **Never** change a watch the user asked for (retire, edit, re-arm) unless the user says so; `watch retire <id>` is the chat agent's call on the user's word. Jori's own watch is yours to settle, below.

## Jori's own watch

Jori set this one to do or check something once its time came (`system/watch.md` § Jori's own watches). `Why` says what it is for; `Project task` is the task it serves (`~/Dev/jori/plugins/projects/bin/projects task list --json`, and read its project page). Do the work now, yourself, and **settle it**: never leave it fired with nothing decided.

**Scope:** check, read, look up, draft, record. No message to another person, no money, no booking, no form, nothing anyone else sees: when the next step is one of those, draft it and ask the user in the message below.

Work from evidence read now (the mail, the account, the site, the records), not from what the page said when the watch was set. "I could not check" is not "it did not happen": a source you could not read means look again, and say so if it keeps failing.

Then exactly one of:
- **It is settled** (the refund came, the charge stopped, the delivery arrived): `projects task done <pt-id> --note "<what shows it, with its date>" --by watch-action`. For work Jori made (a draft, a comparison), use `projects task work-result` as `plugins/projects/jobs/project-work.md` Step 4 says. Tell the user only if they are waiting to hear, or money or a deadline turned on it; otherwise the note is enough.
- **Not yet, and waiting is still fine:** `watch rearm <watch id> --at <ISO time> --reason "<what is not settled>" --by watch-action`. Pick the next moment something could have changed, and stay ahead of any deadline (a dispute window, an expiry). No message, unless the new date changes what they expect: then one line.
- **It went wrong, or it needs the user** (not refunded, still billed, bookings are open): one message: what you found, what you already did (the draft, the number to call), and the one thing only they can do. Keep Jori's part alive with a `rearm` to check it was resolved. If it now takes a real task from the user, propose it (`projects task add --owner user … --rationale … --due-why …`, no `--asked`).
- **It no longer matters** (cancelled, done another way): `watch retire <watch id> --by watch-action --reason "<why>"` and `projects task drop <pt-id> --note "<why>"` when the task is Jori's.

A task that belongs to the user is closed only on clear evidence that it is done; otherwise leave it and tell them what you found.
