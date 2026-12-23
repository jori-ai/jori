#!/usr/bin/env bash
# launchd-kick.sh — run a scripted job inside the GUI session from a cron line.
#
# The scripted jobs (event-watch lanes, morning-digest-run, newsletter-digest-run,
# and the installation's own *-run scripts) make one tool-less `claude -p` judgment
# on the Max subscription. `claude -p` can only read the Max credential from the
# login keychain inside the GUI (Aqua) session — from cron it prints "Not logged
# in" and exits 0 (agent/CLAUDE.md § Effort Policy). So the schedule stays in cron (and in
# clock-jobs.json, for local-time jobs like morning-digest), and cron hands the
# run to an on-demand launchd user agent with `launchctl kickstart` — the same
# mechanism watchdog.sh already uses.
#
# No `-k`: if a run is still going, a second kick is a no-op rather than a kill.
#
# SELF-INSTALL. A change that moves a job onto a new agent lands its plist in
# agent/launch-agents/, but nothing else copies it into
# ~/Library/LaunchAgents, so the agent stays inert until someone hand-installs
# it (runs fail "Could not find service" and the System tab gets "<job> did not
# run: its launchd agent is not loaded … Install it with: cp …").
# So a failed kick installs the repo plist itself (launchd_ensure_installed)
# and kicks once more; the page goes out only when that fails too. Only an
# on-demand agent (runs when kicked, nothing else) is installed this way. A copy already
# in ~/Library/LaunchAgents that is not loaded was booted out on purpose (launchd
# loads every plist there at login), and is left alone.
# Test: tests/launchd-kick-self-install.test.mjs.
#
# Usage (from a trigger script):
#   source "$(dirname "$0")/lib/launchd-kick.sh"
#   launchd_kick ai.claude.example-watch example-watch

# The kernel's repo plists are templates (__JORI_HOME__ / __JORI_TOOLS__ / __HOME__): an install
# renders them (lib/launchd-render.sh), never copies them verbatim.
source "$(dirname "${BASH_SOURCE[0]}")/launchd-render.sh"
# (Missing helper, e.g. a copied-out lib: never paused.)
if [ -f "$(dirname "${BASH_SOURCE[0]}")/global-pause.sh" ]; then source "$(dirname "${BASH_SOURCE[0]}")/global-pause.sh"; else jori_paused() { return 1; }; fi
# The installation's kernel tree (root.sh, in a subshell: nothing leaks).
_LAUNCHD_KICK_TOOLS="$(source "$(dirname "${BASH_SOURCE[0]}")/root.sh" && printf '%s' "$JORI_INSTALL_TOOLS")"

# launchd_ensure_installed <label> [job] — 0 if the agent is loaded on return.
# Sets LAUNCHD_INSTALL_ERR (why an install failed) and LAUNCHD_INSTALLED (1 when
# this call installed it) for the caller.
launchd_ensure_installed() {
  local label="$1" job="${2:-$1}"
  local logfile="$_LAUNCHD_KICK_TOOLS/agent/logs/watchdog.log"
  local domain="gui/$(id -u)"
  local src="$_LAUNCHD_KICK_TOOLS/agent/launch-agents/$label.plist"
  local dst="$HOME/Library/LaunchAgents/$label.plist"
  local out
  LAUNCHD_INSTALL_ERR="" LAUNCHD_INSTALLED=""
  launchctl print "$domain/$label" >/dev/null 2>&1 && return 0
  [ -f "$src" ] || return 1
  if [ -e "$dst" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] launchd agent $label is in ~/Library/LaunchAgents: present but not loaded — leaving it (booted out on purpose?)" >> "$logfile"
    return 1
  fi
  if ! plutil -lint "$src" >/dev/null 2>&1 || [ "$(plutil -extract Label raw "$src" 2>/dev/null)" != "$label" ]; then
    LAUNCHD_INSTALL_ERR="the repo plist $label.plist does not lint or its Label is not $label"
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ERROR: not installing $label: $LAUNCHD_INSTALL_ERR" >> "$logfile"
    return 1
  fi
  # On-demand agents only. One that would also start by itself (at load, kept
  # alive, on a schedule or a watch) is installed by whoever wrote it, never by a kick.
  local key val
  for key in RunAtLoad KeepAlive StartCalendarInterval StartInterval WatchPaths QueueDirectories StartOnMount; do
    val=$(plutil -extract "$key" raw "$src" 2>/dev/null) || continue
    [ "$val" = "false" ] && continue
    LAUNCHD_INSTALL_ERR="the repo plist $label.plist would start by itself ($key), so it is installed by hand, not by a kick"
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ERROR: not installing $label: $LAUNCHD_INSTALL_ERR" >> "$logfile"
    return 1
  done
  if ! out=$(mkdir -p "$HOME/Library/LaunchAgents" 2>&1 && launchd_render_plist "$src" "$dst" 2>&1 \
      && launchctl bootstrap "$domain" "$dst" 2>&1); then
    # Not left behind: a copy that is present but not loaded reads as booted out on purpose.
    rm -f "$dst"
    out="${out//$'\n'/ }"
    LAUNCHD_INSTALL_ERR="${out:0:200}"
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ERROR: installing launchd agent $label failed: $LAUNCHD_INSTALL_ERR" >> "$logfile"
    return 1
  fi
  LAUNCHD_INSTALLED=1
  echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] installed launchd agent $label from the repo (it was added but never installed)" >> "$logfile"
  return 0
}

# launchd_run_direct <label> [job] — a host without launchd (Linux): run the
# agent's program straight from here. The keychain that makes macOS go through
# launchd doesn't exist there; Claude Code's login is a file cron can read.
# One copy at a time, like kickstart without -k (launchd-run-direct.mjs).
launchd_run_direct() {
  local label="$1" job="${2:-$1}"
  local logfile="$_LAUNCHD_KICK_TOOLS/agent/logs/watchdog.log"
  local src="$_LAUNCHD_KICK_TOOLS/agent/launch-agents/$label.plist"
  local node="${JORI_NODE:-$(command -v node || echo /opt/homebrew/bin/node)}"
  local out
  if [ ! -f "$src" ]; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ERROR: no agent/launch-agents/$label.plist to run" >> "$logfile"
    return 1
  fi
  if out=$(launchd_render_plist "$src" - | "$node" "$(dirname "${BASH_SOURCE[0]}")/launchd-run-direct.mjs" "$label" "$_LAUNCHD_KICK_TOOLS/data/locks" 2>&1); then
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ran $label directly (no launchd on this host): $out" >> "$logfile"
    return 0
  fi
  echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ERROR: running $label directly failed: ${out//$'\n'/ }" >> "$logfile"
  return 1
}

launchd_kick() {
  local label="$1" job="${2:-$1}"
  local logfile="$_LAUNCHD_KICK_TOOLS/agent/logs/watchdog.log"
  local out note=""
  # `jori pause` (lib/global-pause.cjs): no new scripted job while paused.
  if jori_paused; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] not kicking $label: Jori is $JORI_PAUSE_LINE" >> "$logfile"
    return 0
  fi
  if [ "$(uname -s)" != "Darwin" ]; then
    launchd_run_direct "$label" "$job"
    return $?
  fi
  if out=$(launchctl kickstart "gui/$(id -u)/$label" 2>&1); then
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] kicked launchd agent $label" >> "$logfile"
    return 0
  fi
  echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ERROR: launchctl kickstart $label failed: $out" >> "$logfile"
  # No GUI login session at all (the console user logged out, or macOS closed the
  # session): the domain gui/<uid> does not exist, so every agent is gone, not just
  # this one. Nothing can be kicked or installed until someone logs in, and the
  # "is not loaded ... Install it with" page below would send the reader to the wrong
  # fix. The watchdog's process-manager page (watchdog.sh) owns this outage: log, no page.
  # Test: tests/launchd-kick-self-install.test.mjs ("no GUI login session").
  # Both signs together (error 125 on the kick, and the domain itself unreadable), so a
  # transient failure of the `print` alone never swallows a real "not installed" page.
  if [[ "$out" == *"125:"* ]] && ! launchctl print "gui/$(id -u)" >/dev/null 2>&1; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] no GUI login session (launchd domain gui/$(id -u) does not exist): $label cannot be kicked or installed until someone logs in at the console; not paging, the watchdog's process-manager page covers it" >> "$logfile"
    return 1
  fi
  # Added in the repo but never installed: install it, kick once more.
  if launchd_ensure_installed "$label" "$job"; then
    if out=$(launchctl kickstart "gui/$(id -u)/$label" 2>&1); then
      if [ -n "$LAUNCHD_INSTALLED" ]; then note=" (after installing it)"; else note=" (second try)"; fi
      echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] kicked launchd agent $label$note" >> "$logfile"
      return 0
    fi
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ERROR: launchctl kickstart $label failed again: $out" >> "$logfile"
  fi
  [ -z "${LAUNCHD_INSTALL_ERR:-}" ] || note=" (Installing it automatically failed: $LAUNCHD_INSTALL_ERR)"
  # How alerts name this machine: the instance's host_label (lib/instance.sh;
  # "the host" by default).
  [ -n "${JORI_HOST_LABEL:-}" ] || source "$(dirname "${BASH_SOURCE[0]}")/instance.sh"
  # A job reporting its own failure (class 5, agent/CLAUDE.md § Outbound Precheck).
  # geo-gate-ok: system-channel infra note about a missing launchd agent, not an event recommendation.
  "$_LAUNCHD_KICK_TOOLS/bin/jori-send-curl" --channel system --skip-precheck --intent "$job" \
    "$job did not run: its launchd agent $label is not loaded on ${JORI_HOST_LABEL:-the host}. Install it with: ${_LAUNCHD_KICK_TOOLS/#$HOME/~}/agent/launch-agents/install.sh $label (renders agent/launch-agents/$label.plist into ~/Library/LaunchAgents and bootstraps it)$note" \
    > /dev/null 2>&1 || true
  return 1
}

# launchd_kick_login_session <label> <job> <script> — for a script (path under the
# kernel tree) with no plist in agent/launch-agents that must run in the logged-in
# session, e.g. because it drives an app over Apple events. The on-demand agent is
# written from the template below on first use; it runs "<script> --run".
# Test: tests/photos-daily-rerender-dispatch.test.mjs.
launchd_kick_login_session() {
  local label="$1" job="$2" script="$3"
  local logfile="$_LAUNCHD_KICK_TOOLS/agent/logs/watchdog.log"
  local dst="$HOME/Library/LaunchAgents/$label.plist" tpl out
  if [ "$(uname -s)" != "Darwin" ]; then
    jori_paused && return 0
    /bin/bash "$_LAUNCHD_KICK_TOOLS/$script" --run
    return $?
  fi
  if [ ! -e "$dst" ]; then
    tpl=$(mktemp) || return 1
    # bash stays the job's own process (the "; exit"), so macOS judges library
    # access by the same program as the other bash-run agents.
    cat > "$tpl" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>__JORI_TOOLS__/bin/cron-run --label ${job} -- /bin/bash __JORI_TOOLS__/${script} --run; exit \$?</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>__HOME__</string>
    <key>PATH</key><string>__HOME__/.local/bin:__HOME__/.local/node/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:__JORI_TOOLS__/bin</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
  <key>WorkingDirectory</key><string>__JORI_HOME__</string>
  <key>RunAtLoad</key><false/>
  <key>KeepAlive</key><false/>
  <key>StandardOutPath</key><string>__JORI_HOME__/data/logs/${job}.log</string>
  <key>StandardErrorPath</key><string>__JORI_HOME__/data/logs/${job}.log</string>
</dict>
</plist>
PLIST
    if ! out=$(mkdir -p "$HOME/Library/LaunchAgents" 2>&1 && launchd_render_plist "$tpl" "$dst" 2>&1 \
        && launchctl bootstrap "gui/$(id -u)" "$dst" 2>&1); then
      # Not left behind, so the next run tries again.
      rm -f "$dst" "$tpl"
      echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] ERROR: installing launchd agent $label failed: ${out//$'\n'/ }" >> "$logfile"
      return 1
    fi
    rm -f "$tpl"
    echo "$(date '+%Y-%m-%d %H:%M:%S') [$job] installed launchd agent $label" >> "$logfile"
  fi
  launchd_kick "$label" "$job"
}
