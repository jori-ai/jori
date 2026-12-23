# global-pause.sh — is a `jori pause` in force? (lib/global-pause.cjs)
#
#   source global-pause.sh
#   if jori_paused; then echo "skip: $JORI_PAUSE_LINE"; exit 0; fi
#
# Returns 0 when paused (JORI_PAUSE_LINE says until when), 1 when not. Pure
# shell (no node: it runs before every fork): reads `until_epoch` from
# data/.jori-paused; a file without one (unreadable) counts for 24 hours from
# its mtime, like the library. Anything it cannot read means "not paused", so a
# broken check never stops Jori. JORI_PAUSE_EXEMPT=1 exempts the process.

_JORI_PAUSE_KERNEL="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

jori_paused() {
  JORI_PAUSE_LINE=""
  [ "${JORI_PAUSE_EXEMPT:-}" = "1" ] && return 1
  local f="${JORI_PAUSE_FILE:-${JORI_INSTALL_TOOLS:-${JORI_HOME:-$_JORI_PAUSE_KERNEL}}/data/.jori-paused}"
  [ -f "$f" ] || return 1
  local until now mtime
  until="$(grep -oE '"until_epoch": *[0-9]+' "$f" 2>/dev/null | head -n1 | grep -oE '[0-9]+$')"
  case "$until" in *[!0-9]*) until="" ;; esac
  if [ -z "$until" ]; then
    # BSD stat (macOS) first; GNU `stat -f` means something else, so check the shape.
    mtime="$(stat -f %m "$f" 2>/dev/null)"
    case "$mtime" in ''|*[!0-9]*) mtime="$(stat -c %Y "$f" 2>/dev/null)" ;; esac
    case "$mtime" in ''|*[!0-9]*) return 1 ;; esac
    until=$((mtime + 86400))
  fi
  now="$(date +%s)"
  [ "$now" -lt "$until" ] 2>/dev/null || return 1
  JORI_PAUSE_LINE="paused until $(date -r "$until" '+%Y-%m-%d %H:%M' 2>/dev/null || date -d "@$until" '+%Y-%m-%d %H:%M' 2>/dev/null || echo "$until")"
  return 0
}
