# Plugins — every feature is a module you can install and remove

How to write one: **`docs/writing-a-plugin.md`** (`jori plugin new <name>` scaffolds it from `plugins/_template/`).

A **plugin** is one feature of Jori packaged as a directory: its commands, code,
job playbooks, schedules, settings, the keys and tools it needs, and its tests.
Turning a plugin off stops everything it runs and hides everything it
registers; removing it deletes the directory. Nothing outside a plugin names a
plugin's files, so the rest of Jori never breaks when one is gone.

```
plugins/<name>/                 a generic plugin (kernel, published with Jori)
agent/local/plugins/<name>/     this installation's own plugin (private overlay)

  plugin.json        the manifest (below) — the only required file
  bin/               commands; a schedule or a playbook runs them from here
  lib/               the plugin's own modules
  jobs/<job>.md      playbooks the supervisor dispatches
  launchd/*.plist    launchd templates (__JORI_HOME__ / __JORI_TOOLS__ / __HOME__)
  runtime/           MCP tools, skills, context hooks (the WP5 loader: manifest.json + index.mjs)
  web/               a page served by the memory site (manifest `pages`)
  config.defaults.json   defaults for agent/local/config/<config.name>.json
  tests/*.test.mjs   run with the kernel suite
  README.md
```

## The manifest (`plugin.json`)

```json
{
  "name": "rain-walk",
  "title": "Rain on your walks",
  "description": "Checks the forecast before each regular walk and says when rain overlaps it.",
  "version": "1.0.0",
  "default": "enabled",
  "requires": { "plugins": [], "bins": ["bin/apple-weather"], "env": [], "commands": [] },
  "config": { "name": "rain-walk" },
  "schedules": [
    { "label": "rain-walk-morning", "cron": "30 7 * * *", "run": "bin/rain-walk-check --window morning --prewalk", "log": "agent/logs/rain-walk.log" }
  ],
  "launchd": [],
  "jobs": { "<job>": { "routing": { "target": "ops", "model": "sonnet" }, "task": { "description": "…" } } },
  "services": [],
  "provides_bins": ["rain-walk-check"]
}
```

- A schedule has `run` (built into a `cron-run` line, relative to the plugin)
  or `command` (used verbatim: an adopted line's exact command, with `{root}`,
  `{home}`, `{node}`, `{sysnode}` and `{sysbin}` filled in). `paused` keeps a
  `#XPAUSE#` prefix on a line the manager adds.
- `cron_tags`: lines another tool writes for this plugin (a daily reminder
  scheduler); the manager never adds them, and removes them while the plugin is off.
- `launchd` entries are rendered from `file`, or `adopt: true` for an agent
  already installed: off boots it out and parks the plist
  (`<label>.plist.plugin-off`), on restores it.
- `files`: files the plugin owns where they already are (not yet moved into its
  directory); `remove --with-files` deletes them. `adopted_jobs`: playbooks in
  the core jobs directory that belong to it; while it is off they are refused
  and leave the registries.
- `core: true`: always on; cannot be turned off or removed.
- `run` is relative to the plugin directory; `{root}` is the install
  (`~/Dev/jori`) and `{node}` the node binary. A schedule line is installed as
  `<cron> <root>/bin/cron-run --label <label> -- <command> # jori-plugin:<name>`;
  the trailing marker is how the manager finds its own lines.
- `requires.bins` are files that must exist (relative to the install),
  `requires.commands` programs on PATH, `requires.env` `.env` keys,
  `requires.plugins` other plugins that must be enabled first.
- `jobs.<job>.chrome: true` adds the job to the merged `chrome-jobs` registry
  (`webhook-auth.sh` then pins it to ops, the only supervisor with the
  chrome-devtools MCP), only while the plugin is enabled.
- `jobs.<job>.routing` joins the merged `job-routing` registry and
  `jobs.<job>.task` the `tasks` registry, only while the plugin is enabled.
  The task becomes a full entry (`lib/plugins.cjs` pluginTask): `phrases`
  (default none) make it reachable by `jori tasks match`; `job`,
  `webhook_task` and `name` are the job's; no trigger script and no webhook URL
  (`jori tasks run <job> [--task "…"]` hands it to `jori dispatch`, which
  picks the tier); its `schedule` is the task's own, else the plugin schedule
  labelled as the job, else `on-demand`. Doctor finds a scheduled plugin task
  by its `# jori-plugin:<name>:` cron marker, not by the time.
- `services` adds entries to the control room's service catalog.
- `approvals` declares actions that run only after a Face ID approval:
  `{ "<action>": { "title", "run", "ttl_minutes"?, "timeout_seconds"? } }`.
  The plugin files a card with `bin/approval request`; the
  `action-approvals` plugin's poller verifies the signature and runs `run`
  with the signed params on stdin (`lib/action-approval.mjs`,
  docs/writing-a-plugin.md).

## State and layers

`agent/local/plugins.json` holds this installation's choices:
`{ "enabled": { "<name>": true|false } }`. A plugin not listed follows its
manifest's `default`. Everything reads the state through `lib/plugins.cjs`.

| What | Where a plugin's part goes while enabled |
|---|---|
| playbooks | `resolveJobFile()` (supervisor) looks in enabled plugins' `jobs/` after the kernel and `_ext/` |
| routing, tasks | `lib/registry.cjs` merges kernel → enabled plugins → `agent/local/` |
| schedules | crontab lines tagged `# jori-plugin:<name>`, written only through `bin/crontab-safe` |
| launchd agents | rendered from `launchd/` into `~/Library/LaunchAgents` and bootstrapped |
| runtime tools / skills | the WP5 loader in `tools-mcp` loads `runtime/` of enabled plugins |
| settings | `localConfig(config.name, defaults)`; `config.defaults.json` seeds the local file on first enable |
| control room | Plugins page; Feature settings groups a plugin's settings under it |
| web page | `pages`: served by the memory site at `/x/<name>/` (and on `pages.hostname`) through `lib/plugin-pages.mjs`; owner plus `plugin-pages.json` allow list |

## Lifecycle (`jori plugin …`, and the control room's Plugins page)

- `list` / `info <name>` — what is installed, on or off, what it needs and provides.
- `enable <name>` — checks `requires` (refuses with the list of what is missing),
  seeds settings, installs schedules and launchd agents, records the state.
- `disable <name>` — removes its crontab lines, boots out and removes its launchd
  agents, records the state. Settings and data stay.
- `install <path|git-url> [--local]` — copies the plugin into `plugins/`
  (or `agent/local/plugins/` with `--local`), validates it, enables it.
- `remove <name> [--purge-config]` — disable, then delete the directory
  (and with `--purge-config` its local settings file).
- `sync` — makes the machine match the state: adds missing schedule lines and
  agents for enabled plugins, removes those of disabled or removed ones. A
  line's time is left alone if it exists (cron-tz-sync and the control room
  retime lines in place). Run by `jori-sync` after a pull, and hourly by the
  watchdog (from cron).
- **Where a sync can write the crontab (macOS).** Writing the crontab needs the
  "administer your computer" permission (TCC `SystemPolicySysAdminFiles`) for
  the process macOS holds responsible. Cron holds it on a set-up host; an
  agent's Claude Code session may not. Writing is also slow: installing a
  crontab of a few hundred lines can take tens of seconds, far longer than
  reading it, so `crontab-safe` gives the install its own timeout
  (`CRONTAB_SAFE_INSTALL_TIMEOUT`, default 120 s, never shorter than the
  read's) while the read keeps its 20 s (`CRONTAB_SAFE_TIMEOUT`), and a sync
  caps each `crontab-safe` call above both (`crontabSafeMs` in
  `lib/plugin-manager.mjs`). A write that still does not finish in time (a
  permission prompt nobody answers) is a skip: exit 1, a `timed out` line in
  `data/logs/crontab-safe.log`, the crontab exactly as it was; reading the
  crontab is not affected.
  Nothing is lost: the watchdog's hourly sync installs the lines within the
  hour. To install at once, run `jori plugin sync` from a Terminal that has
  the permission.
- `check` — manifests valid, no file claimed by two plugins, nothing outside a
  plugin imports a plugin's files, schedules match. Fails the pre-commit hook
  on a manifest error.

Every change from the CLI or the control room is recorded in the control room's
change history with an undo.

## Rules

1. **Nothing outside a plugin names a plugin's files.** Kernel code that can use
   a plugin when it is there asks `lib/plugins.cjs` (`isEnabled`, `pluginPath`)
   or uses `optionalBin`, and works without it. `jori plugin check` enforces it.
2. **A plugin owns its schedule lines.** Never add a plugin's cron line by hand:
   change the manifest and run `jori plugin sync`.
3. **Personal plugins live in the overlay** (`agent/local/plugins/`), generic ones
   in `plugins/`; kernel-guard treats `plugins/` like any kernel directory.
4. **Disabling is always safe** and reversible; removing deletes code, never data.

## Migration

Done for schedules on 2026-11-04: every crontab line and launchd agent on the
host belongs to a plugin (53: 22 generic in `plugins/`, 31 this installation's
own in `agent/local/plugins/`, `core-upkeep` marked core). Each line was adopted
byte-for-byte (only the marker added; verified against a backup of the crontab),
paused lines stayed paused. Generic plugins default to off; this installation's
state turns them on. What remains is moving each plugin's `files` from the core
folders into its own directory, one plugin at a time; the control room's
Plugins page lists any schedule no plugin owns ("Not a plugin yet").
