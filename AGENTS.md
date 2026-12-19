# Approach Rule

YOU MUST FOLLOW 5 RULES BELOW

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.** if you not sure, please ask advisor

Before implementing:

- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:

- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:

- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:

- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

## 5. Protect private data before sharing

Treat each commit, branch name, PR, comment and CI log as public, even in a private repository.

- Use synthetic examples and fixtures. Keep real project names, organizations, task details, personal paths, email addresses, hostnames, network addresses, credentials, session links, databases and run logs out of Git and GitHub.
- Never copy a board title, raw task, agent output or screenshot into a PR. Summarize the change in your own words. Use demo data for screenshots and obtain owner review before sharing attachments.
- Before committing, inspect the staged diff, stage only intended files and run `npm run privacy`. Use a public-safe Git identity. Check every outgoing commit, including work saved during retries.
- Verify `git config --get core.hooksPath` is `.privacy-hooks` and the hooks are executable. Never bypass or disable hooks, suppress a finding, or treat cached test results as a privacy pass.
- Use the checked PR commands in README for all PR creation, edits and comments. Check any other outbound draft with `node scripts/privacy.mjs text` on stdin. Scan the current PR title and body again before merging. Never include private terms or matched values in reports.
- On a finding, missing check or uncertainty, stop publication and fix the cause locally. Ask the owner before changing privacy rules, rewriting shared history or changing visibility.
