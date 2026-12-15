---
name: tui
description: Switch the current terminal to the devflow Terminal UI (Projects & Metrics dashboards) with one-key return back to the active Claude Code session.
argument-hint: "[projects | metrics | workspace | integrations]"
---

Display or switch to the `devflow` Terminal UI (TUI): `$ARGUMENTS`

1. If launched via the `devflow` wrapper (`DEVFLOW_WRAPPER=1`), the `UserPromptSubmit` hook in `prompt-router.sh` automatically switches the **same terminal** directly into the interactive TUI (and pressing `[c]` inside the TUI returns straight back to this Claude session).
2. If running inside a standalone `claude` session without the `devflow` wrapper:
   - Do **NOT** tell the user to open a separate terminal or split pane.
   - Render an immediate live snapshot inside the session using `--once`:
     ```bash
     bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/tui.ts" --once [--view <ARGUMENTS>]
     ```
   - Tell the user they can switch **this same terminal** into the live interactive TUI by exiting Claude (`/exit`) and running `devflow tui` (and press **`[c]`** inside the TUI anytime to resume this exact Claude session in the same terminal), or start sessions with `devflow` so `/devflow:tui` swaps the same terminal automatically.
   - Keyboard shortcuts:
     - `[←/→]` / `[Tab]` / `[1-4]` switch tabs (`Projects`, `Metrics`, `Workspace`, `MCPs`)
     - `[↑/↓]` or `[j/k]` navigate, `[Enter]` expand/collapse details & token/cost breakdown
     - `[p]` approve pending plan, `[x]` acknowledge needs-input alert, `[r]` refresh
     - `[c]` **return to Claude session** (`claude --resume`), `[q]` quit
