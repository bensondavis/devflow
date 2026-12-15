---
name: ui
description: Launch, check, or stop the live local devflow web dashboard showing tasks, plans/subtasks (with one-click Approve), stacked PRs, CI triage, worktrees, companion plugins, MCP servers, and review memory.
argument-hint: "[start | stop | status] [--port 4319]"
---

Manage the local `devflow` Web Control Center: `$ARGUMENTS`

- **Start / Open Dashboard** (default if no arguments or `start`):
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/ui-server.ts" start --open [--port <PORT>]
  ```
  Share the `http://127.0.0.1:<port>` link and note it live-streams updates for Tasks, Plans & Stacks (including one-click Plan Approval), Repos & Worktrees, Plugins & MCPs, and Review Memory. Also mention `/devflow:tui` for the Terminal UI.

- **Stop Dashboard** (`stop`):
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/ui-server.ts" stop
  ```

- **Status** (`status`):
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/ui-server.ts" status
  ```
