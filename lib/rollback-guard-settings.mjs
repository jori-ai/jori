// rollback-guard-settings — the PreToolUse hook block that wires
// bin/rollback-guard (D2, 2026-10-22), bin/secrets-guard (2026-11-15),
// bin/help-guard and bin/gmail-draft-guard into a Jori `claude -p` session. The supervisors merge it into
// the per-session --settings JSON, so it binds Jori's own sessions only; the
// user's interactive sessions are untouched. The node binary is pinned to the
// one running the supervisor, so the hook does not depend on the child's PATH.

import path from "node:path";
import { REPO_ROOT as ROOT } from "./root.cjs";

export function gitGuardHooks({ node = process.execPath, root = ROOT } = {}) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // lang-regex-ok: POSIX shell single-quote escaping of a file path
  return {
    PreToolUse: [{
      matcher: "Bash",
      hooks: [{ type: "command", command: `${q(node)} ${q(path.join(root, "bin/rollback-guard"))}`, timeout: 60 }],
    }, {
      // The secrets guard rides along with every Jori session that gets the
      // git guard: an agent reading .env / the secrets dirs / `op` / the
      // keychain itself (lib/secrets-guard.mjs, docs/agent-secrets.md).
      matcher: "Bash|Read|Grep|Glob|Edit|Write",
      hooks: [{ type: "command", command: `${q(node)} ${q(path.join(root, "bin/secrets-guard"))}`, timeout: 15 }],
    }, {
      // The help guard: `<tool> --help` on a bin/ tool with no help of its own
      // would run it for real (lib/help-guard.mjs).
      matcher: "Bash",
      hooks: [{ type: "command", command: `${q(node)} ${q(path.join(root, "bin/help-guard"))}`, timeout: 5 }],
    }, {
      // The draft guard: a Gmail draft is written only through gmail-action,
      // whose every draft (new or updated) is checked; the connector's
      // create/update_draft and `gog gmail drafts create|update` are refused
      // (lib/gmail-draft-guard.mjs).
      matcher: "Bash|mcp__.*[Gg]mail.*__(create|update)_draft",
      hooks: [{ type: "command", command: `${q(node)} ${q(path.join(root, "bin/gmail-draft-guard"))}`, timeout: 5 }],
    }],
  };
}
