#!/usr/bin/env bash
# trigger-call-log.sh — log every call the user hosts on Zoom (jobs/call-log.md).
#
# No cron line of its own: an installation runs it from a recurring tick (e.g.
# trigger-context-sync.sh's */30 one, through its _ext/context-sync-tick.sh hook).
#
# From cron (no argument): code only. Also picks the day's follow-up of open
# action items (`call-log followup`) and, only when one is due, dispatches the
# turn that checks them and writes the message (jobs/call-log.md § The
# follow-up turn).
# `call-log pending` reads Zoom's list of
# the user's room(s) and the Zoom summary emails (keys from secrets and .env,
# no Claude). Only when a call waits to be logged does it kick the on-demand
# launchd agent ai.claude.call-log; the first kick installs it from the repo
# plist (lib/launchd-kick.sh). A kick while a sync is running is a no-op.
#
# Under launchd (--run): the model step needs the Max login, which only the GUI
# session can read. No Claude call without a verified Max login (CLAUDE.md §
# Auth Model): a failed check skips the sync, the calls stay waiting for the
# next tick, and nothing pages (watchdog.sh owns Max-auth outage alerts; it
# reads this check's result from data/max-auth-probe.json).
export PATH="/opt/homebrew/bin:$HOME/.local/node/bin:$PATH"
source "$(dirname "$0")/lib/root.sh"   # JORI_INSTALL_TOOLS, JORI_NODE
LOG="$JORI_INSTALL_TOOLS/data/logs/call-log.log"
BIN="$JORI_INSTALL_TOOLS/bin"
TIMEOUT="$(command -v timeout || command -v gtimeout || echo /opt/homebrew/bin/timeout)"
mkdir -p "$(dirname "$LOG")"
log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $1" >> "$LOG"; }

if [ "${1:-}" = "--run" ]; then
  source "$(dirname "$0")/lib/max-auth-guard.sh"
  source "$(dirname "$0")/lib/max-auth-probe.sh"
  max_auth_scrub
  if ! max_auth_check "${CLAUDE_BIN:-$HOME/.local/bin/claude}"; then
    max_auth_from_ssh || max_auth_probe_record 0 "$MAX_AUTH_SUMMARY" call-log
    log "call-log sync skipped: Max login check failed ($MAX_AUTH_SUMMARY); the calls wait for the next tick"
    exit 0
  fi
  max_auth_from_ssh || max_auth_probe_record 1 "$MAX_AUTH_SUMMARY" call-log
  # Capped well under the sync lock's 30-minute staleness, so a hung Zoom read cannot hold it.
  exec "$TIMEOUT" --kill-after=30s 20m "$JORI_NODE" "$BIN/call-log" sync
fi

source "$(dirname "$0")/lib/launchd-kick.sh"
"$TIMEOUT" --kill-after=10s 90s "$JORI_NODE" "$BIN/call-log" pending --quiet >> "$LOG" 2>&1
rc=$?
case $rc in
  0) launchd_kick ai.claude.call-log call-log ;;
  3) ;;  # nothing waits
  *) log "call-log pending failed (exit $rc); the next tick tries again" ;;
esac
# The daily follow-up of open action items (lib/call-actions.mjs): code picks what is due and claims
# the day (at most one, after 9:00); the words are the turn's. call-log has no row in job-routing.json,
# so it goes to the ops tier, which has the tools to check the records.
source "$(dirname "$0")/lib/webhook-auth.sh"   # dispatch_or_skip
"$TIMEOUT" --kill-after=10s 30s "$JORI_NODE" "$BIN/call-log" followup --quiet >> "$LOG" 2>&1
rc=$?
case $rc in
  0) if dispatch_or_skip '{"job": "call-log", "task": "FOLLOW-UP: action items from calls are due a follow-up today. Do § The follow-up turn, nothing else in this playbook."}' call-log; then
       log "follow-up turn dispatched"
     else
       "$JORI_NODE" "$BIN/call-log" followup --release >> "$LOG" 2>&1
       log "follow-up turn not dispatched (no healthy supervisor); the next tick tries again"
     fi ;;
  3) ;;  # none due today
  *) log "call-log followup failed (exit $rc); the next tick tries again" ;;
esac
exit 0
