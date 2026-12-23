"use strict";
// wiki-guard — pages an unattended memory pass may never touch, refused in code
// by bin/wiki (not only asked for in the playbook).
//
// Two callers are unattended:
//   the dream's clean-up, which signs `--by dream-cleanup:<date>`: no save,
//     delete or supersede of a protected page;
//   any command inside a dream run (JORI_WIKI_GUARD=dream, set by
//     trigger-dream.sh): no delete or supersede of a protected page, whatever
//     it signs as.
// A person or an ordinary command is not limited here. Deletes are soft either
// way: the last revision stays in page_revisions (`wiki history`).

// The episodic record, work records, and watch pages (a watch rule points at
// its page). pin_locked pages are protected as well.
const PROTECTED_TYPES = new Set(["day", "week", "month", "work", "watch"]);
const CLEANUP_BY = "dream-cleanup";

/** Why `op` (save | delete | supersede) on this page is refused, or null. */
function refusal(page, op, { by = "", env = process.env } = {}) {
  const cleanup = String(by).startsWith(CLEANUP_BY);
  const dreaming = env.JORI_WIKI_GUARD === "dream";
  if (!cleanup && !(dreaming && op !== "save")) return null;
  if (!page) return null;
  if (page.pin_locked) return `${page.id} is pin_locked`;
  if (PROTECTED_TYPES.has(page.type || "")) return `${page.id} is a ${page.type} page`;
  return null;
}

module.exports = { PROTECTED_TYPES, CLEANUP_BY, refusal };
