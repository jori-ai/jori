#!/bin/bash
# trigger-venue-report.sh — run the installation's scheduled venue reports
# (bin/venue-report, one per name in agent/local/config/venue-report.json)
# inside the GUI session: the ranking and web-search calls run on the Max
# subscription, which cron cannot authenticate. cron → launchd
# ai.claude.venue-report → bin/venue-report-run. No report configured: nothing runs.
source "$(dirname "$0")/lib/launchd-kick.sh"
launchd_kick ai.claude.venue-report venue-report
