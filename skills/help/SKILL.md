---
name: help
description: Show all available /devflow commands and plain-English usage examples.
---

Display a concise, user-friendly command reference (do not run shell commands):

| Command | What it does |
| :--- | :--- |
| `/devflow:setup` | One-step onboarding: checks GitHub/org auth, detects Superpowers & MCP servers, creates `./devflow/`, and clones repos/orgs. |
| `/devflow:plan "<story>"` | **Plan Mode**: uses MCPs + Superpowers to plan a story or new project, divides into internal subtasks (no Jira subtasks), waits for your approval, then executes step-by-step with stacked PRs. |
| `/devflow:work "<task>"` | Direct execution: finds affected repos read-only, pulls latest `main`, creates isolated worktrees in `./devflow/worktrees/`, opens PR(s), triages CI/E2E failures, fixes comments, and merges on approval. |
| `/devflow:debug "<bug>"` | **Superpowers + MCP Debugging**: pulls logs/context from Datadog, Slack, and local product MCPs, runs `superpowers:systematic-debugging` under the hood, and fixes inside an isolated worktree. |
| `/devflow:review <pr-url>` | Diff-first high-effort PR review (E2E impact, tests, bugs) using adaptive memory + MCP context, monitoring commits/replies/reactions until approval. |
| `/devflow:auto-review [init\|start\|stop\|status\|run]` | Looped PR auto-review agent for Slack / messaging channels with channel & user filters and emoji reactions (`:eyes:` reviewing, `:white_check_mark:` approved, `:speech_balloon:` commented). |
| `/devflow:housekeep [run\|start\|stop\|status]` | 10-minute background housekeeping daemon that syncs PR states from GitHub, marks merged tasks/plans completed, and cleans up stale worktrees/jobs. |
| `/devflow:ui` | Opens the live Web Control Center (`http://127.0.0.1:4319`) with Tasks, Plans, Metrics, Repos, and Memory dashboards. |
| `/devflow:tui [projects\|metrics]` | Switches to the Terminal UI (`Projects` & `Metrics` tabs) in the same terminal with `[c]` to return to the Claude session. |
| `/devflow:add [links]` | Adds and clones more repos or orgs into `./devflow/repos/`. |
| `/devflow:resume [all\|dismiss]` | Restart interrupted background PR watchers/plans from a previous closed session (and clean up worktrees for PRs merged while offline). |
| `/devflow:status [--json]` | Instant, deterministic, zero-AI script status report (runs directly via hook without calling the LLM). |
| `/devflow:sync` | Pulls latest `main` across all read-only base clones in `./devflow/repos/`. |
| `/devflow:cleanup [task]` | Removes finished worktrees from `./devflow/worktrees/` and deletes merged branches. |
| `/devflow:update` | Pull latest plugin update from GitHub or enable marketplace auto-update. |
| `/devflow:memory` | View or remove learned PR review memory rules. |
