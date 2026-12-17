---
name: debug
description: Debug a bug, E2E failure, or production incident using Superpowers (systematic-debugging) under the hood + configured MCP servers (Datadog, Slack, local product MCPs), then implement and verify the fix inside an isolated worktree.
argument-hint: "<bug description, error message, Datadog/Slack link, or failing test> [--fix-pr]"
---

Debug and root-cause the issue: `$ARGUMENTS`

> **IRONCLAD RULE**: `./devflow/repos/` is strictly read-only. All reproduction tests and fixes MUST be written inside an isolated worktree under `./devflow/worktrees/`.

### Step 1: Discover Plugins (Superpowers) & Configured MCP Servers
Run immediately:
```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/integrations.ts" discover
bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/workspace.ts" list
```
Register the debugging session in live UI state:
```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/state.ts" upsert --id "debug-<short-slug>" --title "Debug: <short summary>" --type debug --status working --detail "Gathering evidence via MCPs & Superpowers" --message "Started debugging session"
```

### Step 2: Invoke Superpowers Systematic Debugging Under the Hood
- **If `integrations.superpowers.installed` is `true`**:
  Immediately invoke **`superpowers:systematic-debugging`** via the `Skill` tool and follow its 4-phase root-cause methodology strictly (never guess or apply band-aid fixes before proving root cause).
- **If Superpowers is not installed**:
  Inform the user briefly that Superpowers is not detected (they can install it via `/plugin install superpowers@claude-plugins-official`) and apply the same disciplined 4-phase root-cause process: (1) Gather evidence & reproduce, (2) Trace root cause across component boundaries, (3) Write failing reproduction test, (4) Apply minimal verified fix.

### Step 3: Pull Live Evidence via `devflow:investigator` Subagent
Delegate heavy MCP log/trace/thread queries and read-only stack-trace tracing across `./devflow/repos/` to **`devflow:investigator`** (`Agent` tool) so raw Datadog/Slack/Jira/product-MCP payloads stay out of the main session and return only a ≤25-line evidence brief:
- **Datadog / Observability MCP**: Fetch matching error logs, APM traces, stack traces, service metrics, and failing monitor alerts.
- **Slack MCP**: Search recent incident channels or engineering threads mentioning the error or feature.
- **Local / Custom Product MCP Servers**: Query product state, configs, feature flags, API schemas, or internal diagnostics.
- **Database / Browser MCPs** (if configured & read-only): Inspect schema/state or reproduce browser errors.

### Step 4: Identify Affected Repo(s) Read-Only & Create Isolated Worktree
1. Trace the stack trace / evidence read-only inside `./devflow/repos/` to pinpoint the exact affected repo(s) and root cause.
2. Present the proven root cause + MCP evidence to the user.
3. If the user wants the fix implemented (or passed `--fix-pr`):
   - Run `worktrees.ts create --task "debug-<short-slug>" --repos "<AFFECTED_REPOS>"` (pulls latest `main` first).
   - Inside `<WT_DIR>`, invoke `superpowers:test-driven-development` (if installed) to write a failing reproduction test first, then apply the minimal root-cause fix and run `superpowers:verification-before-completion` (if installed).
   - Open the PR automatically via `worktrees.ts open-pr --task "debug-<short-slug>" --repo "<REPO>" --title "<PR_TITLE>" --body "<ROOT_CAUSE_SUMMARY>"` and start the `watch-pr.ts` loop (with smart CI/E2E triage) until merged!
