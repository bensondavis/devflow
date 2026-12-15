---
name: add
description: Add and clone one or more GitHub repositories or organization repos into ./devflow/repos/ (auto-initializes ./devflow/ if needed).
argument-hint: "[repo URLs, owner/repo slugs, or org URL] [--all]"
---

Add repositories to this session's `./devflow/repos/` folder: `$ARGUMENTS`

1. If `$ARGUMENTS` is empty, ask the user to paste the GitHub repo URLs, `owner/repo` names, or org link they want to add.
2. Run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/workspace.ts" add --inputs "<LINKS>" [--expand-orgs]`.
3. If `orgsPendingSelection` is returned, show a numbered list of the org's repos and ask which ones to clone (or all).
4. Summarize the newly cloned repos and confirm `./devflow/repos/` remains strictly read-only.
