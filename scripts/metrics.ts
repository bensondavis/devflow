import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './gh.ts';
import { loadAllPlans, type DevflowPlan } from './plans.ts';
import { loadState, type DevflowTask } from './state.ts';
import { getWorkspacePaths, initWorkspace } from './workspace.ts';

export interface TokenBreakdown {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUSD: number;
  apiDurationMs: number;
  linesAdded: number;
  linesRemoved: number;
}

export interface ModelMetricEntry extends TokenBreakdown {
  model: string;
}

export interface SessionTranscriptSummary extends TokenBreakdown {
  sessionId: string;
  transcriptPath: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  mtimeMs: number;
  size: number;
  source: 'cost-state' | 'messages';
  models: Record<string, ModelMetricEntry>;
}

export interface EntityMetricsEntry extends TokenBreakdown {
  id: string;
  title: string;
  kind: 'project' | 'task';
  status: string;
  type?: string;
  doneSubtasks?: number;
  totalSubtasks?: number;
  repos: string[];
  sessions: string[];
  updatedAt: string;
  source: 'tracked' | 'attributed';
}

export interface SessionWatermark {
  sessionId: string;
  transcriptPath: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUSD: number;
  apiDurationMs: number;
  linesAdded: number;
  linesRemoved: number;
  updatedAt: string;
}

export interface PersistedMetricsStore {
  version: 1;
  updatedAt: string;
  watermarks: Record<string, SessionWatermark>;
  taskTotals: Record<string, TokenBreakdown & { sessions: string[]; updatedAt: string }>;
  projectTotals: Record<string, TokenBreakdown & { sessions: string[]; updatedAt: string }>;
  transcriptCache: Record<string, SessionTranscriptSummary>;
}

export interface ActiveSessionMeta {
  sessionId: string;
  transcriptPath?: string;
  cwd: string;
  updatedAt: string;
}

export interface WorkspaceMetricsReport {
  updatedAt: string;
  totals: TokenBreakdown & {
    sessionCount: number;
    projectCount: number;
    projectsDone: number;
    projectsCostUSD: number;
    projectsTokens: number;
    taskCount: number;
    tasksDone: number;
    tasksCostUSD: number;
    tasksTokens: number;
    cacheHitRate: number;
  };
  projects: EntityMetricsEntry[];
  tasks: EntityMetricsEntry[];
  models: ModelMetricEntry[];
  sessions: SessionTranscriptSummary[];
}

export function emptyBreakdown(): TokenBreakdown {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUSD: 0,
    apiDurationMs: 0,
    linesAdded: 0,
    linesRemoved: 0,
  };
}

function addInto(target: TokenBreakdown, delta: Partial<TokenBreakdown>): void {
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.thinkingTokens += delta.thinkingTokens ?? 0;
  target.cacheReadTokens += delta.cacheReadTokens ?? 0;
  target.cacheWriteTokens += delta.cacheWriteTokens ?? 0;
  target.totalTokens =
    target.inputTokens + target.outputTokens + target.cacheReadTokens + target.cacheWriteTokens;
  target.costUSD += delta.costUSD ?? 0;
  target.apiDurationMs += delta.apiDurationMs ?? 0;
  target.linesAdded += delta.linesAdded ?? 0;
  target.linesRemoved += delta.linesRemoved ?? 0;
}

/**
 * Fallback per-1M-token pricing (USD) when a transcript has not yet flushed a `cost-state` record.
 */
function estimateMessageCostUSD(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number
): number {
  const m = model.toLowerCase();
  let inRate = 3.0;
  let outRate = 15.0;
  let cacheReadRate = 0.3;
  let cacheWriteRate = 3.75;

  if (m.includes('haiku')) {
    inRate = 0.8;
    outRate = 4.0;
    cacheReadRate = 0.08;
    cacheWriteRate = 1.0;
  } else if (m.includes('opus') || m.includes('fable')) {
    inRate = 15.0;
    outRate = 75.0;
    cacheReadRate = 1.5;
    cacheWriteRate = 18.75;
  }

  return (
    (inputTokens * inRate +
      outputTokens * outRate +
      cacheReadTokens * cacheReadRate +
      cacheWriteTokens * cacheWriteRate) /
    1_000_000
  );
}

export function encodeClaudeProjectDir(dirPath: string): string {
  return path.resolve(dirPath).replace(/[^a-zA-Z0-9]/g, '-');
}

export function getMetricsPath(baseDir?: string): string {
  return path.join(getWorkspacePaths(baseDir).workspaceRoot, 'metrics.json');
}

export function getSessionMetaPath(baseDir?: string): string {
  return path.join(getWorkspacePaths(baseDir).workspaceRoot, 'session.json');
}

export function getGlobalLastSessionPath(): string {
  return path.join(os.homedir(), '.claude', 'devflow-last-session.json');
}

export function loadActiveSessionMeta(baseDir?: string): ActiveSessionMeta | null {
  const candidates = [getSessionMetaPath(baseDir), getGlobalLastSessionPath()];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ActiveSessionMeta;
      if (parsed.sessionId) return parsed;
    } catch {
      // ignore malformed
    }
  }
  return null;
}

export function recordSessionMeta(meta: Partial<ActiveSessionMeta>, baseDir?: string): void {
  if (!meta.sessionId) return;
  const payload: ActiveSessionMeta = {
    sessionId: meta.sessionId,
    transcriptPath: meta.transcriptPath,
    cwd: meta.cwd ? path.resolve(meta.cwd) : process.cwd(),
    updatedAt: new Date().toISOString(),
  };

  try {
    const globalPath = getGlobalLastSessionPath();
    fs.mkdirSync(path.dirname(globalPath), { recursive: true });
    fs.writeFileSync(globalPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } catch {
    // non-fatal
  }

  try {
    const paths = getWorkspacePaths(baseDir, payload.cwd);
    if (fs.existsSync(paths.workspaceRoot)) {
      fs.writeFileSync(getSessionMetaPath(paths.workspaceRoot), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }
  } catch {
    // non-fatal
  }
}

export function loadMetricsStore(baseDir?: string): PersistedMetricsStore {
  const filePath = getMetricsPath(baseDir);
  if (!fs.existsSync(filePath)) {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      watermarks: {},
      taskTotals: {},
      projectTotals: {},
      transcriptCache: {},
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PersistedMetricsStore>;
    return {
      version: 1,
      updatedAt: raw.updatedAt ?? new Date().toISOString(),
      watermarks: raw.watermarks ?? {},
      taskTotals: raw.taskTotals ?? {},
      projectTotals: raw.projectTotals ?? {},
      transcriptCache: raw.transcriptCache ?? {},
    };
  } catch {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      watermarks: {},
      taskTotals: {},
      projectTotals: {},
      transcriptCache: {},
    };
  }
}

export function saveMetricsStore(store: PersistedMetricsStore, baseDir?: string): void {
  const filePath = getMetricsPath(baseDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  store.updatedAt = new Date().toISOString();
  fs.writeFileSync(filePath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

interface RawCostState {
  type: 'cost-state';
  sessionId?: string;
  totalCostUSD?: number;
  totalAPIDuration?: number;
  totalLinesAdded?: number;
  totalLinesRemoved?: number;
  totalDuration?: number;
  modelUsage?: Record<
    string,
    {
      inputTokens?: number;
      outputTokens?: number;
      thinkingTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      costUSD?: number;
    }
  >;
}

interface RawUsageMsg {
  type?: string;
  sessionId?: string;
  timestamp?: string;
  uuid?: string;
  requestId?: string;
  message?: {
    id?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      output_tokens_details?: { thinking_tokens?: number };
    };
  };
}

export function parseTranscriptFile(filePath: string): SessionTranscriptSummary | null {
  if (!fs.existsSync(filePath)) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }

  const content = fs.readFileSync(filePath, 'utf8');
  if (!content.trim()) return null;

  const fallbackSessionId = path.basename(filePath, '.jsonl');
  let sessionId = fallbackSessionId;
  let startedAt = '';
  let endedAt = '';
  let latestCostState: RawCostState | null = null;
  const msgMap = new Map<string, { model: string; usage: NonNullable<RawUsageMsg['message']>['usage'] }>();

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let obj: RawCostState & RawUsageMsg;
    try {
      obj = JSON.parse(line) as RawCostState & RawUsageMsg;
    } catch {
      continue;
    }

    if (obj.sessionId) sessionId = obj.sessionId;
    if (obj.timestamp) {
      if (!startedAt || obj.timestamp < startedAt) startedAt = obj.timestamp;
      if (!endedAt || obj.timestamp > endedAt) endedAt = obj.timestamp;
    }

    if (obj.type === 'cost-state') {
      latestCostState = obj;
    } else if (obj.message?.usage) {
      const msgKey = obj.message.id || obj.requestId || obj.uuid || '';
      if (msgKey) {
        msgMap.set(msgKey, {
          model: obj.message.model || 'claude',
          usage: obj.message.usage,
        });
      }
    }
  }

  const fallbackIso = new Date(stat.mtimeMs).toISOString();
  startedAt ||= fallbackIso;
  endedAt ||= fallbackIso;

  const models: Record<string, ModelMetricEntry> = {};
  const summary: SessionTranscriptSummary = {
    ...emptyBreakdown(),
    sessionId,
    transcriptPath: filePath,
    startedAt,
    endedAt,
    durationMs: Math.max(0, new Date(endedAt).getTime() - new Date(startedAt).getTime()),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    source: latestCostState ? 'cost-state' : 'messages',
    models,
  };

  if (latestCostState?.modelUsage) {
    for (const [model, mu] of Object.entries(latestCostState.modelUsage)) {
      const inputTokens = mu.inputTokens ?? 0;
      const outputTokens = mu.outputTokens ?? 0;
      const thinkingTokens = mu.thinkingTokens ?? 0;
      const cacheReadTokens = mu.cacheReadInputTokens ?? 0;
      const cacheWriteTokens = mu.cacheCreationInputTokens ?? 0;
      const costUSD = mu.costUSD ?? 0;
      const entry: ModelMetricEntry = {
        model,
        inputTokens,
        outputTokens,
        thinkingTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        costUSD,
        apiDurationMs: 0,
        linesAdded: 0,
        linesRemoved: 0,
      };
      models[model] = entry;
      addInto(summary, entry);
    }
    if (typeof latestCostState.totalCostUSD === 'number') {
      summary.costUSD = latestCostState.totalCostUSD;
    }
    summary.apiDurationMs = latestCostState.totalAPIDuration ?? 0;
    summary.linesAdded = latestCostState.totalLinesAdded ?? 0;
    summary.linesRemoved = latestCostState.totalLinesRemoved ?? 0;
    if (typeof latestCostState.totalDuration === 'number' && latestCostState.totalDuration > 0) {
      summary.durationMs = latestCostState.totalDuration;
    }
    return summary;
  }

  for (const { model, usage } of msgMap.values()) {
    if (!usage) continue;
    const inputTokens = usage.input_tokens ?? 0;
    const outputTokens = usage.output_tokens ?? 0;
    const thinkingTokens = usage.output_tokens_details?.thinking_tokens ?? 0;
    const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
    const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
    const costUSD = estimateMessageCostUSD(
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens
    );

    if (!models[model]) {
      models[model] = { model, ...emptyBreakdown() };
    }
    const delta: TokenBreakdown = {
      inputTokens,
      outputTokens,
      thinkingTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
      costUSD,
      apiDurationMs: 0,
      linesAdded: 0,
      linesRemoved: 0,
    };
    addInto(models[model], delta);
    addInto(summary, delta);
  }

  return summary;
}

function discoverWorkspaceTranscriptPaths(baseDir?: string, store?: PersistedMetricsStore): string[] {
  const paths = getWorkspacePaths(baseDir);
  const projectCwd = path.dirname(paths.workspaceRoot);
  const candidateCwds = new Set<string>([projectCwd, paths.workspaceRoot]);

  if (fs.existsSync(paths.configPath)) {
    try {
      const ws = initWorkspace(baseDir);
      for (const wt of ws.worktrees ?? []) {
        if (wt.worktreePath) candidateCwds.add(wt.worktreePath);
      }
    } catch {
      // ignore
    }
  }

  const found = new Set<string>();
  const claudeProjectsRoot = path.join(os.homedir(), '.claude', 'projects');

  for (const cwd of candidateCwds) {
    const dir = path.join(claudeProjectsRoot, encodeClaudeProjectDir(cwd));
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          found.add(path.join(dir, entry.name));
        }
      }
    } catch {
      // ignore
    }
  }

  const activeMeta = loadActiveSessionMeta(baseDir);
  if (activeMeta?.transcriptPath && fs.existsSync(activeMeta.transcriptPath)) {
    found.add(activeMeta.transcriptPath);
  }
  if (store) {
    for (const wm of Object.values(store.watermarks)) {
      if (wm.transcriptPath && fs.existsSync(wm.transcriptPath)) found.add(wm.transcriptPath);
    }
  }

  return [...found];
}

function parseCachedTranscript(
  filePath: string,
  store: PersistedMetricsStore
): { summary: SessionTranscriptSummary | null; cacheUpdated: boolean } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { summary: null, cacheUpdated: false };
  }

  const cached = store.transcriptCache[filePath];
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { summary: cached, cacheUpdated: false };
  }

  const parsed = parseTranscriptFile(filePath);
  if (parsed) {
    store.transcriptCache[filePath] = parsed;
    return { summary: parsed, cacheUpdated: true };
  }
  return { summary: null, cacheUpdated: false };
}

/**
 * Computes incremental token/cost delta for the active Claude session and attributes it
 * to active tasks (`working`/`reviewing`) and their matching plans (`in_progress`/`approved`).
 */
export function syncSessionMetrics(
  opts: {
    sessionId?: string;
    transcriptPath?: string;
    taskId?: string;
    planId?: string;
    baseDir?: string;
  } = {}
): void {
  const paths = getWorkspacePaths(opts.baseDir);
  if (!fs.existsSync(paths.workspaceRoot)) return;

  const activeMeta = loadActiveSessionMeta(opts.baseDir);
  const sessionId = opts.sessionId || activeMeta?.sessionId;
  let transcriptPath = opts.transcriptPath || activeMeta?.transcriptPath;

  if (!transcriptPath && sessionId) {
    const projectDir = path.join(
      os.homedir(),
      '.claude',
      'projects',
      encodeClaudeProjectDir(path.dirname(paths.workspaceRoot))
    );
    const candidate = path.join(projectDir, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) transcriptPath = candidate;
  }
  if (!sessionId || !transcriptPath || !fs.existsSync(transcriptPath)) return;

  const summary = parseTranscriptFile(transcriptPath);
  if (!summary) return;

  const store = loadMetricsStore(opts.baseDir);
  store.transcriptCache[transcriptPath] = summary;

  const prev = store.watermarks[sessionId];
  const delta: TokenBreakdown = {
    inputTokens: Math.max(0, summary.inputTokens - (prev?.inputTokens ?? 0)),
    outputTokens: Math.max(0, summary.outputTokens - (prev?.outputTokens ?? 0)),
    thinkingTokens: Math.max(0, summary.thinkingTokens - (prev?.thinkingTokens ?? 0)),
    cacheReadTokens: Math.max(0, summary.cacheReadTokens - (prev?.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, summary.cacheWriteTokens - (prev?.cacheWriteTokens ?? 0)),
    totalTokens: 0,
    costUSD: Math.max(0, summary.costUSD - (prev?.costUSD ?? 0)),
    apiDurationMs: Math.max(0, summary.apiDurationMs - (prev?.apiDurationMs ?? 0)),
    linesAdded: Math.max(0, summary.linesAdded - (prev?.linesAdded ?? 0)),
    linesRemoved: Math.max(0, summary.linesRemoved - (prev?.linesRemoved ?? 0)),
  };
  delta.totalTokens =
    delta.inputTokens + delta.outputTokens + delta.cacheReadTokens + delta.cacheWriteTokens;

  const now = new Date().toISOString();
  store.watermarks[sessionId] = {
    sessionId,
    transcriptPath,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    thinkingTokens: summary.thinkingTokens,
    cacheReadTokens: summary.cacheReadTokens,
    cacheWriteTokens: summary.cacheWriteTokens,
    costUSD: summary.costUSD,
    apiDurationMs: summary.apiDurationMs,
    linesAdded: summary.linesAdded,
    linesRemoved: summary.linesRemoved,
    updatedAt: now,
  };

  if (delta.totalTokens > 0 || delta.costUSD > 0) {
    const state = loadState(opts.baseDir);
    const plans = loadAllPlans(opts.baseDir);

    let targetTaskIds: string[] = [];
    if (opts.taskId) {
      targetTaskIds = [opts.taskId];
    } else {
      const activeTasks = state.tasks.filter(
        (t) => t.status === 'working' || t.status === 'reviewing'
      );
      if (activeTasks.length > 0) {
        targetTaskIds = activeTasks.map((t) => t.id);
      } else {
        const recentOpen = state.tasks.find((t) => t.status !== 'completed');
        if (recentOpen) targetTaskIds = [recentOpen.id];
      }
    }

    const share = targetTaskIds.length > 0 ? 1 / targetTaskIds.length : 0;
    for (const tid of targetTaskIds) {
      if (!store.taskTotals[tid]) {
        store.taskTotals[tid] = { ...emptyBreakdown(), sessions: [], updatedAt: now };
      }
      const bucket = store.taskTotals[tid];
      addInto(bucket, {
        inputTokens: Math.round(delta.inputTokens * share),
        outputTokens: Math.round(delta.outputTokens * share),
        thinkingTokens: Math.round(delta.thinkingTokens * share),
        cacheReadTokens: Math.round(delta.cacheReadTokens * share),
        cacheWriteTokens: Math.round(delta.cacheWriteTokens * share),
        costUSD: delta.costUSD * share,
        apiDurationMs: Math.round(delta.apiDurationMs * share),
        linesAdded: Math.round(delta.linesAdded * share),
        linesRemoved: Math.round(delta.linesRemoved * share),
      });
      if (!bucket.sessions.includes(sessionId)) bucket.sessions.push(sessionId);
      bucket.updatedAt = now;
    }

    let targetPlanIds: string[] = [];
    if (opts.planId) {
      targetPlanIds = [opts.planId];
    } else {
      const matched = plans
        .filter(
          (p) =>
            p.status === 'in_progress' ||
            p.status === 'approved' ||
            targetTaskIds.includes(p.id)
        )
        .map((p) => p.id);
      targetPlanIds = [...new Set(matched)];
    }

    const planShare = targetPlanIds.length > 0 ? 1 / targetPlanIds.length : 0;
    for (const pid of targetPlanIds) {
      if (!store.projectTotals[pid]) {
        store.projectTotals[pid] = { ...emptyBreakdown(), sessions: [], updatedAt: now };
      }
      const bucket = store.projectTotals[pid];
      addInto(bucket, {
        inputTokens: Math.round(delta.inputTokens * planShare),
        outputTokens: Math.round(delta.outputTokens * planShare),
        thinkingTokens: Math.round(delta.thinkingTokens * planShare),
        cacheReadTokens: Math.round(delta.cacheReadTokens * planShare),
        cacheWriteTokens: Math.round(delta.cacheWriteTokens * planShare),
        costUSD: delta.costUSD * planShare,
        apiDurationMs: Math.round(delta.apiDurationMs * planShare),
        linesAdded: Math.round(delta.linesAdded * planShare),
        linesRemoved: Math.round(delta.linesRemoved * planShare),
      });
      if (!bucket.sessions.includes(sessionId)) bucket.sessions.push(sessionId);
      bucket.updatedAt = now;
    }
  }

  saveMetricsStore(store, opts.baseDir);
}

function overlapsWindow(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const s1 = new Date(aStart).getTime();
  const e1 = new Date(aEnd).getTime() + 60_000;
  const s2 = new Date(bStart).getTime();
  const e2 = new Date(bEnd).getTime() + 60_000;
  return s1 <= e2 && s2 <= e1;
}

function buildTaskEntity(
  task: DevflowTask,
  store: PersistedMetricsStore,
  sessions: SessionTranscriptSummary[]
): EntityMetricsEntry {
  const persisted = store.taskTotals[task.id];
  if (persisted && (persisted.totalTokens > 0 || persisted.costUSD > 0)) {
    return {
      ...persisted,
      id: task.id,
      title: task.title,
      kind: 'task',
      status: task.status,
      type: task.type,
      repos: task.repos.map((r) => r.fullRepo),
      sessions: persisted.sessions,
      updatedAt: task.updatedAt,
      source: 'tracked',
    };
  }

  // Fallback backfill from workspace sessions overlapping the task window
  const overlapping = sessions.filter((s) =>
    overlapsWindow(task.startedAt, task.updatedAt, s.startedAt, s.endedAt)
  );
  const entry: EntityMetricsEntry = {
    ...emptyBreakdown(),
    id: task.id,
    title: task.title,
    kind: 'task',
    status: task.status,
    type: task.type,
    repos: task.repos.map((r) => r.fullRepo),
    sessions: [],
    updatedAt: task.updatedAt,
    source: 'attributed',
  };
  for (const s of overlapping) {
    addInto(entry, s);
    entry.sessions.push(s.sessionId);
  }
  return entry;
}

function buildProjectEntity(
  plan: DevflowPlan,
  store: PersistedMetricsStore,
  tasksById: Map<string, EntityMetricsEntry>,
  sessions: SessionTranscriptSummary[]
): EntityMetricsEntry {
  const doneSubtasks = plan.subtasks.filter(
    (s) => s.status === 'merged' || s.status === 'completed'
  ).length;
  const persisted = store.projectTotals[plan.id];
  if (persisted && (persisted.totalTokens > 0 || persisted.costUSD > 0)) {
    return {
      ...persisted,
      id: plan.id,
      title: plan.title,
      kind: 'project',
      status: plan.status,
      doneSubtasks,
      totalSubtasks: plan.subtasks.length,
      repos: plan.affectedRepos,
      sessions: persisted.sessions,
      updatedAt: plan.updatedAt,
      source: 'tracked',
    };
  }

  const linkedTask = tasksById.get(plan.id);
  if (linkedTask && (linkedTask.totalTokens > 0 || linkedTask.costUSD > 0)) {
    return {
      ...linkedTask,
      id: plan.id,
      title: plan.title,
      kind: 'project',
      status: plan.status,
      doneSubtasks,
      totalSubtasks: plan.subtasks.length,
      repos: plan.affectedRepos,
      updatedAt: plan.updatedAt,
      source: 'attributed',
    };
  }

  const overlapping = sessions.filter((s) =>
    overlapsWindow(plan.createdAt, plan.updatedAt, s.startedAt, s.endedAt)
  );
  const entry: EntityMetricsEntry = {
    ...emptyBreakdown(),
    id: plan.id,
    title: plan.title,
    kind: 'project',
    status: plan.status,
    doneSubtasks,
    totalSubtasks: plan.subtasks.length,
    repos: plan.affectedRepos,
    sessions: [],
    updatedAt: plan.updatedAt,
    source: 'attributed',
  };
  for (const s of overlapping) {
    addInto(entry, s);
    entry.sessions.push(s.sessionId);
  }
  return entry;
}

export function collectWorkspaceMetrics(baseDir?: string): WorkspaceMetricsReport {
  const store = loadMetricsStore(baseDir);
  const transcriptPaths = discoverWorkspaceTranscriptPaths(baseDir, store);
  const sessions: SessionTranscriptSummary[] = [];
  let cacheDirty = false;

  for (const tp of transcriptPaths) {
    const { summary, cacheUpdated } = parseCachedTranscript(tp, store);
    if (cacheUpdated) cacheDirty = true;
    if (summary && (summary.totalTokens > 0 || summary.costUSD > 0)) {
      sessions.push(summary);
    }
  }
  sessions.sort((a, b) => b.endedAt.localeCompare(a.endedAt));

  if (cacheDirty) {
    const paths = getWorkspacePaths(baseDir);
    if (fs.existsSync(paths.workspaceRoot)) {
      try {
        saveMetricsStore(store, baseDir);
      } catch {
        // non-fatal
      }
    }
  }

  const modelMap = new Map<string, ModelMetricEntry>();
  const totals = emptyBreakdown();
  for (const s of sessions) {
    addInto(totals, s);
    for (const [model, mu] of Object.entries(s.models)) {
      if (!modelMap.has(model)) {
        modelMap.set(model, { model, ...emptyBreakdown() });
      }
      addInto(modelMap.get(model)!, mu);
    }
  }

  const state = loadState(baseDir);
  const plans = loadAllPlans(baseDir);

  const taskEntries = state.tasks.map((t) => buildTaskEntity(t, store, sessions));
  const tasksById = new Map(taskEntries.map((t) => [t.id, t]));
  const projectEntries = plans.map((p) => buildProjectEntity(p, store, tasksById, sessions));

  const projectsDone = projectEntries.filter((p) => p.status === 'completed').length;
  const projectsCostUSD = projectEntries.reduce((acc, p) => acc + p.costUSD, 0);
  const projectsTokens = projectEntries.reduce((acc, p) => acc + p.totalTokens, 0);
  const tasksDone = taskEntries.filter((t) => t.status === 'completed').length;
  const tasksCostUSD = taskEntries.reduce((acc, t) => acc + t.costUSD, 0);
  const tasksTokens = taskEntries.reduce((acc, t) => acc + t.totalTokens, 0);

  const totalInputBase = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
  const cacheHitRate = totalInputBase > 0 ? totals.cacheReadTokens / totalInputBase : 0;

  return {
    updatedAt: new Date().toISOString(),
    totals: {
      ...totals,
      sessionCount: sessions.length,
      projectCount: projectEntries.length,
      projectsDone,
      projectsCostUSD,
      projectsTokens,
      taskCount: taskEntries.length,
      tasksDone,
      tasksCostUSD,
      tasksTokens,
      cacheHitRate,
    },
    projects: projectEntries.sort((a, b) => b.costUSD - a.costUSD || b.updatedAt.localeCompare(a.updatedAt)),
    tasks: taskEntries.sort((a, b) => b.costUSD - a.costUSD || b.updatedAt.localeCompare(a.updatedAt)),
    models: [...modelMap.values()].sort((a, b) => b.costUSD - a.costUSD),
    sessions,
  };
}

function readStdinSafe(): string {
  try {
    if (process.stdin.isTTY) return '';
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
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
            'metrics.ts summary [--dir ./devflow]',
            'metrics.ts sync [--session <id>] [--transcript <path>] [--task <id>] [--plan <id>] [--dir ./devflow]',
            'metrics.ts hook-sync   (reads Claude Code hook JSON from stdin)',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'hook-sync') {
    const raw = readStdinSafe();
    if (raw.trim()) {
      try {
        const hook = JSON.parse(raw) as {
          session_id?: string;
          transcript_path?: string;
          cwd?: string;
        };
        if (hook.session_id) {
          recordSessionMeta(
            {
              sessionId: hook.session_id,
              transcriptPath: hook.transcript_path,
              cwd: hook.cwd,
            },
            dirOverride
          );
          syncSessionMetrics({
            sessionId: hook.session_id,
            transcriptPath: hook.transcript_path,
            baseDir: dirOverride,
          });
        }
      } catch {
        // non-fatal for hooks
      }
    }
    return;
  }

  if (command === 'sync') {
    syncSessionMetrics({
      sessionId: typeof args.session === 'string' ? args.session : undefined,
      transcriptPath: typeof args.transcript === 'string' ? args.transcript : undefined,
      taskId: typeof args.task === 'string' ? args.task : undefined,
      planId: typeof args.plan === 'string' ? args.plan : undefined,
      baseDir: dirOverride,
    });
    console.log(JSON.stringify({ status: 'synced' }));
    return;
  }

  if (command === 'summary') {
    console.log(JSON.stringify(collectWorkspaceMetrics(dirOverride), null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
