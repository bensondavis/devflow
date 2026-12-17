import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './gh.ts';
import { loadAllPlans } from './plans.ts';
import { loadState } from './state.ts';
import { getWorkspacePaths, initWorkspace } from './workspace.ts';

export type BgJobKind = 'pr-author-watch' | 'pr-reviewer-watch' | 'ui-server' | 'plan-exec' | 'housekeeper';
export type BgJobStatus = 'running' | 'interrupted' | 'completed' | 'dismissed';

export interface BgJobEntry {
  id: string;
  kind: BgJobKind;
  label: string;
  taskId?: string;
  repo?: string;
  prNumber?: number;
  prUrl?: string;
  worktreePath?: string;
  mode?: 'author' | 'reviewer';
  sinceSha?: string;
  intervalSec?: number;
  command: string;
  pid?: number;
  status: BgJobStatus;
  autoRestart?: boolean;
  startedAt: string;
  updatedAt: string;
  lastHeartbeatAt?: string;
}

export interface BgRegistry {
  version: 1;
  autoResume: boolean;
  updatedAt: string;
  jobs: BgJobEntry[];
}

export function getBgRegistryPath(baseDir?: string): string {
  const paths = getWorkspacePaths(baseDir);
  return path.join(paths.workspaceRoot, 'bg-jobs.json');
}

export function isPidAlive(pid?: number): boolean {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function loadBgRegistry(baseDir?: string): BgRegistry {
  const filePath = getBgRegistryPath(baseDir);
  if (!fs.existsSync(filePath)) {
    return {
      version: 1,
      autoResume: true,
      updatedAt: new Date().toISOString(),
      jobs: [],
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<BgRegistry>;
    return {
      version: 1,
      autoResume: typeof raw.autoResume === 'boolean' ? raw.autoResume : true,
      updatedAt: raw.updatedAt ?? new Date().toISOString(),
      jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
    };
  } catch {
    return {
      version: 1,
      autoResume: true,
      updatedAt: new Date().toISOString(),
      jobs: [],
    };
  }
}

export function saveBgRegistry(reg: BgRegistry, baseDir?: string): void {
  const filePath = getBgRegistryPath(baseDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  reg.updatedAt = new Date().toISOString();
  // Keep latest 50 jobs so registry stays compact
  if (reg.jobs.length > 50) {
    const active = reg.jobs.filter((j) => j.status === 'running' || j.status === 'interrupted');
    const history = reg.jobs.filter((j) => j.status !== 'running' && j.status !== 'interrupted').slice(0, 30);
    reg.jobs = [...active, ...history];
  }
  fs.writeFileSync(filePath, `${JSON.stringify(reg, null, 2)}\n`, 'utf8');
}

export function registerBgJob(
  entry: Omit<BgJobEntry, 'startedAt' | 'updatedAt'> & { startedAt?: string },
  baseDir?: string
): BgJobEntry {
  const reg = loadBgRegistry(baseDir);
  const now = new Date().toISOString();
  const idx = reg.jobs.findIndex((j) => j.id === entry.id);
  const full: BgJobEntry = {
    ...entry,
    startedAt: idx >= 0 ? reg.jobs[idx].startedAt : entry.startedAt ?? now,
    updatedAt: now,
    lastHeartbeatAt: entry.lastHeartbeatAt ?? now,
  };
  if (idx >= 0) {
    reg.jobs[idx] = full;
  } else {
    reg.jobs.unshift(full);
  }
  saveBgRegistry(reg, baseDir);
  return full;
}

export function heartbeatBgJob(id: string, baseDir?: string): void {
  const reg = loadBgRegistry(baseDir);
  const job = reg.jobs.find((j) => j.id === id);
  if (!job) return;
  const now = new Date().toISOString();
  job.status = 'running';
  job.pid = process.pid;
  job.updatedAt = now;
  job.lastHeartbeatAt = now;
  saveBgRegistry(reg, baseDir);
}

export function finishBgJob(id: string, status: 'completed' | 'dismissed' = 'completed', baseDir?: string): void {
  const reg = loadBgRegistry(baseDir);
  const job = reg.jobs.find((j) => j.id === id);
  if (!job) return;
  job.status = status;
  delete job.pid;
  job.updatedAt = new Date().toISOString();
  saveBgRegistry(reg, baseDir);
}

/**
 * Reconciles `./devflow/bg-jobs.json` against live OS PIDs, `state.json`, `workspace.json`,
 * and `plans/`. Any background job whose PID died when the previous session closed is marked
 * `interrupted`, and any active open PR / in-progress plan lacking a live watcher is surfaced.
 */
export function reconcileBgJobs(baseDir?: string, pluginRoot?: string): {
  autoResume: boolean;
  running: BgJobEntry[];
  interrupted: BgJobEntry[];
} {
  const effectivePluginRoot =
    pluginRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const runNodeSh = path.join(effectivePluginRoot, 'scripts', 'run-node.sh');
  const watchPrTs = path.join(effectivePluginRoot, 'scripts', 'watch-pr.ts');

  const reg = loadBgRegistry(baseDir);
  let dirty = false;
  const now = new Date().toISOString();

  // 1. Check live PIDs for registered jobs
  for (const job of reg.jobs) {
    if (job.status === 'running') {
      if (!isPidAlive(job.pid)) {
        job.status = 'interrupted';
        delete job.pid;
        job.updatedAt = now;
        dirty = true;
      }
    }
  }

  // 2. Reconcile open PRs in state.json & workspace.json that do not have a live watcher
  const paths = getWorkspacePaths(baseDir);
  if (fs.existsSync(paths.configPath)) {
    const workspace = initWorkspace(baseDir);
    const state = loadState(baseDir);

    for (const job of reg.jobs) {
      if (
        (job.kind === 'pr-author-watch' || job.kind === 'pr-reviewer-watch') &&
        job.status === 'interrupted' &&
        job.repo &&
        job.prNumber
      ) {
        const matchedTask = state.tasks.find(
          (t) =>
            (!job.taskId || t.id === job.taskId) &&
            t.repos.some(
              (r) =>
                r.fullRepo.toLowerCase() === job.repo!.toLowerCase() &&
                r.prNumber === job.prNumber &&
                (r.prState === 'MERGED' || r.prState === 'CLOSED')
            )
        );
        if (matchedTask) {
          job.status = 'completed';
          delete job.pid;
          job.updatedAt = now;
          dirty = true;
        }
      }
    }

    const hasJobForPr = (fullRepo: string, prNumber: number): BgJobEntry | undefined =>
      reg.jobs.find(
        (j) =>
          (j.kind === 'pr-author-watch' || j.kind === 'pr-reviewer-watch') &&
          j.repo?.toLowerCase() === fullRepo.toLowerCase() &&
          j.prNumber === prNumber &&
          (j.status === 'running' || j.status === 'interrupted')
      );

    for (const task of state.tasks) {
      if (task.status === 'completed') continue;
      for (const r of task.repos) {
        if (!r.prNumber || r.prState === 'MERGED' || r.prState === 'CLOSED') continue;
        const existing = hasJobForPr(r.fullRepo, r.prNumber);
        if (existing) continue;

        const mode: 'author' | 'reviewer' = task.type === 'review' ? 'reviewer' : 'author';
        const kind: BgJobKind = mode === 'reviewer' ? 'pr-reviewer-watch' : 'pr-author-watch';
        const jobId = `watch-${mode}-${r.fullRepo.replace('/', '-')}-${r.prNumber}`;
        const cwdFlag = r.worktreePath ? ` --cwd "${r.worktreePath}"` : '';
        const cmd = `bash "${runNodeSh}" "${watchPrTs}" --mode ${mode} --pr ${r.prNumber} --repo "${r.fullRepo}"${cwdFlag} --task "${task.id}"`;

        reg.jobs.unshift({
          id: jobId,
          kind,
          label: `Watch PR #${r.prNumber} (${r.fullRepo}) [${mode}]`,
          taskId: task.id,
          repo: r.fullRepo,
          prNumber: r.prNumber,
          prUrl: r.prUrl,
          worktreePath: r.worktreePath,
          mode,
          intervalSec: 30,
          command: cmd,
          status: 'interrupted',
          startedAt: task.startedAt,
          updatedAt: now,
        });
        dirty = true;
      }
    }

    // Also check active worktrees with attached PR numbers
    for (const wt of workspace.worktrees) {
      if (!wt.prNumber) continue;
      const existing = hasJobForPr(wt.fullRepo, wt.prNumber);
      if (existing) continue;

      const jobId = `watch-author-${wt.fullRepo.replace('/', '-')}-${wt.prNumber}`;
      const cmd = `bash "${runNodeSh}" "${watchPrTs}" --mode author --pr ${wt.prNumber} --repo "${wt.fullRepo}" --cwd "${wt.worktreePath}" --task "${wt.taskSlug}"`;
      reg.jobs.unshift({
        id: jobId,
        kind: 'pr-author-watch',
        label: `Watch PR #${wt.prNumber} (${wt.fullRepo}) [author]`,
        taskId: wt.taskSlug,
        repo: wt.fullRepo,
        prNumber: wt.prNumber,
        prUrl: wt.prUrl,
        worktreePath: wt.worktreePath,
        mode: 'author',
        intervalSec: 30,
        command: cmd,
        status: 'interrupted',
        startedAt: wt.createdAt,
        updatedAt: now,
      });
      dirty = true;
    }

    // 3. Reconcile in-progress plans
    const plans = loadAllPlans(baseDir);
    for (const plan of plans) {
      if (plan.status !== 'in_progress' && plan.status !== 'approved') continue;
      const planJobId = `plan-${plan.id}`;
      const existing = reg.jobs.find((j) => j.id === planJobId && (j.status === 'running' || j.status === 'interrupted'));
      if (!existing) {
        reg.jobs.unshift({
          id: planJobId,
          kind: 'plan-exec',
          label: `Plan execution: ${plan.title} (${plan.id})`,
          taskId: plan.id,
          command: `/devflow:plan run ${plan.id}`,
          status: 'interrupted',
          startedAt: plan.approvedAt ?? plan.createdAt,
          updatedAt: now,
        });
        dirty = true;
      }
    }
  }

  if (dirty) {
    saveBgRegistry(reg, baseDir);
  }

  const envAutoResume = process.env.DEVFLOW_AUTO_RESUME?.toLowerCase();
  const autoResume =
    envAutoResume === '0' || envAutoResume === 'false'
      ? false
      : envAutoResume === '1' || envAutoResume === 'true'
        ? true
        : reg.autoResume;

  return {
    autoResume,
    running: reg.jobs.filter((j) => j.status === 'running'),
    interrupted: reg.jobs.filter((j) => j.status === 'interrupted'),
  };
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const dirOverride = typeof args.dir === 'string' ? args.dir : undefined;

  if (!command || command === 'help') {
    console.log(
      JSON.stringify(
        {
          usage: [
            'bg.ts list [--dir ./devflow]',
            'bg.ts reconcile [--dir ./devflow]',
            'bg.ts dismiss [--id <job-id> | --all] [--dir ./devflow]',
            'bg.ts complete --id <job-id> [--dir ./devflow]',
            'bg.ts config --auto-resume true|false [--dir ./devflow]',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'reconcile' || command === 'list') {
    const verbose = Boolean(args.verbose);
    const res = reconcileBgJobs(dirOverride);
    if (verbose) {
      const reg = loadBgRegistry(dirOverride);
      console.log(JSON.stringify({ ...res, allJobs: reg.jobs }, null, 2));
    } else {
      const compactRunning = res.running.map((j) => ({
        id: j.id,
        kind: j.kind,
        label: j.label,
        ...(j.taskId ? { taskId: j.taskId } : {}),
        ...(j.prNumber ? { prNumber: j.prNumber } : {}),
        pid: j.pid,
      }));
      const compactInterrupted = res.interrupted.map((j) => ({
        id: j.id,
        kind: j.kind,
        label: j.label,
        ...(j.taskId ? { taskId: j.taskId } : {}),
        ...(j.repo ? { repo: j.repo } : {}),
        ...(j.prNumber ? { prNumber: j.prNumber } : {}),
        ...(j.prUrl ? { prUrl: j.prUrl } : {}),
        command: j.command,
      }));
      console.log(
        JSON.stringify({
          autoResume: res.autoResume,
          runningCount: compactRunning.length,
          interruptedCount: compactInterrupted.length,
          running: compactRunning,
          interrupted: compactInterrupted,
        })
      );
    }
    return;
  }

  if (command === 'dismiss') {
    const reg = loadBgRegistry(dirOverride);
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    let count = 0;
    for (const j of reg.jobs) {
      if (j.status === 'interrupted' && (args.all || !id || j.id === id)) {
        j.status = 'dismissed';
        j.updatedAt = new Date().toISOString();
        count += 1;
      }
    }
    saveBgRegistry(reg, dirOverride);
    console.log(JSON.stringify({ status: 'dismissed', count }, null, 2));
    return;
  }

  if (command === 'complete') {
    const id = String(args.id || '').trim();
    if (!id) throw new Error('--id is required');
    finishBgJob(id, 'completed', dirOverride);
    console.log(JSON.stringify({ status: 'completed', id }, null, 2));
    return;
  }

  if (command === 'config') {
    const reg = loadBgRegistry(dirOverride);
    if (typeof args['auto-resume'] === 'string') {
      reg.autoResume = args['auto-resume'].toLowerCase() === 'true' || args['auto-resume'] === '1';
    } else if (args['auto-resume'] === true) {
      reg.autoResume = true;
    }
    saveBgRegistry(reg, dirOverride);
    console.log(JSON.stringify({ status: 'updated', autoResume: reg.autoResume }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
