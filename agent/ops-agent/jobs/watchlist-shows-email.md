# WATCHLIST SHOWS EMAIL (weekly, Sundays — only when there's something to say)

One email a week about shows (the owner wants emails on new shows and seasons being added
to the together and solo watch lists, similar to the movies):
- **New seasons, every episode out:** each season of a show on the together or solo list that
  finished dropping since the last email (its finale date, or premiere date for an all-at-once
  drop, per `watchlist-season-check`'s `fully_dropped`). Compact rows: season poster, episodes,
  where, the past seasons' IMDb average, how far they've watched, synopsis, IMDb + trailer.
- **New shows:** every show added that week to the together or solo list, best rated first, as
  full cards (photos, cast, reviews, why they'll like it), same as the daily intro email.

Dispatched by `agent/scripts/trigger-watchlist-shows-email.sh` (cron, Sundays 05:26 local) to
ops-light — **only when the trigger's code gate finds something**. Shows on the partner's own
list and documentaries stay in the daily `watchlist-intro-email`.

## Step 1 — launch it detached, then end your turn

**Run this Bash call with the sandbox disabled (`dangerouslyDisableSandbox: true`)**.

```bash
bin/job-run --name watchlist-shows-email --tier ops -- \
  bash agent/scripts/watchlist-shows-email-run.sh
```

That is the whole job. No waiting, no `--notify-task`; a one-line ack is enough.

## What the run does — `bin/watchlist-intro-email --shows`

1. **Select shows:** pending `watch_titles` rows of kind `show` with audience `together` or `solo`
   (same 30-day / not-introduced rules as the daily email), IMDb rating first, at most 12.
2. **Select seasons:** `selectNewSeasons` (`lib/watch-intro.mjs`) over a 14-day window, minus the
   seasons already emailed (`data/watch-discover/seasons-emailed.json`, `<title id>:<n>` → sent
   at). Season 1, seasons already watching/watched, rejected/dropped shows are left out.
3. One `claude -p` call for the show cards' prose (as the daily email); seasons get no prose.
4. Deliver via `lib/digest-deliver.mjs` (email + pointer + push), then stamp
   `intro_emailed_at` on the shows and the seasons in `seasons-emailed.json`.
5. Silent when both are empty.

## On request: a catch-up

`watchlist-intro-email --shows --resend-days 90 --brief` sends a brief summary of the shows added
and seasons that finished dropping in the last 90 days, as compact rows with no writeups
(ignores what was already emailed). Add `--dry-run` to write the HTML to `$TMPDIR` instead.

## Guardrails

- Read-only on the list except the `intro_emailed_at` stamp. Never adds titles.
- The hum's `watchlist` lane separately brings up the next season of a watched show when it is
  fully out (`readyNextSeasons`); the email does not replace that ping.
