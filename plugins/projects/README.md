# Chief of Staff (the projects plugin)

The **Chief of Staff** keeps track of all the user's projects and holds everyone
accountable: the user (their tasks, dated, on their own list, followed up when
they slip) and Jori (the work it can do itself, brought back for review).


A wiki page for every project the user is working on, from planning a trip to
building a product, kept current every night. Each page carries a managed block:
**Goal**, **What you might need** (open tasks, decisions, bookings, gaps the
evidence implies), **Tasks** (from the task ledger), **Coming up**, **Lately**, **People**. The people pages'
counterpart for the things the user works on.

- **How it works:** `bin/projects-trigger` (nightly cron) runs `projects gather`,
  which reads the calendar (past and upcoming), Google Tasks (open and recently
  completed), the wiki's project pages and recent changes, and commit activity,
  into `data/projects/bundle.json`, then dispatches the `projects` job
  (`jobs/projects.md`). The turn decides what is one project and writes the
  pages through `projects write-section|create`. The dream (`jobs/dream.md`
  Step 4.8) corrects and extends the same pages from each day.
- **Tasks:** every project has a task ledger (`lib/project-tasks.js`,
  `data/projects/tasks.json`). The user's tasks go on their Google Tasks list
  with a date and the project named in the title. Every change made through
  `projects task add|update|done|drop|reopen` reaches their list right away. A task
  for the user that a job thought of is **proposed** first (the user, 2026-12-20:
  asking in chat about each task, not adding it by itself): it stays
  off their list until they answer its card (Add this for me / Don't add / Say
  something, with the rationale and a proposed date), sent by `projects proposals
  send` from the sync; their answers and lessons (`projects proposals feedback`)
  shape the next night's proposals. `--asked` adds a task they asked for at once
  (the user wants task handling to be as immediate as email; `--no-sync` for batch callers); `bin/projects-task-sync` runs every 10
  minutes as the backstop and picks up their own edits (theirs win). Each of
  their own changes is a message to the chief of staff: ticking a task off or
  deleting it asks "finished, or not needed any more?", a new date asks "what
  changed?" (a choice card in the coordinator's conversation), and the chat
  agent acts on the answer (`agent/chat-agent/CLAUDE.md` § Project Tasks); a slipped one gets one follow-up a week
  through the hum, and a Sunday email reviews the week. Tasks Jori may do on
  its own are done early each morning by `project-work` (launchd,
  `jobs/project-work.md`, `bin/project-work-trigger`) within a weekly share of
  the allowance, and every result comes back for review (a draft PR, a Face-ID
  card, an unshared Google Doc).
- **Whose list:** the user's list holds only what only they can do, what they asked
  for, and what they put there (2026-12-20). `task update --owner jori` takes a
  job-made task off it; a task of theirs moves only with `--quote "<their words>"`.
  Work Jori can do only on a later date or after an event gets **Jori's own watch**
  (`task watch`, `system/watch.md` § Jori's own watches): the overnight lane leaves
  the task alone while the watch is armed, and takes it if the watch is over and the
  task is still open. The user is told about each watch once.
- **Outside trackers:** a project with a tracker of its own (a quotes board,
  an issue tracker) stays in step with it: that tracker's tool records each
  change with `projects update add --project <id> --text … [--ref <key>]`. It
  goes into the ledger, shows at once under the page's code-written
  `## Just in`, and queues the page; the nightly job folds it into the page and
  its tasks, then `projects update fold` clears it.
- **Turn on:** `jori plugin enable projects`.
- **Settings:** `agent/local/config/projects.json` (defaults in `config.defaults.json`).
- **Needs:** `gog` signed in for Calendar and Tasks; the wiki.
- **Commands:** `plugins/projects/bin/projects gather|list|show|write-section|create|edit|reviewed|task …|update add|list|fold` (`task update --project` moves a task to another project; `edit` renames a page or changes its line, status or links).
- **Tells the user:** one email when a project page is added, adopted or
  changes status (and on the first run); a Sunday review; a review email when
  Jori finished project work; follow-ups on slipped tasks through the hum.
- **Tests:** `node --test plugins/projects/tests/`.
