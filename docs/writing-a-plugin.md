# Writing a plugin

Every feature of Jori is a plugin: a folder with a `plugin.json` manifest and
everything the feature needs. A plugin can be turned on, turned off, installed
and removed without touching the rest of Jori. The design is in
`system/plugins.md`; this page is the how-to.

## 1. Create it

```bash
jori plugin new tide-check --title "Tide check"                  # a command, its test, settings, a README
jori plugin new tide-check --schedule "10 6 * * *"               # …and a daily schedule that runs the command
jori plugin new tide-check --job                                 # …and a playbook the ops agent runs
jori plugin new tide-check --approval send-alert                 # …and an action that runs only after Face ID
jori plugin new tide-check --local                               # this installation's own (private overlay)
```

This copies `plugins/_template/` to `plugins/tide-check/` (or
`agent/local/plugins/tide-check/` with `--local`):

```
plugins/tide-check/
  plugin.json             the manifest
  README.md               what it does, how to turn it on, its settings
  bin/tide-check          the command (node; reads its settings with localConfig)
  config.defaults.json    default settings, copied to agent/local/config/tide-check.json on first enable
  tests/tide-check.test.mjs
  jobs/tide-check.md      with --job: the playbook
```

A new plugin starts **off**. Nothing runs until you turn it on.

**Generic or local?** A plugin goes in `plugins/` when any installation could
use it as it is: no names, places, accounts or private paths in its files
(`bin/kernel-guard` checks this before a commit). When it is about this
installation's own people, businesses or accounts, use `--local`: it goes in
`agent/local/plugins/`, which is private and never published.

## 2. Fill in the manifest

```json
{
  "name": "tide-check",
  "title": "Tide check",
  "description": "Checks the tide before your beach days and tells you the best window.",
  "version": "0.1.0",
  "default": "disabled",
  "requires": { "plugins": [], "bins": ["bin/apple-weather"], "commands": ["curl"], "env": ["TIDES_API_KEY"] },
  "config": { "name": "tide-check" },
  "settings": ["places"],
  "schedules": [
    { "label": "tide-check", "cron": "10 6 * * *", "run": "{node} bin/tide-check", "log": "agent/logs/tide-check.log" }
  ],
  "launchd": [],
  "jobs": { "tide-check": { "routing": { "target": "ops-light", "model": "sonnet", "effort": "low" }, "task": { "description": "…" } } },
  "provides_bins": ["tide-check"],
  "services": [{ "name": "Tides API", "does": "Tide tables", "group": "Places and travel", "env": ["TIDES_"] }]
}
```

| Field | What it does |
|---|---|
| `name` | Lowercase letters, digits, dashes. Same as the folder. |
| `title`, `description` | What people see on the control room's Plugins page. Write them from the user's side. |
| `default` | `disabled` for anything a new installation should opt into; `enabled` only for what every installation needs. |
| `requires` | `plugins` that must be on first, `bins` (files in the install), `commands` (on PATH), `env` (`.env` keys). Turning the plugin on is refused while any is missing, and the Plugins page lists what is missing. |
| `config.name` | The plugin's settings file, `agent/local/config/<name>.json`. `config.defaults.json` seeds it. Add `"schedules": true` to let the installation keep its own schedule times in that file (a `schedules` list there), so personal times stay out of a published manifest. |
| `settings` | Other settings files that belong to this plugin, shown on its card. |
| `schedules` | Cron schedules. `run` is relative to the plugin (`bin/…`) and becomes a `cron-run --label <label>` line with `log` appended to; `command` is used verbatim instead. Placeholders: `{node}` (the installation's node), `{sysnode}`, `{sysbin}`, `{root}` (the install), `{home}`. `paused: "XPAUSE"` adds a line paused under that family. |
| `launchd` | `{ "label": "…", "file": "x.plist" }` renders `launchd/x.plist` (a template with `__JORI_HOME__`, `__JORI_TOOLS__`, `__HOME__`) into `~/Library/LaunchAgents`. Use launchd, not cron, for anything that runs `claude -p` (cron cannot read the Max sign-in). |
| `jobs` | Playbooks in the plugin's `jobs/` folder, with their routing (which agent, model, effort) and their task-registry entry (`task`: a `description`, and `phrases` that let `jori tasks match` find it from a request). Dispatch with `jori dispatch <job>`, `jori tasks run <job> [--task "this request"]`, or from a trigger. A job whose playbook drives the ops agent's `chrome-devtools` MCP adds `"chrome": true` (only the ops supervisor loads Chrome, so this pins it there). |
| `cron_tags` | Crontab lines your plugin's own code writes and removes (a one-off reminder), marked with a comment tag. The manager leaves them alone while the plugin is on and removes them when it is turned off. |
| `runtime/` | A folder with `manifest.json` + `index.mjs` adds MCP tools and skills to the agents while the plugin is on (`agent/plugins/loader.mjs`). |
| `pages` | A web page the plugin serves from the memory site: `{ "module": "web/routes.mjs", "title", "hostname"? }`. See "A page of its own" below. |
| `approvals` | Actions that run only after the user approves them with Face ID: `{ "<action>": { "title", "run", "ttl_minutes", "timeout_seconds" } }`. See "Actions that need your approval" below. |
| `self_status` | A module (`lib/<name>.mjs`) exporting `collect({ now, root, match })` that returns `{ items, unknown, extra }` in `lib/self-status.mjs`'s item shape (optional `owner`, `due`). While the plugin is on, `jori status --work` and the `self_status` tool include what it reports, so Jori's own work kept by the plugin is never invisible. Read-only and fast (well under a second). |
| `services` | Outside services the plugin uses, for the control room's Services page. |
| `provides_bins` | Commands in `bin/`. They must not also exist in the core `bin/`. |
| `core` | Only for Jori's own upkeep: always on, cannot be turned off or removed. |
| `files`, `adopted_jobs` | Used while moving an existing feature in: files and playbooks it owns where they already are. A new plugin keeps everything in its own folder instead. |

## 3. Write the code

- **Settings:** read them with `localConfig("<name>", DEFAULTS)` from
  `lib/instance.cjs`; every key needs a default in code, and a sentence in
  `config.defaults.json`'s `_doc`. They appear on the plugin's card and can be
  edited in the control room.
- **Identity, time zone, ports, models:** `instance()`, `instanceValue("tz")`,
  `lib/ports.cjs`, `lib/models.cjs`. Never write a name, email, city, port or
  model id into code: `bin/control-scan` reports them.
- **Paths:** reach kernel code by path from the plugin
  (`path.join(__dirname, "..", "..", "..", "lib")`) and the install with
  `installTools()` from `lib/root.cjs`.
- **Messages to the user:** through `bin/jori-send-curl` (chat, questions, or
  the system channel for the plugin's own failures) and `email-send` for long
  output, following `agent/CLAUDE.md`.
- **Language:** a model decides what someone meant, never a regex
  (`agent/CLAUDE.md` Rule #0b; `bin/lint-no-language-regex` enforces it).

## Actions that need your approval

Some actions should never run without the user saying yes on their own
device: sending something on their behalf, changing a setting that costs
money, unlocking something. Declare each one, and Jori puts a Face ID check
in front of it. You write no approval code and no app screen.

1. **Declare it** in `plugin.json` (`jori plugin new … --approval <action>`
   does this and writes the handler):

   ```json
   "requires": { "plugins": ["action-approvals"] },
   "approvals": {
     "send-alert": { "title": "Send a tide alert", "run": "{node} bin/tide-check-send-alert", "ttl_minutes": 15, "timeout_seconds": 120 }
   }
   ```

   `run` takes the same placeholders and plugin-relative `bin/` paths as a
   schedule's `run`. `ttl_minutes` (default 15, at most 1440) is how long the
   card waits; `timeout_seconds` (default 300) bounds the run.

2. **Ask** from the plugin's code or playbook:

   ```bash
   bin/approval request --plugin tide-check --action send-alert \
     --title "Text the beach group about Saturday's low tide" \
     --field "To=Beach group" --field "When=Sat 07:10" \
     --params '{"group": "beach", "minutes": 25}' [--asked "<the user's words>"]
   bin/approval wait <id>        # or status / cancel
   ```

   The phone gets a time-sensitive push. The card shows the title, the plugin,
   every field and **every param**. Params are strings, whole numbers,
   true/false or null; anything else is refused, so the card can show exactly
   what will run.

3. **Act** in the handler. After Face ID, `bin/action-approval-poll` (no
   model) checks the signature against the paired device key and checks that
   the plugin is still on and still declares the action. Only then does it run
   `run` with `{id, plugin, action, params}` as JSON on stdin (also
   `JORI_APPROVAL_ID` in the environment). Exit 0 means done. Print
   `say: <one line>` last to tell the user how it went; otherwise the chat
   gets "Done: <title>." or the failure.

What the signature covers: the plugin, the action, the title, the fields and
the params. The command comes from the manifest, never from the request, so
a request cannot choose what runs. The device key is the one paired for
purchases (`purchase pair`), signing under its own domain (`jori-action.v1`),
so an action approval can never stand in for a purchase or a self-improvement
change. Approvals never loosen the money rules: transfers stay forbidden and
purchases go through the purchase flow (`agent/CLAUDE.md`, Financial
Operations).

## A page of its own

A plugin can show a page without running a server: the memory site
(`lib/wiki-serve.js`, every install has one) serves it while the plugin is on
(`lib/plugin-pages.mjs`).

```json
"pages": { "module": "web/routes.mjs", "title": "Card benefits", "hostname": "benefits" }
```

- It is served at `/x/<plugin>/` on the memory site, wherever that is reachable
  (the tailnet, the Cloudflare Access hostname, a rented server's host). The
  Cloudflare worker passes `/x/*` straight to the host and never caches it.
- `hostname` (optional): when the install routes `<hostname>.<domain>` to the
  memory site's origin, the whole hostname is the plugin's. On a Cloudflare
  install: add a public hostname `<hostname>.<domain>` → `http://localhost:<wiki_public port>`
  to the tunnel, and add the same hostname to the memory site's existing Access
  application (one application, so the origin's audience check is unchanged).
- Who may open it is decided by the kernel before the plugin runs: the owner
  (as for `/control`), plus emails listed in
  `agent/local/config/plugin-pages.json` (`{ "<plugin>": { "allow": [...] } }`).
  Anyone else gets a 404.
- `module` exports `handle({ method, path, query, body, viewer, token, base })`
  and returns `{ title, html }` (drawn in the site shell), `{ document }` (a
  whole HTML page of its own), `{ json }`, `{ redirect }`, or `null` (404).
  Put `base` before your own links. Every form that writes carries `token` as
  `_token` (or the `X-Page-Token` header); the kernel refuses a write without it.
- A thrown error becomes a 500 page; the memory site keeps serving.
- Escape everything that came from outside (bank rows, mail, the web).

## 4. The rules

1. **Nothing outside the plugin names its files.** Other code that can use the
   plugin asks `lib/plugins.cjs` (`isEnabled(name)`, `pluginPath(name, …)`) and
   works without it. `jori plugin check` finds direct references.
2. **Never add the plugin's cron lines by hand.** Change the manifest and run
   `jori plugin sync` (the watchdog also syncs hourly on the production host).
3. **Turning it off must be safe.** It stops schedules, unloads agents and hides
   jobs; settings and data stay.

## 5. Test, turn on, commit

```bash
node --test plugins/tide-check/tests/      # CI runs plugins/*/tests/ too
jori plugin check                           # manifest, ownership, no outside references
jori plugin enable tide-check               # checks requires, seeds settings, installs schedules
jori plugin info tide-check
bin/jori-commit -m "…" --kernel -- plugins/tide-check/...   # a generic plugin (omit --kernel for --local)
```

Document it in the same change: the plugin's `README.md`, a line in
`system/changelog.md`, and anything other jobs must know in
`system/architecture.md` (`agent/CLAUDE.md` Rule #1).

## Turning off, removing, installing elsewhere

```bash
jori plugin disable tide-check              # stop it; settings and data stay
jori plugin remove tide-check               # delete its folder (add --purge-config for its settings file)
jori plugin install <folder|git-url> [--local]   # copy a plugin in from elsewhere and turn it on
```

Every change through the CLI or the control room's Plugins page is in the
control room's change history, with an undo.
