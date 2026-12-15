# devflow

Claude Code plugin for multi-repo work. It keeps base clones read-only in `./devflow/repos/`, does all edits and PRs in isolated `./devflow/worktrees/`, watches PRs and CI until merge, and gives you a web UI and TUI to track everything.

## How it works

- `./devflow/repos/` holds clean base clones (`main`/`master`) and is blocked from edits by a `PreToolUse` hook.
- `./devflow/worktrees/<task>/<org>/<repo>` holds isolated worktrees for active tasks.
- Background PR watchers poll GitHub, triage CI failures, auto-merge when approved + green (unless `--no-merge`), and clean up worktrees.
- A background housekeeping daemon runs every 10 minutes to sync merged/closed PRs, close finished tasks/plans, and remove leftover worktrees.
- Existing MCP servers (Slack, Datadog, Jira, etc.) and `superpowers` (if installed) are detected automatically.
- Node.js 24 is handled automatically via `scripts/setup.sh` and `scripts/run-node.sh`.

## Setup

Run `/devflow:setup` inside Claude Code and paste the repos or GitHub orgs you want to work with.

To publish your own fork and enable automatic updates in Claude Code:

```bash
bash scripts/run-node.sh scripts/publish.ts push --repo <username>/devflow-plugin --private
```

## Commands

| Command | Usage | What it does |
| :--- | :--- | :--- |
| `/devflow:setup` | `/devflow:setup [repo-or-org-links]` | Checks GitHub auth, sets up Node 24, creates `./devflow/`, detects MCPs/Superpowers, and clones repos. |
| `/devflow:add` | `/devflow:add <repo-or-org-links> [--all]` | Clones additional repos or orgs into `./devflow/repos/`. |
| `/devflow:plan` | `/devflow:plan "<story>"` / `approve <id>` / `run <id>` / `list` | Plans a story or new project into internal subtasks in `./devflow/plans/`, waits for approval, then builds with stacked PRs. |
| `/devflow:work` | `/devflow:work "<task>" [--plan] [--task <id>] [--repos <a,b>] [--no-merge]` | Implements a task in isolated worktrees, opens PR(s), triages CI/E2E failures, fixes review comments, and squash-merges on approval. |
| `/devflow:debug` | `/devflow:debug "<bug-or-link>" [--fix-pr]` | Pulls context from Datadog/Slack/MCPs, debugs the root cause, and opens a fix PR from a worktree. |
| `/devflow:review` | `/devflow:review <pr-url-or-number> [--repo <owner/repo>] [--no-approve]` | Reviews a PR diff-first using `/code-review`, adaptive memory, and MCP context, then watches replies/commits until approval. |
| `/devflow:auto-review` | `/devflow:auto-review init --channels "#prs" --users "@alice" --interval 5m` \| `start` \| `stop` \| `status` \| `run` | Polls Slack (or another messaging MCP) on a loop for PR review requests matching your channel/user filters; reacts `:eyes:` on start, `:white_check_mark:` on approval, and `:speech_balloon:` on comments. |
| `/devflow:housekeep` | `/devflow:housekeep [run\|start\|stop\|status\|watch] [--interval 600]` | Runs every 10 minutes in the background to sync PR states from GitHub, mark merged tasks/plans completed, and clean up stale worktrees/jobs. |
| `/devflow:ui` | `/devflow:ui [start\|stop\|status] [--port 4319]` | Starts or manages the local Web UI dashboard (`http://127.0.0.1:4319`). |
| `/devflow:tui` | `/devflow:tui [projects\|metrics\|workspace\|integrations]` | Switches the terminal to the interactive TUI (`[c]` returns to Claude Code). |
| `/devflow:status` | `/devflow:status [--json]` | Prints current tasks, plans, worktrees, repos, UI, and MCP status directly without calling the LLM. |
| `/devflow:resume` | `/devflow:resume [all\|<job-id>\|dismiss\|--auto on\|off]` | Cleans up worktrees for offline-merged PRs and restarts interrupted PR watchers or plans. |
| `/devflow:sync` | `/devflow:sync [owner/repo]` | Pulls latest `main`/`master` across base clones in `./devflow/repos/`. |
| `/devflow:cleanup` | `/devflow:cleanup [task-slug\|--all] [--repo owner/repo]` | Removes finished or unwanted worktrees from `./devflow/worktrees/`. |
| `/devflow:memory` | `/devflow:memory [list\|remove <owner/repo> <rule-id>]` | Lists or removes learned PR review memory rules in `./devflow/memory/`. |
| `/devflow:update` | `/devflow:update [now\|enable-autoupdate <owner/repo>]` | Updates the plugin from GitHub or enables marketplace auto-updates. |
| `/devflow:help` | `/devflow:help` | Prints the command quick reference. |
