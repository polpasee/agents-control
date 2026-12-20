# Board acceptance criteria v1

Freeze these checks before implementation. Each row has five binary checks in order, worth two points each. A missing result counts as a failure. Score each row separately. A score above 9 requires all five. Any unresolved unintended launch, duplicate merge or lost edit blocks release regardless of score. Record failures before fixing them and rerun the unchanged checks. Changing a criterion requires a new version and a fresh baseline.

| Dimension | 1 | 2 | 3 | 4 | 5 |
| --- | --- | --- | --- | --- | --- |
| V Visual design | Dark palette retained | No page overflow at 1280 and 1440 | Visible keyboard focus | Health trend with labels and readable values | Control summary above topology |
| U Usability | Preview lists non-Todo work | Cancel a manual Drain without starting it | Explicit confirmation before running | New task 46 is located after saving | Search still finds older cards |
| M Mobile | No page overflow at 320 and 390 | Scheduler controls fit at both widths | HTTPS read grant cannot write | HTTPS write grant creates a task | Expired or revoked access clears private views and explains reconnection |
| O Onboarding | Editable example creates nothing on open | Manual use explained | Missing gates identified | Explain Drain, claims, gates, holds, worktrees and verification | Safe preview reachable before automation |
| I Information hierarchy | Waiting verification agrees across views | Running and paused agree | Active and queued are distinct | Audit filters by task and event | Health warnings visible without opening history |
| R Reliability | Stale Drain preview rejected | Confirmed remote merge recovers after lost response without another merge write | Wrong SHA or open PR cannot be reconciled | Settings failure visible and retries without losing edits | Unchanged large board with one active task avoids full retransmission, including after a monitoring sample |
| A Accessibility | No automated WCAG A/AA violations on main views | Same for running, paused, failed and confirmation dialogs | Arrow keys switch activity tabs | Each scheduler action has a distinct accessible name | Keyboard-accessible history and health values |
| P Public readiness | 10,000 tasks with 32 clients, 20 conditional reads each, exactly one racing edit accepted | Health alerts for rising memory, errors, overdue samples and scheduler failures | History excludes secrets and records safe changes | Independent service check detects an unreachable service | Privacy checks, complete Node suite and CI on the reviewed commit pass |

Audience scores use the same two-point checks. Owner uses U2 U4 I4 I5 R4. Developer uses R1 R2 R3 R5 P1. Newcomer uses O1 O2 O3 O4 O5. Autonomous workflow uses U1 U3 I1 R1 R2.

## Reproduction

Use synthetic data and local fake agents and GitHub responses. Run the full Node suite, load and soak scripts and browser checks described in the README. Use Chrome with axe-core rules tagged wcag2a, wcag2aa, wcag21a, wcag21aa and wcag22aa. Check mobile HTTPS on loopback with temporary test credentials. Inspect desktop and phone layouts. Verify production with read-only requests after restart, including assets, health, scheduler state and database integrity.

These scores measure the specified regression scenarios. They do not certify accessibility, physical devices, independent usability or weeks of production availability. Earlier subjective ratings are not a comparable baseline.
