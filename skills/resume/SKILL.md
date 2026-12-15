---
name: resume
description: Recover and restart interrupted background PR watchers, plans, or UI servers after closing and reopening a Claude Code session (also cleans up worktrees for PRs merged while offline).
argument-hint: "[all | <job-id> | dismiss | --auto on|off]"
---

Recover or manage background shell activity from a previous session: `$ARGUMENTS`

### Step 1: Handle Config or Dismiss Subcommands
- **If `--auto on` or `--auto off`**:
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/bg.ts" config --auto-resume <true|false>
  ```
  Confirm the updated setting (`autoResume: true` means new sessions will re-arm interrupted background watchers automatically without asking).

- **If `dismiss`**:
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/bg.ts" dismiss --all
  ```
  Confirm interrupted background jobs were dismissed.

### Step 2: Clean Up Any PRs Merged While Offline & Reconcile Jobs
1. First check if any worktree's PR was already merged while the session was closed—and delete those worktrees automatically:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" cleanup-merged
   ```
2. Reconcile remaining interrupted background jobs:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/bg.ts" reconcile
   ```

### Step 3: Restart Interrupted Watchers / Plans
For each job in `interrupted` (filtered by `<job-id>` if a specific ID was given):
- **`pr-author-watch` or `pr-reviewer-watch`**:
  1. Launch its `command` (`watch-pr.ts ...`) via the `Monitor` tool so the PR activity loop is live again!
  2. Handle events using the exact rules in `/devflow:work` (for `author` mode—`watch-pr.ts` deterministically squash-merges and deletes the worktree when `APPROVED_AND_GREEN` fires unless `--no-merge` is set, and cleans up on `PR_MERGED`) or `/devflow:review` (for `reviewer` mode).
- **`ui-server`**:
  Run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/ui-server.ts" start`.
- **`housekeeper`**:
  Run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/housekeep.ts" start`.
- **`plan-exec`**:
  Continue executing runnable subtasks via `/devflow:plan run <taskId>`.

Report a concise summary of any worktrees cleaned up from offline merges and which background watchers were restarted.
