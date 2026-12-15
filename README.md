# devflow — Claude Code Plugin (v0.11.0)

Zero-manual-setup Claude Code plugin for personal and org repositories with strict worktree isolation, Plan Mode with internal subtasks & stacked PRs, Superpowers & local MCP integration, smart CI/E2E failure triage, and both a **Web UI** and **Terminal UI (TUI)**.

## Core Features

* **Zero Manual Setup**: Everything runs via `/devflow:*` commands—never create `./devflow/` folders or manage worktrees manually.
* **Hook-Enforced Read-Only `./devflow/repos/`**: Base clones stay untouched; 100% of code edits, installs, tests, commits, and PRs happen inside `./devflow/worktrees/<task>/<org>/<repo>`.
* **Plan Mode + Internal Subtasks + Stacked PRs (`/devflow:plan`)**: Pass a plain Jira story, feature prompt, or new project. `devflow` brainstorms and plans first, breaks the work into internal subtasks in `./devflow/plans/` (no Jira subtasks needed), pauses for your approval, and then executes step-by-step with stacked PRs (`worktrees.ts create --base-branch` + `worktrees.ts restack`).
* **Superpowers Interop (`/devflow:debug`, `/devflow:plan`, `/devflow:work`)**: Automatically detects the `superpowers` plugin (`obra/superpowers`) and invokes `superpowers:systematic-debugging`, `superpowers:brainstorming`, `superpowers:writing-plans`, `superpowers:test-driven-development`, and `superpowers:verification-before-completion` under the hood—while keeping `devflow` in charge of `./devflow/worktrees/`.
* **Configured MCP Server Awareness**: Automatically discovers your configured MCP servers from `~/.claude.json`, `.mcp.json`, and cloned repos (Datadog, Slack, local product MCPs, databases, etc.) and queries them during planning, debugging, CI triage, and PR review.
* **Smart CI & E2E Failure Triage**: Distinguishes code regressions (fixed automatically in the worktree) from environmental/GitHub/pre-existing `main` failures (skips editing code, flags **Needs Input**, and notifies you with log evidence).
* **Dual Live UIs — Web UI (`/devflow:ui`) & Terminal UI (`/devflow:tui`)**: View Working, Idle, Needs Input, Plans/Subtasks (with direct approval), Stacked PRs, Worktrees, Plugins, MCP servers, and Review Memory in real time.

## Automatic Node.js 24 Download & Enforcement (via `nvm`)

You never have to manually upgrade Node.js or fix `ERR_UNKNOWN_FILE_EXTENSION` in Claude Code hooks:

* Running `/devflow:setup` (or `bash scripts/setup.sh` directly) runs `scripts/ensure-node24.sh`, which installs `nvm` (`v0.42.0`) if missing, downloads Node.js 24 (`nvm install 24`), enforces `nvm alias default 24`, writes `.nvmrc` (`24`), and caches the resolved Node 24 binary in `~/.claude/devflow-node-bin`.
* All hooks (`hooks/hooks.json`) and skill commands execute through `scripts/run-node.sh`, which resolves and enforces the nvm-managed Node 24 binary even in non-interactive shells where `~/.zshrc` is not loaded.

## GitHub Hosting & Automatic Plugin Updates

Push the plugin to GitHub and configure Claude Code to auto-update it in one command:

```bash
bash scripts/run-node.sh scripts/publish.ts push --repo <your-username>/devflow-plugin --private
```

What this sets up automatically:
1. Creates the GitHub repo (if needed), pushes `main`, and registers `<your-username>/devflow-plugin` as the `devflow-marketplace` source in Claude Code.
2. Enables `"autoUpdate": true` for `devflow-marketplace` in `~/.claude/settings.json` (`extraKnownMarketplaces`).
3. Includes `.github/workflows/auto-bump-version.yml`, which automatically increments the patch version in `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, and `package.json` whenever you push to `main`—required because Claude Code only replaces its cached plugin when the version string changes.

## Commands

| Command | Purpose |
| :--- | :--- |
| `/devflow:setup` | One-step onboarding: checks GitHub/org auth, detects Superpowers & MCPs, creates `./devflow/`, and clones repos/orgs. |
| `/devflow:plan "<story>"` | Plan mode: brainstorms using MCPs + Superpowers, creates internal subtasks, waits for approval, then builds with stacked PRs. |
| `/devflow:work "<task>"` | Implements directly in isolated worktrees, opens PR(s), triages CI/E2E failures, fixes comments, and merges on approval. |
| `/devflow:debug "<bug>"` | Debugs using `superpowers:systematic-debugging` + Datadog/Slack/local MCP servers, and fixes in an isolated worktree. |
| `/devflow:review <pr>` | Diff-first high-effort PR review using adaptive memory + MCP context, watching commits/replies/reactions until approval. |
| `/devflow:ui` | Launches the live Web Control Center (`http://127.0.0.1:4319`). |
| `/devflow:tui` | Renders the live Terminal UI snapshot and command to launch the full-screen interactive TUI. |
| `/devflow:add [links]` | Adds and clones more repos or orgs into `./devflow/repos/`. |
| `/devflow:resume [all\|dismiss]` | Recover interrupted background PR watchers/plans after reopening a session and delete worktrees for offline-merged PRs. |
| `/devflow:status [--json]` | Deterministic, zero-AI script report of tasks, plans, worktrees, repos, UI, and MCPs (runs directly via hook). |
| `/devflow:sync` | Pulls latest `main` across all read-only base clones in `./devflow/repos/`. |
| `/devflow:cleanup [task]` | Removes finished worktrees from `./devflow/worktrees/`. |
| `/devflow:memory` | View or delete learned PR review memory rules. |
| `/devflow:help` | Plain-English quick reference of all commands. |
