#!/bin/bash
# trigger-city-events.sh — the daily location-aware event discovery run
# (bin/city-events tick: stays of a week or more on the travel timeline, each
# city researched once, its sources searched from a month before arrival, a
# weekly email per stay) inside the GUI session: its model calls run on the
# Max subscription, which cron cannot authenticate. cron → launchd
# ai.claude.city-events → bin/city-events tick. No agent/local/config/city-events.json:
# the tick exits at once.
source "$(dirname "$0")/lib/launchd-kick.sh"
launchd_kick ai.claude.city-events city-events
