---
name: setup
description: One-command interactive onboarding wizard. Automatically installs nvm (if needed), downloads and enforces Node 24 as default, creates ./devflow/, checks GitHub/org auth, detects Superpowers & local MCP servers, and clones the repos or orgs you paste.
argument-hint: "[optional repo or org links]"
---

Run a completely hands-free onboarding flow so the user never has to run manual setup commands or wrestle with Node versions.

### Step 1: Download & Enforce Node 24 via `nvm`, Run Doctor, Init `./devflow/` & Discover MCPs
Run the bundled setup script immediately:
```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/setup.sh"
```
This single script automatically:
1. Detects `nvm` (or downloads and installs `nvm` automatically if missing).
2. Downloads Node.js **24** via `nvm install 24` (if not installed) and enforces it via `nvm alias default 24` + `nvm use 24`.
3. Pins `.nvmrc` (`24`) and caches the Node 24 binary path in `~/.claude/devflow-node-bin` so all hooks and commands execute under Node 24 even in non-interactive shells.
4. Runs `workspace.ts doctor`, `workspace.ts init` (creating `./devflow/repos/`, `./devflow/worktrees/`, `./devflow/plans/`, `./devflow/memory/`), and `integrations.ts discover`.

Inspect the returned JSON summary and report:
- **Node 24 + nvm Enforcement**: confirm resolved `nodeVersion` (`v24.x.x`), `nodeBin`, and whether nvm/Node 24 were freshly downloaded.
- **GitHub Auth & Orgs**: show `doctor.ghUser` and accessible orgs (if unauthenticated, guide them through `gh auth login && gh auth refresh -s repo,read:org,workflow`).
- **Companion Plugins & MCP Servers**: highlight **Superpowers** status (optional install: `/plugin install superpowers@claude-plugins-official`) and list configured MCP servers (Datadog, Slack, local product MCPs, etc.).
- If `doctor.isInsideGitRepo` is `true` and `doctor.devflowIgnored` is `false`, offer to add `devflow/` to `.gitignore` automatically.

### Step 2: Collect Repository or Organization Links
- If `$ARGUMENTS` already contains repo/org links, skip to Step 3.
- Otherwise ask the user to paste any GitHub repo links, `owner/repo` names, or org links they want cloned into `./devflow/repos/`.

### Step 3: Clone Repositories Automatically
1. Run:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/workspace.ts" add --inputs "<USER_PASTED_LINKS>"
   ```
2. If an org link was pasted, display `orgsPendingSelection` as a numbered list and ask whether to clone **all** (`--expand-orgs`) or specific repos.
3. Finish with a summary table and quick next-step commands:
   - `/devflow:plan "<story or new project>"` — plan first, approve subtasks, build with stacked PRs
   - `/devflow:work "<task>"` — direct task execution in isolated worktrees + smart CI triage
   - `/devflow:debug "<bug or incident>"` — debug using Superpowers + MCP servers (Datadog, Slack, etc.)
   - `/devflow:ui` (Web UI) or `/devflow:tui` (Terminal UI)
