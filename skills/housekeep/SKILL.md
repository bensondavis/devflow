---
name: housekeep
description: Run or manage the 10-minute housekeeping daemon that syncs PR states from GitHub, marks merged tasks/plans completed, cleans up leftover worktrees, and reconciles background jobs.
argument-hint: "[run | start | stop | status | watch] [--interval 600]"
---

Manage or run Devflow workspace housekeeping: `$ARGUMENTS`

The housekeeping script (`housekeep.ts`) checks every non-completed task in `./devflow/state.json`, queries live GitHub PR status (`OPEN` / `MERGED` / `CLOSED`, effective `reviewDecision` including `latestOpinionatedReviews`, CI state, and unresolved threads), cleans up worktrees for merged PRs, finishes dead/merged watcher jobs in `./devflow/bg-jobs.json`, marks tasks `completed` once all their PRs are `MERGED`/`CLOSED`, and downgrades stale `working` tasks whose watchers died back to `idle`.

### Subcommands
- **Default / `run`** (or if no argument): Run an immediate sweep and report what changed:
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/housekeep.ts" run
  ```
- **`start [--interval 600]`**: Start the detached background housekeeping daemon (default: every `600` seconds / 10 minutes, auto-restarted on new sessions):
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/housekeep.ts" start --interval 600
  ```
- **`stop`**: Stop the background housekeeping daemon:
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/housekeep.ts" stop
  ```
- **`status`**: Check whether the housekeeping daemon is running:
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/housekeep.ts" status
  ```
- **`watch [--interval 600]`**: Run foreground JSONL housekeeping via `Monitor` so the active session receives live `HOUSEKEEP_UPDATED` events every 10 minutes.

If the user asked to start housekeeping and it is not running yet, run `housekeep.ts start --interval 600` (which runs an immediate sweep on boot and repeats every 10 minutes) and summarize the result concisely.
