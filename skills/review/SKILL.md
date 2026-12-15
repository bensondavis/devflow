---
name: review
description: High-effort diff-first PR review checking E2E impact, test coverage, and bugs using adaptive memory + configured MCP context, plus a continuous loop for commits, replies, and reactions until approval (live-tracked in /devflow:ui and /devflow:tui).
argument-hint: "<pr-url | owner/repo#number | pr-number> [--repo <owner/repo>] [--no-approve]"
---

Perform a high-effort, memory-aware PR review and monitor subsequent commits/replies until approval: `$ARGUMENTS`

> **READ-ONLY GUARANTEE**: Never edit files or create local branches inside `./devflow/repos/`. Read selective file context only via `git show FETCH_HEAD:<path>` or `gh api`.

### Step 1: Resolve PR, Register Live Task, Check MCPs & Load Review Memory
1. Resolve PR metadata (`gh pr view <PR_REF> --json number,url,title,body,author,baseRefName,headRefName,headRefOid,files`). Define `<REVIEW_TASK_ID>` as `review-<repo>-<PR_NUMBER>`.
2. Register in live UI/TUI state:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/state.ts" upsert --id "<REVIEW_TASK_ID>" --title "Review #<PR_NUMBER>: <PR_TITLE>" --type review --status reviewing --detail "Running diff-first high-effort audit" --repo "<OWNER/REPO>" --pr <PR_NUMBER> --pr-url "<PR_URL>" --message "Started PR review"
   ```
3. Discover MCP servers (`integrations.ts discover`): if the PR references a Jira/Linear story, Slack discussion, Datadog alert, or internal product spec, query the relevant connected MCP server to verify the PR actually solves the intended problem.
4. Resolve `<OWNER/REPO>` via `workspace.ts resolve` (if cloned, fetch into `FETCH_HEAD` only: `git -C "<REPO_DIR>" fetch origin "pull/<PR_NUMBER>/head"`).
5. Load persistent review memory (`memory.ts query --repo "<OWNER/REPO>" --files "<CHANGED_FILES_CSV>"`) and strictly honor all loaded exclusion rules and author preferences.

### Step 2: Diff-First High-Effort Audit
1. Fetch **only the PR diff** first (`gh pr diff <PR_NUMBER> --repo "<OWNER/REPO>"`).
2. Selectively inspect full files (`git -C "<REPO_DIR>" show "FETCH_HEAD:<file>"` or `gh api`) only when needed to verify callers, contracts, E2E suites/selectors, migrations, or companion tests.
3. Audit for E2E failure risks, missing test coverage/best practices, logic/edge-case bugs, and security/auth issues. Filter findings against `memory.ts` rules.

### Step 3: Publish Initial Review
- If blocking issues or meaningful test/E2E gaps exist: write `/tmp/devflow-review-<PR_NUMBER>.json`, post via `threads.ts post-review`, and set state to `idle`.
- If clean and CI passes (unless `--no-approve`): approve via `gh pr review --approve`, mark `completed` in `state.ts`, and finish.

### Step 4: Monitor Loop for Commits, Replies & Reactions
Start `watch-pr.ts --mode reviewer --pr <PR_NUMBER> --repo "<OWNER/REPO>" --since-sha "<HEAD_SHA>" --task "<REVIEW_TASK_ID>"` via `Monitor`:
- **`NEW_COMMIT`**: Compare incremental diff (`threads.ts compare`), verify & resolve fixed threads (`threads.ts reply` + `threads.ts resolve`), review any unrelated new feature hunks.
- **`NEW_REVIEW_COMMENT`**: If the author gives a valid `won't do` / intentional rationale, acknowledge, resolve, and persist via `memory.ts add --signal wont_do_reply` + `memory.ts reaction --type wont_do`.
- **`NEGATIVE_REACTION`** (`THUMBS_DOWN` / `CONFUSED`): Record via `memory.ts add --signal thumbs_down` + `memory.ts reaction --type thumbs_down`, and resolve the thread.
- **`POSITIVE_REACTION`**: Record via `memory.ts reaction --type thumbs_up`.
- **Approval Check**: Once all your threads are resolved, no new issues remain, and CI passes (unless `--no-approve`), run `gh pr review --approve`, mark `completed` in `state.ts`, stop the monitor, and summarize.
