---
name: update
description: Check for and apply the latest devflow plugin update from GitHub, or enable automatic marketplace updates in ~/.claude/settings.json.
argument-hint: "[now | enable-autoupdate <owner/repo>]"
---

Update `devflow` from its GitHub marketplace or configure automatic updates: `$ARGUMENTS`

- **Update immediately** (default or `now`):
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/publish.ts" update-now
  ```
  Then remind the user to run `/reload-plugins` (or restart Claude Code if background monitors are active).

- **Enable auto-update in `~/.claude/settings.json`** (`enable-autoupdate <owner/repo>`):
  ```bash
  bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/publish.ts" enable-autoupdate --repo "<OWNER/REPO>"
  ```
  Confirm `extraKnownMarketplaces.devflow-marketplace.autoUpdate = true` was written and remind the user they can also verify it under `/plugin` → **Marketplaces** → `devflow-marketplace`.
