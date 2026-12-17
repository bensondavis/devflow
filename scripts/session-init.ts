import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAutoReviewConfig } from './auto-review.ts';
import { loadBgRegistry, reconcileBgJobs } from './bg.ts';
import { discoverIntegrations } from './integrations.ts';
import { recordSessionMeta, syncSessionMetrics } from './metrics.ts';
import { loadAllPlans } from './plans.ts';
import { getWorkspacePaths } from './workspace.ts';

interface WorkspaceSummary {
  repos?: Array<{ fullRepo: string }>;
  worktrees?: Array<{ taskSlug: string }>;
}

interface StateSummary {
  tasks?: Array<{ status: string }>;
}

interface SessionStartPayload {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  source?: string;
}

const CONTEXT_HYGIENE_RULE =
  'Context hygiene: delegate follow-up Q&A, Jira/Datadog/Slack/MCP lookups, and multi-file repo checks to the `devflow:investigator` subagent instead of dumping `git show`/`cat` in main-session Bash.';

function captureSessionContext(defaultCwd: string): SessionStartPayload {
  try {
    if (process.stdin.isTTY) return {};
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    const payload = JSON.parse(raw) as SessionStartPayload;
    if (payload.session_id) {
      recordSessionMeta({
        sessionId: payload.session_id,
        transcriptPath: payload.transcript_path,
        cwd: payload.cwd ?? defaultCwd,
      });
      syncSessionMetrics({
        sessionId: payload.session_id,
        transcriptPath: payload.transcript_path,
      });
    }
    return payload;
  } catch {
    return {};
  }
}

function main(): void {
  const cwd = process.cwd();
  const payload = captureSessionContext(cwd);
  const sessionSource = (payload.source ?? 'startup').toLowerCase();
  const effectiveCwd = payload.cwd ? path.resolve(payload.cwd) : cwd;

  // Defense-in-depth: never re-inject heavy startup/autoResume directives on compact or TUI resume
  if (sessionSource === 'compact' || sessionSource === 'resume') {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: `devflow: ./devflow/repos/ is strictly read-only. ${CONTEXT_HYGIENE_RULE}`,
        },
      })}\n`
    );
    return;
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(scriptDir, '..');

  const integrations = discoverIntegrations(effectiveCwd, { includeCli: false });
  const spTag = integrations.superpowers.installed ? 'Superpowers ✔' : 'Superpowers: not installed';
  const mcpTag =
    integrations.mcps.length > 0
      ? `MCPs (${integrations.mcps.length}): ${integrations.mcps.map((m) => m.name).slice(0, 6).join(', ')}`
      : 'MCPs: none';

  const wsPaths = getWorkspacePaths(undefined, effectiveCwd);
  const configPath = wsPaths.configPath;
  if (!fs.existsSync(configPath)) {
    const msg = `devflow plugin ready (${spTag} | ${mcpTag}). Run /devflow:setup to initialize your workspace, or /devflow:plan to start in plan mode.`;
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: msg,
        },
      })}\n`
    );
    return;
  }

  try {
    const data = JSON.parse(fs.readFileSync(configPath, 'utf8')) as WorkspaceSummary;
    const repoCount = data.repos?.length ?? 0;
    const wtCount = data.worktrees?.length ?? 0;
    const plans = loadAllPlans(wsPaths.workspaceRoot);
    const draftPlans = plans.filter((p) => p.status === 'draft').length;

    let needsInput = draftPlans;
    let working = 0;
    const statePath = path.join(wsPaths.workspaceRoot, 'state.json');
    if (fs.existsSync(statePath)) {
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as StateSummary;
      needsInput += (state.tasks ?? []).filter((t) => t.status === 'needs_input' || t.status === 'error').length;
      working = (state.tasks ?? []).filter((t) => t.status === 'working' || t.status === 'reviewing').length;
    }

    const bg = reconcileBgJobs(wsPaths.workspaceRoot, pluginRoot);
    const fullReg = loadBgRegistry(wsPaths.workspaceRoot);
    const restartedDaemons: string[] = [];
    const remainingInterrupted = [];

    const housekeepRunning = bg.running.some((j) => j.kind === 'housekeeper');
    const housekeepDismissed = fullReg.jobs.some((j) => j.id === 'housekeeper' && j.status === 'dismissed');
    let housekeepHandled = false;

    const startDaemon = (scriptName: string, extraArgs: string[]): boolean => {
      try {
        const child = spawn(
          'bash',
          [path.join(scriptDir, 'run-node.sh'), path.join(scriptDir, scriptName), ...extraArgs],
          { detached: true, stdio: 'ignore', cwd: effectiveCwd }
        );
        child.unref();
        return true;
      } catch {
        return false;
      }
    };

    for (const job of bg.interrupted) {
      if (job.kind === 'ui-server' && (job.autoRestart || bg.autoResume)) {
        if (startDaemon('ui-server.ts', ['start'])) {
          restartedDaemons.push(job.label);
          continue;
        }
      }
      if (job.kind === 'housekeeper' && (job.autoRestart || bg.autoResume)) {
        if (startDaemon('housekeep.ts', ['start'])) {
          housekeepHandled = true;
          restartedDaemons.push(job.label);
          continue;
        }
      }
      remainingInterrupted.push(job);
    }

    if (!housekeepRunning && !housekeepDismissed && !housekeepHandled) {
      if (startDaemon('housekeep.ts', ['start'])) {
        restartedDaemons.push('Housekeeping daemon (every 10m)');
      }
    }

    const autoReviewCfg = loadAutoReviewConfig(wsPaths.workspaceRoot);
    const autoReviewTag =
      autoReviewCfg.enabled && autoReviewCfg.channels.length > 0
        ? ` | auto-review (${autoReviewCfg.platform}): ${autoReviewCfg.channels.map((c) => `#${c.name}`).join(', ')}`
        : '';

    const alerts = needsInput > 0 ? ` | ${needsInput} need(s) your input` : '';
    const bgTag =
      remainingInterrupted.length > 0
        ? ` | ${remainingInterrupted.length} interrupted bg job(s) from previous session`
        : '';

    const summaryLine =
      `devflow active (./devflow/): ${repoCount} repo(s), ${wtCount} worktree(s), ${working} active${alerts}${bgTag}${autoReviewTag} | ${spTag} | ${mcpTag}. ` +
      `Use /devflow:status, /devflow:ui, or /devflow:tui. (./devflow/repos/ is strictly read-only.) ${CONTEXT_HYGIENE_RULE}`;

    let recoveryInstruction = '';
    if (restartedDaemons.length > 0) {
      recoveryInstruction += `\nAuto-restarted background daemon(s): ${restartedDaemons.join(', ')}.`;
    }

    if (remainingInterrupted.length > 0) {
      const jobList = remainingInterrupted
        .map((j) => `- [${j.id}] ${j.label}${j.prUrl ? ` (${j.prUrl})` : ''}`)
        .join('\n');

      if (bg.autoResume) {
        recoveryInstruction +=
          `\n\nINTERRUPTED BACKGROUND SHELL ACTIVITY DETECTED (autoResume=true):\n${jobList}\n` +
          `Because autoResume is enabled, IMMEDIATELY run /devflow:resume (first run \`worktrees.ts cleanup-merged\` to delete any worktree whose PR merged while offline, then re-arm Monitor loops for remaining open PRs/plans) and briefly inform the user.`;
      } else {
        recoveryInstruction +=
          `\n\nINTERRUPTED BACKGROUND SHELL ACTIVITY FROM PREVIOUS SESSION:\n${jobList}\n` +
          `IMPORTANT: Because the previous Claude Code session ended while background shell activity was running, those background processes died. ` +
          `On your VERY FIRST response to the user (before or alongside addressing their message), briefly list these interrupted background watchers/jobs and explicitly ASK the user whether they want to:\n` +
          `1. **Restart/resume them now** (run \`/devflow:resume\`, which also cleans up worktrees for any PR merged while offline), or\n` +
          `2. **Dismiss them** (run \`/devflow:resume dismiss\`).`;
      }
    }

    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: `${summaryLine}${recoveryInstruction}`,
        },
      })}\n`
    );
  } catch {
    // Non-fatal
  }
}

main();
