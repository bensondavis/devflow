---
name: auto-review
description: Initialize and run a looped PR auto-review agent for Slack (or any connected messaging MCP) with channel & user filters and emoji status reactions (👀 reviewing, ✅ approved, 💬 commented).
argument-hint: "[init | start | stop | status | run] [--channels \"#ch1,#ch2\"] [--users \"@u1,@u2|all\"] [--repos \"org/repo\"] [--interval 5m] [--platform slack] [--no-approve]"
---

Configure or run the messaging-channel looped PR auto-reviewer: `$ARGUMENTS`

> **IRONCLAD RULES**:
> 1. **READ-ONLY GUARANTEE**: Never edit files or create local branches inside `./devflow/repos/`.
> 2. **CLEAN APPROVALS ONLY**: When approving a PR, **DO NOT add any summary comment**—only approve via `threads.ts approve`.
> 3. **CONTEXT ISOLATION**: Every `run` poll tick **MUST** execute inside a disposable `Agent` subagent so raw Slack/messaging payloads and PR diffs never accumulate in the main session. Return a **1-line status summary** only.
> 4. **EMOJI LIFECYCLE**: Always react on the source Slack/messaging message with:
>    - `emojis.reviewing` (default `:eyes:` / `eyes`) **as soon as review starts**
>    - `emojis.approved` (default `:white_check_mark:` / `white_check_mark`) **when approved cleanly**
>    - `emojis.commented` (default `:speech_balloon:` / `speech_balloon`) **when review comments are posted**
> 5. **AI MESSAGE PREFIX (`:sparkles:`)**: Every comment or message posted by the AI on GitHub MUST start with `:sparkles:` so end-users know it is an automated AI message (`threads.ts post-review`, `reply`, and `comment` enforce this automatically; approvals via `threads.ts approve` remain comment-free).

---

### Mode Dispatch

Check the first argument (`init`, `start`, `stop`, `status`, `run`; default to `init` if `--channels` is passed or `./devflow/auto-review.json` does not exist yet, otherwise `status`):

#### 1. `status`
Run:
```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/auto-review.ts" status
```
Display the configured platform, channels, users filter, repo filter, loop interval, emoji mappings, and recent reviewed PRs.

#### 2. `stop`
1. Disable auto-review:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/auto-review.ts" init --disable
   ```
2. If any recurring job for `/devflow:auto-review` exists in `CronList`, delete it with `CronDelete`.
3. Confirm that the looped auto-review agent is stopped.

#### 3. `init` (Initialize Filters & Start Loop)
1. Discover connected communication plugins / MCPs:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/integrations.ts" discover
   ```
   Verify that Slack (or the requested `--platform` messaging MCP) tools are available in this session.
2. If `--channels` was not provided:
   - List available channels using the connected Slack/messaging MCP if helpful, and ask the user for:
     - **Channels to watch** (required, e.g. `#eng-pr-reviews, #team-backend`)
     - **Users to watch** (optional — Slack users or GitHub authors to review requests from, or `all` for anyone except self)
     - **Repos filter** (optional — specific `owner/repo`s, or `all`)
     - **Poll interval** (default `5m`) and **auto-approve** (`true` by default, or `--no-approve`)
3. If channel names were provided without IDs, resolve their channel IDs using the connected Slack/messaging MCP so filtering works by both ID and name (pass `"#name:CHANNEL_ID"`).
4. Persist configuration:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/auto-review.ts" init --channels "<CHANNELS>" [--users "<USERS>"] [--repos "<REPOS>"] [--interval "<INTERVAL>"] [--platform "<PLATFORM>"] [--no-approve]
   ```
5. Start the recurring loop:
   - Use `CronCreate` (if available in this session) to schedule a recurring prompt every `<INTERVAL>` (e.g. `*/5 * * * *` for `5m`) with prompt `/devflow:auto-review run`.
   - Also print the ready-to-use `/loop <INTERVAL> /devflow:auto-review run` command and the saved agent prompt (`auto-review.ts prompt`), then immediately run one initial `run` pass!

#### 4. `start`
Load existing `./devflow/auto-review.json` via `auto-review.ts init --enable`, register the recurring `CronCreate` job for `/devflow:auto-review run` (if not already active), and run an initial check immediately.

#### 5. `run` (Single Poll & Review Tick — Isolated in a Subagent)
Spawn a single disposable **`Agent` subagent** (passing `${CLAUDE_PLUGIN_ROOT}` and the instructions below) so Slack/messaging MCP payloads and PR review details stay completely out of the main conversation window. Instruct the subagent to return **only a 1-line summary** (e.g., `Checked 2 channels: no new PRs` or `Reviewed 1 PR: org/repo#123 approved`).

Subagent steps:
1. Load config:
   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/auto-review.ts" status
   ```
   If `enabled` is `false` or `channels` is empty, return `auto-review disabled` immediately.
2. For each configured channel in `channels`:
   - Read recent messages (e.g. latest 20 messages) via the connected Slack / messaging MCP tool.
   - For each message whose text contains a GitHub PR link (`https://github.com/<owner>/<repo>/pull/<n>`) or `owner/repo#n`:
     a. Inspect the PR metadata on GitHub (`gh pr view <PR_REF> --json number,url,state,author,headRefOid`) and skip if `state` is `MERGED` or `CLOSED`.
     b. Run the deterministic filter + deduplication check:
        ```bash
        bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/auto-review.ts" match --channel "<CHANNEL_NAME>" --channel-id "<CHANNEL_ID>" --sender "<MSG_SENDER>" --pr-author "<GH_AUTHOR>" --key "<CHANNEL_ID>:<MSG_TS>" --ts "<MSG_TS>" --head-sha "<HEAD_SHA>" --text "<MESSAGE_TEXT>"
        ```
     c. For each entry in `prsToReview`:
        1. **React with `:eyes:` (`config.emojis.reviewing`)** on the Slack/messaging message immediately using the messaging MCP reaction tool.
        2. Mark as `reviewing`:
           ```bash
           bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/auto-review.ts" mark --key "<KEY>" --channel-id "<CHANNEL_ID>" --ts "<MSG_TS>" --pr "<PR_URL>" --author "<MSG_SENDER>" --head-sha "<HEAD_SHA>" --status reviewing
           ```
        3. **Run the read-only `/devflow:review` audit** on `<PR_URL>`:
           - Register/update task in `state.ts` (`type: review`, `status: reviewing`).
           - Fetch `FETCH_HEAD` into `./devflow/repos/<org>/<repo>` (if cloned) and load `memory.ts query` + relevant MCP context.
           - Run `/code-review high <PR_URL> dont post any findings` (or equivalent deep diff-first audit if `/code-review` is unavailable) and filter candidate findings against `memory.ts` exclusion rules.
        4. **Publish outcome & react on Slack/messaging message**:
           - **If no valid findings remain** (and `config.autoApprove` is `true`):
             - Approve cleanly with NO summary comment:
               ```bash
               bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/threads.ts" approve --pr <PR_NUMBER> --repo "<OWNER/REPO>"
               ```
             - **React with green tick (`config.emojis.approved`, default `white_check_mark`)** on the Slack/messaging message.
             - Update record: `auto-review.ts mark ... --status approved` and mark task `completed` in `state.ts`.
           - **If valid findings exist** (or `autoApprove` is `false` with review notes):
             - Write `/tmp/devflow-review-<PR_NUMBER>.json` (`event: "COMMENT"` or `"REQUEST_CHANGES"`, `body: ""`, inline `comments[]`) and post via:
               ```bash
               bash "${CLAUDE_PLUGIN_ROOT}/scripts/run-node.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/threads.ts" post-review --pr <PR_NUMBER> --repo "<OWNER/REPO>" --file /tmp/devflow-review-<PR_NUMBER>.json
               ```
             - **React with comment emoji (`config.emojis.commented`, default `speech_balloon`)** on the Slack/messaging message.
             - Update record: `auto-review.ts mark ... --status commented` and update task in `state.ts` to `idle`.
3. Return only a single-line summary to the main session.
