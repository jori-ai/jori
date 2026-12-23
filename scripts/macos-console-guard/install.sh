#!/bin/bash
# Install (or remove) jori-console-guard, a root LaunchDaemon that reboots an
# always-on Mac when its auto-login GUI session has ended. See the header of
# jori-console-guard and docs/installer.md.
#
#   sudo scripts/macos-console-guard/install.sh            install / update
#   sudo scripts/macos-console-guard/install.sh --uninstall
#        scripts/macos-console-guard/install.sh --status
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BIN=/usr/local/libexec/jori-console-guard
PLIST=/Library/LaunchDaemons/ai.jori.console-guard.plist
LABEL=ai.jori.console-guard

case "${1:-}" in
  --status)
    if [ -f "$PLIST" ]; then echo "installed: $PLIST"; else echo "not installed"; fi
    echo "auto-login user: $(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null || echo '(none: the guard stays idle)')"
    echo "console user: $(stat -f %Su /dev/console)"
    echo "window server ports: $(cat /var/db/jori-console-guard/ports-status 2>/dev/null || echo "(no reading yet)")"
    [ -f /var/db/jori-console-guard/gave-up ] && echo "GAVE UP rebooting: auto-login brought no session back twice"
    tail -5 /var/log/jori-console-guard.log 2>/dev/null || true
    exit 0 ;;
esac

[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
[ "$(uname)" = Darwin ] || { echo "macOS only" >&2; exit 1; }

launchctl bootout "system/$LABEL" 2>/dev/null || true
if [ "${1:-}" = --uninstall ]; then
  rm -f "$PLIST" "$BIN"
  rm -rf /var/db/jori-console-guard
  echo "removed $LABEL"
  exit 0
fi

mkdir -p "$(dirname "$BIN")"
install -o root -g wheel -m 755 "$HERE/jori-console-guard" "$BIN"
install -o root -g wheel -m 644 "$HERE/ai.jori.console-guard.plist" "$PLIST"
launchctl bootstrap system "$PLIST"
echo "installed $LABEL (runs every 60s; log: /var/log/jori-console-guard.log)"
if ! defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser >/dev/null 2>&1; then
  echo "note: auto-login is off, so the guard stays idle until you turn it on (System Settings → Users & Groups)"
fi
