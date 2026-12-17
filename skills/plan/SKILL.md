---
name: plan
description: Plan mode for new projects or complex stories (e.g. a plain Jira story). Gathers context from configured MCP servers, delegates to Superpowers brainstorming/planning when installed, breaks the story into internal subtasks (no Jira subtasks needed), waits for your approval, then executes step-by-step with isolated worktrees and stacked PRs.
argument-hint: "<story, Jira ticket, or new project prompt> | approve <plan-id> | run <plan-id> | list"
---

Run Plan Mode for: `$ARGUMENTS`

> **IRONCLAD RULES**:
> 1. **Approval Gate**: NEVER create worktrees, write code, or open PRs until the user explicitly approves the plan.
> 2. **Strict Read-Only Base Clones**: `./devflow/repos/` is read-only (enforced by hook). When executing approved subtasks, ALL edits happen inside `./devflow/worktrees/`. Even if Superpowers is installed, ALWAYS use `devflow`'s `worktrees.ts` instead of `superpowers:using-git-worktrees`.

### Handling Subcommands
- If `$ARGUMENTS` is `list`: run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/plans.ts" list` and display all plans and subtask progress.
- If `$ARGUMENTS` is `approve <plan-id>` or `run <plan-id>`: run `plans.ts approve --id "<plan-id>"` (if not yet approved) and jump directly to **Phase B: Execute Approved Plan**.

---

### Phase A: Plan, Gather MCP Context & Break Into Internal Subtasks (Read-Only)

1. **Discover Workspace, Companion Plugins & MCP Servers**:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/workspace.ts" list
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/integrations.ts" discover
   ```
2. **Pull Live Context via `devflow:investigator` Subagent**:
   Delegate MCP context gathering and read-only multi-repo exploration to **`devflow:investigator`** (`Agent` tool) so raw Jira ADF JSON, Slack histories, Datadog logs, and large file reads never bloat the main session (returning a ≤25-line architecture & requirements brief). Inside the investigator, use connected `mcp__*` tools (with minimal Jira `fields: summary,description,status,comment` and `maxResults <= 5`):
   - **Issue tracker / Jira / Linear MCP**: fetch full story details & acceptance criteria if a ticket key or link is mentioned (read-only—do NOT create subtasks in Jira).
   - **Slack / Notion / Confluence MCP**: search related design threads or specs if referenced.
   - **Datadog / Observability MCP**: inspect current production behavior, latency, or error patterns if relevant.
   - **Local / Custom Product MCP servers**: query internal domain schemas, product docs, feature flags, or service contracts.
3. **Use Superpowers for Planning (When Installed)**:
   - If `integrations.superpowers.installed` is `true`, invoke the `superpowers:brainstorming` skill first via the `Skill` tool to clarify ambiguities and converge on the design, followed by `superpowers:writing-plans` to structure concrete, verifiable steps.
   - If Superpowers is not installed, run a focused read-only architecture analysis across `./devflow/repos/` and ask only essential clarifying questions.
4. **Design Internal Subtasks & PR Strategy**:
   Break the plain story (or new project) into clean, ordered internal subtasks (`ST-1`, `ST-2`, ...) stored locally in `./devflow/plans/` (never polluting Jira):
   - Decide `prStrategy`:
     - **`stacked`**: when subtasks build sequentially on the same repo (e.g., `ST-1` schema/types → `ST-2` backend API stacked on `ST-1` → `ST-3` frontend/E2E stacked on `ST-2`). Set `dependsOn` and `baseBranch` appropriately so each child PR targets its parent subtask's branch!
     - **`independent`**: when subtasks touch separate repos (e.g., Repo A and Repo B) or independent modules.
     - **`single`**: when one cohesive PR is cleanest.
   - If starting a brand-new project (`--new-project <owner/repo>`), include creating/scaffolding the repo as `ST-1` (via `workspace.ts create-repo` upon approval).
5. **Save Draft Plan & Pause for Approval**:
   Write `/tmp/devflow-plan-draft.json` and save it via:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/plans.ts" create --file /tmp/devflow-plan-draft.json
   ```
   This writes `./devflow/plans/<plan-id>.json` + `.md` and marks the task **`needs_input`** in both the Web UI (`/devflow:ui`) and Terminal UI (`/devflow:tui`).
6. **Present the Plan Clearly & Wait**:
   Show the user:
   - Affected repo(s), MCP sources consulted, and PR strategy (`stacked` / `independent` / `single`).
   - Ordered table of internal subtasks (`ST-1`, `ST-2`, ...) with repo, dependencies, stack base branch, and verification steps.
   - Ask them to **approve** (reply "approve", click **Approve Plan** in `/devflow:ui`, press `p` in `/devflow:tui`, or run `/devflow:plan approve <plan-id>`), or request adjustments. **Stop and wait for approval.**

---

### Phase B: Autonomous Step-by-Step Execution (Only After Plan Approval)

1. Verify approval (`plans.ts show --id "<plan-id>"` confirms `status` is `approved` or `in_progress`).
2. If this is a new project whose repo doesn't exist yet, run `workspace.ts create-repo --repo "<owner/repo>"`.
3. Loop through runnable subtasks via:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/plans.ts" next --id "<plan-id>"
   ```
4. For each runnable subtask `<ST_ID>`:
   - Determine its stack base branch:
     - If `dependsOn` references a parent subtask in the **same repo** (stacked PR), set `--base-branch "<PARENT_BRANCH>"`.
     - Otherwise omit `--base-branch` so `worktrees.ts create` pulls latest `main` first and branches off `origin/main`.
   - Create an isolated worktree inside `./devflow/worktrees/`:
     ```bash
     bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" create --task "<plan-id>-<st-id>" --repos "<REPO>" --branch "feat/<plan-id>-<st-id>" [--base-branch "<PARENT_BRANCH>"]
     ```
   - Mark subtask `working` via `plans.ts update-subtask` and update `state.ts`.
   - Implement the subtask inside `<WT_DIR>` (invoke `superpowers:test-driven-development` and `superpowers:verification-before-completion` if Superpowers is installed).
   - Run verification steps, typecheck, linter, unit tests, and E2E tests inside `<WT_DIR>`.
   - Commit, push, and open the PR automatically targeting the right base branch (for stacked PRs, pass `--base "<PARENT_BRANCH>"` and include a stack table in the PR body showing the stack order):
     ```bash
     bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" open-pr --task "<plan-id>-<st-id>" --repo "<REPO>" --base "<BASE_BRANCH>" --title "<PR_TITLE>" --body "<PR_BODY>"
     ```
   - Record the PR on `plans.ts update-subtask --status pr_open`.
   - Start `watch-pr.ts --mode author --pr <PR_NUM> --repo "<REPO>" --cwd "<WT_DIR>" --task "<plan-id>"` via `Monitor` to handle review comments, smart CI/E2E triage (fixing code issues vs. skipping & notifying on env/GitHub issues), and **deterministic squash-merge** (unless `--no-merge` is passed, `watch-pr.ts` automatically runs `gh pr merge --squash`, deletes the branch, removes the worktree, and syncs the base repo as soon as `APPROVED_AND_GREEN` fires).
   - **Stack Maintenance on Parent Merge**: When a parent stacked PR merges into `main`, automatically restack and retarget its child PR(s) onto `main`:
     ```bash
     bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/worktrees.ts" restack --task "<plan-id>-<child-st-id>" --repo "<REPO>" --new-base "<DEFAULT_BRANCH>" --retarget-pr
     ```
   - Whenever a subtask PR merges (either via deterministic `APPROVED_AND_GREEN` auto-merge or manually on GitHub via `PR_MERGED`), verify its worktree was deleted (`worktreeDeleted: true`), update the subtask to `merged`, restack any dependent child PRs, and continue until all subtasks in `<plan-id>` are complete!
