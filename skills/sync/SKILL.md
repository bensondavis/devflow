---
name: sync
description: Pull the latest default branch (main/master) across all read-only base clones in ./devflow/repos/.
argument-hint: "[optional owner/repo]"
---

Refresh the read-only base clones inside `./devflow/repos/`: `$ARGUMENTS`
```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/workspace.ts" sync [--repo "<ARGUMENTS>"]
```
Report a brief status table of synced repositories.
