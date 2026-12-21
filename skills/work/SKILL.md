---
name: work
description: Start a task (prompt, plain Jira story, or --new-project). Uses configured MCP servers & Superpowers when helpful, supports --plan mode for multi-subtask stacked PRs, creates isolated worktrees from latest main, triages CI/E2E failures (fixing code issues vs. skipping & notifying on env/GitHub issues), and tracks live state for /devflow:ui and /devflow:tui.
argument-hint: "<task prompt or Jira story> [--plan] [--task <PROJ-123>] [--repos <repoA,repoB>] [--new-project <owner/repo>] [--no-merge]"
---

Execute an end-to-end, strictly worktree-isolated implementation and PR lifecycle for: `$ARGUMENTS`

> **IRONCLAD RULES**:
> 1. `./devflow/repos/` is **STRICTLY READ-ONLY** (enforced by `PreToolUse` hook). **NEVER `cd` into `./devflow/repos/`** and never edit, write, install packages, switch branches, or commit inside `./devflow/repos/`. Use Read/Grep/Glob with explicit paths or `git -C` from the workspace root, and perform all edits, test runs, commits, and PRs strictly inside `./devflow/worktrees/`.
> 2. **Automatic PR Creation**: Unless `--no-pr` is explicitly passed, `/devflow:work` **MUST** commit, push, and open the GitHub PR automatically via `worktrees.ts open-pr` as soon as implementation and checks pass—never stop after editing or committing locally without opening the PR and starting `watch-pr.ts`.
> 3. **Context Hygiene**: Delegate multi-repo read-only impact analysis, Jira/Datadog/Slack/MCP lookups, CI log triage, and follow-up Q&A to the **`devflow:investigator`** subagent so raw MCP JSON and `Bash` logs never bloat the main session. When calling Jira MCP directly, request minimal `fields` (`summary,description,status,comment`) and cap `maxResults <= 5`.
> 4. **AI MESSAGE PREFIX (`:sparkles:`)**: Every comment or message posted by the AI on GitHub MUST start with `:sparkles:` so end-users know it is an automated AI message (`threads.ts reply` and `threads.ts comment` enforce this automatically; include `:sparkles:` explicitly if ever posting directly via `gh`).

### Step 0: Plan Mode & Bug Routing Check
- Route to `/devflow:plan` **only** if `--plan` is explicitly passed, or `--new-project` is passed without `--no-plan`, or the user explicitly asks to plan first. For Jira tickets/stories or tasks invoked directly with `/devflow:work`, execute straight through to opening the PR automatically!
- If the prompt is primarily investigating/debugging a bug or production error, invoke `superpowers:systematic-debugging` (if installed) and pull Datadog/Slack/product MCP context first before editing.

### Step 1: Load Workspace, Discover MCPs/Superpowers & Analyze Impact (Read-Only)
1. Load workspace and integrations:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/workspace.ts" list
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/integrations.ts" discover
   ```
2. Spawn **`devflow:investigator`** (`Agent` tool) to gather Jira/Linear story details, Slack threads, Datadog logs, local product MCP context, and read-only impact analysis across `./devflow/repos/`, returning a concise brief (≤25 lines: affected repos, key `file:line` targets, acceptance criteria, test commands).
3. Derive `<TASK_SLUG>` and register live state:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/state.ts" upsert --id "<TASK_SLUG>" --title "<TASK_TITLE>" --type work --status working --detail "Analyzing affected repositories (read-only)" --message "Task started"
   ```
4. If `--new-project <owner/repo>` is provided:
   `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/workspace.ts" create-repo --repo "<owner/repo>"`
5. Use the brief from `devflow:investigator` to confirm which repos need code changes. If no code changes are needed, mark `completed` and report findings.

### Step 2: Pre-Flight Activity Check & Create Worktrees (Pull Latest Main First)
1. Inspect affected repos for ongoing changes or active worktrees:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" inspect --repos "<AFFECTED_REPOS_CSV>"
   ```
2. Pull latest default branch (`main`/`master`) and create isolated worktrees:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" create --task "<TASK_SLUG>" --repos "<AFFECTED_REPOS_CSV>"
   ```
3. Record worktrees in `state.ts`.

### Step 3: Implement, Test & Open PR(s) Automatically Inside `./devflow/worktrees/`
For **each** created worktree `<WT_DIR>`:
1. If Superpowers is installed, use `superpowers:test-driven-development` and `superpowers:verification-before-completion` while working inside `<WT_DIR>` (never use `superpowers:using-git-worktrees`—stay in `<WT_DIR>`, and keep your main shell `cwd` at the workspace root using `git -C "<WT_DIR>"` or subshells `(cd "<WT_DIR>" && ...)`).
2. Run typecheck, linter, unit tests, and E2E tests inside `(cd "<WT_DIR>" && ...)`.
3. **Always commit, push, open the PR, and attach state in one step** (unless `--no-pr` was passed):
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" open-pr --task "<TASK_SLUG>" --repo "<OWNER/REPO>" --title "<PR_TITLE>" --body "<PR_SUMMARY_WITH_JIRA_KEY>"
   ```
   (This automatically stages/commits changes inside `<WT_DIR>`, pushes the branch, runs `gh pr create`, updates `workspace.json` + `state.json`, and returns `prNumber` & `prUrl`.) Cross-link companion PR URLs if multiple repos were updated.

### Step 4: Start Monitor Loop(s)
Launch `watch-pr.ts` via `Monitor` for each opened PR (pass `--no-merge` **only** if `--no-merge` was passed to `/devflow:work`):
```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/watch-pr.ts" --mode author --pr <PR_NUMBER> --repo "<OWNER/REPO>" --cwd "<WT_DIR>" --task "<TASK_SLUG>" [--no-merge]
```

### Step 5: Handle Monitor Events (Comments & Smart CI/E2E Triage)

- **`NEW_REVIEW_COMMENT` or `NEW_ISSUE_COMMENT`**:
  Set state `working`, fix inside `<WT_DIR>`, run tests, push, reply with short SHA via `threads.ts reply` (for review threads, then `threads.ts resolve`) or `threads.ts comment` (for top-level PR comments)—both automatically prefix messages with `:sparkles:`—and return state to `idle`.

- **`CI_FAILED` (Smart Root-Cause Triage)**:
  1. Set state `working` ("Triaging CI/E2E failure").
  2. Delegate `ci.ts inspect --repo "<OWNER/REPO>" --pr <PR_NUMBER> --cwd "<WT_DIR>"` and any Datadog/MCP cross-check to **`devflow:investigator`** so raw CI logs stay out of the main session and return only the root-cause classification (`code_issue` vs `environmental`/`github_issue`/`preexisting_main`), failing check name, and exact 5-line error excerpt.
  4. **Case A — Caused by OUR PR changes (`code_issue`)**:
     - If complex, invoke `superpowers:systematic-debugging` (if installed).
     - Fix inside `<WT_DIR>`, verify locally, commit, push, record via `state.ts record-ci --classification code_issue --action fixed`, and notify the user briefly.
  5. **Case B — NOT caused by our code (`environmental`, `github_issue`, or `preexisting_main`)**:
     - **DO NOT touch code.** Skip fixing it.
     - Record via `state.ts record-ci --classification "<type>" --action skipped_notified --needs-input "..."` so it flags **Action Needed** in both `/devflow:ui` and `/devflow:tui`.
     - **Immediately update the user** explaining which E2E/CI job failed, exact log evidence, why it is not caused by our PR, and ask whether to trigger `ci.ts rerun` or keep watching.

- **`APPROVED_AND_GREEN`**:
  1. By default (when `--no-merge` was **not** passed), **`watch-pr.ts` deterministically executes the squash-merge, remote & local branch deletion, worktree removal, base repo sync, and `state.ts` completion automatically** (`autoMerged: true` in the emitted event). Verify `autoMerged: true` and `worktreeDeleted: true` (run `worktrees.ts remove` only if `worktreeDeleted` is `false`), stop the monitor, and confirm the PR was squash-merged!
  2. If `--no-merge` was passed (`autoMerged: false`), inform the user that the PR is approved and green and ready for manual merge.

- **`MERGE_FAILED`**:
  Report the exact error from the event (e.g., branch behind base or merge conflict), resolve/rebase inside `<WT_DIR>` if appropriate or ask the user, and restart `watch-pr.ts`.

- **`PR_MERGED`** (merged manually by you on GitHub or externally):
  1. `watch-pr.ts` automatically deletes the worktree, deletes the local merged branch, syncs the base repo, and marks `state.ts` `completed` upon detecting `MERGED` (verify `worktreeDeleted: true` in the emitted event; if false, run `worktrees.ts remove --task "<TASK_SLUG>" --repo "<OWNER/REPO>" --pr <PR_NUMBER> --delete-branch --force --sync-base`).
  2. Stop the monitor and confirm to the user that the PR merge was detected and its worktree was deleted.

- **`PR_CLOSED`** (closed without merging):
  Ask the user whether to delete or keep the worktree (`worktrees.ts remove --task "<TASK_SLUG>" --repo "<OWNER/REPO>"`), stop the monitor, and report status.
