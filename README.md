# Agents Control

Agents Control is a local Kanban board for coding tasks. Track progress by step, inspect agent logs in the Control Room and compare time, cost and review scores. An optional Runner can take tasks from planning through verification and PR review.

[Quick start](#quick-start) · [Automation](#optional-automation) · [Phone access](#phone-access) · [Security](SECURITY.md) · [API](#api) · [MIT license](LICENSE)

## Quick start

Use Node.js 24.2 or later with npm. The board uses Node’s built-in SQLite support and has no npm dependencies. Run these commands from the repository root after cloning or extracting the source.

```sh
node --version
npm start
```

Open [the local board](http://127.0.0.1:6001). Choose **Create first task** on an empty board. Drag cards between columns or open a card, choose **Move to** and save. To create a sample card from another terminal while the board is running, use

```sh
curl -fsS http://127.0.0.1:6001/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Add keyboard navigation to the demo","priority":"normal"}'
```

By default the board runs locally with **agents off**. No model credentials, Docker, GitHub account or administrator privileges are needed for manual use. Local processes have full access. Keep this service on a trusted machine.

The database defaults to `data/board.db`. Set `DB_PATH` to move it. Run logs stay under `data/runs/`. Set `PORT` to change the local port. For a local settings file copy [.env.example](.env.example) to `.env` and start with `node --env-file=.env server.js`. The usual `npm start` reads exported environment variables.

## Optional automation

**Read [SECURITY.md](SECURITY.md) first.** The Runner bypasses agent approvals and can run commands, push commits and merge PRs. Use an isolated account and a disposable test repository for the first run.

1. Install Git, GitHub CLI (`gh`) and the agent CLIs you use. Sign in under the dedicated account. The Runner uses Unix process controls. Keep Mac awake is macOS-specific.
2. In **Setting → Repositories**, add an owner/repository name, absolute checkout path and the repository’s fast and full gate commands. Only configure commands and environment files you trust.
3. In **Setting → Limits & Models**, turn off unused families. Configure CLI paths if needed. Subscription quota readers default to `~/.local/bin`. The Runner looks on PATH unless you set the matching binary variable.
4. Restart with `CT_ENABLE_RUNNER=1 npm start`. Try one card first. On a fresh database automatic claiming (Drain) starts off. The scheduler resumes saved settings on existing databases.

| Variable | Effect |
|---|---|
| `CLAUDE_BIN`, `CODEX_BIN`, `AGY_BIN`, `GH_BIN` | Paths to CLI executables. Keep Git and gh on PATH for agent commands. |
| `CT_ENABLE_RUNNER=1` | Enables agents, CLI quota checks, GitHub statistics and scheduled worktree maintenance. |
| `CT_ENABLE_DISK_CLEAN=1` | With the Runner, permits manual and automatic host cleanup, including Docker volumes outside the project. Off by default. |
| `CT_ENABLE_KEEP_AWAKE=1` | With the Runner, lets Drain manage macOS sleep using the optional system permission described in [awake.js](src/awake.js). Off by default. |

**Upgrading an existing board** — finish or stop active agents before restarting. The default start leaves saved scheduler settings dormant. Enable the Runner explicitly to resume automation. Review your repository profiles, migration commands and environment file settings first.

## Phone access

The HTTP listener always stays on `127.0.0.1`. To add an HTTPS listener on a trusted LAN, provide a certificate valid for the selected LAN IP, its private key and a non-loopback `HOST`. The phone must trust the certificate. Store both files outside the repository.

```sh
HOST=0.0.0.0 CT_TLS_CERT=/secure/board.crt CT_TLS_KEY=/secure/board.key npm start
```

The HTTPS port is `PORT + 1` (6002 by default). On the local board, choose **Setting → Scheduler → Generate links**. Open the link matching the device network. A read link allows viewing logs. A write link also permits changes and control of an enabled Runner. Each role has one single-use code valid for five minutes. Generating new links replaces pending ones. A browser session lasts up to twelve hours and ends on server restart.

Old HTTP links and query-string tokens no longer sign in. After upgrading, select **Revoke access** to replace existing API tokens and disconnect all phones. Remote API clients use HTTPS with a Bearer token from the local `GET /api/auth` response. Protect that response like a password.

## Development

```sh
npm run dev               # restart on file changes
npm test                  # development checks require Gitleaks on PATH
npm run ci:fast           # syntax check of server.js and src/*.js
npm run ci:full           # the test suite
```

### Privacy checks for contributors

Development checks require Git, OpenSSL and [Gitleaks](https://github.com/gitleaks/gitleaks) (CI uses 8.30.1) on PATH. Running the board only requires Node.
After cloning, inspect any existing hooks, then run `npm run privacy:install` to set this repository's hooks path to `.privacy-hooks`.
If you already use custom hooks, preserve them and arrange for the privacy hooks to run before sharing changes.
Use a public Git identity, for example your GitHub no-reply address.

- `npm run privacy` checks tracked and non-ignored new files in the working tree. The commit hooks check the exact index, Git identity and message.
- The push hook checks outgoing branch names, commit messages, identities and file snapshots, including intermediate commits. A new branch uses known remote refs as its baseline. Use a full clone. Binary files, symlinks, submodules and annotated tags stop publication for owner review.
- Add private project names and other sensitive strings to `privacy-terms` inside the directory printed by `git rev-parse --git-common-dir`, one literal per line, matched case-insensitively. Use `git config --local privacy.requireTerms true` to stop checks if that file is missing or empty. Worktrees share it. Each clone needs its own list. Keep this list off GitHub.
- CI checks PR titles, bodies and commits on PR updates, and checks pushes to main before running `npm run ci:fast` and `npm run ci:full`. It runs generic rules and Gitleaks without the local list. CI runs after publication. A local failure must be resolved before pushing.

Keep drafts outside the checkout. For create and edit, put the title on line one and the full body below it. Comments use the whole input.
The PR commands send the checked text through an authenticated GitHub CLI after a successful scan. Use `text` for a local check only.
With privacy hooks installed, `ct ci` checks the current PR title, body and branch before accepting CI or local gate results.

```sh
node scripts/privacy.mjs text < "$draft"
node scripts/privacy.mjs pr create < "$draft"
node scripts/privacy.mjs pr edit 123 < "$draft"
node scripts/privacy.mjs pr comment 123 < "$comment"
```

Review attachments and logs manually. These checks cannot recognize every private detail or clean existing history, PRs or uploads.

## Board and Control Room

<details>
<summary>Workflow, topology and performance views</summary>

A Kanban board for tracking and evaluating coding agents. Each task moves through
`Todo → Step 1 Explore → Step 2 Plan → Step 3 Implement → Step 4 Verification → Step 5 PR/Merge → Completed`,
and agents report every step they run (model, effort, tokens, time, review score) through the API.
The board shows five columns: Todo, In Coding Progress (Explore, Plan, Implement), Verification,
PR/Merge and Completed. A card in a merged column carries a badge with its state.

Choose **Try an example** on an empty board to preview an editable task. Leave the repository blank for manual tracking. The setup checklist in **Setting** shows how many repositories have both required test commands.

Search by title, description, task ID or repository. Combine repository, priority and model filters to narrow the results. Model matches any of the three roles. Slot limits still count every active card.
On phones the board opens as a list. Tap a status to see that group or use the layout button to switch back to columns.
Scroll the list to move the header out of view. Tap **Timers** to inspect scheduled jobs or **Token Checkup** for quota details.
The header shows the last successful refresh. **Degraded** means the current view loaded but runner information is unavailable. Check-up stays **Unknown** until the next successful runner refresh. During a connection failure, existing cards stay visible and the page retries automatically.

Unsaved task changes stay in this tab's session storage. Choose **Keep draft** to resume in the same tab, or **Discard** to remove them. Reopen the same task or **New task** after a reload to recover a draft. Saving clears it.

Settings warns before leaving with unsaved changes. Preview the next Todo claim with **What would Drain start now?** using saved values. Expand **Advanced** for claim conditions and resource limits.

Settings checks the original values of changed fields when saving. Each repository profile is checked as a whole. If another editor changed the same settings, copy your edits and select **Undo changes** to load the latest values before retrying.

Use **Advanced agent settings** to review or change the model and effort for each role. The summary shows the defaults and flags PR review fallback. Collapsing the section keeps your selections.

The board turns that into per-step cost, wall time, cache hit rate and a bottleneck marker.
Each card shows its journey: a bar and a row per working state with the time spent there (from
`statusHistory`, the open state keeps counting) and the model:effort of that state's steps.
In **Control Room**, **Needs attention** sits at the top of the right column (above the topology on a phone) and lists questions, stalled agents, failed runs, paused work and holds. Select an entry to open its task. Quota warnings follow your scheduler thresholds.
**Output** counts running and paused agents separately from tasks in progress, queued for slots and still in Todo.

The **Control Room** tab is a terminal-style view of the same data: a node per task that
left todo (state, elapsed time, who works it, tokens, a 5-step progress strip), the workers behind
them with their quota, the next todos in the queue, a log of moves between states and the totals. Select the Drain-Task timer in the toolbar to confirm
enabling or disabling automatic claiming of Todo cards.
The Control Room's Topology card shares the same glass panel surface as the Check-up card in both 3D and 2D, with a seeded, twinkling three-layer starfield and the odd shooting star, the board as a white-gold star centred in the card (gold ripples, a turning dashed ring and arc; large 3D graphs scale to fit instead of pushing the hub up), cards in ice blue while they work (explore, plan, implement), amber while verified, grey dashed while queued, coders cyan, sub-agents silver and tool calls lime (red when failed); no purple or indigo. A running card has a breathing halo and a progress ring (how far along the workflow the card is: the board keeps no per-card percentage); its spoke carries a bright request out and a dim result back. Particle speed on a card's spokes (and its agents' and tools') follows the age of that card's newest live-log line: under 5 min 4x, 5-15 min 3x, 15-60 min 2x, 60-120 min 1x, over 2 h stopped (no log yet: 1x). Top left are stat tiles from board data only (cards running / shown, tool calls in the last 5 minutes and their rhythm, counted from the live log's timestamps), top right the Active / All calls and 3D / 2D switches (the pressed button is a flat lime, the same as the header logo, which is also the browser tab's favicon, `public/favicon.svg`), and a FOCUS chip per running card that spotlights that card's branch and its log lines. The Running / Paused / Queued / Waiting counts sit bottom right. `prefers-reduced-motion` freezes every animation.
The Log events panel (shown in 3D and 2D) floats over the card's bottom-left corner as a bare title and rows (no border, fill or shadow) (newest line on top, older lines fading) and combines recent and live output from running and
paused agents. Each line shows the time, its card's short ID in the card's colour, a direction arrow (→ call, ← result, … thought) and the text. When an agent starts a background command the log shows `⏳ background · <description>`, and `✓ background done · <summary>` (red `✗ background failed` on a non-zero exit) when it ends; while the agent still waits on one, a pinned `⏳ waiting on background: <description> · <elapsed>` row sits above the lines (it updates with the board refresh and goes when the task list is empty or the agent ends). Long entries are
truncated to a single line with an ellipsis, and hovering shows the full text. When a new line arrives for a card it slides in with a lime flash and that card's current tool node (3D) or running agent (2D) fires a burst ring. On a phone (<= 640px) the card is about 520px tall with the counts above the focus chips along its bottom, without the agent models and tool commands, and the log is its own panel under the card with a coloured dot in place of the ID.
The Check-up card (in the right column below Needs attention, and below the graph on a phone) shows the check-up job's parameters read-only (interval, last and next run, runs, last heartbeats and ended runs, quota stop limit and stops, alerts, last error) and every claim condition (order, min priority, repositories, coding agents, coding limit, new claims, claims left, queue hold, load, free disk, quota drain / skip limits, family caps, pass score, max rounds, stalled after, stop stalled after, max attempts, PR stale after, test workers, math threads, agent nice), with the live value next to the limit for coding agents, the coding limit, load, free disk, family caps (running per family, e.g. `claude 1/4`) and the quota skip and stop limits (the busiest subscription family's usage, e.g. `claude 62% (max 85%)`; test workers and math threads read `max N`; with the Runner off only the limits show) (a missing or non-numeric live value shows —, and a row turns red when its live value hits the claim limit: coding agents >= max, coding limit reached, new claims off, claims left 0, a quota family unread or stale, quota over the drain band, load > max, free disk < min, a family at its cap, quota at its limit; never when the limit is off; the last two rows, **Claim blocked by** and **Todo skipped**, list the reasons Drain would give now, as `POST /api/claim/dry-run` does), and the titled Topology graph fills the left column (one column on a phone, where the graph, 3D and 2D, is centred between the stat strip and the counts). The toolbar rings show Load-AVG (when the Runner is enabled), Check-up, Drain-Task and Task (active non-queued cards in the centre over the open-task total, excluding Completed, across all repositories, kept current on every tab; — until the tasks have loaded). On desktop the toolbar rings are equal-width columns (the donuts are evenly spaced). On a phone the toolbar rings share one row, the Token Checkup title and its checked time sit on one line, and each Kanban column is about 95% of the screen wide (snapping as you scroll sideways). The toolbar timers no longer show a running count.
In the Control Room's 3D graph, **Active** shows running tool calls and hides TODO cards.
**All calls** includes TODO cards and the newest finished calls. The hub totals are the same in both modes.
The **Performance** tab compares coder model:effort pairs across tasks: review score against
the average cost of the Implement step, and charts the merged PRs per day of every repository.
**Avg price per task** uses all steps of every priced task in range. Cost per accepted task divides that same total by the number scoring at least 8. **Best pair** shows the model and effort with the lowest cost per acceptance among pairs with at least five priced tasks and one acceptance.

</details>

## Operations

Open **Control Room → Server health & change history** on the local machine. Refresh on demand to see uptime, memory, completed requests, server errors and the delay of the most recent one-minute timer. Hourly SQLite samples retain request and error totals and the peak memory and timer delay for up to 30 days. Sleep or a busy event loop can delay sampling. Gaps can indicate downtime. Process counters reset on restart.

Control Room shows running, paused, queued and waiting counts inside the Topology card. It warns about errors in the last minute, failed or overdue samples, scheduler failures or delays over a minute, and three consecutive hourly memory peaks that rise by at least 25% overall. Expand history for a labeled memory trend and hourly values. Run `node scripts/check-health.mjs` independently on the server machine for a one-shot check (exit 1 on warnings or downtime). Use the same `PORT` as the board. Add `--watch` to check every 30 seconds and print changes. Use an external supervisor to keep this check running across restarts.

Filter by event and task ID prefix before paging. Selected numeric and boolean settings include before and after values. History records task edits, state transitions, deletes, restores, run transitions and settings sections. The most recent 5,000 events are retained with pruning every 100 events. Sources distinguish the local interface, the board CLI, scheduled work and phone requests. They describe the request channel, not an authenticated human identity. This local history can be changed by someone with database access. No previous history is reconstructed.

The board requests fresh data when the tab returns to the foreground. Hidden tabs pause dashboard polling. Idle task lists, runs and settings support conditional reads. For incremental task updates, send `X-Board-Delta: 1` and the previous response's ETag as `If-None-Match`. Merge `changed` by ID and delete IDs in `removed`. Retain the snapshot on 304 and replace it on a full array. Active cards refresh their timers even without edits. Monitoring samples do not invalidate the task list. Each column renders 40 cards at a time. Search and counts cover the entire board.

Run repeatable checks against an isolated in-memory board with synthetic data. The load check accepts a card count, client count and rounds per client. It measures the initial snapshot and conditional reads, then races edits against one version. The soak check accepts a duration in seconds and reports memory and errors. Neither starts an agent.

```sh
node scripts/load.mjs 10000 32 20
node scripts/soak.mjs 125
```

See [acceptance criteria](docs/QUALITY.md) for the scoring rules. The optional browser suite uses installed Chrome, OpenSSL with `-addext`, and isolated test packages. It creates an in-memory board, issues temporary grants and pins a temporary certificate in the test browser. Both test listeners bind to loopback.

```sh
checks=$(mktemp -d)
echo '{"dependencies":{"playwright-core":"1.56.1","axe-core":"4.14.1"}}' > "$checks/package.json"
npm install --prefix "$checks" --ignore-scripts
NODE_PATH="$checks/node_modules" node scripts/check-ui.mjs
```

## API

The **API** sub-tab of the **Setting** tab in the app documents the same API for agents: the workflow states, a copy-paste
quickstart and an endpoint reference.

All bodies are JSON and need `content-type: application/json`. Every task response includes a
derived `metrics` object (see below).

| Method | Path | Body |
|---|---|---|
| `GET` | `/api/health` | Local process counters and hourly samples |
| `GET` | `/api/audit?before=…&task=…&action=…` | Local history in pages of 50. Omit the cursor for the newest events. |
| `GET` | `/api/tasks` | |
| `POST` | `/api/tasks` | task fields, `title` required |
| `GET` | `/api/tasks/:id` | |
| `PATCH` | `/api/tasks/:id` | any task fields. A new `status` is appended to `statusHistory`. Optional `expected` maps fields to their original values. A mismatch returns `409` without saving. |
| `DELETE` | `/api/tasks/:id?updatedAt=…` | Send the version from the opened card to reject stale deletes. Scored runs remain in Performance. |
| `POST` | `/api/tasks/:id/restore` | Send `{ deletedAt }` from the deletion's `X-Deleted-At` header within 15 seconds. Restores the card if space permits. Stopped agents stay stopped. |
| `POST` | `/api/tasks/:id/merge` | Local active reviewer only. Send `{ agentId, head, reviewerDefects }` via `ct merge`. |
| `POST` | `/api/tasks/:id/run` | Retry a Todo card under the Start checks, allowing a previously failed or stopped run. |
| `GET` | `/api/tasks/:id/light-gate` | `{ ok, reason }`: whether the PR in review may merge on the `light` gate instead of `full`, and why not (`409` no PR in review) |
| `GET` | `/api/tasks/:id/review-target` | Inspect the open PR's repository, number and commit before manual review. |
| `POST` | `/api/tasks/:id/review` | Send the confirmed `{ repository, pullRequestNumber, head }`. A changed or unavailable target returns 409. |
| `POST` | `/api/tasks/:id/pause`, `/api/tasks/:id/resume` | Send the displayed `{ runId }`. A different run or state returns 409. |
| `POST` | `/api/tasks/:id/steps` | a step record |
| `PATCH` | `/api/tasks/:id/steps/:index` | step fields to change (e.g. `endedAt`, tokens, `score`) |
| `POST` | `/api/tasks/claim` | `{ agentId, leaseSeconds? }`: books the next todo (see below) |
| `POST` | `/api/tasks/:id/claim` | `{ agentId, leaseSeconds? }`: books that one todo (`409` if it is not todo, needs input, or `coding` is full) |
| `POST` | `/api/tasks/:id/advance` | `{ agentId, to? }`: the claim's holder asks for the next working state; the board moves it, queued when that state is full or its claim conditions do not pass (`409` if not the holder or no next state). `to` (a state or a list) is where the caller expects the card to go: a card already in `to` answers `200` and does not move, any other target is `409` with nothing moved. `to` is only checked while a Runner is on. With the Runner, a move into `pr` by the Runner's own card agent (`ct:<id8>`) is also `409` unless the card's newest run is a Verifier run that scored PASS (any other holder, and a card with no run at all are not checked) |
| `POST` | `/api/tasks/:id/heartbeat` | `{ agentId, leaseSeconds? }`: extends the claim's lease; may also carry `usedTokens` and `workflowSteps` (replaces the list) |
| `POST` | `/api/tasks/:id/gates` | `{ agentId, name, head, exit, dirty?, command?, where? }`: the claim holder or a running agent of the card (the PR Review Agent) records a gate it ran (`ct gate`); `task.gates[name]` = `{ head, exit, dirty, command, where, at }`, the latest per gate, tied to its commit (`400` bad name/SHA, `409` neither the claim holder nor a running agent of the card) |
| `POST` | `/api/tasks/:id/needs-input` | `{ agentId, question }`: hands a claimed card (`explore`–`verify`, or `pr` for its running reviewer) back to `todo` on `HOLD`, sets `needsInput` and frees its slot (`409` if not the holder / running reviewer or wrong state) |
| `POST` | `/api/tasks/:id/complete-nopr` | `{ agentId, evidence }`: the claim-holding Coder closes a card in `explore`, `plan` or `implement` that needs no code change (already done on `main`, duplicate, pure question): sets `result` (`No PR needed: <first 200 chars>`) and `summary` (first 2000 chars), moves the card to `done`, releases its claim and promotes the queue (`400` if `evidence` is empty, `409` if not the holder or not in `explore`–`implement`). `ct complete-nopr "<evidence>"` calls it; when the Coder exits cleanly the board removes the worktree and local branch if it has no commits and no uncommitted changes (Verifier/Reviewer never run) |
| `POST` | `/api/tasks/:id/rework` | `{ agentId, findings }`: the running PR Review Agent sends a `pr` card back to `implement` for the next Coder round (`REWORK`), or to `todo` on `HOLD` once `maxRounds` is reached (`{ result, round, maxRounds, pr }`). `ct rework "<findings>"` calls it and comments on the PR. `409` if no reviewer is running on the card |
| `POST` | `/api/tasks/:id/findings` | `{ agentId, kind?, title, detail?, file? }`: the running Verifier or reviewer of the card files a problem the PR does not fix as a new `todo` card (`201`) in the same repository, titled `PR#N follow-up fixes: <title>` (`out-of-scope`, `security` (priority `high`) for the other kinds; `Card <id8>` when there is no PR yet), inheriting the parent card's `codingModel/Effort`, `verificationModel/Effort` and `prModel/Effort`. Deduplicates against open `todo` cards tied to the same card/PR by normalized title (case, whitespace, trailing punctuation; returns `200 { id, title, kind, duplicate: true }` without creating a new card). An out-of-scope card (title starting with `PR#N out-of-scope`, `Card <id8> out-of-scope` or `OOS`) cannot file `out-of-scope` or `follow-up` (`409`, "fix in this PR"; `security` still files). While the PR is still open (`status !== 'done'` with `pullRequestNumber` and `prFiles`), a non-security finding on a file changed by the PR (via `file` or matched in `title`/`detail`) is not created and returns `200 { held: true, kind, file, reason }` so it is fixed in the PR instead; after merge it files normally. `ct finding <kind> "<title>" "<detail>" [--file <path>]` calls it. `409` if no such agent is running on the card |
| `GET` | `/api/main-red` | `{ "<owner/repo>": { reports, red, since, fixTaskId } }`: repositories with a reported failing test on main (see **Recovery**) |
| `POST` | `/api/main-red` | `{ agentId, repository, test, alone? }`: an agent reports a test failing on main (`ct main-red "<test>" [--alone]`); answers `{ repository, red, opened, fixTaskId, reports }` (`400` on a bad body or a repository with no profile, `501` without a Runner) |
| `POST` | `/api/main-red/clear` | `{ repository }`: marks main green again by hand (`404` when it is not red) |
| `GET` | `/api/auth` | Local only. Issues new phone links and returns API tokens if the HTTPS listener is running. |
| `POST` | `/api/auth/pair` | HTTPS only. Exchanges a single-use code for a secure browser session. |
| `POST` | `/api/auth/rotate` | Local only. Revokes sessions and links and replaces both Bearer tokens. |
| `POST` | `/api/disk-clean` | Local only. Returns 501 without a Runner or 403 when cleanup is disabled. See **Recovery**. |
| `GET` | `/api/performance` | `{ rows, series, kpis, trends }` for the Performance tab; optional `?range=today\|week\|month\|quarter\|all` (default `all`; any other value, empty included, returns `400 { "error": "range must be one of today, week, month, quarter, all" }`) (see below) |
| `GET` | `/api/prs-per-day` | `{ checkedAt, from, to, repositories, days, maxPerDay, avgPerDay, errors }`: merged PRs per day and repository from GitHub; optional `?range=today\|week\|month\|quarter\|all` (default `all` = 365 days; any other value, empty included, returns `400 { "error": "range must be one of today, week, month, quarter, all" }`) (see Performance) |
| `GET` | `/api/meta` | statuses, priorities, efforts, known models |
| `GET` | `/api/usage` | `{ checkedAt, cards }` for the Token Checkup (each card includes `authMode`: `"subscription"` or `"api-key"`, and `readAt`, when a window last came back with a figure; `api-key` cards have `null` windows; see below) |
| `GET` | `/api/settings` | `{ limits, models, authModes, queueLimit, repositories }`: how many tasks each slot (`coding`, `verify`, `pr`) takes (`null` = no limit), which models are checked, each family's auth mode (`"subscription"` default or `"api-key"` — mode only, never a key), the queue cap and the registered repositories (`{}` when none) |
| `PATCH` | `/api/settings` | `{ limits: { coding: 3, verify: null }, models: { claude: false }, authModes: { claude: "api-key" }, repositories: { "owner/repo": { ... }, "other/repo": null } }`: only what is sent changes (`400` on an unknown family/slot/key or invalid value); `authModes` accepts `"subscription"` or `"api-key"` for `codex`, `claude`, `agy-gemini` (mode only, never a key); a repository profile replaces that repository's whole profile, `null` removes it. Optional `scheduler` and `claimConditions` accept the same patches as their own endpoints. All groups commit together. |

**Task fields:** `title`, `repository`, `priority` (`critical|high|normal|low`),
`status` (`todo|explore|plan|implement|verify|pr|done`), `description`, `summary`, and a model + effort
for each role: `codingModel/Effort` (the Coder),
`verificationModel/Effort`, `prModel/Effort` (Step 5 PR Review Agent; empty = Opus default; a Codex or AGY model has no reviewer path, so the reviewer runs Opus at its default effort and the run's `note` says so) (effort: `low|medium|high|xhigh|max`). In the task dialog each Model is a native `<select>` (options from `meta.models`, first option `—` = empty), like Effort; a stored value outside the list is added as a temporary option so Save keeps it.

**PR fields** (reported by the agent that opens the PR; all default
to null): `pullRequestNumber`, `filesChanged`, `additions`, `deletions`, `testFilesChanged`
(integers ≥ 0), `hasMigration`, `hasNewDependency` (booleans) and `workType` (free text, e.g. `ui-layout`). A card the Runner works gets them (and `prFiles`) from `gh pr view` when the Verifier opens the PR and again at the merge, before cleanup reads `hasMigration`. An agent also reports `result`, `lastError` (text), `reviewScore` (0-10) and `usedTokens`.
`reviewerDefects` (integer ≥ 0 or null) counts the in-scope code or test defects the PR Review Agent fixed, because the
Step 4 score is frozen at the verifier's round: the board shows it next to the score (`8.5 · reviewer fixed 1`), null shows nothing.

**Repositories.** The board holds, per repository, what an automation needs to work on it, so a card's
`repository` is enough to find the local checkout and the gate commands. They live in the Settings dialog
(Repositories section) or in `PATCH /api/settings`, and the card form's Repository input suggests the stored names
(a repository that is not stored is still valid on a card). A profile: `path` (absolute, the main local checkout, required),
`gates` (shell commands run at the worktree root, any of `quick` = per-change gates before the verifier, `fast` = the full fast gate on the final commit,
`full` = the whole suite before merge, `build` = production build, `e2e` = end-to-end tests for behaviour changes), `ciPath` (a separate CI clone where
`full`, `build` and `e2e` run, or null), `envFile` (relative file copied from `path` into each new worktree, or null; its `DATABASE_URL` is passed to `migrate`) and `migrate` (command run in `path`
after a merge that added migrations, or null). `GET` returns all five keys for every repository.

```json
{ "repositories": { "example/demo-app": {
  "path": "/work/demo-app",
  "gates": { "quick": "npm test", "fast": "npm run ci:fast", "full": "npm run ci:full" },
  "ciPath": null, "envFile": ".env", "migrate": null } } }
```

**Gate discipline (`bin/ct`, `src/gates.js`).** Agents run the profile's gates through `ct`, never by hand:
- `ct gate <quick|fast|light|full|build|e2e>` runs the gate (`sh -c`, `CT_SHA` / `CT_WORKTREE` set) on HEAD, writes `.context/gate.json` and records it on the card (`POST /api/tasks/:id/gates`). A missing `fast`/`full` gate is `STOP: NO-GATE <name>` (exit 4, nothing runs); a missing `quick`/`build`/`e2e` is `SKIP-GATE` (exit 0). Every gate but `quick` refuses an uncommitted tree (`.context/` aside). `full`, `build` and `e2e` are heavy: they run one at a time on the machine (a lock in the temp dir, `CT_HEAVY_LOCK`; `HEAVY-WAIT` lines, at most 45 min, a dead holder's lock is taken over; Check-up adds a `HEAVY-LOCK-OLD` alert in `GET /api/runner` `alerts` and Control Room if held for 75 min or more, without removing the lock) and, when the profile has a `ciPath`, in that clone checked out at the worktree's HEAD (a clone that moved off it during the run is recorded as failed).
- Per-step gates: Step 3 (Coder) runs `quick` and `fast` on the final commit (never `full`); Step 4 (Verifier) runs `quick`/`fast` once on the SHA it approves (never `full`, `build` or `e2e`) and checks the approved SHA is pushed; Step 5 (PR Review Agent) runs `fast`, `full` (or `light`, below) and ONE of `e2e` (a behaviour change) or `build`, never both. No agent may bypass pre-push hooks (`--no-verify`, `SKIP_FULL_GATE`).
- `ct complete-nopr "<evidence>"`: from Steps 1–3 (`explore`–`implement`), lets the claim-holding Coder finish a card that needs no code change with concrete evidence (`result: "No PR needed: …"`, `summary`, moves directly to `done`, releases the claim, ends the run cleanly, and removes the worktree and local branch when it has no commits and no uncommitted changes).
- `ct rework "<findings>"`: from Step 5, comments findings on the PR and sends the card back to `implement` (or `HOLD` after `maxRounds`) for the Coder's next round; on the next PASS the Verifier reuses the existing PR. `ct needs-input "<question>"` remains available for unresolvable conflicts or owner decisions.
- **Light gate (off unless the profile sets `gates.light`).** A small, low-risk PR may merge on `light` instead of `full`; `fast` and `build` or `e2e` still run. The board decides from the PR on GitHub (`GET /api/tasks/:id/light-gate`) and checks again at the merge.
  Light needs all of: at most 100 changed lines and 8 files; only `.ts`, `.tsx`, `.css` and `.md` files, none under `auth`, `api`, `db`, `drizzle`, `migrations`, `middleware` or `proxy` or named for permissions, sessions or config; no moved or copied file; no SQL; no added or removed line about access (permissions, roles, admin, auth, sessions, tokens, cookies) or a `.where(` filter, docs and tests aside; work type not `migration` or `concurrency-permissions`; main not red. An unreadable PR needs `full`, and so does a commit on which `full` already failed.
  Full is delayed, not dropped: each PR is rebased on main, so the next `full` also tests the light merges before it, and after 4 light merges in a row the next PR must run `full`. A repository with a light gate merges one PR at a time. A merge resets the count only when its commit contains the current main. Until then main can hold up to 4 merges without a full run: run `full` on main before a release. Light skips what only `full` runs (integration, Python and coverage checks in a typical setup).
  The command must run everything the repository's pre-push hook runs, since `ct push` skips the hook after `fast` and `light` pass. For a husky repository: `sh .husky/pre-push </dev/null`.
- `ct ci <pr>` reports the current checks. Green CI permits the merge. So does `CI BILLING` (every failed check carries only GitHub's billing message, so the jobs never started) when the card records passing, clean `fast`, `full` (or `light`) and `build` or `e2e` gates on the PR's head (`LOCAL-GATES ok`). Pending, red, mixed, unreadable or missing checks block it.
- `ct merge <defects fixed>` replaces `ct merged`. The active local reviewer requests a squash merge. The server checks the configured commands and clean gate records on the final local SHA, the open PR, GitHub readiness and the CI result (successful, or billing-blocked as in `ct ci`, read from GitHub by the server). In repositories using privacy hooks it checks live PR text again. A changed head is rejected by GitHub. The card moves to Completed only after GitHub confirms the merge. Inspect GitHub before retrying an interrupted request.
- Treat agents and their CLI credentials as trusted. These checks govern board-initiated merges. Keep branch protection enabled to govern writes made directly to the hosting service.
- `ct overlap` lists other open PRs that touch this branch's files; `ct push` pushes with `--force-with-lease` under the heavy lock. The reviewer brief's Step 5 rebases onto the base, renumbers a clashing drizzle migration, pushes, then runs the gates again.
- **Reviewer warnings (`src/warnings.js`, `agents/reviewer-brief.md`):** the PR Review Agent's brief carries a **Warnings** header with `SQL-CHANGE <id8>: <files>: integration run required` when `gh pr diff` touches `drizzle/` or adds SQL/query lines in non-test code (`SQL-CHANGE UNKNOWN <id8>` when the diff cannot be read — requires running the full/integration gate and reading those files in full), and `NO-RELOOP <id8>` when the only scored Step 4 Verifier round is below `passScore` or a Step 3 Implement run ended after the last scored Step 4 round.

**Test workers (Vitest).** In Settings → Scheduler → Resource limits, this setting
exports `AGENTS_CONTROL_VITEST_MAX_WORKERS` to Runner-started agents (default 6).
Repositories can read the value in their unit Vitest config and use it as a
`maxWorkers` limit. Integration suites keep the file parallelism defined in
their own config. Turning the setting off omits the variable.

**State limits.** The **Setting** tab sets how many tasks each of three slots can hold: `coding` (`explore`, `plan` and `implement` share it), `verify` and `pr`; the header of each column then shows its slot's count (`2 / 3`, with `+N queued` when cards wait),
turned amber when that slot is full, and Todo and Completed show the plain count.
Dropping a card on In Coding Progress asks for `explore`, on Verification for `verify` and on PR/Merge for `pr` (no change when
the card is already in that column).
A full state refuses another task with `409 { "error": "coding is full (3/3)" }`: a `PATCH` or `POST`
that puts a task there (dragging a card included) and a claim into `explore`. Moving a card between `explore`, `plan` and `implement` stays in the coding slot, so it is never refused or queued. A claim answers `204` only
when no todo is left. Tasks already in a state stay when its limit is lowered; it just takes no more.
Todo and Completed take no limit.

**Queue.** An `advance` into a full state does not fail: the card moves there queued, with
`queuedAt` set (null otherwise; server-managed, `PATCH` ignores it). A queued card shows a **Queue** badge, holds no slot
and is left out of the counts (a column header adds `+N queued`). When a slot frees up (an active card in that state
moves on, is moved to another state, is deleted, its lease runs out, or the limit is raised) the queued card that has
waited longest takes it, a critical one first, and its `queuedAt` goes back to null. A `PATCH`, a `POST` and a claim still answer `409`.

**A free slot also needs the claim conditions.** With the Runner on, a card in flight takes a free slot of its next step (`advance`,
rework, a resumed HOLD, or leaving the queue) only when the conditions a claim uses for running an agent pass too: `LOAD-HIGH`,
`DISK-LOW`, `MAX-PARALLEL` (Coders counted apart from Verifiers and reviewers), `AUTHMODE-NOENV`, `QUOTA-UNKNOWN`, `QUOTA-STALE`, `QUOTA`,
`QUOTA-DRAIN` and `FAMILY-CAP`, read for the model that step runs. A Critical card passes the quota ones, as in a claim. Otherwise the card
waits queued and a later card that passes goes first. Drain and Check-up ask again on every run, as does any event that frees a slot.
Not applied: `QUEUE-HOLD` and `QUEUE-FULL` (a full queue could never empty), `NO-NEW-CLAIMS`, `CLAIM-BUDGET` and `MAIN-RED` (new work only).
Only running agents count, so Drain checks `FAMILY-CAP` again when it starts the agent of a card that holds a slot.
A card already holding its slot keeps it, moves within the coding slot are not checked, and neither is a card the owner moves by hand.

`GET /api/tasks` gives each queued card its `queuePosition` (1, 2, ... per slot, in promotion order; null when active), and
the badge reads `Queue #1 · 12m` (position and time queued). A column lists its active cards first, then the queued ones in that
order; pr's active card shows **Reviewing** while pr has a queue (only pr: elsewhere the state badge already says it), and an active verify card always shows **Verifying**.
The `PR #N` badge sits in the row under the model badges, ahead of the bottleneck, Review, ag-running (an agent has a step open) and advance-late badges.
Each card's title starts with a monospace badge holding the first 8 characters of its id (the short id agents use, e.g. `Coder abcd1234`); hovering it shows the full id.
A card that has entered a rework round (Implement step `round >= 2`) shows an orange `R{round}` badge (e.g. `R3`) right after its priority in every column (Implement, Verification, PR/Merge, Completed); round 1 shows no badge.
A card whose description has a line starting `HOLD` (Markdown around it counts, `HOLDING` does not) shows a **HOLD** badge after its priority (and any rework badge).
Time spent queued is not the state's time: leaving the queue stamps `queuedUntil` on the history entry, and the card's timeline shows
it as a **Queue wait** row. Step costs, wall time and Performance come from the Workflow Steps, whose rows start when an agent
starts (a reviewer only after promotion), so a queue wait never adds to them.
A card whose state lasted 30 min or more, followed by one that ended in under a minute, shows **advance late?** (a Coder that
ran `board.py advance` late, all at once); display only.

**pr's queue and parallel reviews.** `prFiles` (a list of paths, or null) is the PR's changed files, sent by the agent before the card
enters pr (null when `gh` listed only part of them); a claim clears it. In pr:
- Order: critical first, then **docs-only** PRs (every path under `docs/` or `wiki/`, or ending in `.md`), then the longest queued.
  A docs-only PR never goes before a critical one in the order.
- Overlap: a card takes a free pr slot only when its PR shares no file with a PR already in review. Every repo's wiki log (`wiki/log.md`, `wiki/<dir>/log.md`) is exempt
  (append-only; the reviewer resolves it at rebase); nothing else is (a pinned-count test file shared by both still overlaps). A card with
  no `prFiles` overlaps every PR, so it enters only an empty pr. An `advance` into pr with a free slot but an overlap queues the card.
- A queued card that overlaps is passed over, not waited for: it keeps its position while the next card that fits takes the
  slot (so with an overlap, a later or non-critical card can be reviewed first).
- Only `advance` and promotion apply the overlap rule: a `PATCH` or drag into pr (an owner's move) checks the limit only.
  A `PATCH` of `prFiles` re-runs promotion.
- `bypassOverlap` (boolean, set by the owner on a critical card that fixes a red main): the card takes a free pr slot even when its
  PR overlaps one in review (or has no `prFiles`). The limit still caps it and the queue order is unchanged; a card entering after it
  still overlaps it. A `PATCH` of `bypassOverlap` re-runs promotion.

**Claiming a task.** `POST /api/tasks/claim` with `{ "agentId": "...", "leaseSeconds": 3600 }` picks the
next `todo` (critical first, then oldest), moves it to `explore` and records `claimedBy`, `claimedAt` and
`leaseUntil`, all in one step, so two agents never get the same task. It answers `200` with the task, or
`204` when no todo is left. `repositories: ["owner/repo"]` limits it to those repositories, and every claim adds 1 to the
server-managed `attemptCount` and clears the previous attempt's `reviewScore`, `reviewerDefects` and `prFiles` (its scored steps stay). The claim is a lease: send `POST /api/tasks/:id/heartbeat` with the same
`agentId` before `leaseUntil` to extend it (`leaseSeconds` defaults to 3600). A heartbeat answers `409`
when the claim is not active: another agent's, run out, or the card was moved to `todo` or `done`. A lease
that runs out sends its card back to `todo` (recorded in `statusHistory`) the next time the board is listed,
claimed from or sent a heartbeat (a card in `pr` is waiting for review and keeps its place). The exception is a `pr`
card with no `pullRequestNumber` (no review can start without one): when it has held its pr slot (not queued) for 15 minutes
with no agent running on it, the check-up job moves it back to `todo` on HOLD (`needsInput.by` = `checkup`, the reason on
top of its description), so it frees the slot and the queue behind it until the owner answers. The claim fields are server-managed: `PATCH` ignores them, and moving a
card by hand does not clear them.

**Driving the board from an agent.** An agent walks a card through the board in this order:

1. **Claim.** `POST /api/tasks/claim` takes the next todo, or `POST /api/tasks/:id/claim` takes that one todo. Either moves the card to `explore` (`204`: no todo left; `409`: `coding` is full or the card is not todo or needs input).
2. **Heartbeat.** While it works, `POST /api/tasks/:id/heartbeat` with the same `agentId` extends the lease, and may carry `usedTokens` and `workflowSteps` (replaces the list).
3. **Advance.** As it starts each next step, `POST /api/tasks/:id/advance` with the same `agentId` moves the card on: `explore` -> `plan` -> `implement` -> `verify`. A full next state queues the card there (`queuedAt`, see **Queue**). It answers `409` when the caller does not hold the claim or the card has no next state.
4. **Report.** With the PR open, `PATCH /api/tasks/:id` sends `result`, `summary`, `reviewScore`, `usedTokens` and `pullRequestNumber`; a last `advance` then moves the card to `pr` for review, where its lease is never taken back.
5. **Done.** After the merge, a `PATCH` with `"status": "done"` completes the card (`advance` stops at `pr`).

**Needs input.** If an agent is blocked on an owner decision while a card is in `explore`, `plan`, `implement` or `verify`, `POST /api/tasks/:id/needs-input` with `{ agentId, question }` hands the card back to `todo`, releases its claim and slot (promoting the next queued card), sets the server-managed `needsInput` field (`{ question, at, by }`, `null` otherwise; `PATCH` ignores it), and prepends `HOLD — NEED INPUT: <question>` to `description`. While `needsInput` is set, `POST /api/tasks/claim` skips the card and `POST /api/tasks/:id/claim` answers `409`. The card is released only when a `PATCH` of `description` leaves no line matching the `HOLD` rule (replacing the `HOLD — NEED INPUT` line with another `HOLD` line keeps `needsInput` set, and moving the card by `status` alone does not clear `needsInput`).

**Recovery (Check-up and Drain).** The web Runner carries recovery rules, set under `PATCH /api/claim-conditions` (Settings → Scheduler → Claim conditions; `null` = off):

- **Stalled agents** (`stallMinutes` 30, `stallHardMinutes` 30). Each check-up looks at every `running` agent (never a paused one). If its log, its start and its last resume are all older than `stallMinutes`, and it has no live process of its own (a gate, suite or build in its process group or below it, younger than 3 h and started at least 2 minutes after the agent, explains a quiet log; helpers that start with the agent, such as MCP servers, explain nothing, and an agent that `ps` cannot find counts as busy; a gate started in the agent's first 2 minutes and still silent after `stallMinutes` is not told apart from a hang), the run is marked `STALLED`: an alert on the card and in `GET /api/runner` `alerts`, nothing more (a headless agent has no inbox for a status check, so there is no resume message). If it is still quiet `stallHardMinutes` later it is `STALLED-HARD`: the agent is stopped (`stopReason: "stalled"`, the reason in the run's `error`) and Drain starts a new agent of the same kind in place: the card stays claimed in its state (a Coder card in `explore`, `plan` or `implement` is not given back to `todo`), in the same worktree and round, with no new claim, so `attemptCount` does not change, and on every STALLED-HARD (a stall never counts as an attempt and never puts the card on HOLD). A Coder's new brief carries a Recovery note naming the card's step. The log moving again, or a process appearing, ends the episode. Needs Drain on; with it off the card waits in its state for the Run button, which resumes it the same way.
- **Retry** (`maxAttempts` 2). Drain starts a `todo` card again when its last Coder run failed, or was stopped by the quota guard (never by the owner's Stop), and the card's `attemptCount` (one per claim) is below `maxAttempts`. A Coder that fails in a rework round (round 2 or later) is not given back to `todo`, which would restart it at round 1, Step 1, with a fresh round counter: the card stays in `implement`, claimed, and Drain starts the next Coder at the same round with the findings of the Verifier (or PR Review Agent) that sent it back and a Recovery note, while the runs of that round are below `maxAttempts` (one the owner stopped waits for the Run button, which resumes it at the same round). The run that uses the last attempt puts the card on HOLD (`needsInput`, once, when that run ends; clearing the HOLD does not hold it again, and the card then waits for the Run button as `LAST-RUN-FAILED`). A Verifier is retried the same way (runs of its kind in the round, counted from the card's current claim, so a HOLD and re-claim starts afresh; a verify card out of attempts goes on HOLD), and a PR Review Agent too (a `pr` card out of attempts stays, with its PR-STALE alert). `maxAttempts: null` = the owner retries every failure, as before. Drain has to be on.
- **PR-STALE** (`prStaleMinutes` 120). A card that has held the pr slot that long (queue wait excluded), or whose newest PR Review Agent failed or was stopped with nothing on the card, gets a `PR-STALE` alert (`GET /api/runner` `alerts`, a pill on the card, the Check-up card). Nothing is stored: it goes when the card leaves `pr` or an agent is on it again.
- **Main red.** Main of a repository is red when one agent reports a failing test with `alone` (it fails on a clean main), or two different agents report the same test (`ct main-red "<test>" [--alone]`, `POST /api/main-red`). Once, per repository, the board opens a `critical` card with `bypassOverlap` to fix it; until that card is `done` (the check-up then clears the state) or `POST /api/main-red/clear`, Drain claims no other `todo` card of that repository (`MAIN-RED` in `POST /api/claim/dry-run`). Running agents are not stopped. The state is kept in the board's settings table. Not done: detecting a red main by itself (an agent or the owner reports it), and telling running agents that it is being fixed.
- **Heavy lock old (`HEAVY-LOCK-OLD`).** If the machine-wide heavy lock (`CT_HEAVY_LOCK`) has been held for 75 minutes or more, Check-up surfaces a `HEAVY-LOCK-OLD` alert (holder and age) in `GET /api/runner` `alerts` and the Control Room Check-up card. Alert only: the lock is never removed or taken over.
- **pid reuse.** Each run records when its agent and log writer started (`pidStart`, `stamperStart`, from `ps -o lstart=` in the C locale and UTC). After a restart a live pid counts as the agent only if it started at that time; and Stop never signals a process group whose leader is a different process. A run saved before this (no start time) is judged by the pid alone, as before.
- **Auto disk cleanup on `DISK-LOW`** (`src/diskclean.js`). Requires both `CT_ENABLE_RUNNER=1` and `CT_ENABLE_DISK_CLEAN=1`. When free disk drops below `minFreeDiskGb`, Check-up (`tick`) and Drain run one cleanup pass per 15-minute cooldown (never crashing the Runner on missing tools, errors or timeouts; note the pass runs synchronously on the server event loop, so HTTP/`ct` requests wait while it runs) and record the result in `GET /api/runner` (`lastDiskClean` and a `DISK-CLEAN` alert): (1) empties `<repo>/node_modules/.vitest-cache` for each registered repository, skipped if any `vitest` process is running or `ps` fails, never touching symlinks or anything else under `node_modules`; (2) deletes Next.js tmp dirs in `$TMPDIR` only when validated (21-char name, older than 30 min, exact `client/` + `ssr/` children, not open by a running `next dev`), reporting other shapes without deleting them; (3) removes only 64-hex anonymous dangling Docker volumes (never bare `docker volume prune`), runs `docker image prune -f` (never `-a`) and `colima ssh -- sudo fstrim -av`, skipped entirely while a whole-directory suite runs and never setting `DOCKER_HOST` or `TESTCONTAINERS_*`. `POST /api/disk-clean` runs a pass manually.

**Step record:**

```json
{
  "step": 3, "sub": 1, "round": 1,
  "model": "claude-sonnet-5-6", "effort": "medium",
  "inputTokens": 200, "cacheWriteTokens": 1000, "cacheReadTokens": 5000, "outputTokens": 800,
  "startedAt": "2026-10-24T08:10:00Z", "endedAt": "2026-10-24T08:41:00Z",
  "score": null
}
```

- `step` 1-5 is required. `startedAt` defaults to now; leave `endedAt` null while the agent runs and
  `PATCH` it when it finishes.
- `sub`: when a step spawns several agents, give each its own `sub` (shown as Step 3.1, 3.2, ...).
  The step's time runs from the first agent's start to the last agent's end; the table also shows
  Σ agent time, so the gap between the two is what parallelism saved.
- `round`: rework loops. The first Implement/Verification pass is round 1 (default), the next is
  `round: 2`, and so on.
- `score`: the reviewer's 0-10 score, on Step 4 records. One score per round is shown as
  "Review Score by Round"; the Performance score of a task is its first round's score, counted for the card's own coder model:effort (later rounds run an escalated Coder and never mix into that pair's stats). The Coding score chart counts every round, each for the pair that ran it.
- `roundModel` / `roundEffort`: the model and effort the step's agent really ran with (they equal `model` / `effort`; kept apart so a rework round's escalated Coder reads clearly).
- **Rework escalation:** `maxRounds` defaults to 5. Round 1 uses the card's coding model:effort; each failed round moves the next Coder up one step (`src/coder-ladder.js`): effort low → medium → high on the card's own model, then `claude-opus-5-6` at `medium`, then `high`, where it stays. A card already on Opus or Fable keeps its model and stays at `high`. E.g. `neon:medium` → R2 `neon:high` → R3 `opus:medium` → R4 `opus:high`. A stall respawn keeps its round's pair. After R5 fails the card goes on HOLD; the question lists every round's model:effort and score. Verifier and PR models are unchanged.

Example: an agent reporting its start and end.

```sh
curl -s -X POST localhost:6001/api/tasks/$ID/steps -H 'content-type: application/json' \
  -d '{"step":4,"round":2,"model":"claude-opus-5-6","effort":"medium"}'
# The response is the task; the new step's index is workflowSteps.length - 1 (say 6). Later:
curl -s -X PATCH localhost:6001/api/tasks/$ID/steps/6 -H 'content-type: application/json' \
  -d '{"endedAt":"2026-10-24T09:19:00Z","inputTokens":40,"cacheReadTokens":1500000,"outputTokens":9000,"score":9}'
```

## Metrics

`metrics.groups` holds one entry per `(step, round)` with summed tokens, cost, `wallMs`, `agentMs`,
`cacheHit` (cache read / all prompt tokens) and its `agents`. `metrics.bottleneck.time` and
`.cost` name the group with the longest wall time and the highest cost.

Cost uses provider list prices per million tokens (input / 5-minute cache write / cache read / output) in `src/metrics.js`. For example:

| Model | Input | Cache write | Cache read | Output |
|---|---|---|---|---|
| claude-fable-5-2 | 10 | 12.50 | 0.25 | 50 |
| claude-fable-5-1 | 10 | 12.50 | 0.25 | 50 |
| claude-opus-5-6 | 4 | 5 | 0.20 | 20 |
| claude-sonnet-5-6 | 2 | 2.50 | 0.10 | 10 |
| claude-opus-5-5 | 4 | 5 | 0.20 | 20 |
| claude-sonnet-5-5 | 2 | 2.50 | 0.20 | 10 |
| claude-haiku-5-5 | 0.10 | 0.125 | 0.01 | 0.50 |
| gpt-6.1-sol (codex-sol) | 2 | 2.50 | 0.10 | 10 |
| gpt-6.3-astra | 8 | 10 | 0.40 | 40 |
| gpt-6.2-astra | 10 | 12.50 | 1 | 50 |
| gpt-6.2-sol | 2 | 2.50 | 0.10 | 10 |

Board ids such as `codex-sol`, a provider prefix (`codex:gpt-6.1-sol`) and an effort suffix
(`claude-opus-5-5-high`) resolve to the priced model. Unknown models show no cost; a total that
leaves some steps out is shown with a `+`.

## Performance

`GET /api/performance` covers every task with at least one scored review round, deleted cards included.

- **Range filter (`?range=today|week|month|quarter|all`):** filters by each row's `completedAt` (and PR merge day on `/api/prs-per-day`) in local calendar days of the server time zone (`today` = today's local day; `week` = the last 7 local days including today; `month` = the last 30 local days including today; `quarter` = the last 90 local days including today; `all` = everything for `/api/performance` and 365 local days for `/api/prs-per-day`, API default). It filters `/api/performance` (`rows`, `series`, `kpis` and `trends`) and `/api/prs-per-day` (`from`, `days`, `maxPerDay` and `avgPerDay`). On the Performance tab, **Today | Week | Month | Quarter | All** tabs sit at the right end of the Token Checkup row (default tab **Month**), and switching tabs resets the pager to page 1.
- **Coder:** `codingModel`/`codingEffort`, or the first Implement agent's model/effort. A
  series is the coder's model + version (`sonnet-5.5`, `opus-5.5`, `sol-6.2`, `sol-6.1`, `neon-4`, `gemini-3.8`, ...; row field `series`, from the model id after aliasing). Each series name has a fixed chart colour (`seriesColor()` in `public/format.js`, not its position in the legend); names without a fixed colour get one by hashing the name. Rows still carry `family` (`opus`, `codex-sol`, ...) unchanged.
- **Cost per task:** the coder family's Implement-step spend over every round. A task with an
  unpriced Implement agent stays in the table with no cost.
- **Chart point:** mean cost (x, log scale), mean score (y) and count of scored review rounds per series + effort. Every
  round of a card counts, for the model:effort recorded on that round's Implement step (the card's effort when the step
  has none), at that pair's Implement spend in that round; if several pairs worked in one round, the one that spent the
  most takes it. A scored round with no Implement step, no effort or no known price is left off.
- **Table row:** PR, completed time (GMT+7), task, model:effort, score (first round, with the reviewer's fixes), cost,
  attempts (number of Implement rounds) and the PR fields; newest first. The API row also carries `rounds`
  (Verification rounds), `verifyCost` (their summed cost; `cost` and `verifyCost` are unchanged), `allStepsCost`
  (summed cost of every step 1–5 across all agents, unpriced steps counted as 0; older tasks that have no step-5 row are not backfilled, so their
  `allStepsCost` leaves the PR step out) and `reviewerDefects`.
- **`stateMinutes`:** minutes (one decimal) in `todo`, `explore`, `plan`, `implement`, `implementQueued`, `verify`, `verifyQueued`, `pr`
  and `prQueued`, summed over revisits. A state's Queue wait (until `queuedUntil`) is counted apart from its own time;
  implement, verify and pr can be queued. `todo` is backlog wait, including returns to todo when a lease runs out. A card
  not yet done counts to now, a deleted one to its `deletedAt`.

- **KPI row (`kpis`, `maxPerDay`, `avgPerDay`):** up to six tiles sit above the charts (the three trend charts below them replace the old time and review-round tiles). From `/api/performance`
  `kpis` (over priced rows `cost != null`, using `total = allStepsCost` for every step 1–5 across all agents; `cost` and
  `verifyCost` are unchanged): **Best model + effort** picks the `family / effort` pair with `n ≥ 5`
  and at least one accepted task (`score ≥ 8`) that has the lowest `$/ok` (`Σ total ÷ accepted`, ties broken on
  higher mean score). **Best pair** shows that pair's `avgTotal` and `$/ok`. **Avg price per task** covers all priced rows in the range.
  **Cost / day · wk · mo** shows the average spend rate in whole dollars (`costPerDay = Σ total ÷ local calendar days
  from earliest priced completedAt to today inclusive`, `costPerWeek = costPerDay × 7`, `costPerMonth = costPerDay × 30`).
  From `/api/prs-per-day`: **Max merged PRs / day** (`maxPerDay: { day, count } | null`) sums counts across
  repositories per day and takes the peak, and **Avg merged PRs / day** (`avgPerDay`) divides total merged PRs by
  calendar days from the first merge day to `to` inclusive.

- **Trend charts (`trends`):** three line charts in one row under **Coding score by cost per round** (stacked on a narrow
  screen): **Review rounds per card**, **Average time per step** (Steps 1-3, Step 4, Step 5) and **Wait and total time**
  (Queue wait, Total). `trends` is an array, ascending, of one entry per local `completedAt` day with a
  done row (`done: true`) in the selected range: `{ day: 'YYYY-MM-DD', n, rounds, steps13, step4, step5, queue, total }`,
  each the mean over that day's `n` done cards, time in minutes (shown as `Xm`, `Xh YYm`, `Xd Yh`). Per row, from
  `stateMinutes`: `steps13` = explore + plan + implement, `step4` = verify, `step5` = pr (neither includes its Queue wait),
  `queue` = implementQueued + verifyQueued + prQueued, `total` = steps13 + step4 + step5 + queue (Todo wait is not counted); a card that never entered a group
  counts 0. `rounds` skips cards with `rounds == 0` (no transcript; `null` if all of a day's are). Every point has a
  tooltip (`day · series · value · n=…`). The old `times` and `kpis.completed` keys and their tiles are gone.

**Merged PRs per day** (`GET /api/prs-per-day`) shows stacked bars per local day by repository registered in Settings. An **Accumulate** toggle in the chart header defaults on (running totals counted from each repository's first merged PR, so PRs merged before the selected range are included; `all` shows 365 local days; Y label "PRs merged (cumulative)"); turning it off switches to per-day counts (Y label "PRs merged") using the loaded data, and the setting is not remembered across reloads. The legend and tooltip use the short repository name. A line on a right-hand Y axis shows net lines of code (additions − deletions of the merged PRs), cumulative from the first merge when Accumulate is on, per day when off.
The source is the real merged pull requests on GitHub, read with `gh api graphql --paginate`
(`GH_BIN`, default `~/.local/bin/gh`), not the board cards. The server keeps a snapshot, refreshed at start and every 30 minutes;
a repository that cannot be read keeps its last data and is listed in `errors`. The payload also carries `maxPerDay` and `avgPerDay` for the KPI row.

## Token Checkup

The Kanban tab shows the 5-hour and 7-day quota used on Codex, Claude and AGY Gemini,
asked of each CLI on this machine:

- **Codex:** `account/rateLimits/read` on `codex app-server` over stdio (`CODEX_BIN`, default
  `~/.local/bin/codex`). A plan with only a weekly window leaves the 5-hour card empty.
- **Claude:** `claude -p /usage` (`CLAUDE_BIN`, default `~/.local/bin/claude`), run without `ANTHROPIC_API_KEY` so it reports the subscription even when the server inherited the key, and with hooks off and no saved session so a check does not start your plugins' hooks.
- **AGY:** `agy -p /usage` (`AGY_BIN`, default `~/.local/bin/agy`); only the Gemini group is shown.

The server re-checks in the background after every successful task or step write (add, edit, move,
delete, step report), and 15 minutes after the last check when nothing changes. Only one check runs
at a time; writes during a check make it run once more. A source that fails, or reports a window without a figure, keeps that window's last reading,
and a window whose reset time has passed shows `—`. A bar turns red at 90%.

In Settings → Models (or `PATCH /api/settings`), each family (`codex`, `claude`, `agy-gemini`) also has an `authModes` switch between `"subscription"` (default) and `"api-key"` (partial update; `400` on an unknown family or value). The board only stores and reports this mode, never a key: for an `api-key` family, Token Checkup does not run that CLI, `GET /api/usage` returns its card with `authMode: "api-key"` and `null` windows (subscription cards have `authMode: "subscription"`), and the Kanban toolbar shows **API key** instead of the donuts. Downstream consumers are expected to read `authModes` to call that CLI with the env-var API key on the machine running the board (`OPENAI_API_KEY` for codex, `ANTHROPIC_API_KEY` for claude, `GEMINI_API_KEY` for agy-gemini) and skip the quota gate (billed per token).

**Worktrees and cleanup.** Each Runner start sets up the card's worktree (`.claude/worktrees/tp-<id8>`) from the main checkout without overwriting anything: it copies the profile's `envFile`, links `node_modules` and every `.venv` with `bin/python` up to three folders deep (relative symlinks, never copies). After the PR Review Agent's merge (`src/worktrees.js`) the board first checks with `gh` that the card's PR is `MERGED` from `tp/<id8>` (otherwise nothing is touched), then removes the worktree only when `git status` shows nothing besides those links and `.context/` (otherwise it is kept and the reason recorded), deletes the local branch, deletes the remote branch (`gh api -X DELETE …/git/refs/heads/tp/<id8>`, proved gone by `git ls-remote`), runs `git fetch --prune`, pulls only when the main checkout is on the default branch and checks it equals origin's, re-asserts an absolute husky `core.hooksPath`, and runs `migrate` only on that up-to-date checkout (with `drizzle/meta/_journal.json`: every journal entry's sha256 must then be in `drizzle.__drizzle_migrations`, read with `psql` (`PSQL_BIN`)). Every step is in the run's `cleanup`; any failed step goes to the card's `lastError` (a done card shows CLEANUP FAILED), and `POST /api/tasks/:id/cleanup` runs it again once fixed. The check-up job also sweeps worktrees: one whose card is done or deleted and whose PR is `CLOSED` or `MERGED`, or one with no card (or a deleted card without a PR) whose branch has no commit beyond the default branch, is removed with its local branch when clean and no agent is on it; its result's `swept` lists each removed or kept worktree and why. A live card's worktree is never swept.

The board's Runner starts each card's agent with its model's own CLI, unattended in the card's worktree: Claude models with `claude -p --output-format stream-json` (`CLAUDE_BIN`), Codex models with `codex exec --json` (`CODEX_BIN`; `codex-sol` → `-m gpt-6.1-sol`, effort as `-c model_reasoning_effort=…`) and Gemini models with `agy -p --output-format stream-json` (`AGY_BIN`; `--model`, `--effort`). Permissions and the sandbox are bypassed for all three, as the agent runs the gates and pushes. Their logs are read through `src/agentlog.js`, so the Log tab, the token counts and the Control Room show Codex and agy runs like Claude's (Codex reports its tokens at the end of a turn). A family's provider key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) is passed to its agent only when that family is set to `api-key`; a family set to `api-key` whose variable is not set where the board runs never starts (`AUTHMODE-NOENV`, naming the variable; a manual Run answers `400`).

**Manual Drain.** Open Setting → Scheduler to preview the saved configuration. Run Drain once shows a fresh plan and requires confirmation even when the timer is off. It can stop agents at quota, review and merge PRs, verify, rework and claim tasks. Unavailable PRs are skipped. Manual runs leave the timer switch unchanged and skip automatic disk cleanup. For scripts, inspect `plan` from `POST /api/claim/dry-run` before submitting its single-use `token` in the JSON body of `POST /api/scheduler/drain/run`. An empty, missing, changed or expired plan returns 409. Preview again after 60 seconds or a board change. Scheduled Drain remains automatic.

**Merge recovery.** A reviewer records the intended target just before requesting a merge. After a lost response, Check-up or the local Reconcile merge button can confirm the same repository, PR and commit using a read-only GitHub query. The card stays in PR / Merge on any mismatch. If the PR is still open, confirm a fresh review after the old agent exits. The manual recovery endpoint is `POST /api/tasks/{id}/reconcile`.

**What Drain claims (claim conditions).** `GET /api/claim-conditions` and `PATCH /api/claim-conditions` (Settings → Claim conditions) hold the conditions. `POST /api/claim/dry-run` answers `{ candidate, blockers, skipped, todo, plan, token }` without starting anything. Blockers include limits on new coding claims, while a skipped reason applies to one card. Check-up shows the same reasons, and Start reports the reasons that apply to the selected card. Drain first starts what cards in flight need (a review for each PR, a Verifier for each verify card, rework), Critical cards first, then claims.
- Blockers include `MAX-PARALLEL` (Coders at `maxParallel`), `CODING-FULL` (cards occupying slots in `explore`/`plan`/`implement` at the board's `limits.coding`), `QUEUE-HOLD` (a state, `explore` to `pr`, with more than `queueHold` (default 3) queued cards, including Critical cards), `LOAD-HIGH`, `DISK-LOW` (triggers auto disk cleanup with a 15-minute cooldown, see **Recovery**), and for Drain only `NO-NEW-CLAIMS` and `CLAIM-BUDGET`. An answered `pr` or `verify` HOLD in Todo uses the held step's limits. Reviewers and Verifiers share their own `maxParallel` allowance, and a full allowance appears as that card's skipped reason.
- **Save & Start.** The dialog saves edits before starting. If a claim condition blocks the start, the edits stay saved. Both Start buttons send the displayed task fields in `expected` to `POST /api/tasks/:id/start`. If those values changed, the server returns `409` without starting.
- **Override QUEUE-HOLD (one card, owner only).** A manual `POST /api/tasks/:id/start` with `{ "overrideHold": true }` lets the owner start that one approved card past `QUEUE-HOLD` only. The other blockers and checks for that card still apply, and Drain never uses the override. When a Start in the card dialog is rejected solely for `QUEUE-HOLD`, the dialog offers a **Start anyway (QUEUE-HOLD only)** button.
- **Force start (High / Critical, owner only).** When a queue or slot is full (or a limit blocks Start/Run), High and Critical cards offer **⚡ Force start** on the card and in the task dialog (`POST /api/tasks/:id/force-start`; `pr` cards confirm the PR and commit first via `GET /api/tasks/:id/review-target?force=1`). It leaves the queue (`queuedAt: null`), takes a slot without evicting active work, and immediately starts that state's agent (`todo` claims and starts the Coder or resumes `heldFrom`; `explore`/`plan`/`implement` starts the Coder at the current round including rework; `verify` starts the Verifier; `pr` starts the PR Review Agent). It bypasses all limits (`MAX-PARALLEL`, `CODING-FULL`, verify/pr slot limits, `QUEUE-HOLD`, `QUEUE-FULL`, `LOAD-HIGH`, `DISK-LOW`, `QUOTA`, `QUOTA-DRAIN`, `QUOTA-STALE`, `QUOTA-UNKNOWN`, `FAMILY-CAP`, `MAIN-RED`, `REPO-NOT-ALLOWED`, `BELOW-MIN-PRIORITY`, `LAST-RUN-FAILED`, and PR overlap) and marks the run `forced: true` so `quotaGuard` does not stop it for that step; the next state returns to normal rules. It never bypasses the `high`/`critical` priority check (`403` for `normal`/`low`), read-only tokens, `AGENT-ACTIVE`, `HOLD` / `NEED INPUT`, `NO-REPO-PROFILE`, `UNSUPPORTED-MODEL`, `AUTHMODE-NOENV`, missing PR, `pendingMerge`, `expected` checks, or verification/merge gates. Drain and dry-run never use force start. If the agent process cannot start, the card returns to where it was (its queue place, or `todo` with `heldFrom`) and the try does not count as an attempt.
- Skipped: `HOLD`, `AGENT-ACTIVE`, `LAST-RUN-FAILED`, `NO-REPO-PROFILE`, `REPO-NOT-ALLOWED`, `BELOW-MIN-PRIORITY`, `UNSUPPORTED-MODEL`, `AUTHMODE-NOENV`, `QUOTA-UNKNOWN`, `QUOTA-STALE`, `QUOTA`, `QUOTA-DRAIN`, `FAMILY-CAP`.
- **Quota fails closed.** A family whose Token Checkup has no figure (never read, the family's checkup switched off so it is not listed, or a reader that keeps failing) is `QUOTA-UNKNOWN`; a figure older than 30 minutes is `QUOTA-STALE`. Neither counts as 0%. Each Token Checkup card carries `readAt`, the last time a window came back with a figure (`checkedAt` also moves when every reader failed). When a Todo card is passed over for an unread or stale family, the dry-run and Start routes first run a Token Checkup and answer with the fresh reading; Drain's tick does not wait for it, so the card waits one tick. Only such a card asks (not a HOLD, failed or Critical card). Run on an answered reviewer or Verifier hold that already left the queue asks too: it waits for the reading and answers `409` if that is still unread or stale. A failed attempt backs off from 30 s doubling to 15 min. A family with no Token Checkup card is `QUOTA-UNKNOWN` with `listed: false` and a message to switch it on in Settings → Models; no refresh is run for it. An `api-key` family has no quota and is never unknown; with `quotaDrainPercent` and `quotaMaxPercent` both `null` nothing needs reading.
- **Drain band** `quotaDrainPercent` (default 80): a family whose 5-hour or 7-day use is *over* it takes no new card (`QUOTA-DRAIN`) while its running agents finish. `quotaMaxPercent` (default 95, `QUOTA`) skips a family at or over it, and `quotaStopPercent` (default 95) stops a running agent with a WIP commit. A **Critical** card passes every quota gate (`QUOTA-DRAIN`, `QUOTA-UNKNOWN`/`QUOTA-STALE`, and `QUOTA`), its running agents (Coder, Verifier and PR Review Agent) are never stopped by `quotaStopPercent`, and a Critical card's resume does not wait for quota to drop below the limit (if quota is genuinely exhausted at 100%, the CLI fails on its own as usual); non-quota gates (`FAMILY-CAP`, `AUTHMODE-NOENV`, `QUEUE-HOLD`, etc.) still apply.
- **No new claims** `claimNew: false` (Settings → New claims → Finish running work only): Drain still starts reviews, verifications and rework, and claims no Todo card. Switching Drain off stops all of that. `claimBudget` (null = unlimited) is a run's "N tasks": each claim Drain makes spends one, at 0 it acts like `claimNew: false` (`CLAIM-BUDGET`). The Start button ignores both.
- `GET /api/runner` adds `codingRunning`, `codingActive`, `codingLimit`, `claim: { blockers, skipped: { <reason>: n } }`, and each `quota` entry's `percent` is `null` when unread, with a `state` (`ok`, `stale`, `unknown`, `api-key`).

The server checks Host and Origin headers and requires JSON for writes. See [SECURITY.md](SECURITY.md) for access limits.
