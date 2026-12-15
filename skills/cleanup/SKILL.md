---
name: cleanup
description: Clean up completed or stale task worktrees in ./devflow/worktrees/ without touching ./devflow/repos/.
argument-hint: "[task-slug | --all] [--repo owner/repo] [--keep-branch]"
---

Remove finished or unwanted worktrees from `./devflow/worktrees/`: `$ARGUMENTS`

1. If empty, run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" list`, display active worktrees, and ask which task slug(s) to remove.
2. If a task slug is provided: `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" remove --task "<TASK_SLUG>" [--repo "<REPO>"] [--delete-branch]`.
3. If `--all` is provided: confirm before removing dirty worktrees, then run `worktrees.ts prune-all --delete-branch`.
