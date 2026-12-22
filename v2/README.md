# Todo v2

The v2 rebuild, growing beside v1 (the repo root) until cutover. FastAPI + SQLite, React 18 / Vite 5 / Tailwind 3. It publishes `todo:v2`; v1 keeps `latest`.

## Checks

```bash
cd v2
python -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q
cd frontend && npm ci && npx tsc --noEmit
```

The repo-root v1 `pytest` run skips this tree (`v2/conftest.py`).

## Run locally

`TODO_V2_DB=/tmp/todo-v2.db .venv/bin/python main.py` (port 7680), and in another terminal `cd frontend && npm run dev` (Vite proxies `/api` and `/health`).

Container: `docker build -f v2/Dockerfile -t todo-v2:local v2`, then run it with a volume on `/data`. Settings are all `TODO_V2_*` (`TODO_V2_DB`, default `/data/todo-v2.db` in the image; `TODO_V2_PORT`, default 7680) so v2 never opens v1's database.

`GET /health` returns `{"ok": true, "version": ..., "commit": ..., "schema_version": ...}`.

## Migrations

`todo_v2/migrations/NNNN_name.sql`, numbered from 0001 without gaps, forward-only. Never edit a shipped migration; add the next number. Each runs in its own transaction and is recorded in `schema_migrations` (`PRAGMA user_version` mirrors the latest).

On startup, if anything is pending, the runner first takes one online backup (SQLite backup API) to `<db>.pre-migrate-<UTC stamp>-v<current>.bak` beside the database, then applies every pending migration. Nothing pending means no backup.

## Import personal records from v1

**Cutover step B2.** Stop v1, then snapshot the stopped database with SQLite’s
`.backup` command or Python’s `sqlite3.Connection.backup()`. Write the single
snapshot file to a container-readable location under `/data`. If using a
`TODO_V2_LEGACY_DIR` mount, a prepared snapshot can also be placed under
`/legacy`. The mount makes that file available inside the container. Running the
importer with `--from` selects the file to open.
It refuses directories and snapshots with a sibling `-wal`, `-shm` or `-journal`.

Preview the import with `python -m todo_v2.import_v1 --dry-run --from /data/v1-snapshot.db`.
Review the local output, then use `--apply` with the same snapshot and task
selections. Dry-run stdout includes titles. Both `--skip` and `--to-idea`
accept open personal task IDs. Apply requires `--allow-existing` when the
destination contains projects, tasks or ideas outside the import map.

Exclusion counts use the first matching reason for each row. Work area takes
precedence, followed by a customer on the row or its project, then a work
project. Closed tasks include done and cancelled tasks. Archived projects and
promoted or dropped ideas appear in their respective closed columns.

## Optional v1 view

Set `TODO_V2_V1_DB` to a prepared v1 snapshot to show its open tasks in the
read-only "From v1" section. Unset or missing files hide the section.
`GET /api/from-v1` returns `{"enabled": false, "items": []}` when disabled.
Enabled responses contain an array of titles, excluding `done` and
`cancelled`. An unreadable or incompatible database returns 503 without
exposing its path. The importer has its own explicit `--from` argument.

## Design

v2 uses the **Obsidian Command Deck** look: a near-black canvas, charcoal cards
with hairline borders, white active pills in the header, and three muted signal
colors (periwinkle for meetings, sage for tasks and primary actions, champagne
for alarms and decisions). `frontend/src/index.css` began as v1's stylesheet;
its dark tokens and the Obsidian components at the end of the file are v2's own.
`frontend/src/theme.tsx` keeps light/dark/system and the accent presets (Sage is
the default accent), now under one Appearance menu. Dark is the default mode.

## Tasks (core tracker stack PR 1)

Migration 0003 copies `items` to the constrained `tasks` table and drops `items`.
IDs, titles, notes and timestamps survive unchanged; `open` becomes `todo` and
`done` stays `done`. Existing rows have no parent. The invented schema-2 fixture
`tests/fixtures/items-v2.sqlite3` exercises this upgrade, including its backup;
tests copy it before migration and check its source checksum afterward.

`GET/POST /api/tasks` lists or creates tasks (default `todo`).
`PATCH /api/tasks/{id}` accepts title, notes, status and nullable `parent_id`.
Statuses are `todo`, `planning`, `in_progress`, `waiting`, `done` and `cancelled`.
`POST /api/tasks/{id}/complete` sets `done`; `/reopen` sets `todo`.
Only entering `done` sets `completed_at`; leaving it clears that timestamp.
Identical edits are no-ops, including timestamps and history. Missing tasks or
parents return 404; invalid fields, empty titles and parent cycles return 422.
There is no delete endpoint or old `/api/items` alias.

`GET /api/tasks/{id}/history` returns changes in insertion order. Creation records
a JSON snapshot; subsequent entries contain the field and its old/new text value
(parent IDs are text, or null). The items era had no history, so migrated rows
begin recording on their next edit. History inserts and task changes share a
transaction, and SQL triggers reject history updates/deletes. Parent validation
runs within the same immediate write transaction to prevent concurrent cycles.

Every v2 connection uses WAL, foreign keys and a 5000 ms busy timeout through
`todo_v2.db.connect`. New task, history and migration timestamps use UTC ISO-8601
with six fractional digits and a trailing `Z`; copied timestamps are untouched.
The separate read-only From v1 connection policy is unchanged.

The home page supports inline title/notes edits, status changes, parent selection,
subtask creation and history. Done/cancelled tasks start collapsed. A child whose
parent belongs to the other section stays visible in its own status section,
with the parent named on its row. Changing a parent's status does not change its
children. Ideas, markdown blocks, Today and search are described below.

## Read-only GitHub agent work

The Agents page (`/agents`) lists bots from tasks touched in the last 30 days,
including finished tasks and subtasks. `GET /api/agents` returns the last touch
and all in-progress or waiting tasks for each bot. The cards work without GitHub.

The GitHub reader matches open PRs by author login or a PR body's
`Co-authored-by` trailer (normalized name or email local-part).
An `Agent: <slug>` line also matches a bot after trimming and lowercasing the slug.
Only matching bot slugs reach the page.

Waiting on you appears first, followed by bot cards and active PRs and linked
or flagged issues per repo. Unlinked, unflagged issues are folded into Backlog.
Recently merged or closed work covers seven days. The reader keeps GitHub data
in memory and makes only read requests.

Server environment settings:

- `TODO_V2_GITHUB_TOKEN`: supply a fine-grained, read-only token through the server
  environment. Give it Metadata, Issues, Pull requests and Actions read access to
  the selected repositories. Never put its value in source, images or client config.
- `TODO_V2_GITHUB_REPOS=owner/name`: comma-separated repository allowlist. Invalid
  entries are ignored and duplicates removed. Both a token and a non-empty valid
  allowlist are required; otherwise Agents says “GitHub not configured”.
- `TODO_V2_GITHUB_POLL_MINUTES=5`: background polling interval, clamped to 5–15
  minutes (invalid integers use 5). Refresh has a shared 60-second floor, including
  failed attempts. Rate-limit responses, remaining quota of 200 or fewer requests, and transport errors
  extend the cooldown; cached work remains visible with a safe error message.

`GET /api/agent-work` serves the in-memory snapshot; `POST /api/agent-work/refresh` requests a
refresh subject to the floor and cooldown. `next_refresh_at` tells the UI when it
can try again. `last_poll_at` is the last attempt; `last_updated_at` is the last
complete successful snapshot. `/health` adds `github` with only `configured`,
`last_poll_at`, and `last_error`. Neither endpoint includes the credential.

Requests use ETags for every page, open PR detail, review list and Actions run list.
Closed PRs use the issue list's merge timestamp without a separate PR detail request.
CI uses the latest run per workflow for the current head, ignoring `claude.yml`.
A comment review does not revoke an approval; a dismissed approval or outstanding
change request does. A PR needs successful (or neutral/skipped) Actions runs,
approval, a non-draft state and a clean mergeable result to wait on you implicitly;
`needs-dev` explicitly flags either an issue or PR. Absent CI does not imply green.

Runtime GitHub requests always use `https://api.github.com`; the API base is not
an environment setting. Code-level tests can construct `Config` directly.
The tests inject a fake GET transport and prohibit network connections. Run the
normal v2 pytest and frontend TypeScript commands above; no extra dependencies
are needed. Home, tasks and From v1 work independently of GitHub configuration.

## Projects (core tracker stack PR 2)

Migration 0004 adds projects (`active`, `paused`, `done`, `archived`), optional
`target_on` dates and nullable task `project_id` with `ON DELETE SET NULL`.
Existing tasks remain unassigned. The migration rebuilds the history CHECK to
allow `project_id`, preserving all rows and the append-only triggers. The
invented schema-3 fixture `tests/fixtures/tasks-v3.sqlite3` is copied before
migration; tests verify its checksum, preserved tasks/history and backup.

`GET/POST /api/projects` lists or creates projects. `GET /api/projects/{id}`
includes assigned tasks and progress; `PATCH /api/projects/{id}` edits title,
Markdown description, status and target date. Titles are trimmed and must be
non-empty. Dates must be `YYYY-MM-DD` or null. There is no delete endpoint.
Missing projects return 404; invalid fields return 422. Identical edits leave
`updated_at` alone. New timestamps use `todo_v2.db.now()`.
Creating a project with `status: "done"` returns 422; complete it after creation.

The UI's **Mark done** button and status editor use `PATCH /api/projects/{id}`
with `status: "done"`. This is a UI-facing REST surface, not a caller identity
check: there is no MCP server, agent tool or agent completion route. The router
surface is pinned by a test so a later agent/MCP addition must revisit that rule.

Assign or unassign using `PATCH /api/tasks/{id}` with `project_id` or null.
Unknown project IDs return 422. Changes record old/new IDs in task history in
the same transaction; identical assignments change neither history nor timestamps.
New subtasks inherit their parent’s `project_id` inside the creation transaction;
the initial history snapshot includes that assignment. Create requests do not
accept explicit `project_id`; use PATCH to override or clear it afterward.
Moving or clearing a task's project also updates every descendant in the same
transaction. Each task whose project changes gets its own history entry. A
subtask's project picker moves its subtree independently of its parent and siblings.
Completing a parent
leaves children alone. Cancelled tasks have no completion timestamp and an unchecked, disabled
checkbox; change their status using the status picker to resume them.

The shared `projects.progress` helper implements PRD §4.4 for one project: count
only its non-cancelled tasks without non-cancelled children in the same project,
then divide done by total. A parent with only cancelled children counts as a leaf
and contributes to done only when the parent is done. Children on other projects
do not replace the parent. Zero counted tasks yields zero progress in the API
and “Nothing linked yet” in the UI.
Project status never changes automatically from task progress.

`/projects` and `/projects/{id}` reuse the header’s History API navigation and
small pathname switch; project creation uses the same navigation helper.
The existing SPA fallback supports direct links.
The task page and project page reuse the task rows and their project picker.
Descriptions are stored as Markdown and displayed as plain text in this slice;
Blocks use the safe Markdown subset described below. No dependencies were added.

## Ideas and blocks (core tracker stack PR 3)

Migration 0005 adds ideas and owner-scoped blocks, and extends task history's
CHECK with `blocks` while preserving its rows and append-only triggers.
The invented `tests/fixtures/projects-v4.sqlite3` contains only sample projects,
tasks and audit rows from migrations 0001–0004. Tests copy it before upgrading,
verify one pre-upgrade online backup, and check its unchanged source checksum.

`GET/POST /api/ideas` lists or creates ideas. List filters are `status` and
`project_id` (combined with AND); results are ordered by ID. The default status
is `seed`; other statuses are `exploring`, `parked`, `promoted`, `dropped`.
`GET /api/ideas/{id}` includes ordered blocks; PATCH edits title, summary,
status and nullable project assignment. Unknown projects return 422; missing
ideas return 404. There is no delete or promote action. An ordinary status edit
to `promoted` creates nothing. Summaries display as plain text.

For either `/api/tasks/{id}` or `/api/ideas/{id}`:

- `GET /blocks` reads the ordered blocks; `POST /blocks` adds `{kind, body}`.
- `PUT /blocks/order` accepts `{ids: [...]}`, a complete permutation of that
  owner's current block IDs. Stale, duplicate, missing or foreign IDs return 422.
- `PATCH /api/blocks/{id}` edits `body` and/or a strict boolean `done`.
- `DELETE /api/blocks/{id}` returns 204.

Kinds are `note` and `subtask` (shown as “Checklist” in the UI). Kind and owner
are immutable. Only checklist blocks accept `done`; checking sets `done_at`,
unchecking clears it, and identical edits are no-ops. SQL enforces exactly one
owner, unique nonnegative positions, and valid completion state. Block IDs are
never reused, so audit snapshots cannot confuse deleted blocks with new ones.
Missing owners/blocks return 404. All writes serialize validation and changes
in one immediate transaction through the existing connection helper.

Task block changes append one `blocks` history entry with ordered before/after
JSON snapshots in the same transaction and update the task timestamp. Ideas
have no audit table; block changes update the idea timestamp. The project
progress query is unchanged: ideas and checklist blocks never count as tasks.

`/ideas` groups ideas by status and filters by status/project. `/ideas/{id}`
shows the summary, project link and shared blocks editor. Task rows expose
“Notes & checklist” separately from their existing notes and parent subtasks.
Project pages list linked ideas as context. Navigation uses the existing
History API helper and styles reuse the existing component classes.

No Markdown dependency was added. `todo_v2.markdown` implements a deliberately
small subset: paragraphs/line breaks, headings, unordered lists, fenced/inline
code, strong/emphasis and links. Raw HTML always becomes escaped text. Links
allow only HTTP(S), mailto and fragment targets; unsafe destinations are removed.
The API derives `body_html` from stored Markdown on every response, and only
that derived HTML reaches the UI rendering sink. XSS and syntax tests run in
the regular v2 pytest job. This is a subset, not a full CommonMark parser.

Run the v2 pytest and TypeScript commands above, and repo-root pytest for v1.
Conversion/promotion actions and goals remain outside this slice of issue #18
(tracking issue #27).


## Today, quick add and search (core tracker stack PR 4)

Migration 0006 adds nullable `tasks.today_on`, extends append-only task history
with `today_on`, and backfills three FTS5 external-content indexes. Source-table
insert, update and delete triggers keep task titles/notes, idea titles/summaries
and block bodies searchable. Startup probes FTS5 on every boot and aborts with
an explicit error if the runtime SQLite lacks it; there is no scan fallback.
The invented schema-5 fixture `tests/fixtures/ideas-v5.sqlite3` is copied before
migration. Tests pin its checksum, one pre-upgrade backup, preserved source and
history rows, and searchable backfilled content. Earlier migrations are unchanged.

`TODO_V2_TZ` defaults to `America/Detroit`. A server-side clock supplies the local
date; tests inject UTC instants, including local midnight. `POST /api/tasks` and
`PATCH /api/tasks/{id}` accept strict boolean `today`: true sets the server's
current date, false clears it. Each changed date records `today_on` history in
the same transaction. Responses expose the stored date and read-time `is_today`.
`is_today` is true when `today_on` is set to the current local date or earlier.
`GET /api/tasks/today` excludes done and cancelled tasks. Unfinished tasks stay
on Today across local midnights until unmarked. Closing a task preserves its
mark, so reopening it puts it back on Today unless the mark was cleared.
The Today page refreshes when reopened or the window regains focus.

The Tasks and Today add boxes are title-only quick add using `POST /api/tasks`.
The default remains **`todo`**, matching the existing API and SQL default.
Only the Today box adds `today: true`; Tasks does not schedule the task.
Empty/whitespace titles return 422. There is no natural-language parsing.
Task rows include a Today toggle, including on project and task detail pages.

`GET /api/search?q=...` accepts up to 500 characters and returns at most **50**
hits, ordered by FTS rank, kind and ID. Input is escaped as one quoted literal
phrase, so quotes, punctuation and reserved words never become MATCH operators.
FTS tokenization still applies (punctuation alone has no tokens). Blank queries
return no hits. Results show source kind and a plain-text excerpt (240 characters),
linking to `/tasks/{id}` or `/ideas/{id}`; block hits link to their owner. Task
detail links open notes and history, including finished tasks. Search URLs retain
the query across reload and History API navigation. No keyboard map is added.

Markdown rendering limits preview input to **100,000 characters** and appends a
truncation notice. Stored text remains intact and editable. Link labels, including
quotes and HTML, are escaped independently of URL validation. The existing XSS
coverage remains in place; no new dependencies are required.

## Today dashboard

The app opens on **Today** at `/today`. The task board is under **Tasks** at `/tasks`.
The keyboard layer shipped in #43 (issue #19). Open **Shortcuts** in the header
or choose **Show keyboard shortcuts** in the command palette to see the available keys.
Old `/morning` links redirect to `/today`.

Today reads top to bottom:

1. A compact greeting with the date and a large clock in `TODO_V2_TZ`.
2. A glance strip: **Next meeting** (with a relative "In 20 min" chip),
   **Today’s tasks** (open count, done today and a progress ring) and
   **Next alarm** (time, repeat, and a switch for that schedule).
3. **Tasks**, always the first section and always the full content width, with
   quick add, filters and the editable Today list.
4. **Waiting on your yes** decision cards and **Meetings**, side by side on wide
   screens and stacked on phones.

The header carries Today, Tasks, Calendar (`/calendar`, the meeting timeline),
Decisions (`/decisions`, every decision with its answer), Projects, Ideas and
Agents, plus search (`/`), **Add task** (the same action as `c`), Shortcuts and
Appearance.

Today no longer shows Briefing news (alerts, topics and stories). Todo is
tasks, decisions, meetings and alarms.

At v2 cutover, the optional server setting
`TODO_V2_BRIEFING_URL=https://briefing.example.invalid` supplies the Briefing
origin that the decisions feed comes from. Leave it unset on preview. When
unset, Todo makes no outbound Briefing request. The server reads Briefing's
`/api/briefing/morning` with a three-second timeout and redirects disabled. A
valid `briefing-morning/1` response replaces the in-memory snapshot. A failed
read keeps the last good copy with its fetch time and age in seconds. Restarting
Todo clears the cache. `GET /api/briefing/morning` still returns the whole
snapshot for existing API consumers.

The Alarm card on Today reads the next wake alarm and helper states directly from
Home Assistant through the Todo server. Set both `TODO_V2_HA_URL` (the HA origin)
and `TODO_V2_HA_TOKEN` (a non-admin HA user’s token) to enable it. Changes read
back the current states. A failed request disables the controls until a successful
refresh. The override accepts 04:00 to 11:59, including 11:59:59. “Tomorrow”
follows the 4 AM day boundary in `TODO_V2_TZ`. Before 4 AM it means the coming
morning on the current calendar date. From 4 AM onward it means the next date.
Todo converts the next alarm instant into `TODO_V2_TZ` before assigning
`next_day`. An alarm in the current 4 AM–to–4 AM day reads as `today`. Before
4 AM, the coming morning also reads as `today`. The override target otherwise
reads as `tomorrow`, later days as `other`, and an unscheduled alarm returns null.
The card pairs the local weekday with the clock from the next-time sensor.
The **Next alarm** tile shows that clock with "Today" or "Tomorrow" and its
repeat (Weekdays, Weekends or One-time). Its switch turns the next alarm's
weekday or weekend schedule off and on; for a one-time alarm it clears the
override. Open the tile for the full controls.

## Production stack and cutover verification

Paste `portainer-stack.yml` into the stack editor. Set `TODO_V2_IMAGE` to
`ghcr.io/dev7117/todo:v2-sha-<published-short-sha>`. Supply the existing
connector bearer through `API_TOKEN`. Set `TODO_V2_DATA_DIR` to a dedicated
v2 parent directory. The init service creates the `data` child for v2.
`TODO_V2_LEGACY_DIR` supplies the read-only mount at `/legacy`. For cutover
step B2, point the importer’s `--from` argument at the prepared single-file
snapshot under `/data` or `/legacy`. It refuses raw directories and snapshots
with SQLite sidecars. The app listens on host port 7670. Because v1’s `todo` stack
uses the same port, stop `todo` before starting this stack (the preview rehearsal
runs on port 7680). Briefing and Agents use the optional environment settings
documented above.

From this directory, with the v2 development dependencies installed, set
`TODO_V2_VERIFY_URL` to the service origin and provide `API_TOKEN` through the
environment. Run `.venv/bin/python scripts/verify.py`. To check imported totals,
set any of `TODO_V2_EXPECT_PROJECTS`, `TODO_V2_EXPECT_TASKS` and
`TODO_V2_EXPECT_IDEAS` to their expected counts. To verify the deployed revision,
set `TODO_V2_EXPECT_COMMIT` to a full SHA or a prefix of at least seven hex
characters. Either SHA may abbreviate the other, case-insensitively. An unlabelled
`dev` build passes the commit check only when this setting is unset. A zero exit requires healthy
metadata, all three lists, anonymous MCP rejection, authenticated tool discovery
and a JSON bar response. For streamable HTTP, the verifier initializes a session
and lists tools. It never invokes a tool.

## Task bot and model

Board cards show initials derived from the bot slug and the model slug, including
after completion. Enter either slug in the task editor, or PATCH `agent` or
`model` on `/api/tasks/{id}`. Each slug accepts 1–32 lowercase ASCII letters,
digits, or hyphens, such as `atlas-finch` or `alpha-2`. To clear a field, leave
it blank in the editor or send JSON null or `""` in a PATCH. The four-letter
string `"null"` is a valid slug. Omitted fields keep their values.
Changes appear in task history.

MCP `create_task` accepts optional `agent` and `model` slugs. For an existing
personal task, use `update_task` with its `task_id` and the fields to set or
clear. Both tools accept JSON null or `""` to clear attribution. Omitting a field
on `update_task` preserves its value. Both tools use the existing bearer credential.
Attribution is self-reported.

## Decisions: "Waiting on your yes"

`GET /api/decisions` returns the decisions block of the cached Briefing
snapshot: `{status, feed, items, truncated, webhook_configured}`. Each item keeps
`id`, `key`, `title`, `link`, `waiting_since` and `days_waiting`, and adds the
optional visual fields a decision may carry upstream: `agent`, `project`,
`pr_number` (from `pr` or the PR URL), `pr_url`, `before_image_url`,
`after_image_url` and `images` (strings or `{url, label}`, at most four).
Anything that is not an absolute http(s) URL becomes null or is dropped, and odd
shapes never invalidate the edition. `answer` is the latest recorded answer or
null.

Cards show the agent, project and PR, how long the decision has waited, the
before/after screenshots (click or press Enter to zoom; Escape or a click
closes), and "Approval wakes <agent> to merge #N" when known. Without images,
or when every image fails to load, a card shows its details instead.

`POST /api/decisions/{id}/action` takes `{"action": "move_forward" |
"request_changes" | "drop", "note"?: string}` (note trimmed, at most 500
characters; anything else is 422). The decision must be in the cached feed
(404 otherwise). Each answer is appended to `decision_actions` (migration 0012)
and the newest one is the card's state, so it survives a reload. Answered cards
stay visible and marked, after the waiting ones; a failed delivery keeps the
card waiting so it can be retried. The header's Decisions count is the number
still waiting.

Optional server settings:

- `TODO_DECISION_WEBHOOK_URL`: where answers are POSTed. Unset means answers are
  recorded locally only ("Recorded locally; decision webhook not configured.").
- `TODO_DECISION_WEBHOOK_TOKEN`: sent as `Authorization: Bearer <token>` when set.
  Never put either value in source, images or client config.

The webhook receives
`{"event": "todo.decision_action", "action", "decision_id", "title", "agent",
"pr_url", "note", "timestamp"}` with a five-second timeout, no proxies and no
redirects. Any 2xx is `delivered`; anything else, including a malformed URL
setting, is `failed` and returns HTTP 502 with the same JSON body. Neither the
URL nor the token is logged or returned.

The Briefing read-state endpoints (`PATCH /api/briefing/digests/{id}/state` and
`POST /api/briefing/read-section`) remain for API consumers; Today no longer
uses them.

## Native meetings

Migration `0010_meetings.sql` upgrades schema 9 to 10. Todo stores personal and
work meetings locally. Each row represents one occurrence.

| REST endpoint | Bearer-authenticated MCP tool | Result |
| --- | --- | --- |
| `GET /api/meetings?start=&end=` | `list_meetings(start, end)` | Meetings ordered by `start_at`, then numeric ID |
| `POST /api/meetings` | `create_meeting` | REST returns the meeting, with 201 for an insert or 200 for an update. MCP returns `{meeting, created}`. |
| `PATCH /api/meetings/{id}` | `update_meeting(meeting_id, …)` | Updated meeting |
| `DELETE /api/meetings/{id}` | `delete_meeting(meeting_id)` | REST returns 204. MCP returns the deleted ID as `{id}`. |

Both list bounds are required timezone-aware ISO datetimes with `end > start`.
A meeting overlaps when `start_at < end AND end_at > start`. Touching either
edge is excluded.

Creation requires a trimmed `title` of 1–200 characters, `start_at` and `end_at`.
Timed meetings take timezone-aware ISO datetimes and return UTC instants with
six fractional digits and a trailing `Z`. With `all_day: true`, REST and MCP
accept, store and return `YYYY-MM-DD` dates. The end date is exclusive, so a
one-day meeting uses consecutive dates. Equal or reversed bounds return 422.
Range filtering and sorting interpret these dates at local midnight in
`TODO_V2_TZ` (default `America/Detroit`). Changing that setting changes which
UTC instants correspond to midnight and preserves the stored calendar dates.

Optional `location` (up to 200 characters), `notes` (up to 4000 characters) and
`external_id` accept strings or null. Creating with the same non-null
`external_id` replaces the meeting's fields, keeping its ID and creation time.
Omitted optional fields take their defaults on replacement. An omitted or null
external ID always creates a new row. Identical writes preserve `updated_at`.
REST POST and MCP `create_meeting` accept the listed meeting fields except `hidden`. Its `id`,
`created_at` and `updated_at` are server-managed and ignored on submission.
Only `external_id` identifies a row for replacement.

Detail PATCH and MCP updates preserve omitted fields. Pass both bounds when changing
`all_day`. Assigning another meeting's external ID returns 409, missing IDs
return 404, and invalid or unknown fields return 422 over REST. The MCP tools
report validation and missing-ID errors through the usual tool error result.

On Today, the Meetings card reads `GET /api/bar` for its read-only `tz`
(effective IANA timezone) and `day` (local YYYY-MM-DD of the most recent
4 AM reset, shared with the alarm override). The widget’s existing `date`
continues to be the local calendar date. The card queries eight local days
starting at 4 AM on `day`. Its collapsed summary always uses that window, independently of the viewed day. When timed
meetings overlap now, the summary shows the earliest start, then lowest ID.
Collapsed, the card lists today's meetings (time, color bar, title; finished ones
dimmed); expanded, it shows the timeline with day navigation and Hide. The Next
meeting tile reads the same window. `/calendar` opens the card expanded.


### Meeting navigation and visibility

Migration `0011_meeting_hidden.sql` adds `hidden INTEGER NOT NULL DEFAULT 0`
with a boolean CHECK. Existing meetings remain visible. Listings include hidden
meetings with a boolean flag; only the UI filters them from the next-meeting
summary, timed blocks and all-day strip.

`PATCH /api/meetings/{id}` accepts a strict `{ "hidden": true }` or
`{ "hidden": false }` body and returns the meeting (404 for an unknown ID).
The visibility variant rejects extra fields and non-booleans. Existing detail
PATCH remains available as a separate body variant; mixing detail fields and
`hidden` is rejected. It follows the same REST access rules as other writes.
POST and MCP create/update inputs reject `hidden`; external-ID replacement
and detail edits leave it untouched. There is no MCP visibility tool.

The expanded header offers Previous day, Next day and Today. Each viewed window
is `[day 04:00, next day 04:00)` in `/api/bar`'s `tz`, starting from its `day`
plus a calendar-day offset. Each boundary is converted independently to UTC
and queried with `Z` timestamps, including across DST. Today is disabled at
offset zero; the now line appears only there. The hidden count and Show list
belong to the viewed day, and Unhide restores the meeting. Day and toggle state
live only in the component: collapse preserves the day, and reload resets it.
