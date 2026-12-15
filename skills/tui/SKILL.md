---
name: tui
description: Display the devflow Terminal UI (TUI) snapshot right inside Claude Code, or give the one-line command to launch the full-screen live interactive TUI in a terminal pane/tab.
argument-hint: "[tasks | plans | workspace | integrations]"
---

Display the `devflow` Terminal UI (TUI): `$ARGUMENTS`

1. Render an immediate live snapshot inside the session using `--once`:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/tui.ts" --once [--view <ARGUMENTS>]
   ```
2. Show the clean TUI output to the user and provide the exact command to launch the **full-screen, keyboard-interactive, auto-refreshing TUI** in a split terminal pane or tmux window (since interactive raw-TTY apps require a dedicated terminal):
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/tui.ts"
   ```
   Mention the TUI keyboard shortcuts:
   - `[1-4]` switch tabs (Tasks & PRs, Plans & Stacks, Repos & Worktrees, Plugins & MCPs)
   - `[a/n/w/i/c]` filter (All, Needs Input, Working, Idle, Completed)
   - `[↑/↓]` or `[j/k]` navigate, `[Enter]` toggle activity log
   - `[p]` approve a pending plan, `[x]` acknowledge a needs-input alert, `[q]` quit
