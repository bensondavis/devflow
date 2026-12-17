import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './gh.ts';
import { getWorkspacePaths } from './workspace.ts';

export type TaskStatus =
  | 'working'
  | 'idle'
  | 'needs_input'
  | 'reviewing'
  | 'completed'
  | 'error';

export type CiClassification =
  | 'code_issue'
  | 'environmental'
  | 'github_issue'
  | 'preexisting_main'
  | 'unknown';

export type CiActionTaken = 'fixed' | 'skipped_notified' | 'rerun_requested' | 'investigating';

export interface CiTriageRecord {
  checkName: string;
  runId?: string;
  url?: string;
  classification: CiClassification;
  summary: string;
  actionTaken: CiActionTaken;
  detectedAt: string;
}

export interface TaskEvent {
  ts: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
  repo?: string;
  prNumber?: number;
}

export interface TaskRepoState {
  fullRepo: string;
  branch?: string;
  worktreePath?: string;
  prNumber?: number;
  prUrl?: string;
  prState?: 'OPEN' | 'MERGED' | 'CLOSED';
  reviewDecision?: string;
  ciState?: string;
  unresolvedThreads?: number;
  ciTriage?: CiTriageRecord[];
}

export interface DevflowTask {
  id: string;
  title: string;
  type: 'work' | 'review' | 'debug' | 'plan';
  status: TaskStatus;
  statusDetail: string;
  needsInputReason?: string;
  repos: TaskRepoState[];
  startedAt: string;
  updatedAt: string;
  events: TaskEvent[];
}

export interface DevflowState {
  version: 1;
  updatedAt: string;
  tasks: DevflowTask[];
}

const MAX_EVENTS = 60;

export function getStatePath(baseDir?: string): string {
  return path.join(getWorkspacePaths(baseDir).workspaceRoot, 'state.json');
}

export function loadState(baseDir?: string): DevflowState {
  const filePath = getStatePath(baseDir);
  if (!fs.existsSync(filePath)) {
    return { version: 1, updatedAt: new Date().toISOString(), tasks: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as DevflowState;
  } catch {
    return { version: 1, updatedAt: new Date().toISOString(), tasks: [] };
  }
}

export function saveState(state: DevflowState, baseDir?: string): void {
  const filePath = getStatePath(baseDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function appendEvent(task: DevflowTask, ev: Omit<TaskEvent, 'ts'>): void {
  task.events.push({ ts: new Date().toISOString(), ...ev });
  if (task.events.length > MAX_EVENTS) {
    task.events = task.events.slice(-MAX_EVENTS);
  }
}

export function upsertTask(
  params: {
    id: string;
    title?: string;
    type?: DevflowTask['type'];
    status?: TaskStatus;
    statusDetail?: string;
    needsInputReason?: string | null;
    repoUpdate?: Partial<TaskRepoState> & { fullRepo: string };
    event?: Omit<TaskEvent, 'ts'>;
  },
  baseDir?: string
): DevflowTask {
  const state = loadState(baseDir);
  const now = new Date().toISOString();
  let task = state.tasks.find((t) => t.id === params.id);

  if (!task) {
    task = {
      id: params.id,
      title: params.title ?? params.id,
      type: params.type ?? 'work',
      status: params.status ?? 'working',
      statusDetail: params.statusDetail ?? 'Started',
      repos: [],
      startedAt: now,
      updatedAt: now,
      events: [],
    };
    state.tasks.unshift(task);
  } else {
    if (params.title) task.title = params.title;
    if (params.type) task.type = params.type;
    if (params.status) task.status = params.status;
    if (params.statusDetail) task.statusDetail = params.statusDetail;
    task.updatedAt = now;
  }

  if (params.needsInputReason === null) {
    delete task.needsInputReason;
  } else if (typeof params.needsInputReason === 'string' && params.needsInputReason) {
    task.needsInputReason = params.needsInputReason;
  } else if (params.status && params.status !== 'needs_input' && params.status !== 'error') {
    delete task.needsInputReason;
  }

  if (params.repoUpdate) {
    const u = params.repoUpdate;
    const existing = task.repos.find((r) => r.fullRepo.toLowerCase() === u.fullRepo.toLowerCase());
    if (existing) Object.assign(existing, u);
    else task.repos.push({ ...u });
  }

  if (params.event) appendEvent(task, params.event);
  saveState(state, baseDir);
  return task;
}

export function recordCiTriage(
  params: {
    taskId: string;
    fullRepo: string;
    record: Omit<CiTriageRecord, 'detectedAt'>;
    needsInputReason?: string;
  },
  baseDir?: string
): DevflowTask {
  const state = loadState(baseDir);
  const now = new Date().toISOString();
  let task = state.tasks.find((t) => t.id === params.taskId);
  if (!task) {
    task = {
      id: params.taskId,
      title: params.taskId,
      type: 'work',
      status: 'working',
      statusDetail: 'CI triage recorded',
      repos: [],
      startedAt: now,
      updatedAt: now,
      events: [],
    };
    state.tasks.unshift(task);
  }

  let repo = task.repos.find((r) => r.fullRepo.toLowerCase() === params.fullRepo.toLowerCase());
  if (!repo) {
    repo = { fullRepo: params.fullRepo };
    task.repos.push(repo);
  }
  if (!repo.ciTriage) repo.ciTriage = [];

  const fullRecord: CiTriageRecord = { ...params.record, detectedAt: now };
  const idx = repo.ciTriage.findIndex((c) => c.checkName === fullRecord.checkName);
  if (idx >= 0) repo.ciTriage[idx] = fullRecord;
  else repo.ciTriage.push(fullRecord);

  if (params.needsInputReason) {
    task.status = 'needs_input';
    task.needsInputReason = params.needsInputReason;
    task.statusDetail = `CI skipped (${fullRecord.classification}): ${fullRecord.checkName}`;
  }

  appendEvent(task, {
    level: fullRecord.actionTaken === 'fixed' ? 'success' : 'warn',
    repo: params.fullRepo,
    message: `CI [${fullRecord.checkName}] classified as ${fullRecord.classification} (${fullRecord.actionTaken}): ${fullRecord.summary}`,
  });

  task.updatedAt = now;
  saveState(state, baseDir);
  return task;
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
            'state.ts list [--dir ./devflow]',
            'state.ts upsert --id <slug> [--title "text"] [--type work|review|debug|plan] [--status working|idle|needs_input|reviewing|completed|error] [--detail "text"] [--needs-input "reason"] [--repo owner/repo] [--branch name] [--worktree path] [--pr 12] [--pr-url url] [--message "event"]',
            'state.ts record-ci --id <slug> --repo <owner/repo> --check <name> --classification code_issue|environmental|github_issue|preexisting_main|unknown --action fixed|skipped_notified|rerun_requested|investigating --summary "text" [--run-id 123] [--url https://...] [--needs-input "reason"]',
            'state.ts remove --id <slug>',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  const verbose = Boolean(args.verbose);

  const summarizeTask = (t: DevflowTask): Record<string, unknown> => ({
    id: t.id,
    title: t.title,
    type: t.type,
    status: t.status,
    statusDetail: t.statusDetail,
    ...(t.needsInputReason ? { needsInputReason: t.needsInputReason } : {}),
    repos: t.repos.map((r) => ({
      fullRepo: r.fullRepo,
      ...(r.branch ? { branch: r.branch } : {}),
      ...(r.prNumber ? { prNumber: r.prNumber } : {}),
      ...(r.prState ? { prState: r.prState } : {}),
      ...(r.ciState ? { ciState: r.ciState } : {}),
      ...(r.reviewDecision ? { reviewDecision: r.reviewDecision } : {}),
      ...(typeof r.unresolvedThreads === 'number' ? { unresolvedThreads: r.unresolvedThreads } : {}),
    })),
    eventCount: t.events.length,
    ...(t.events.length > 0 ? { lastEvent: t.events[t.events.length - 1].message } : {}),
    updatedAt: t.updatedAt,
  });

  if (command === 'list') {
    const st = loadState(dirOverride);
    if (verbose) {
      console.log(JSON.stringify(st, null, 2));
    } else {
      console.log(JSON.stringify({ updatedAt: st.updatedAt, taskCount: st.tasks.length, tasks: st.tasks.map(summarizeTask) }));
    }
    return;
  }

  if (command === 'upsert') {
    const id = String(args.id || '').trim();
    if (!id) throw new Error('--id is required');

    const repoName = typeof args.repo === 'string' ? args.repo.trim() : '';
    const repoUpdate = repoName
      ? {
          fullRepo: repoName,
          ...(typeof args.branch === 'string' ? { branch: args.branch } : {}),
          ...(typeof args.worktree === 'string' ? { worktreePath: args.worktree } : {}),
          ...(typeof args.pr === 'string' ? { prNumber: Number(args.pr) } : {}),
          ...(typeof args['pr-url'] === 'string' ? { prUrl: args['pr-url'] } : {}),
          ...(typeof args['ci-state'] === 'string' ? { ciState: args['ci-state'] } : {}),
        }
      : undefined;

    const msg = typeof args.message === 'string' ? args.message.trim() : '';
    const level = (typeof args.level === 'string' ? args.level : 'info') as TaskEvent['level'];

    const task = upsertTask(
      {
        id,
        title: typeof args.title === 'string' ? args.title : undefined,
        type: typeof args.type === 'string' ? (args.type as DevflowTask['type']) : undefined,
        status: typeof args.status === 'string' ? (args.status as TaskStatus) : undefined,
        statusDetail: typeof args.detail === 'string' ? args.detail : undefined,
        needsInputReason: args['clear-input']
          ? null
          : typeof args['needs-input'] === 'string'
            ? args['needs-input']
            : undefined,
        repoUpdate,
        event: msg
          ? {
              level,
              message: msg,
              repo: repoName || undefined,
              prNumber: typeof args.pr === 'string' ? Number(args.pr) : undefined,
            }
          : undefined,
      },
      dirOverride
    );

    console.log(verbose ? JSON.stringify({ status: 'ok', task }, null, 2) : JSON.stringify({ status: 'ok', task: summarizeTask(task) }));
    return;
  }

  if (command === 'record-ci') {
    const taskId = String(args.id || '').trim();
    const fullRepo = String(args.repo || '').trim();
    const checkName = String(args.check || '').trim();
    const classification = String(args.classification || 'unknown') as CiClassification;
    const actionTaken = String(args.action || 'investigating') as CiActionTaken;
    const summary = String(args.summary || '').trim();

    if (!taskId || !fullRepo || !checkName || !summary) {
      throw new Error('--id, --repo, --check, and --summary are required');
    }

    const task = recordCiTriage(
      {
        taskId,
        fullRepo,
        record: {
          checkName,
          runId: typeof args['run-id'] === 'string' ? args['run-id'] : undefined,
          url: typeof args.url === 'string' ? args.url : undefined,
          classification,
          actionTaken,
          summary,
        },
        needsInputReason: typeof args['needs-input'] === 'string' ? args['needs-input'] : undefined,
      },
      dirOverride
    );

    console.log(verbose ? JSON.stringify({ status: 'recorded', task }, null, 2) : JSON.stringify({ status: 'recorded', task: summarizeTask(task) }));
    return;
  }

  if (command === 'remove') {
    const id = String(args.id || '').trim();
    if (!id) throw new Error('--id is required');
    const state = loadState(dirOverride);
    const before = state.tasks.length;
    state.tasks = state.tasks.filter((t) => t.id !== id);
    saveState(state, dirOverride);
    console.log(JSON.stringify({ status: 'removed', removedCount: before - state.tasks.length }));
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
