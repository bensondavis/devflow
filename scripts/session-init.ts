import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileBgJobs } from './bg.ts';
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

function captureSessionContext(defaultCwd: string): void {
  try {
    if (process.stdin.isTTY) return;
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return;
    const payload = JSON.parse(raw) as {
      session_id?: string;
      transcript_path?: string;
      cwd?: string;
    };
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
  } catch {
    // Non-fatal
  }
}

function main(): void {
  const cwd = process.cwd();
  captureSessionContext(cwd);
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(scriptDir, '..');

  const integrations = discoverIntegrations(cwd, { includeCli: false });
  const spTag = integrations.superpowers.installed ? 'Superpowers ✔' : 'Superpowers: not installed';
  const mcpTag =
    integrations.mcps.length > 0
      ? `MCPs (${integrations.mcps.length}): ${integrations.mcps.map((m) => m.name).slice(0, 6).join(', ')}`
      : 'MCPs: none';

  const wsPaths = getWorkspacePaths(undefined, cwd);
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
    const restartedDaemons: string[] = [];
    const remainingInterrupted = [];

    for (const job of bg.interrupted) {
      if (job.kind === 'ui-server' && (job.autoRestart || bg.autoResume)) {
        try {
          const child = spawn(
            'bash',
            [path.join(scriptDir, 'run-node.sh'), path.join(scriptDir, 'ui-server.ts'), 'start'],
            { detached: true, stdio: 'ignore', cwd }
          );
          child.unref();
          restartedDaemons.push(job.label);
          continue;
        } catch {
          // fall through to manual prompt
        }
      }
      remainingInterrupted.push(job);
    }

    const alerts = needsInput > 0 ? ` | ${needsInput} need(s) your input` : '';
    const bgTag =
      remainingInterrupted.length > 0
        ? ` | ${remainingInterrupted.length} interrupted bg job(s) from previous session`
        : '';

    const summaryLine =
      `devflow active (./devflow/): ${repoCount} repo(s), ${wtCount} worktree(s), ${working} active${alerts}${bgTag} | ${spTag} | ${mcpTag}. ` +
      `Use /devflow:status, /devflow:ui, or /devflow:tui. (./devflow/repos/ is strictly read-only.)`;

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
