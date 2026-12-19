# ct-agents roadmap

The web on port 6001 (formerly 7001) is the only controller of the coding agents.
Agreed with the owner on 2026-11-24. Status is kept here so no agreed feature is lost.

| # | Feature | Status | Where |
|---|---|---|---|
| 1 | Fork agents-control into ct-agents (local clone, history kept) | done | remote `upstream` |
| 2 | Port 7001 | done | `server.js` |
| 3 | Claude runner first (`claude -p`, stream-json); Codex/Gemini later | done (Claude) | `src/runner.js` |
| 4 | Agents run with `--dangerously-skip-permissions` (owner's choice) | done | `src/runner.js` |
| 5 | Agents report through `bin/ct` (advance, show, pr, merged, needs-input), not board.py | done | `bin/ct`, `agents/*.md` |
| 6 | The web is the only controller: Drain reviews PRs and claims/runs cards by itself | done (Drain is off until switched on) | `runner.drain()` |
| 7 | Every function has an API; the page only calls listed routes | done | `src/openapi.js`, `test/drain.test.js` |
| 8 | Scheduler settings: interval per job (check-up default 10 min, drain 1 min), Start/Stop, Run now | done | `src/scheduler.js`, Settings → Scheduler |
| 9 | Live agent log (SSE) in a view-only terminal; Run / Stop / Pause / Resume / Review buttons on cards | done | `GET /api/runs/:id/log`, `public/app.js` |
| 10 | Step 5: PR Review Agent reviews and merges (`ct merged`), then cleanup (worktree, branch, main pull, migrate) | done | `runner.review()`, `cleanup()` |
| 11 | Claim conditions as settings (order, minimum priority, repositories, parallel, load, disk, quota, family caps; HOLD and repo profile always), the reason for every skip, dry-run | done | `src/conditions.js`, `POST /api/claim/dry-run` |
| 12 | Phone/LAN access with tokens (read = GET only, write = everything) | done | `src/auth.js`, Settings → Phone access |
| 13 | OpenAPI at `/api/openapi.json`, checked against the real routes and the page's calls | done | `src/openapi.js` |
| 14 | Legacy card creation tool | removed | Use the board API |
| 15 | Codex / Gemini runners | later | |
| 16 | Step 4 Verification as its own agent (the card's Verification model): `ct verdict` scores 0-10; PASS opens the PR, REWORK sends the findings to the next Coder round, HOLD after `maxRounds` (Settings: pass score 8, 5 rounds; the Coder escalates from round 3). The board writes every step record (time, tokens by kind, model, score), so card metrics and Performance fill in | done | `runner.verify()` / `verdict()`, `agents/verifier-brief.md` |

Drain safety: a card whose last run failed or was stopped is never retried by Drain (`LAST-RUN-FAILED`; the Run button still can),
and a card whose agent is still alive is never started twice (`AGENT-ACTIVE`, `run` answers 409).

## Proven so far (2026-11-24)

- 200 automated tests, all with fake agents, including Drain walking one card through Steps 1-5 by itself.
- In a browser on a throwaway board: Run → live log terminal → Pause (output stops) → Resume → Stop (press twice) → card back to Todo with "last run: stopped".
- In a browser: Run → Verify (5/10, REWORK) → Rework round 2 → Verify (9/10, PASS) → PR/Merge, with per-step tokens, cost and the score by round on the card.
- From the LAN address: no token 401, read token GET 200 / POST 403, write token POST 200, a multi-byte token 401 without a crash, the link sets the cookie.

## Not yet proven

- No run with the real `claude` binary yet. First real run: a small card on a scratch repository, with Drain off.
- Step 5 merge on a real GitHub PR (the reviewer merges by itself).
- After a server restart a running agent is recognised by its pid and its start time (a reused pid is not mistaken for it); not yet seen against a real reboot, only fake probes.
