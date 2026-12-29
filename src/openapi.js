// Every API route, in one list: GET /api/openapi.json is built from it, and test/openapi.test.js checks both that each
// route answers on the real server and that every call the page makes is listed. Add a route here when you add it to server.js.
const R = (method, path, summary, { body, responses = { 200: 'OK' }, query } = {}) => ({ method, path, summary, body, responses, query });

export const ROUTES = [
  R('get', '/api/audit', 'Local change history, latest 50 entries first', { query: 'before (sequence number), task (ID prefix), action (event type)' }),
  R('get', '/api/health', 'Local service counters and hourly samples'),
  R('get', '/api/meta', 'Statuses, priorities, efforts, suggested models and step names'),
  R('get', '/api/tasks', 'Every card with derived metrics. Send X-Board-Delta: 1 and the last ETag in If-None-Match for changed and removed rows.'),
  R('post', '/api/tasks', 'Create a card (title required)', { body: 'task fields', responses: { 201: 'Created or replayed', 400: 'Invalid', 409: 'State full, key reused with different input or original card deleted' } }),
  R('get', '/api/tasks/{id}', 'One card', { responses: { 200: 'OK', 404: 'Not found' } }),
  R('patch', '/api/tasks/{id}', 'Change card fields; a new status is appended to statusHistory', { body: 'task fields, optional expected field values', responses: { 200: 'OK', 400: 'Invalid', 404: 'Not found', 409: 'State full, task changed or manual completion during an active run' } }),
  R('delete', '/api/tasks/{id}', 'Hide a card (its scored run stays in Performance)', { query: 'updatedAt (original timestamp)', responses: { 204: 'Deleted. X-Deleted-At identifies this deletion for undo.', 404: 'Not found', 409: 'Task changed or agent still active' } }),
  R('post', '/api/tasks/{id}/restore', 'Undo a deletion within 15 seconds', { body: '{ deletedAt }', responses: { 200: 'Restored', 409: 'Expired, changed or no free slot' } }),
  R('post', '/api/tasks/{id}/steps', 'Report a workflow step', { body: 'step record', responses: { 201: 'Created', 404: 'Not found' } }),
  R('patch', '/api/tasks/{id}/steps/{index}', 'Change a step record', { body: 'step fields', responses: { 200: 'OK', 404: 'Not found' } }),
  R('post', '/api/tasks/claim', 'Claim the next todo for an agent', { body: '{ agentId, leaseSeconds?, repositories? }', responses: { 200: 'Claimed', 204: 'No todo left', 409: 'Explore full' } }),
  R('post', '/api/tasks/{id}/claim', 'Claim one todo card', { body: '{ agentId, leaseSeconds? }', responses: { 200: 'Claimed', 404: 'Not found', 409: 'Not todo / full' } }),
  R('post', '/api/tasks/{id}/advance', 'The claim holder moves the card to its next working state', { body: '{ agentId, to? }', responses: { 200: 'Moved (maybe queued), or already in `to`: nothing moves', 409: 'Not the holder / no next state / next state is not in `to` / pr without a Verifier PASS (Runner card agent)' } }),
  R('post', '/api/tasks/{id}/heartbeat', 'Extend the claim lease', { body: '{ agentId, leaseSeconds?, usedTokens?, workflowSteps? }', responses: { 200: 'OK', 409: 'Claim not active' } }),
  R('post', '/api/tasks/{id}/needs-input', 'Hand a claimed card (or a pr card with a running reviewer) back to todo on HOLD with a question', { body: '{ agentId, question }', responses: { 200: 'OK', 409: 'Not the holder / wrong state' } }),
  R('post', '/api/tasks/{id}/complete-nopr', 'The claim-holding Coder closes a card in explore, plan or implement that needs no code change (done with evidence, no PR)', { body: '{ agentId, evidence }', responses: { 200: 'Done', 400: 'Missing evidence', 404: 'Not found', 409: 'Not the holder / wrong state' } }),
  R('post', '/api/tasks/{id}/gates', "Record a gate the card's agent ran on a commit (ct gate): task.gates[name] = { head, exit, dirty, command, where, at }", { body: '{ agentId, name: quick|fast|light|full|build|e2e, head (40-hex SHA), exit, dirty?, command?, where? }', responses: { 200: 'OK', 400: 'Invalid', 404: 'Not found', 409: 'Neither the claim holder nor a running agent of the card' } }),
  R('post', '/api/tasks/{id}/start', "Start one todo card now, under Drain's claim conditions (the card dialog's Start button); overrideHold: true skips only QUEUE-HOLD for this one card", { body: '{ overrideHold?, expected? }', responses: { 201: 'Run started', 400: 'Invalid', 404: 'Not found', 409: 'Task changed or blocked by claim conditions', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/run', 'Claim a todo card and start its Coder (Steps 1-3), or start the next rework round of a card the Verifier or PR Review Agent sent back', { body: '{ expected? }', responses: { 201: 'Run started', 400: 'No repository profile', 404: 'Not found', 409: 'Task changed or blocked by claim conditions', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/verify', 'Start the Verifier of a verify card (Step 4) with the card\'s Verification model', { body: '{}', responses: { 201: 'Run started', 404: 'Not found', 409: 'Not a verify card of this board / agent on it', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/verdict', 'The running Verifier\'s score: PASS (open the PR), REWORK (next Coder round) or HOLD (after the last round)', { body: '{ agentId, score, findings }', responses: { 200: '{ result, score, passScore, round, maxRounds }', 400: 'Bad score', 404: 'Not found', 409: 'No Verifier running', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/rework', "The running PR Review Agent's rework request: REWORK (moves pr -> implement for the next Coder round) or HOLD (after maxRounds)", { body: '{ agentId, findings }', responses: { 200: '{ result, round, maxRounds, pr }', 400: 'Missing findings', 404: 'Not found', 409: 'No reviewer running', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/findings', 'The running Verifier\'s or reviewer\'s finding the PR does not fix: files a todo card (kind follow-up | out-of-scope | security) inheriting the parent\'s model/effort settings, deduplicated by normalized title, blocking out-of-scope chains and holding findings in open PR files', { body: '{ agentId, kind?, title, detail?, file? }', responses: { 200: 'Duplicate ({ id, title, kind, duplicate: true }) or HELD while PR is open ({ held: true, kind, file, reason })', 201: '{ id, title, kind }', 400: 'Bad kind, file or no title', 404: 'Not found', 409: 'No Verifier or reviewer running under that agentId, or out-of-scope card filing non-security finding', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/reconcile', 'Verify a recorded merge against GitHub without issuing another merge', { body: '{}', responses: { 200: 'Merge recovered', 403: 'Local only', 409: 'No exact match', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/merge', 'Check gates and merge as the active local reviewer', { body: '{ agentId, head, reviewerDefects }', responses: { 200: 'Merge confirmed', 400: 'Invalid request', 403: 'Local only', 409: 'Merge blocked or unconfirmed', 501: 'Runner off' } }),
  R('get', '/api/tasks/{id}/light-gate', 'Whether the PR in review may merge on the light gate instead of full', { responses: { 200: '{ ok, reason }', 404: 'Not found', 409: 'No PR in review', 501: 'Runner off' } }),
  R('get', '/api/tasks/{id}/review-target', 'Read the open PR target before confirming a review', { responses: { 200: 'Repository, PR number and head SHA', 404: 'Not found', 409: 'Not reviewable', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/review', 'Start the PR Review Agent of an active pr card (Step 5: review and merge)', { body: '{ repository, pullRequestNumber, head } from review-target', responses: { 201: 'Run started', 404: 'Not found', 409: 'Not reviewable', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/cleanup', "Run a done card's post-merge cleanup again (PR MERGED check, worktree and branches, main checkout, migrate); the card's lastError keeps what still fails", { body: '{}', responses: { 200: '{ steps: [{ step, ok, error?, note? }] }', 404: 'Not found', 409: 'Not done / agent on it / no repository profile', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/stop', "Stop the card's agent (SIGTERM, SIGKILL after a grace period; force = SIGKILL now)", { body: '{ force?, runId?, deleteAfterStop?, expected? } Deletion requires the current runId and confirmed exit.', responses: { 200: 'Stopping', 204: 'Stopped and deleted', 400: 'Missing runId', 404: 'Task missing', 409: 'No matching run or stop unconfirmed', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/pause', "Pause the card's agent (SIGSTOP); its claim stays alive", { body: '{ runId }', responses: { 200: 'Paused', 409: 'No agent / already paused', 501: 'Runner off' } }),
  R('post', '/api/tasks/{id}/resume', "Resume the card's paused agent (SIGCONT)", { body: '{ runId }', responses: { 200: 'Running', 409: 'No agent / not paused', 501: 'Runner off' } }),
  R('get', '/api/runs', 'Agent runs, newest first', { query: 'taskId?' }),
  R('get', '/api/runs/log', 'Merged live log for running and paused runs, starting from the last 64 KiB per run', { responses: { 200: 'text/event-stream; data: { taskId, kind, raw } (raw is a normalized log line)' } }),
  R('get', '/api/runs/{id}', 'One run', { responses: { 200: 'OK', 404: 'Not found' } }),
  R('get', '/api/runs/{id}/log', "The run's stream-json log as Server-Sent Events (id = byte offset; event end when over). JSON events from new runs include _ts, the Unix timestamp in milliseconds when the line was logged.", { query: 'from? (byte offset)', responses: { 200: 'text/event-stream', 404: 'Not found' } }),
  R('get', '/api/runs/{id}/tools', "What the run's agent used: its tools (count, recent), its sub-agents and their tools", { responses: { 200: '{ calls, last, tools, subagents }', 404: 'Not found' } }),
  R('get', '/api/runner', 'Runner state, host load and claim load limit', { responses: { 200: '{ enabled, running, paused, supported, load, freeDiskGb, maxLoad, runningByFamily, quota, codingRunning, codingActive, codingLimit, claim, lastDiskClean, alerts } when enabled. alerts lists what needs the owner: { kind: STALLED | STALLED-HARD | PR-STALE | MAIN-RED | DISK-CLEAN | HEAVY-LOCK-OLD, taskId?, message, lines? }. lastDiskClean is the latest auto or manual disk cleanup result (or null). runningByFamily maps a family to its running+paused agents. quota lists each usage card as { family, percent (the larger of the 5-hour and 7-day use; null when no figure was read), authMode, state (ok, stale, unknown or api-key) }. codingRunning counts Coders, codingActive the cards in explore, plan or implement, codingLimit is the board\'s coding limit. claim is { blockers, skipped: { reason: count } } as the dry-run would answer now. load is the host 1-minute load average. freeDiskGb is the free disk space in GB. maxLoad is the current claim limit (null when off). Returns { enabled: false } without a runner.' } }),
  R('post', '/api/disk-clean', "Local only. Run host cleanup when explicitly enabled", { body: '{}', responses: { 200: 'Cleanup result { at, beforeGb, afterGb, reclaimedGb, lines, ... }', 403: 'Cleanup disabled or remote request', 501: 'Runner off' } }),
  R('get', '/api/scheduler', 'Scheduler jobs (checkup, drain): enabled, interval, last and next run, last result', { responses: { 200: 'OK', 501: 'Scheduler off' } }),
  R('patch', '/api/scheduler', 'Change jobs: { checkup: { intervalSec }, drain: { enabled, keepAwake } }', { body: '{ <job>: { enabled?, intervalSec?, keepAwake? (drain) } }', responses: { 200: 'OK', 400: 'Invalid' } }),
  R('post', '/api/scheduler/{job}/start', 'Switch a job on', { body: '{}', responses: { 200: 'OK', 404: 'Unknown job' } }),
  R('post', '/api/scheduler/{job}/stop', 'Switch a job off', { body: '{}', responses: { 200: 'OK', 404: 'Unknown job' } }),
  R('post', '/api/scheduler/{job}/run', 'Run a job now (and re-arm its timer); checkup\'s lastResult.swept lists the worktrees it removed or kept', { body: 'Drain requires { token } from a fresh preview. Check-up accepts {}.', responses: { 200: 'OK', 404: 'Unknown job', 409: 'Preview missing, changed or expired' } }),
  R('get', '/api/claim-conditions', "Drain's claim conditions"),
  R('patch', '/api/claim-conditions', 'Change claim conditions (only what is sent)', { body: '{ order?, minPriority?: null | "critical" | "high" | "normal" | "low", repositories?, maxParallel? (coding agents), claimNew? (false = Drain finishes running work and claims no new card), claimBudget? (claims Drain may still make, null = unlimited; it counts down), queueHold? (QUEUE-HOLD above this many queued cards in a state, null = off), maxLoad?, minFreeDiskGb?, quotaDrainPercent? (over it a family takes no new card, Critical passes; null = off), quotaMaxPercent? (at or over it a family is skipped, Critical passes; null = off), quotaStopPercent? (at or over it running agents are stopped with a WIP commit, Critical cards are never stopped; null = off), familyCaps?, passScore?, maxRounds?, testWorkers?, mathThreads?, agentNice?, stallMinutes?, stallHardMinutes?, maxAttempts?, prStaleMinutes? }', responses: { 200: 'OK', 400: 'Invalid' } }),
  R('post', '/api/claim/dry-run', 'What Drain would start now, and why every other todo card would not. Runs a Token Checkup first when a todo card\'s quota is unread or stale', { body: '{}', responses: { 200: '{ plan, token, candidate, blockers, skipped, todo }. The token is single-use for 60 seconds. blockers include MAX-PARALLEL, CODING-FULL, QUEUE-HOLD, QUEUE-FULL, NO-NEW-CLAIMS, CLAIM-BUDGET, LOAD-HIGH, DISK-LOW. MAX-PARALLEL and CODING-FULL in blockers apply to new coding claims. An answered pr or verify HOLD uses its held step limits and reports its own MAX-PARALLEL in skipped. Other skipped reasons include HOLD, AGENT-ACTIVE, LAST-RUN-FAILED, NO-REPO-PROFILE, REPO-NOT-ALLOWED, BELOW-MIN-PRIORITY, MAIN-RED, UNSUPPORTED-MODEL, AUTHMODE-NOENV, QUOTA-UNKNOWN, QUOTA-STALE, QUOTA, QUOTA-DRAIN, FAMILY-CAP', 501: 'Runner off' } }),
  R('get', '/api/main-red', "Repositories with reports of a failing test on main: { <owner/repo>: { reports, red, since, fixTaskId } }", { responses: { 200: 'OK', 501: 'Runner off' } }),
  R('post', '/api/main-red', "Report a test failing on main (ct main-red). Main is red when one agent reports it alone or two different agents report the same test: Drain then claims nothing in that repository but a critical bypassOverlap fix card, opened once", { body: '{ agentId, repository, test, alone? }', responses: { 200: '{ repository, red, opened, fixTaskId, reports }', 400: 'Invalid or no repository profile', 501: 'Runner off' } }),
  R('post', '/api/main-red/clear', 'Mark main green again for a repository (the check-up does it once the fix card is done)', { body: '{ repository }', responses: { 200: '{ cleared }', 404: 'Not red', 501: 'Runner off' } }),
  R('get', '/api/settings', 'Limits, models, auth modes, queue limit and repository profiles'),
  R('patch', '/api/settings', 'Save all supplied settings in one transaction', { body: '{ limits?, models?, authModes?, queueLimit?, repositories?, scheduler?, claimConditions?, expected? } Optional expected contains original values of edited fields and complete original profiles for edited repositories.', responses: { 200: 'OK', 400: 'Invalid', 409: 'Settings changed', 501: 'Scheduler off' } }),
  R('get', '/api/usage', 'Token Checkup: quota windows per model family'),
  R('get', '/api/performance', 'Performance tab data', { query: 'range? = today|week|month|quarter|all', responses: { 200: 'OK', 400: 'Bad range' } }),
  R('get', '/api/prs-per-day', 'Merged PRs per day and repository', { query: 'range? = today|week|month|quarter|all', responses: { 200: 'OK', 400: 'Bad range' } }),
  R('post', '/api/auth/pair', 'HTTPS only. Exchange a one-time code for a session cookie', { body: '{ code }', responses: { 204: 'Paired', 401: 'Invalid code', 403: 'HTTPS required' } }),
  R('post', '/api/auth/rotate', 'Loopback only. Replace both API tokens and revoke phone sessions', { body: '{}', responses: { 204: 'Rotated', 403: 'Not loopback' } }),
  R('get', '/api/auth', 'Loopback only. Issue single-use links and return API tokens when HTTPS is enabled', { responses: { 200: 'OK', 403: 'Not loopback' } }),
  R('get', '/api/openapi.json', 'This document'),
];

export function openapi() {
  const paths = {};
  for (const r of ROUTES) {
    const params = [...r.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' } }));
    if (r.method === 'post' && r.path === '/api/tasks') params.push({
      name: 'Idempotency-Key', in: 'header', description: 'Reuse only for retries with the same JSON payload.',
      schema: { type: 'string', minLength: 1, maxLength: 128 },
    });
    (paths[r.path] ??= {})[r.method] = {
      summary: r.summary,
      ...(params.length && { parameters: params }),
      ...(r.query && { description: `Query: ${r.query}` }),
      ...(r.body && { requestBody: { required: true, description: r.body, content: { 'application/json': { schema: { type: 'object' } } } } }),
      responses: Object.fromEntries(Object.entries(r.responses).map(([code, description]) => [code, { description }])),
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'ct-agents', version: '1', description: 'Kanban control plane for coding agents. Writes need application/json; from another machine send the token (Authorization: Bearer <token>).' },
    components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
    paths,
  };
}
