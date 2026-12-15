---
name: memory
description: View or manage learned PR review memory (skipped patterns, won't-do decisions, and reaction preferences) stored in ./devflow/memory/.
argument-hint: "[list | remove <owner/repo> <rule-id>]"
---

Inspect or manage persistent review memory: `$ARGUMENTS`

- List memory: `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/memory.ts" list [--repo "<OWNER/REPO>"]`
- Remove a rule: `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/memory.ts" remove --repo "<OWNER/REPO>" --id "<RULE_ID>"`

Present learned rules and author preferences in a clean Markdown table.
