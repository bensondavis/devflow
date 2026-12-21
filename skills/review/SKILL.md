---
name: review
description: High-effort PR review delegating deep analysis to Claude Code's /code-review skill in a subagent spawn (with high+ effort), filtered through adaptive memory + MCP context, plus a continuous Monitor loop until clean approval.
argument-hint: "<pr-url | owner/repo#number | pr-number> [--repo <owner/repo>] [--no-approve]"
---

Perform a high-effort, memory-aware PR review and monitor subsequent commits/replies until approval: `$ARGUMENTS`

> **IRONCLAD RULES**:
> 1. **READ-ONLY GUARANTEE**: Never edit files or create local branches inside `./devflow/repos/`. Read selective file context only via `Read(offset, limit)` or inside a read-only subagent.
> 2. **USE `/code-review` IN A HIGH-EFFORT SUBAGENT**: Always spawn a dedicated subagent (`Agent` with high/max effort, e.g. `opus`) that invokes Claude Code's `/code-review` skill with `high` effort and `dont post any findings` so long PRs are audited thoroughly without posting unfiltered noise or bloating the main session.
> 3. **CLEAN APPROVALS ONLY**: When approving a PR, **DO NOT add any summary comment** (`Reviewed at ...`, `No code changes needed...`, bullet recaps, etc.). **Only approve — nothing else.**
> 4. **AI MESSAGE PREFIX (`:sparkles:`)**: Every comment or message posted by the AI on GitHub MUST start with `:sparkles:` so end-users know it is an automated AI message. `threads.ts` (`reply`, `comment`, `post-review`) enforces this automatically; include `:sparkles:` explicitly if ever posting directly via `gh`. (Approvals via `threads.ts approve` remain comment-free.)

### Step 1: Resolve PR, Register Live Task, Check MCPs & Load Review Memory
1. Resolve PR metadata (`gh pr view <PR_REF> --json number,url,title,body,author,baseRefName,headRefName,headRefOid,files`). Define `<REVIEW_TASK_ID>` as `review-<repo>-<PR_NUMBER>`.
2. Register in live UI/TUI state:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/state.ts" upsert --id "<REVIEW_TASK_ID>" --title "Review #<PR_NUMBER>: <PR_TITLE>" --type review --status reviewing --detail "Running high-effort /code-review subagent" --repo "<OWNER/REPO>" --pr <PR_NUMBER> --pr-url "<PR_URL>" --message "Started PR review"
   ```
3. Discover MCP servers (`integrations.ts discover`): if the PR references a Jira/Linear story, Slack discussion, Datadog alert, or internal product spec, gather that intent/acceptance-criteria brief inside **`devflow:investigator`** (or inside the Step 2 review subagent) so raw MCP payloads never enter the main session.
4. Resolve `<OWNER/REPO>` via `workspace.ts resolve` (if cloned, fetch into `FETCH_HEAD` only: `git -C "<REPO_DIR>" fetch origin "pull/<PR_NUMBER>/head"`).
5. Load persistent review memory (`memory.ts query --repo "<OWNER/REPO>" --files "<CHANGED_FILES_CSV>"`) and strictly honor all loaded exclusion rules and author preferences.

### Step 2: Spawn High-Effort `/code-review` Subagent (Compact Return, Do Not Post Raw Findings)
Spawn a dedicated subagent (`Agent` tool with high-effort model, e.g. `model: "opus"`, `effort: "high"` or `"max"` if supported) with the following instructions:
1. Invoke Claude Code's `/code-review` skill via the `Skill` tool (`skill: "code-review"`, `args: "high <PR_URL> dont post any findings"`).
   - Pass any gathered MCP story/incident context so `/code-review` also checks whether the implementation matches intent.
   - Instruct it **NOT** to post any comments or reviews directly to GitHub (`dont post any findings`).
   - If the `code-review` skill is not installed/available in this session, perform an equivalent deep multi-pass audit inside the subagent across the full PR diff (`gh pr diff <PR_NUMBER> --repo "<OWNER/REPO>"`), selective full files (`git -C "<REPO_DIR>" show "FETCH_HEAD:<file>"` or `gh api`), repo `CLAUDE.md` rules, E2E impact, missing tests, logic/edge cases, and security/auth checks.
2. **Strict Return Format (Context Budget):** Return **ONLY** a compact JSON array of candidate findings: `[{"path","line","severity","issue","fix"}]` (or `[]` if clean). Do **not** include file walkthroughs, raw diffs, or verbose prose recaps in the subagent return.

### Step 3: Filter Through Adaptive Memory & Publish Initial Review
1. Filter the subagent's findings against `memory.ts` exclusion rules (`wont_do_reply`, `thumbs_down`) and author preferences, keeping only real bugs, security/auth gaps, E2E risks, repo `CLAUDE.md` violations, or meaningful test gaps.
2. **If valid issues exist**:
   - Write `/tmp/devflow-review-<PR_NUMBER>.json` (`event: "COMMENT"` or `"REQUEST_CHANGES"`, `body: ""` unless a concise 1-line note is truly needed, and inline `comments[]`).
   - Post via `threads.ts post-review --pr <PR_NUMBER> --repo "<OWNER/REPO>" --file /tmp/devflow-review-<PR_NUMBER>.json`.
   - Update `state.ts` to `idle` and proceed to Step 4.
3. **If clean and CI passes (unless `--no-approve`)**:
   - Approve cleanly with **NO body/summary comment**:
     ```bash
     bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/threads.ts" approve --pr <PR_NUMBER> --repo "<OWNER/REPO>"
     ```
   - Mark `completed` in `state.ts` and finish.

### Step 4: Monitor Loop for Commits, Replies & Reactions
Start `watch-pr.ts --mode reviewer --pr <PR_NUMBER> --repo "<OWNER/REPO>" --since-sha "<HEAD_SHA>" --task "<REVIEW_TASK_ID>"` via `Monitor`:
- **`NEW_COMMIT`**: Compare incremental diff (`threads.ts compare --stat` first, then `threads.ts compare`), verify & resolve fixed threads (`threads.ts reply` + `threads.ts resolve`). For substantial new commits, re-run the high-effort `/code-review high <PR_URL> dont post any findings` subagent (returning only the compact JSON findings array) on the updated PR before approving.
- **`NEW_REVIEW_COMMENT`**: If the author gives a valid `won't do` / intentional rationale, acknowledge, resolve, and persist via `memory.ts add --signal wont_do_reply` + `memory.ts reaction --type wont_do`.
- **`NEGATIVE_REACTION`** (`THUMBS_DOWN` / `CONFUSED`): Record via `memory.ts add --signal thumbs_down` + `memory.ts reaction --type thumbs_down`, and resolve the thread.
- **`POSITIVE_REACTION`**: Record via `memory.ts reaction --type thumbs_up`.
- **Approval Check**: Once all your threads are resolved, no new issues remain, and CI passes (unless `--no-approve`), approve cleanly with **NO summary comment** (`threads.ts approve --pr <PR_NUMBER> --repo "<OWNER/REPO>"`), mark `completed` in `state.ts`, stop the monitor, and report concisely to the user.
