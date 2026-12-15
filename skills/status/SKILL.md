---
name: status
description: Deterministic, zero-AI status report of tasks, plans, worktrees, repos, Web UI, and MCP servers (intercepted directly by UserPromptSubmit hook).
argument-hint: "[--json]"
disable-model-invocation: true
---

This command is normally executed deterministically by the `UserPromptSubmit` hook (`scripts/prompt-router.sh` -> `scripts/status.ts`) without invoking AI.

If hooks are disabled or this skill expanded directly as a fallback, run:
```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/status.ts" $ARGUMENTS
```
Output the command's stdout verbatim inside a single code block with no added commentary.
