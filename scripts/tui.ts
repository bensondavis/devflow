import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './gh.ts';
import {
  discoverIntegrations,
  discoverIntegrationsAsync,
  type IntegrationsReport,
} from './integrations.ts';
import {
  collectWorkspaceMetrics,
  loadActiveSessionMeta,
  type EntityMetricsEntry,
  type WorkspaceMetricsReport,
} from './metrics.ts';
import { approvePlanById, getPlansDir, loadAllPlans, type DevflowPlan } from './plans.ts';
import { getStatePath, loadState, saveState, type DevflowState, type DevflowTask, type TaskStatus } from './state.ts';
import { getWorkspacePaths, initWorkspace, type WorkspaceConfig } from './workspace.ts';

type ViewMode = 'projects' | 'metrics' | 'workspace' | 'integrations';
type SelectableItem =
  | { kind: 'project'; plan: DevflowPlan }
  | { kind: 'task'; task: DevflowTask };

const BACK_TO_CLAUDE_EXIT_CODE = 42;
const VIEW_ORDER: ViewMode[] = ['projects', 'metrics', 'workspace', 'integrations'];

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  altScreenOn: '\x1b[?1049h',
  altScreenOff: '\x1b[?1049l',
  syncStart: '\x1b[?2026h',
  syncEnd: '\x1b[?2026l',
  home: '\x1b[H',
  clearLine: '\x1b[K',
  clearBelow: '\x1b[J',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  // TrueColor palette matching reference TUI aesthetic
  coral: '\x1b[38;2;234;123;84m',
  cyan: '\x1b[38;2;103;213;232m',
  teal: '\x1b[38;2;20;184;166m',
  barEmpty: '\x1b[38;2;64;82;112m',
  green: '\x1b[38;2;74;222;128m',
  blue: '\x1b[38;2;96;165;250m',
  pink: '\x1b[38;2;244;114;182m',
  amber: '\x1b[38;2;251;191;36m',
  white: '\x1b[38;2;243;244;246m',
  muted: '\x1b[38;2;115;123;140m',
  rule: '\x1b[38;2;68;114;196m',
  pillBg: '\x1b[48;2;36;43;56m',
};

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

function visibleLen(str: string): number {
  return stripAnsi(str).length;
}

function truncate(str: string, width: number): string {
  if (width <= 1) return str.slice(0, Math.max(0, width));
  return str.length > width ? `${str.slice(0, width - 1)}…` : str;
}

function padRightVisible(str: string, width: number): string {
  const len = visibleLen(str);
  return len >= width ? str : `${str}${' '.repeat(width - len)}`;
}

function alignLeftRight(left: string, right: string, totalWidth: number): string {
  const rLen = visibleLen(right);
  const lLen = visibleLen(left);
  const gap = Math.max(2, totalWidth - lLen - rLen);
  return `${left}${' '.repeat(gap)}${right}`;
}

function formatTokens(n: number): string {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatCost(usd: number): string {
  if (!usd || usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '0s';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function timeAgo(iso?: string): string {
  if (!iso) return 'just now';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 10) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function renderProgressBar(done: number, total: number, width = 12): string {
  if (total <= 0) {
    return `${ANSI.barEmpty}${'░'.repeat(width)}${ANSI.reset}`;
  }
  const ratio = Math.max(0, Math.min(1, done / total));
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  return (
    `${ANSI.teal}${'█'.repeat(filled)}${ANSI.reset}` +
    `${ANSI.barEmpty}${'░'.repeat(empty)}${ANSI.reset}`
  );
}

function renderMetricBar(value: number, maxValue: number, width = 14): string {
  if (maxValue <= 0 || value <= 0) {
    return `${ANSI.barEmpty}${'░'.repeat(width)}${ANSI.reset}`;
  }
  const filled = Math.max(1, Math.min(width, Math.round((value / maxValue) * width)));
  const empty = Math.max(0, width - filled);
  return (
    `${ANSI.teal}${'█'.repeat(filled)}${ANSI.reset}` +
    `${ANSI.barEmpty}${'░'.repeat(empty)}${ANSI.reset}`
  );
}

function readPluginVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.11.1';
  } catch {
    return '0.11.1';
  }
}

interface TuiState {
  view: ViewMode;
  selectedIdx: number;
  scrollOffset: number;
  expandedIds: Set<string>;
  flashMessage: string;
}

interface DataCache {
  version: string;
  workspace: WorkspaceConfig;
  state: DevflowState;
  plans: DevflowPlan[];
  integrations: IntegrationsReport;
  metrics: WorkspaceMetricsReport;
  fingerprint: string;
  lastTimestampTick: number;
}

function normalizeViewArg(raw?: string): ViewMode {
  if (!raw) return 'projects';
  const v = raw.toLowerCase();
  if (v === 'metrics' || v === 'cost' || v === 'tokens') return 'metrics';
  if (v === 'workspace' || v === 'repos' || v === 'worktrees') return 'workspace';
  if (v === 'integrations' || v === 'mcps' || v === 'plugins') return 'integrations';
  return 'projects';
}

function statMtime(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function computeDiskFingerprint(baseDir?: string): string {
  const paths = getWorkspacePaths(baseDir);
  const statePath = getStatePath(baseDir);
  const plansDir = getPlansDir(baseDir);
  const metricsPath = path.join(paths.workspaceRoot, 'metrics.json');
  let plansSig = String(statMtime(plansDir));
  if (fs.existsSync(plansDir)) {
    try {
      const files = fs.readdirSync(plansDir).filter((f) => f.endsWith('.json')).sort();
      plansSig += ':' + files.map((f) => `${f}@${statMtime(path.join(plansDir, f))}`).join(',');
    } catch {
      // ignore
    }
  }
  return `${statMtime(paths.configPath)}|${statMtime(statePath)}|${statMtime(metricsPath)}|${plansSig}`;
}

function readWorkspaceFast(baseDir?: string): WorkspaceConfig {
  const paths = getWorkspacePaths(baseDir);
  if (fs.existsSync(paths.configPath)) {
    try {
      return JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as WorkspaceConfig;
    } catch {
      // fall through
    }
  }
  return initWorkspace(baseDir);
}

function deriveEffectiveProjects(plans: DevflowPlan[], tasks: DevflowTask[], workspace: WorkspaceConfig): DevflowPlan[] {
  if (plans.length > 0) return plans;
  // Synthesize project entries from worktrees/tasks if no formal plans exist yet
  const synthetic: DevflowPlan[] = [];
  const seen = new Set<string>();
  for (const t of tasks) {
    seen.add(t.id);
    const total = Math.max(1, t.repos.length);
    const doneCount =
      t.status === 'completed'
        ? total
        : t.repos.filter((r) => r.prState === 'MERGED').length;
    synthetic.push({
      id: t.id,
      title: t.title,
      sourceStory: t.statusDetail,
      status:
        t.status === 'completed'
          ? 'completed'
          : t.status === 'idle'
            ? 'draft'
            : 'in_progress',
      prStrategy: t.repos.length > 1 ? 'independent' : 'single',
      affectedRepos: t.repos.map((r) => r.fullRepo),
      mcpContextUsed: [],
      createdAt: t.startedAt,
      updatedAt: t.updatedAt,
      subtasks: Array.from({ length: total }, (_, idx) => ({
        id: `ST-${idx + 1}`,
        title: t.repos[idx]?.fullRepo ?? t.title,
        description: t.statusDetail,
        repo: t.repos[idx]?.fullRepo ?? '',
        dependsOn: [],
        prNumber: t.repos[idx]?.prNumber,
        prUrl: t.repos[idx]?.prUrl,
        verificationSteps: [],
        status: idx < doneCount ? 'completed' : t.status === 'reviewing' ? 'pr_open' : 'working',
      })),
    });
  }
  for (const w of workspace.worktrees ?? []) {
    if (seen.has(w.taskSlug)) continue;
    synthetic.push({
      id: w.taskSlug,
      title: w.taskSlug,
      sourceStory: `${w.fullRepo} (${w.branch})`,
      status: 'in_progress',
      prStrategy: 'single',
      affectedRepos: [w.fullRepo],
      mcpContextUsed: [],
      createdAt: w.createdAt,
      updatedAt: w.createdAt,
      subtasks: [
        {
          id: 'ST-1',
          title: w.fullRepo,
          description: w.branch,
          repo: w.fullRepo,
          dependsOn: [],
          prNumber: w.prNumber,
          prUrl: w.prUrl,
          verificationSteps: [],
          status: w.prNumber ? 'pr_open' : 'working',
        },
      ],
    });
  }
  return synthetic;
}

interface BodyBuildResult {
  lines: string[];
  selectedStartLine: number;
  selectedEndLine: number;
  selectables: SelectableItem[];
}

function buildProjectsView(ui: TuiState, cache: DataCache, cols: number): BodyBuildResult {
  const lines: string[] = [];
  const selectables: SelectableItem[] = [];
  let selectedStartLine = 0;
  let selectedEndLine = 0;

  const metricByProject = new Map<string, EntityMetricsEntry>(
    cache.metrics.projects.map((p) => [p.id, p])
  );
  const metricByTask = new Map<string, EntityMetricsEntry>(
    cache.metrics.tasks.map((t) => [t.id, t])
  );

  const projects = deriveEffectiveProjects(cache.plans, cache.state.tasks, cache.workspace);
  const tasks = cache.state.tasks;

  const isReviewTask = (t: DevflowTask): boolean =>
    t.status === 'reviewing' ||
    (t.status !== 'completed' &&
      t.repos.some((r) => r.prNumber && r.prState !== 'MERGED' && r.prState !== 'CLOSED'));

  const inReviewTasks = tasks.filter(isReviewTask);
  const inProgressTasks = tasks.filter(
    (t) => t.status !== 'completed' && !isReviewTask(t)
  );
  const doneTasks = tasks.filter((t) => t.status === 'completed');

  // Flatten selectable items in exact visual render order
  const totalSelectable = projects.length + inProgressTasks.length + inReviewTasks.length + doneTasks.length;
  const clampedIdx = totalSelectable > 0 ? Math.max(0, Math.min(ui.selectedIdx, totalSelectable - 1)) : 0;
  ui.selectedIdx = clampedIdx;

  // 1. PROJECTS section
  lines.push(`${ANSI.coral}${ANSI.bold}PROJECTS (${projects.length})${ANSI.reset}`);
  lines.push('');

  if (projects.length === 0) {
    lines.push(`  ${ANSI.muted}No projects yet. Run /devflow:plan "<story>" or /devflow:work "<task>".${ANSI.reset}`);
    lines.push('');
  } else {
    for (const p of projects) {
      const idx = selectables.length;
      selectables.push({ kind: 'project', plan: p });
      const selected = idx === clampedIdx;
      const startLine = lines.length;
      const m = metricByProject.get(p.id);
      const costStr = m && m.costUSD > 0 ? `${formatCost(m.costUSD)} · ${formatTokens(m.totalTokens)}` : '';

      const done = p.subtasks.filter((s) => s.status === 'merged' || s.status === 'completed').length;
      const total = p.subtasks.length;
      const isDone = p.status === 'completed';
      const isPaused = p.status === 'draft';
      const isClosed = p.status === 'cancelled';

      const ptr = selected ? `${ANSI.coral}▸${ANSI.reset} ` : '  ';
      let icon = `${ANSI.blue}●${ANSI.reset}`;
      let nameColor = ANSI.white;
      let rightLabel = '';

      if (isDone) {
        icon = `${ANSI.green}✓${ANSI.reset}`;
        rightLabel = costStr
          ? `${ANSI.muted}${costStr}  ${ANSI.green}done${ANSI.reset}`
          : `${ANSI.green}done${ANSI.reset}`;
      } else if (isPaused) {
        icon = `${ANSI.muted}○${ANSI.reset}`;
        nameColor = ANSI.muted;
        rightLabel = costStr
          ? `${ANSI.muted}${costStr}  paused${ANSI.reset}`
          : `${ANSI.muted}paused${ANSI.reset}`;
      } else if (isClosed) {
        icon = `${ANSI.muted}✓${ANSI.reset}`;
        nameColor = ANSI.muted;
        rightLabel = `${ANSI.muted}closed${ANSI.reset}`;
      } else if (costStr) {
        rightLabel = `${ANSI.muted}${costStr}${ANSI.reset}`;
      }

      const maxNameW = Math.max(16, cols - 28);
      const leftMain = `${ptr}${icon} ${nameColor}${truncate(p.id || p.title, maxNameW)}${ANSI.reset}`;
      lines.push(alignLeftRight(leftMain, rightLabel, cols));

      if (!isPaused && !isClosed && total > 0) {
        lines.push(`    ${renderProgressBar(done, total, 12)}  ${ANSI.muted}${done}/${total}${ANSI.reset}`);
      }

      if (ui.expandedIds.has(p.id)) {
        if (p.title && p.title !== p.id) {
          lines.push(`    ${ANSI.muted}${truncate(p.title, cols - 6)}${ANSI.reset}`);
        }
        for (const st of p.subtasks) {
          const stIcon =
            st.status === 'merged' || st.status === 'completed'
              ? `${ANSI.green}✓${ANSI.reset}`
              : st.status === 'blocked'
                ? `${ANSI.pink}✕${ANSI.reset}`
                : `${ANSI.cyan}•${ANSI.reset}`;
          const prTag = st.prNumber ? ` ${ANSI.blue}#${st.prNumber}${ANSI.reset}` : '';
          lines.push(
            `    ${stIcon} ${ANSI.muted}${st.id}${ANSI.reset} ${truncate(st.title, Math.max(20, cols - 34))}${prTag}`
          );
        }
        if (m && (m.totalTokens > 0 || m.costUSD > 0)) {
          lines.push(
            `    ${ANSI.teal}Metrics:${ANSI.reset} ${ANSI.muted}${formatCost(m.costUSD)} · in ${formatTokens(m.inputTokens)} · out ${formatTokens(m.outputTokens)} · cache ${formatTokens(m.cacheReadTokens)}${ANSI.reset}`
          );
        }
      }
      lines.push('');

      if (selected) {
        selectedStartLine = startLine;
        selectedEndLine = lines.length - 1;
      }
    }
  }

  // 2. IN PROGRESS section
  const workingCount = tasks.filter((t) => t.status === 'working' || t.status === 'reviewing').length;
  const idleCount = tasks.filter((t) => t.status === 'idle').length;
  const deadOrAttnCount = tasks.filter((t) => t.status === 'error' || t.status === 'needs_input').length;

  lines.push(`${ANSI.cyan}${ANSI.bold}IN PROGRESS (${inProgressTasks.length})${ANSI.reset}`);
  lines.push('');
  lines.push(
    `  ${ANSI.cyan}${workingCount} working${ANSI.reset} ${ANSI.muted}·${ANSI.reset} ` +
      `${ANSI.muted}${idleCount} idle${ANSI.reset} ${ANSI.muted}·${ANSI.reset} ` +
      `${ANSI.pink}${deadOrAttnCount} attention${ANSI.reset}`
  );
  lines.push('');

  for (const t of inProgressTasks) {
    const idx = selectables.length;
    selectables.push({ kind: 'task', task: t });
    const selected = idx === clampedIdx;
    const startLine = lines.length;
    const m = metricByTask.get(t.id);
    const costTag = m && m.costUSD > 0 ? `${formatCost(m.costUSD)} · ` : '';

    const ptr = selected ? `${ANSI.coral}▸${ANSI.reset} ` : '  ';
    const agentTag = padRightVisible(`${ANSI.cyan}devflow:${t.type}${ANSI.reset}`, 18);
    const stateLabel =
      t.status === 'working'
        ? 'in-session'
        : t.status === 'needs_input'
          ? `${ANSI.amber}needs-input${ANSI.reset}`
          : t.status === 'error'
            ? `${ANSI.pink}error${ANSI.reset}`
            : 'idle';
    const right = `${ANSI.muted}${costTag}${stateLabel}${ANSI.reset}`;
    const titleW = Math.max(18, cols - 38);
    const left = `${ptr}${agentTag} ${ANSI.white}${truncate(t.title, titleW)}${ANSI.reset}`;
    lines.push(alignLeftRight(left, right, cols));

    if (ui.expandedIds.has(t.id)) {
      lines.push(`    ${ANSI.muted}${truncate(t.statusDetail, cols - 6)}${ANSI.reset}`);
      for (const r of t.repos) {
        const pr = r.prNumber ? ` PR #${r.prNumber}` : '';
        const ci = r.ciState ? ` CI:${r.ciState}` : '';
        lines.push(`    ${ANSI.blue}├─ ${r.fullRepo}${ANSI.reset}${ANSI.muted}${pr}${ci}${ANSI.reset}`);
      }
      if (m && (m.totalTokens > 0 || m.costUSD > 0)) {
        lines.push(
          `    ${ANSI.teal}Tokens:${ANSI.reset} ${ANSI.muted}${formatTokens(m.totalTokens)} (${formatCost(m.costUSD)})${ANSI.reset}`
        );
      }
    }

    if (selected) {
      selectedStartLine = startLine;
      selectedEndLine = lines.length - 1;
    }
  }
  if (inProgressTasks.length === 0) {
    lines.push(`  ${ANSI.muted}No active tasks in progress.${ANSI.reset}`);
  }
  lines.push('');

  // 3. IN REVIEW section
  lines.push(`${ANSI.cyan}${ANSI.bold}IN REVIEW (${inReviewTasks.length})${ANSI.reset}`);
  lines.push('');
  for (const t of inReviewTasks) {
    const idx = selectables.length;
    selectables.push({ kind: 'task', task: t });
    const selected = idx === clampedIdx;
    const startLine = lines.length;
    const m = metricByTask.get(t.id);
    const costTag = m && m.costUSD > 0 ? `${formatCost(m.costUSD)} · ` : '';

    const ptr = selected ? `${ANSI.coral}▸${ANSI.reset} ` : '  ';
    const repoTag = t.repos[0]?.fullRepo ? t.repos[0].fullRepo.split('/').pop() ?? t.type : `devflow:${t.type}`;
    const leftTag = padRightVisible(`${ANSI.cyan}${truncate(repoTag, 18)}${ANSI.reset}`, 18);
    const prNums = t.repos.filter((r) => r.prNumber).map((r) => `#${r.prNumber}`).join(',');
    const ci = t.repos.find((r) => r.ciState)?.ciState;
    const right = `${ANSI.muted}${costTag}${prNums ? `${prNums} ` : ''}${ci ? `CI:${ci}` : 'in-review'}${ANSI.reset}`;
    const left = `${ptr}${leftTag} ${ANSI.white}${truncate(t.title, Math.max(18, cols - 40))}${ANSI.reset}`;
    lines.push(alignLeftRight(left, right, cols));

    if (ui.expandedIds.has(t.id)) {
      lines.push(`    ${ANSI.muted}${truncate(t.statusDetail, cols - 6)}${ANSI.reset}`);
      for (const r of t.repos) {
        if (r.prUrl) lines.push(`    ${ANSI.blue}${r.prUrl}${ANSI.reset}`);
      }
    }

    if (selected) {
      selectedStartLine = startLine;
      selectedEndLine = lines.length - 1;
    }
  }
  if (inReviewTasks.length === 0) {
    lines.push(`  ${ANSI.muted}No PRs currently in review.${ANSI.reset}`);
  }

  // 4. DONE section (when completed tasks exist)
  if (doneTasks.length > 0) {
    lines.push('');
    lines.push(`${ANSI.green}${ANSI.bold}DONE (${doneTasks.length})${ANSI.reset}`);
    lines.push('');
    for (const t of doneTasks.slice(0, 8)) {
      const idx = selectables.length;
      selectables.push({ kind: 'task', task: t });
      const selected = idx === clampedIdx;
      const startLine = lines.length;
      const m = metricByTask.get(t.id);
      const metricStr =
        m && (m.totalTokens > 0 || m.costUSD > 0)
          ? `${formatTokens(m.totalTokens)} · ${formatCost(m.costUSD)}  `
          : '';
      const ptr = selected ? `${ANSI.coral}▸${ANSI.reset} ` : '  ';
      const left = `${ptr}${ANSI.green}✓${ANSI.reset} ${ANSI.muted}${truncate(t.title, Math.max(18, cols - 34))}${ANSI.reset}`;
      const right = `${ANSI.muted}${metricStr}${ANSI.green}done${ANSI.reset}`;
      lines.push(alignLeftRight(left, right, cols));

      if (selected) {
        selectedStartLine = startLine;
        selectedEndLine = lines.length - 1;
      }
    }
  }

  return { lines, selectedStartLine, selectedEndLine, selectables };
}

function buildMetricsView(ui: TuiState, cache: DataCache, cols: number): BodyBuildResult {
  const lines: string[] = [];
  const m = cache.metrics;
  const t = m.totals;

  lines.push(`${ANSI.coral}${ANSI.bold}METRICS OVERVIEW${ANSI.reset}`);
  lines.push('');
  lines.push(
    `  ${ANSI.white}${ANSI.bold}Total Spend:${ANSI.reset} ${ANSI.teal}${ANSI.bold}${formatCost(t.costUSD)}${ANSI.reset}   ` +
      `${ANSI.white}${ANSI.bold}Total Tokens:${ANSI.reset} ${ANSI.cyan}${formatTokens(t.totalTokens)}${ANSI.reset}   ` +
      `${ANSI.white}${ANSI.bold}Sessions:${ANSI.reset} ${ANSI.white}${t.sessionCount}${ANSI.reset}`
  );
  lines.push(
    `  ${ANSI.muted}Input:${ANSI.reset} ${formatTokens(t.inputTokens)}  ` +
      `${ANSI.muted}Output:${ANSI.reset} ${formatTokens(t.outputTokens)}  ` +
      `${ANSI.muted}Thinking:${ANSI.reset} ${formatTokens(t.thinkingTokens)}  ` +
      `${ANSI.muted}Cache Read:${ANSI.reset} ${formatTokens(t.cacheReadTokens)} (${Math.round(t.cacheHitRate * 100)}%)  ` +
      `${ANSI.muted}Cache Write:${ANSI.reset} ${formatTokens(t.cacheWriteTokens)}`
  );
  lines.push(
    `  ${ANSI.muted}Projects Done:${ANSI.reset} ${ANSI.green}${t.projectsDone}/${t.projectCount}${ANSI.reset} ${ANSI.muted}(${formatCost(t.projectsCostUSD)})${ANSI.reset}   ` +
      `${ANSI.muted}Tasks Done:${ANSI.reset} ${ANSI.green}${t.tasksDone}/${t.taskCount}${ANSI.reset} ${ANSI.muted}(${formatCost(t.tasksCostUSD)})${ANSI.reset}`
  );
  lines.push('');

  // Projects breakdown
  lines.push(`${ANSI.coral}${ANSI.bold}PROJECTS — TOKENS & COST (${m.projects.length})${ANSI.reset}`);
  lines.push('');
  if (m.projects.length === 0) {
    lines.push(`  ${ANSI.muted}No projects tracked yet.${ANSI.reset}`);
  } else {
    const maxProjCost = Math.max(0.0001, ...m.projects.map((p) => p.costUSD));
    for (const p of m.projects) {
      const icon =
        p.status === 'completed'
          ? `${ANSI.green}✓${ANSI.reset}`
          : p.status === 'draft'
            ? `${ANSI.muted}○${ANSI.reset}`
            : `${ANSI.blue}●${ANSI.reset}`;
      const sub = p.totalSubtasks ? `${p.doneSubtasks ?? 0}/${p.totalSubtasks}` : p.status;
      const left = `  ${icon} ${ANSI.white}${truncate(p.id || p.title, Math.max(16, cols - 50))}${ANSI.reset} ${ANSI.muted}(${sub})${ANSI.reset}`;
      const right =
        `${renderMetricBar(p.costUSD, maxProjCost, 12)}  ` +
        `${ANSI.cyan}${formatTokens(p.totalTokens).padStart(6)}${ANSI.reset}  ` +
        `${ANSI.teal}${ANSI.bold}${formatCost(p.costUSD).padStart(7)}${ANSI.reset}`;
      lines.push(alignLeftRight(left, right, cols));
    }
  }
  lines.push('');

  // Tasks breakdown
  lines.push(`${ANSI.cyan}${ANSI.bold}TASKS — TOKENS & COST (${m.tasks.length})${ANSI.reset}`);
  lines.push('');
  if (m.tasks.length === 0) {
    lines.push(`  ${ANSI.muted}No tasks tracked yet.${ANSI.reset}`);
  } else {
    const maxTaskCost = Math.max(0.0001, ...m.tasks.map((x) => x.costUSD));
    for (const task of m.tasks.slice(0, 12)) {
      const statusBadge =
        task.status === 'completed'
          ? `${ANSI.green}done${ANSI.reset}`
          : task.status === 'working' || task.status === 'reviewing'
            ? `${ANSI.cyan}${task.status}${ANSI.reset}`
            : `${ANSI.muted}${task.status}${ANSI.reset}`;
      const left =
        `  ${padRightVisible(`${ANSI.cyan}devflow:${task.type || 'work'}${ANSI.reset}`, 15)} ` +
        `${ANSI.white}${truncate(task.title, Math.max(16, cols - 56))}${ANSI.reset} ` +
        `${statusBadge}`;
      const right =
        `${renderMetricBar(task.costUSD, maxTaskCost, 10)}  ` +
        `${ANSI.cyan}${formatTokens(task.totalTokens).padStart(6)}${ANSI.reset}  ` +
        `${ANSI.teal}${ANSI.bold}${formatCost(task.costUSD).padStart(7)}${ANSI.reset}`;
      lines.push(alignLeftRight(left, right, cols));
    }
  }
  lines.push('');

  // Models breakdown
  if (m.models.length > 0) {
    lines.push(`${ANSI.cyan}${ANSI.bold}BY MODEL (${m.models.length})${ANSI.reset}`);
    lines.push('');
    for (const mod of m.models) {
      const left = `  ${ANSI.white}${truncate(mod.model, 28)}${ANSI.reset} ${ANSI.muted}(in ${formatTokens(mod.inputTokens)} · out ${formatTokens(mod.outputTokens)} · cache ${formatTokens(mod.cacheReadTokens)})${ANSI.reset}`;
      const right = `${ANSI.teal}${ANSI.bold}${formatCost(mod.costUSD)}${ANSI.reset}`;
      lines.push(alignLeftRight(left, right, cols));
    }
    lines.push('');
  }

  // Recent sessions
  if (m.sessions.length > 0) {
    lines.push(`${ANSI.cyan}${ANSI.bold}RECENT CLAUDE SESSIONS (${m.sessions.length})${ANSI.reset}`);
    lines.push('');
    for (const s of m.sessions.slice(0, 6)) {
      const shortId = s.sessionId.slice(0, 8);
      const diffStats =
        s.linesAdded || s.linesRemoved
          ? ` ${ANSI.green}+${s.linesAdded}${ANSI.reset}${ANSI.muted}/${ANSI.pink}-${s.linesRemoved}${ANSI.reset}`
          : '';
      const left = `  ${ANSI.muted}${shortId}${ANSI.reset}  ${ANSI.white}${timeAgo(s.endedAt)}${ANSI.reset} ${ANSI.muted}(${formatDuration(s.durationMs)})${ANSI.reset}${diffStats}`;
      const right = `${ANSI.cyan}${formatTokens(s.totalTokens).padStart(6)}${ANSI.reset}  ${ANSI.teal}${formatCost(s.costUSD).padStart(7)}${ANSI.reset}`;
      lines.push(alignLeftRight(left, right, cols));
    }
  }

  const maxScroll = Math.max(0, lines.length - 1);
  ui.scrollOffset = Math.max(0, Math.min(ui.scrollOffset, maxScroll));
  return { lines, selectedStartLine: ui.scrollOffset, selectedEndLine: ui.scrollOffset, selectables: [] };
}

function buildWorkspaceView(cache: DataCache, cols: number): BodyBuildResult {
  const lines: string[] = [];
  const wtList = cache.workspace.worktrees ?? [];
  const repoList = cache.workspace.repos ?? [];

  lines.push(`${ANSI.coral}${ANSI.bold}ACTIVE WORKTREES (${wtList.length})${ANSI.reset}`);
  lines.push('');
  if (wtList.length === 0) {
    lines.push(`  ${ANSI.muted}No active worktrees in ./devflow/worktrees/.${ANSI.reset}`);
  } else {
    for (const w of wtList) {
      const pr = w.prNumber ? ` ${ANSI.blue}#${w.prNumber}${ANSI.reset}` : '';
      lines.push(
        `  ${ANSI.blue}●${ANSI.reset} ${ANSI.cyan}${w.taskSlug}${ANSI.reset}  ${ANSI.white}${w.fullRepo}${ANSI.reset}  ${ANSI.muted}${w.baseBranch} ← ${w.branch}${ANSI.reset}${pr}`
      );
      lines.push(`    ${ANSI.muted}${truncate(w.relativePath, cols - 6)}${ANSI.reset}`);
    }
  }
  lines.push('');
  lines.push(`${ANSI.cyan}${ANSI.bold}READ-ONLY BASE REPOS (${repoList.length})${ANSI.reset}`);
  lines.push('');
  if (repoList.length === 0) {
    lines.push(`  ${ANSI.muted}None cloned yet. Run /devflow:setup.${ANSI.reset}`);
  } else {
    for (const r of repoList) {
      lines.push(
        `  ${ANSI.green}✓${ANSI.reset} ${ANSI.white}${r.fullRepo}${ANSI.reset} ${ANSI.muted}[${r.defaultBranch}] ${r.primaryLanguage || ''} → ${truncate(r.relativePath, cols - 44)}${ANSI.reset}`
      );
    }
  }
  return { lines, selectedStartLine: 0, selectedEndLine: 0, selectables: [] };
}

function buildIntegrationsView(cache: DataCache): BodyBuildResult {
  const lines: string[] = [];
  const report = cache.integrations;
  lines.push(`${ANSI.coral}${ANSI.bold}COMPANION PLUGINS & MCPS${ANSI.reset}`);
  lines.push('');
  lines.push(
    `  ${ANSI.white}Superpowers:${ANSI.reset} ${
      report.superpowers.installed
        ? `${ANSI.green}installed${ANSI.reset} ${ANSI.muted}(brainstorming, writing-plans, systematic-debugging, TDD)${ANSI.reset}`
        : `${ANSI.amber}not detected${ANSI.reset} ${ANSI.muted}— ${report.superpowers.installHint}${ANSI.reset}`
    }`
  );
  lines.push('');
  lines.push(`${ANSI.cyan}${ANSI.bold}MCP SERVERS (${report.mcps.length})${ANSI.reset}`);
  lines.push('');
  if (report.mcps.length === 0) {
    lines.push(`  ${ANSI.muted}No MCP servers detected in ~/.claude.json or .mcp.json.${ANSI.reset}`);
  } else {
    for (const m of report.mcps) {
      lines.push(
        `  ${ANSI.blue}●${ANSI.reset} ${ANSI.cyan}${m.name}${ANSI.reset} ${ANSI.muted}[${m.category}] (${m.transport}) — ${m.scope}${ANSI.reset}`
      );
    }
  }
  return { lines, selectedStartLine: 0, selectedEndLine: 0, selectables: [] };
}

function buildHeaderLines(ui: TuiState, cache: DataCache, cols: number): string[] {
  const lines: string[] = [];
  const tabItem = (v: ViewMode, label: string): string =>
    ui.view === v
      ? `${ANSI.coral}${ANSI.bold}▸ ${label}${ANSI.reset}`
      : `${ANSI.muted}  ${label}${ANSI.reset}`;

  const leftTabs =
    `${tabItem('projects', 'Projects')}  ` +
    `${tabItem('metrics', 'Metrics')}  ` +
    `${tabItem('workspace', 'Workspace')}  ` +
    `${tabItem('integrations', 'MCPs')}`;
  const rightPill = `${ANSI.pillBg}${ANSI.white} [c] Claude Session ${ANSI.reset}`;
  lines.push(alignLeftRight(leftTabs, rightPill, cols));
  lines.push('');

  const effectiveRoot = cache.workspace.workspaceRoot || getWorkspacePaths().workspaceRoot;
  const projectName = path.basename(path.dirname(path.resolve(effectiveRoot))) || 'workspace';
  const orgStr =
    cache.workspace.orgs && cache.workspace.orgs.length > 0
      ? ` · org: ${cache.workspace.orgs.join(', ')}`
      : '';
  const brandPlain = truncate(`devflow v${cache.version} · ${projectName}${orgStr}`, Math.max(20, cols - 12));
  const brandTitle = `${ANSI.white}${ANSI.bold}${brandPlain}${ANSI.reset}`;
  const ruleW = Math.max(16, cols - 11);

  // Pixel mascot header block matching reference UI
  lines.push(`  ${ANSI.blue}▄██${ANSI.pink}▄${ANSI.blue}█▄${ANSI.reset}   ${brandTitle}`);
  lines.push(
    `${ANSI.pink}←${ANSI.reset} ${ANSI.blue}█${ANSI.reset}   ${ANSI.blue}█${ANSI.reset}   ${ANSI.rule}${'─'.repeat(ruleW)}${ANSI.reset}`
  );
  const logoBottom = `  ${ANSI.blue}▀████▀${ANSI.reset}`;
  const updatedLabel = `${ANSI.muted}${timeAgo(cache.metrics.updatedAt)}${ANSI.reset}`;
  lines.push(alignLeftRight(logoBottom, updatedLabel, cols));
  lines.push('');

  // Compact Action Needed alerts when present
  const attentionPlans = cache.plans.filter((p) => p.status === 'draft');
  const attentionTasks = cache.state.tasks.filter(
    (t) => t.status === 'needs_input' || t.status === 'error'
  );
  if (attentionPlans.length > 0 || attentionTasks.length > 0) {
    lines.push(
      `${ANSI.amber}${ANSI.bold}▲ ACTION NEEDED (${attentionPlans.length + attentionTasks.length})${ANSI.reset}`
    );
    for (const p of attentionPlans.slice(0, 2)) {
      lines.push(
        `  ${ANSI.amber}• [PLAN] ${truncate(p.title, Math.max(18, cols - 40))}${ANSI.reset} ${ANSI.muted}(press 'p' to approve)${ANSI.reset}`
      );
    }
    for (const t of attentionTasks.slice(0, 2)) {
      lines.push(
        `  ${ANSI.amber}• ${truncate(t.title, 28)}${ANSI.reset} ${ANSI.muted}— ${truncate(t.needsInputReason || t.statusDetail, Math.max(16, cols - 44))} (press 'x' to ack)${ANSI.reset}`
      );
    }
    lines.push('');
  }

  return lines;
}

function renderFrame(ui: TuiState, cache: DataCache, once: boolean): { frame: string; selectables: SelectableItem[] } {
  const cols = Math.min(process.stdout.columns || 96, 120);
  const rows = process.stdout.rows || 34;

  const headerLines = buildHeaderLines(ui, cache, cols);
  let body: BodyBuildResult;
  if (ui.view === 'projects') body = buildProjectsView(ui, cache, cols);
  else if (ui.view === 'metrics') body = buildMetricsView(ui, cache, cols);
  else if (ui.view === 'workspace') body = buildWorkspaceView(cache, cols);
  else body = buildIntegrationsView(cache);

  const footerLines: string[] = [];
  if (ui.flashMessage) {
    footerLines.push(`${ANSI.green}${truncate(ui.flashMessage, cols - 2)}${ANSI.reset}`);
  }
  const hasPendingPlan = cache.plans.some((p) => p.status === 'draft');
  const hasAttnTask = cache.state.tasks.some((t) => t.status === 'needs_input' || t.status === 'error');
  const footerParts = [
    '[←/→ Tab] tabs',
    '[↑/↓] move',
    '[Enter] info',
    ...(hasPendingPlan ? ['[p] approve'] : []),
    ...(hasAttnTask ? ['[x] ack'] : []),
    '[c] Claude',
    '[q] quit',
  ];
  footerLines.push(
    `${ANSI.muted}${truncate(footerParts.join(' · '), cols)}${ANSI.reset}`
  );

  let visibleBody = body.lines;
  if (!once) {
    const maxBodyRows = Math.max(4, rows - headerLines.length - footerLines.length - 1);
    if (body.lines.length > maxBodyRows) {
      if (body.selectedStartLine < ui.scrollOffset) {
        ui.scrollOffset = body.selectedStartLine;
      } else if (body.selectedEndLine >= ui.scrollOffset + maxBodyRows) {
        ui.scrollOffset = body.selectedEndLine - maxBodyRows + 1;
      }
      const maxOffset = Math.max(0, body.lines.length - maxBodyRows);
      ui.scrollOffset = Math.max(0, Math.min(ui.scrollOffset, maxOffset));

      const slice = body.lines.slice(ui.scrollOffset, ui.scrollOffset + maxBodyRows);
      const scrollHint = `${ANSI.muted}  Lines ${ui.scrollOffset + 1}-${Math.min(body.lines.length, ui.scrollOffset + maxBodyRows)}/${body.lines.length} (↑/↓)${ANSI.reset}`;
      visibleBody = [...slice.slice(0, Math.max(1, maxBodyRows - 1)), scrollHint];
    } else {
      ui.scrollOffset = 0;
    }
  }

  const allLines = [...headerLines, ...visibleBody, ...footerLines];
  if (once) {
    return { frame: `${allLines.join('\n')}\n`, selectables: body.selectables };
  }

  const painted = allLines.map((line) => `${line}${ANSI.clearLine}`).join('\n');
  return {
    frame: `${ANSI.syncStart}${ANSI.home}${painted}\n${ANSI.clearBelow}${ANSI.syncEnd}`,
    selectables: body.selectables,
  };
}

function resolveResumeSessionId(cache: DataCache, baseDir?: string): string | undefined {
  const active = loadActiveSessionMeta(baseDir);
  if (active?.sessionId) return active.sessionId;
  return cache.metrics.sessions[0]?.sessionId;
}

function launchClaudeInSameTerminal(projectCwd: string, sessionId?: string): void {
  const args = sessionId ? ['--resume', sessionId] : ['--continue'];
  const res = spawnSync('claude', args, {
    cwd: projectCwd,
    stdio: 'inherit',
  });
  if (res.error) {
    process.stderr.write(`Unable to launch claude (${res.error.message}). Run: claude ${args.join(' ')}\n`);
  } else if (typeof res.status === 'number' && res.status !== 0 && sessionId) {
    // Fallback if session ID is no longer resumable
    spawnSync('claude', ['--continue'], { cwd: projectCwd, stdio: 'inherit' });
  }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const baseDir = typeof args.dir === 'string' ? args.dir : undefined;
  const once = Boolean(args.once) || !process.stdin.isTTY;
  const projectCwd = baseDir ? path.dirname(path.resolve(baseDir)) : process.cwd();

  const ui: TuiState = {
    view: normalizeViewArg(typeof args.view === 'string' ? args.view : undefined),
    selectedIdx: 0,
    scrollOffset: 0,
    expandedIds: new Set<string>(),
    flashMessage: '',
  };

  const initialWorkspace = initWorkspace(baseDir);
  const cache: DataCache = {
    version: readPluginVersion(),
    workspace: initialWorkspace,
    state: loadState(baseDir),
    plans: loadAllPlans(baseDir),
    integrations: discoverIntegrations(projectCwd, { includeCli: false }),
    metrics: collectWorkspaceMetrics(baseDir),
    fingerprint: computeDiskFingerprint(baseDir),
    lastTimestampTick: Date.now(),
  };

  let lastSelectables: SelectableItem[] = [];
  const renderNow = (): void => {
    const { frame, selectables } = renderFrame(ui, cache, once);
    lastSelectables = selectables;
    process.stdout.write(frame);
  };

  if (once) {
    renderNow();
    return;
  }

  const reloadDiskIfChanged = (force = false): boolean => {
    const nextFp = computeDiskFingerprint(baseDir);
    if (!force && nextFp === cache.fingerprint) return false;
    cache.workspace = readWorkspaceFast(baseDir);
    cache.state = loadState(baseDir);
    cache.plans = loadAllPlans(baseDir);
    cache.metrics = collectWorkspaceMetrics(baseDir);
    cache.fingerprint = nextFp;
    cache.lastTimestampTick = Date.now();
    return true;
  };

  let integrationsRefreshing = false;
  const refreshIntegrationsBg = (): void => {
    if (integrationsRefreshing) return;
    integrationsRefreshing = true;
    discoverIntegrationsAsync(projectCwd)
      .then((report) => {
        cache.integrations = report;
        if (ui.view === 'integrations') renderNow();
      })
      .catch(() => {})
      .finally(() => {
        integrationsRefreshing = false;
      });
  };

  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdout.write(`${ANSI.altScreenOn}${ANSI.hideCursor}`);

  const watchers: fs.FSWatcher[] = [];
  let debounceTimer: NodeJS.Timeout | null = null;
  let closed = false;

  const scheduleDiskReload = (): void => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!closed && reloadDiskIfChanged(false)) {
        renderNow();
      }
    }, 150);
  };

  const watchDir = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    try {
      watchers.push(
        fs.watch(dir, { persistent: false }, (_ev, filename) => {
          if (!filename || filename.endsWith('.json')) {
            scheduleDiskReload();
          }
        })
      );
    } catch {
      // interval fallback
    }
  };

  watchDir(initialWorkspace.workspaceRoot);
  watchDir(getPlansDir(baseDir));

  const timer = setInterval(() => {
    if (closed) return;
    const changed = reloadDiskIfChanged(false);
    const timeTickDue = Date.now() - cache.lastTimestampTick >= 10000;
    if (changed || timeTickDue) {
      cache.metrics = collectWorkspaceMetrics(baseDir);
      cache.lastTimestampTick = Date.now();
      renderNow();
    }
  }, 2000);

  const onResize = (): void => {
    if (!closed) renderNow();
  };
  process.stdout.on('resize', onResize);

  const restoreTerminal = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    if (debounceTimer) clearTimeout(debounceTimer);
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    process.stdout.off('resize', onResize);
    process.stdout.write(`${ANSI.showCursor}${ANSI.altScreenOff}`);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  };

  const exitClean = (): void => {
    restoreTerminal();
    process.exit(0);
  };

  const backToClaudeSession = (): void => {
    const sessionId = resolveResumeSessionId(cache, baseDir);
    restoreTerminal();

    const handoffFile = process.env.DEVFLOW_HANDOFF_FILE;
    if (process.env.DEVFLOW_WRAPPER === '1' && handoffFile) {
      try {
        fs.writeFileSync(
          handoffFile,
          JSON.stringify({ action: 'claude', sessionId, cwd: projectCwd }),
          'utf8'
        );
      } catch {
        // fall through
      }
      process.exit(BACK_TO_CLAUDE_EXIT_CODE);
    }

    launchClaudeInSameTerminal(projectCwd, sessionId);
    process.exit(0);
  };

  process.on('SIGINT', exitClean);
  process.on('SIGTERM', exitClean);

  const switchView = (next: ViewMode): void => {
    ui.view = next;
    ui.selectedIdx = 0;
    ui.scrollOffset = 0;
    if (next === 'integrations') refreshIntegrationsBg();
    if (next === 'metrics') cache.metrics = collectWorkspaceMetrics(baseDir);
  };

  process.stdin.on('keypress', (_str: string, key: readline.Key) => {
    if (!key) return;
    ui.flashMessage = '';

    if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
      exitClean();
      return;
    }

    if (key.name === 'c' || key.name === 'b') {
      backToClaudeSession();
      return;
    }

    if (key.name === '1') switchView('projects');
    else if (key.name === '2' || key.name === 'm') switchView('metrics');
    else if (key.name === '3') switchView('workspace');
    else if (key.name === '4') switchView('integrations');
    else if (key.name === 'tab' || key.name === 'right' || key.name === 'l') {
      const idx = VIEW_ORDER.indexOf(ui.view);
      switchView(VIEW_ORDER[(idx + 1) % VIEW_ORDER.length]);
    } else if (key.name === 'left' || key.name === 'h') {
      const idx = VIEW_ORDER.indexOf(ui.view);
      switchView(VIEW_ORDER[(idx - 1 + VIEW_ORDER.length) % VIEW_ORDER.length]);
    } else if (key.name === 'up' || key.name === 'k') {
      if (ui.view === 'projects') {
        ui.selectedIdx = Math.max(0, ui.selectedIdx - 1);
      } else {
        ui.scrollOffset = Math.max(0, ui.scrollOffset - 1);
      }
    } else if (key.name === 'down' || key.name === 'j') {
      if (ui.view === 'projects') {
        const count = lastSelectables.length;
        ui.selectedIdx = count > 0 ? Math.min(count - 1, ui.selectedIdx + 1) : 0;
      } else {
        ui.scrollOffset += 1;
      }
    } else if (key.name === 'pageup') {
      if (ui.view === 'projects') ui.selectedIdx = Math.max(0, ui.selectedIdx - 5);
      else ui.scrollOffset = Math.max(0, ui.scrollOffset - 8);
    } else if (key.name === 'pagedown') {
      if (ui.view === 'projects') {
        const count = lastSelectables.length;
        ui.selectedIdx = count > 0 ? Math.min(count - 1, ui.selectedIdx + 5) : 0;
      } else {
        ui.scrollOffset += 8;
      }
    } else if (key.name === 'r') {
      reloadDiskIfChanged(true);
      cache.metrics = collectWorkspaceMetrics(baseDir);
      refreshIntegrationsBg();
      ui.flashMessage = 'Refreshed projects, tasks, and metrics.';
    } else if (key.name === 'return') {
      const sel = lastSelectables[ui.selectedIdx];
      if (sel) {
        const id = sel.kind === 'project' ? sel.plan.id : sel.task.id;
        if (ui.expandedIds.has(id)) ui.expandedIds.delete(id);
        else ui.expandedIds.add(id);
      }
    } else if (key.name === 'p') {
      const sel = lastSelectables[ui.selectedIdx];
      const target =
        sel?.kind === 'project' && sel.plan.status === 'draft'
          ? sel.plan
          : cache.plans.find((p) => p.status === 'draft');
      if (target && target.status === 'draft') {
        approvePlanById(target.id, baseDir);
        reloadDiskIfChanged(true);
        ui.flashMessage = `Approved plan "${target.id}"!`;
      }
    } else if (key.name === 'x') {
      const sel = lastSelectables[ui.selectedIdx];
      const target =
        sel?.kind === 'task' && (sel.task.status === 'needs_input' || sel.task.status === 'error')
          ? sel.task
          : cache.state.tasks.find((t) => t.status === 'needs_input' || t.status === 'error');
      if (target) {
        target.status = 'idle' as TaskStatus;
        delete target.needsInputReason;
        target.statusDetail = 'Acknowledged from TUI';
        target.updatedAt = new Date().toISOString();
        saveState(cache.state, baseDir);
        cache.fingerprint = computeDiskFingerprint(baseDir);
        ui.flashMessage = `Acknowledged "${target.id}" (marked idle).`;
      }
    }

    renderNow();
  });

  renderNow();
  refreshIntegrationsBg();
}

main();
