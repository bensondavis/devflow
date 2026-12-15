import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finishBgJob, heartbeatBgJob, isPidAlive, loadBgRegistry, reconcileBgJobs, registerBgJob, saveBgRegistry } from './bg.ts';
import { ghGraphql, parseArgs } from './gh.ts';
import { loadAllPlans, type DevflowPlan } from './plans.ts';
import { loadState, saveState, type DevflowTask, type TaskRepoState } from './state.ts';
import { resolveReviewDecision } from './watch-pr.ts';
import { getWorkspacePaths, initWorkspace } from './workspace.ts';
import { cleanupMergedWorktrees, removeWorktrees } from './worktrees.ts';

export const DEFAULT_HOUSEKEEP_INTERVAL_SEC = 600; // 10 minutes
const SCRIPT_PATH = fileURLToPath(import.meta.url);

interface HousekeepPidInfo {
  pid: number;
  intervalSec: number;
  startedAt: string;
  lastRunAt?: string;
}

export interface PrStatusSnapshot {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  latestOpinionatedReviews: {
    nodes: Array<{ state: string } | null>;
  };
  reviewThreads: {
    nodes: Array<{ isResolved: boolean } | null>;
  };
  commits: {
    nodes: Array<{
      commit: {
        statusCheckRollup: {
          state: 'SUCCESS' | 'FAILURE' | 'PENDING' | 'ERROR' | 'EXPECTED';
        } | null;
      };
    } | null>;
  };
}

interface PrStatusQueryResponse {
  repository: {
    pullRequest: PrStatusSnapshot | null;
  } | null;
}

const PR_STATUS_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      reviewDecision
      latestOpinionatedReviews(last: 100) {
        nodes {
          state
        }
      }
      reviewThreads(last: 100) {
        nodes {
          isResolved
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
            }
          }
        }
      }
    }
  }
}
`;

export interface HousekeepReport {
  checkedAt: string;
  prsChecked: number;
  tasksUpdated: string[];
  tasksCompleted: string[];
  plansCompleted: string[];
  worktreesRemoved: number;
  bgJobsCompleted: number;
  errors: Array<{ target: string; error: string }>;
}

function getPidFilePath(baseDir?: string): string {
  return path.join(getWorkspacePaths(baseDir).workspaceRoot, 'housekeep.pid.json');
}

function readRunningInfo(baseDir?: string): HousekeepPidInfo | null {
  const pidPath = getPidFilePath(baseDir);
  if (!fs.existsSync(pidPath)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as HousekeepPidInfo;
    if (info.pid && isPidAlive(info.pid)) return info;
  } catch {
    // stale pid file
  }
  return null;
}

function fetchPrSnapshot(fullRepo: string, prNumber: number): PrStatusSnapshot | null {
  const [owner, repo] = fullRepo.split('/');
  if (!owner || !repo) return null;
  const res = ghGraphql<PrStatusQueryResponse>(PR_STATUS_QUERY, {
    owner,
    repo,
    number: prNumber,
  });
  return res.repository?.pullRequest ?? null;
}

/**
 * Pure helper to apply a fetched PR snapshot onto a TaskRepoState.
 * Returns true if any tracked field changed.
 */
export function applyPrSnapshotToRepo(repo: TaskRepoState, snap: PrStatusSnapshot): boolean {
  const nextDecision = resolveReviewDecision(snap) || 'REVIEW_REQUIRED';
  const nextCi = snap.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? 'NONE';
  const nextUnresolved = (snap.reviewThreads?.nodes ?? []).filter((t) => t && !t.isResolved).length;

  let changed = false;
  if (repo.prState !== snap.state) {
    repo.prState = snap.state;
    changed = true;
  }
  if (repo.reviewDecision !== nextDecision) {
    repo.reviewDecision = nextDecision;
    changed = true;
  }
  if (repo.ciState !== nextCi) {
    repo.ciState = nextCi;
    changed = true;
  }
  if (repo.unresolvedThreads !== nextUnresolved) {
    repo.unresolvedThreads = nextUnresolved;
    changed = true;
  }
  return changed;
}

/**
 * Evaluates whether a non-completed task should be marked completed or idle based on
 * its PR states and whether a live watcher process is still running.
 */
export function evaluateTaskLifecycle(
  task: DevflowTask,
  hasLiveWatcher: boolean,
  nowIso = new Date().toISOString()
): boolean {
  if (task.status === 'completed') return false;

  const prRepos = task.repos.filter((r) => Boolean(r.prNumber));
  if (prRepos.length === 0) return false;

  const allTerminal =
    task.repos.every((r) => !r.prNumber || r.prState === 'MERGED' || r.prState === 'CLOSED');

  if (allTerminal) {
    const allMerged = prRepos.every((r) => r.prState === 'MERGED');
    const prSummary = prRepos.map((r) => `#${r.prNumber}`).join(', ');
    task.status = 'completed';
    delete task.needsInputReason;
    task.statusDetail = allMerged
      ? `All PRs merged (${prSummary})`
      : `All PRs merged/closed (${prSummary})`;
    task.updatedAt = nowIso;
    task.events.push({
      ts: nowIso,
      level: 'success',
      message: `Housekeeping: ${task.statusDetail} — marked task completed`,
    });
    if (task.events.length > 60) task.events = task.events.slice(-60);
    return true;
  }

  // If task still shows "working" / "reviewing" for an already-opened PR with no live watcher,
  // downgrade stale "working" status to "idle" with current PR status.
  const openPrs = prRepos.filter((r) => r.prState !== 'MERGED' && r.prState !== 'CLOSED');
  if (
    openPrs.length > 0 &&
    !hasLiveWatcher &&
    (task.status === 'working' || task.status === 'reviewing')
  ) {
    const watchingDetail = /^Watching PR/i.test(task.statusDetail);
    const staleMs = Date.now() - new Date(task.updatedAt).getTime();
    const allReposHavePrs = task.repos.every((r) => Boolean(r.prNumber));
    if (watchingDetail || (allReposHavePrs && staleMs > 10 * 60 * 1000)) {
      const first = openPrs[0];
      task.status = 'idle';
      task.statusDetail = `PR #${first.prNumber} open (Review: ${first.reviewDecision ?? 'UNKNOWN'}, CI: ${first.ciState ?? 'NONE'}) — watcher inactive`;
      task.updatedAt = nowIso;
      task.events.push({
        ts: nowIso,
        level: 'info',
        message: `Housekeeping: no live watcher for ${task.id}; refreshed PR status and set idle`,
      });
      if (task.events.length > 60) task.events = task.events.slice(-60);
      return true;
    }
  }

  return false;
}

export function runHousekeepingSweep(
  baseDir?: string,
  options: { fetchPr?: (fullRepo: string, prNumber: number) => PrStatusSnapshot | null } = {}
): HousekeepReport {
  const fetchPr = options.fetchPr ?? fetchPrSnapshot;
  const nowIso = new Date().toISOString();
  const report: HousekeepReport = {
    checkedAt: nowIso,
    prsChecked: 0,
    tasksUpdated: [],
    tasksCompleted: [],
    plansCompleted: [],
    worktreesRemoved: 0,
    bgJobsCompleted: 0,
    errors: [],
  };

  const paths = getWorkspacePaths(baseDir);
  if (!fs.existsSync(paths.configPath)) {
    return report;
  }

  initWorkspace(baseDir);
  const state = loadState(baseDir);
  const reg = loadBgRegistry(baseDir);

  // Cache PR snapshots across tasks/plans/worktrees in the same sweep
  const prCache = new Map<string, PrStatusSnapshot | null>();
  const getPrCached = (fullRepo: string, prNumber: number): PrStatusSnapshot | null => {
    const key = `${fullRepo.toLowerCase()}#${prNumber}`;
    if (prCache.has(key)) return prCache.get(key) ?? null;
    report.prsChecked += 1;
    const snap = fetchPr(fullRepo, prNumber);
    prCache.set(key, snap);
    return snap;
  };

  let stateDirty = false;
  let regDirty = false;

  for (const task of state.tasks) {
    if (task.status === 'completed') continue;

    let taskModified = false;
    for (const repo of task.repos) {
      if (!repo.prNumber) continue;
      if (repo.prState === 'MERGED' || repo.prState === 'CLOSED') continue;

      try {
        const snap = getPrCached(repo.fullRepo, repo.prNumber);
        if (!snap) continue;

        if (applyPrSnapshotToRepo(repo, snap)) {
          taskModified = true;
        }

        if (snap.state === 'MERGED' || snap.state === 'CLOSED') {
          if (snap.state === 'MERGED' && task.type !== 'review') {
            try {
              const removed = removeWorktrees(
                {
                  taskSlug: task.id,
                  repo: repo.fullRepo,
                  prNumber: repo.prNumber,
                  branch: repo.branch,
                  deleteBranch: true,
                  force: true,
                  syncBase: true,
                },
                baseDir
              );
              report.worktreesRemoved += removed.length;
            } catch (err: unknown) {
              report.errors.push({
                target: `${repo.fullRepo}#${repo.prNumber}`,
                error: (err as { message?: string }).message ?? 'worktree cleanup failed',
              });
            }
          }

          for (const job of reg.jobs) {
            if (
              (job.kind === 'pr-author-watch' || job.kind === 'pr-reviewer-watch') &&
              job.repo?.toLowerCase() === repo.fullRepo.toLowerCase() &&
              job.prNumber === repo.prNumber &&
              job.status !== 'completed'
            ) {
              job.status = 'completed';
              delete job.pid;
              job.updatedAt = nowIso;
              regDirty = true;
              report.bgJobsCompleted += 1;
            }
          }
        }
      } catch (err: unknown) {
        report.errors.push({
          target: `${repo.fullRepo}#${repo.prNumber}`,
          error: (err as { message?: string }).message ?? 'PR query failed',
        });
      }
    }

    const hasLiveWatcher = reg.jobs.some(
      (j) =>
        (j.kind === 'pr-author-watch' || j.kind === 'pr-reviewer-watch') &&
        j.taskId === task.id &&
        j.status === 'running' &&
        isPidAlive(j.pid)
    );

    const lifecycleChanged = evaluateTaskLifecycle(task, hasLiveWatcher, nowIso);
    if (lifecycleChanged) {
      taskModified = true;
      if (task.status === 'completed') {
        report.tasksCompleted.push(task.id);
      }
    }

    if (taskModified) {
      task.updatedAt = nowIso;
      stateDirty = true;
      report.tasksUpdated.push(task.id);
    }
  }

  if (stateDirty) {
    saveState(state, baseDir);
  }

  // Reconcile plans whose PRs merged
  const plansDir = paths.plansDir;
  if (fs.existsSync(plansDir)) {
    const plans: DevflowPlan[] = loadAllPlans(baseDir);
    for (const plan of plans) {
      if (plan.status === 'completed' || plan.status === 'cancelled') continue;
      let planDirty = false;
      for (const st of plan.subtasks) {
        if (!st.prNumber || st.status === 'merged' || st.status === 'completed') continue;
        try {
          const snap = getPrCached(st.repo, st.prNumber);
          if (snap?.state === 'MERGED') {
            st.status = 'merged';
            planDirty = true;
          }
        } catch {
          // ignore transient errors
        }
      }
      if (
        plan.subtasks.length > 0 &&
        plan.subtasks.every((st) => st.status === 'merged' || st.status === 'completed') &&
        plan.status !== 'completed'
      ) {
        plan.status = 'completed';
        planDirty = true;
        report.plansCompleted.push(plan.id);
        const planJob = reg.jobs.find((j) => j.id === `plan-${plan.id}` && j.status !== 'completed');
        if (planJob) {
          planJob.status = 'completed';
          delete planJob.pid;
          planJob.updatedAt = nowIso;
          regDirty = true;
          report.bgJobsCompleted += 1;
        }
      }
      if (planDirty) {
        plan.updatedAt = nowIso;
        const jsonPath = path.join(plansDir, `${plan.id}.json`);
        if (fs.existsSync(jsonPath)) {
          fs.writeFileSync(jsonPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
        }
      }
    }
  }

  if (regDirty) {
    saveBgRegistry(reg, baseDir);
  }

  // Clean up any leftover worktrees whose PRs merged outside state.json
  try {
    const extraRemoved = cleanupMergedWorktrees(baseDir);
    report.worktreesRemoved += extraRemoved.length;
  } catch {
    // ignore
  }

  // Reconcile bg-jobs registry (dead PIDs, completed tasks)
  reconcileBgJobs(baseDir);

  return report;
}

function serveLoop(intervalSec: number, baseDir?: string, emitEvents = false): void {
  initWorkspace(baseDir);
  const pidPath = getPidFilePath(baseDir);
  const startedAt = new Date().toISOString();

  const writePid = (lastRunAt?: string): void => {
    const info: HousekeepPidInfo = {
      pid: process.pid,
      intervalSec,
      startedAt,
      ...(lastRunAt ? { lastRunAt } : {}),
    };
    fs.writeFileSync(pidPath, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  };

  writePid();
  registerBgJob(
    {
      id: 'housekeeper',
      kind: 'housekeeper',
      label: `Housekeeping daemon (every ${Math.round(intervalSec / 60)}m)`,
      intervalSec,
      command: `bash "${path.join(path.dirname(SCRIPT_PATH), 'run-node.sh')}" "${SCRIPT_PATH}" start --interval ${intervalSec}`,
      pid: process.pid,
      status: 'running',
      autoRestart: true,
    },
    baseDir
  );

  const runTick = (): void => {
    try {
      heartbeatBgJob('housekeeper', baseDir);
      const report = runHousekeepingSweep(baseDir);
      writePid(report.checkedAt);
      if (emitEvents) {
        const hasChanges =
          report.tasksUpdated.length > 0 ||
          report.plansCompleted.length > 0 ||
          report.worktreesRemoved > 0 ||
          report.bgJobsCompleted > 0;
        process.stdout.write(
          `${JSON.stringify({ event: hasChanges ? 'HOUSEKEEP_UPDATED' : 'HOUSEKEEP_TICK', ...report })}\n`
        );
      }
    } catch (err: unknown) {
      if (emitEvents) {
        process.stdout.write(
          `${JSON.stringify({
            event: 'HOUSEKEEP_ERROR',
            ts: new Date().toISOString(),
            message: (err as { message?: string }).message ?? 'Housekeeping error',
          })}\n`
        );
      }
    }
  };

  if (emitEvents) {
    process.stdout.write(
      `${JSON.stringify({ event: 'HOUSEKEEP_STARTED', ts: startedAt, intervalSec })}\n`
    );
  }

  runTick();
  const timer = setInterval(runTick, intervalSec * 1000);

  const cleanup = (): void => {
    clearInterval(timer);
    try {
      if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}

async function waitForPidInfo(baseDir: string | undefined, timeoutMs: number): Promise<HousekeepPidInfo | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const info = readRunningInfo(baseDir);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const dirOverride = typeof args.dir === 'string' ? args.dir : undefined;
  const intervalSec = Math.max(30, Number(args.interval || DEFAULT_HOUSEKEEP_INTERVAL_SEC));

  if (!command || command === 'help') {
    console.log(
      JSON.stringify(
        {
          usage: [
            'housekeep.ts run [--dir ./devflow]',
            'housekeep.ts start [--interval 600] [--dir ./devflow]',
            'housekeep.ts stop [--dir ./devflow]',
            'housekeep.ts status [--dir ./devflow]',
            'housekeep.ts watch [--interval 600] [--dir ./devflow]',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'run') {
    const report = runHousekeepingSweep(dirOverride);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === 'serve' || command === 'watch') {
    serveLoop(intervalSec, dirOverride, command === 'watch');
    return;
  }

  if (command === 'status') {
    const info = readRunningInfo(dirOverride);
    console.log(JSON.stringify({ running: Boolean(info), info }, null, 2));
    return;
  }

  if (command === 'stop') {
    const info = readRunningInfo(dirOverride);
    const pidPath = getPidFilePath(dirOverride);
    if (!info) {
      if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
      finishBgJob('housekeeper', 'dismissed', dirOverride);
      console.log(JSON.stringify({ status: 'not_running' }));
      return;
    }
    try {
      process.kill(info.pid, 'SIGTERM');
    } catch {
      // ignore
    }
    if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
    finishBgJob('housekeeper', 'dismissed', dirOverride);
    console.log(JSON.stringify({ status: 'stopped', pid: info.pid }));
    return;
  }

  if (command === 'start') {
    initWorkspace(dirOverride);
    const existing = readRunningInfo(dirOverride);
    if (existing) {
      console.log(JSON.stringify({ status: 'already_running', ...existing }, null, 2));
      return;
    }

    const childArgs = [SCRIPT_PATH, 'serve', '--interval', String(intervalSec)];
    if (dirOverride) childArgs.push('--dir', dirOverride);

    const child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: 'ignore',
      cwd: process.cwd(),
    });
    child.unref();

    const info = await waitForPidInfo(dirOverride, 4000);
    if (!info) throw new Error('Housekeeping daemon failed to start within timeout');
    console.log(JSON.stringify({ status: 'started', ...info }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
