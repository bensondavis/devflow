import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from './gh.ts';
import {
  discoverIntegrations,
  discoverIntegrationsAsync,
  type IntegrationsReport,
} from './integrations.ts';
import { approvePlanById, getPlansDir, loadAllPlans, type DevflowPlan } from './plans.ts';
import { getStatePath, loadState, saveState, type DevflowState, type DevflowTask, type TaskStatus } from './state.ts';
import { getWorkspacePaths, initWorkspace, type WorkspaceConfig } from './workspace.ts';

type ViewMode = 'tasks' | 'plans' | 'workspace' | 'integrations';
type TaskFilter = 'all' | 'needs_input' | 'working' | 'idle' | 'completed';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  altScreenOn: '\x1b[?1049h',
  altScreenOff: '\x1b[?1049l',
  syncStart: '\x1b[?2026h',
  syncEnd: '\x1b[?2026l',
  home: '\x1b[H',
  clearLine: '\x1b[K',
  clearBelow: '\x1b[J',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

function colorStatus(status: string): string {
  switch (status) {
    case 'working':
    case 'in_progress':
      return `${ANSI.green}${ANSI.bold}[WORKING]${ANSI.reset}`;
    case 'reviewing':
    case 'pr_open':
      return `${ANSI.magenta}${ANSI.bold}[${status.toUpperCase()}]${ANSI.reset}`;
    case 'needs_input':
    case 'draft':
      return `${ANSI.yellow}${ANSI.bold}[NEEDS INPUT]${ANSI.reset}`;
    case 'error':
    case 'blocked':
      return `${ANSI.red}${ANSI.bold}[${status.toUpperCase()}]${ANSI.reset}`;
    case 'completed':
    case 'merged':
      return `${ANSI.cyan}[DONE]${ANSI.reset}`;
    default:
      return `${ANSI.gray}[${status.toUpperCase()}]${ANSI.reset}`;
  }
}

function truncate(str: string, width: number): string {
  if (width <= 3) return str.slice(0, Math.max(0, width));
  return str.length > width ? `${str.slice(0, width - 1)}…` : str;
}

function timeAgo(iso?: string): string {
  if (!iso) return '-';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function hr(width: number, ch = '─'): string {
  return `${ANSI.gray}${ch.repeat(Math.max(10, width))}${ANSI.reset}`;
}

interface TuiState {
  view: ViewMode;
  filter: TaskFilter;
  selectedIdx: number;
  scrollOffset: number;
  expandedIds: Set<string>;
  flashMessage: string;
}

interface DataCache {
  workspace: WorkspaceConfig;
  state: DevflowState;
  plans: DevflowPlan[];
  integrations: IntegrationsReport;
  fingerprint: string;
  lastTimestampTick: number;
}

function filterTasks(tasks: DevflowTask[], filter: TaskFilter): DevflowTask[] {
  if (filter === 'all') return tasks;
  if (filter === 'needs_input') return tasks.filter((t) => t.status === 'needs_input' || t.status === 'error');
  if (filter === 'working') return tasks.filter((t) => t.status === 'working' || t.status === 'reviewing');
  if (filter === 'idle') return tasks.filter((t) => t.status === 'idle');
  return tasks.filter((t) => t.status === 'completed');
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
  let plansSig = String(statMtime(plansDir));
  if (fs.existsSync(plansDir)) {
    try {
      const files = fs.readdirSync(plansDir).filter((f) => f.endsWith('.json')).sort();
      plansSig += ':' + files.map((f) => `${f}@${statMtime(path.join(plansDir, f))}`).join(',');
    } catch {
      // ignore
    }
  }
  return `${statMtime(paths.configPath)}|${statMtime(statePath)}|${plansSig}`;
}

function readWorkspaceFast(baseDir?: string): WorkspaceConfig {
  const paths = getWorkspacePaths(baseDir);
  if (fs.existsSync(paths.configPath)) {
    try {
      return JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as WorkspaceConfig;
    } catch {
      // fall through to initWorkspace
    }
  }
  return initWorkspace(baseDir);
}

interface BodyBuildResult {
  lines: string[];
  selectedStartLine: number;
  selectedEndLine: number;
  itemCount: number;
}

function buildBodyLines(ui: TuiState, cache: DataCache, cols: number): BodyBuildResult {
  const lines: string[] = [];
  let selectedStartLine = 0;
  let selectedEndLine = 0;
  let itemCount = 0;

  if (ui.view === 'tasks') {
    const filters: Array<[string, TaskFilter, string]> = [
      ['a', 'all', 'All'],
      ['n', 'needs_input', 'Needs Input'],
      ['w', 'working', 'Working'],
      ['i', 'idle', 'Idle'],
      ['c', 'completed', 'Done'],
    ];
    lines.push(
      `Filter: ` +
        filters
          .map(([k, f, lbl]) =>
            ui.filter === f
              ? `${ANSI.cyan}${ANSI.bold}[${k}:${lbl}]${ANSI.reset}`
              : `${ANSI.gray}[${k}:${lbl}]${ANSI.reset}`
          )
          .join(' ')
    );
    lines.push('');

    const visible = filterTasks(cache.state.tasks, ui.filter);
    itemCount = visible.length;
    if (visible.length === 0) {
      lines.push(
        `  ${ANSI.gray}No tasks matching filter "${ui.filter}". Run /devflow:plan, /devflow:work, /devflow:debug, or /devflow:review.${ANSI.reset}`
      );
    } else {
      const clampedIdx = Math.max(0, Math.min(ui.selectedIdx, visible.length - 1));
      ui.selectedIdx = clampedIdx;
      visible.forEach((t, idx) => {
        const startLine = lines.length;
        const selected = idx === clampedIdx;
        const pointer = selected ? `${ANSI.cyan}▶${ANSI.reset}` : ' ';
        const expanded = ui.expandedIds.has(t.id);
        lines.push(
          `${pointer} ${colorStatus(t.status)} ${ANSI.bold}${truncate(t.title, cols - 38)}${ANSI.reset} ${ANSI.gray}(${t.id}, ${timeAgo(t.updatedAt)})${ANSI.reset}`
        );
        lines.push(`    ${ANSI.dim}${truncate(t.statusDetail, cols - 6)}${ANSI.reset}`);
        if (t.needsInputReason) {
          lines.push(`    ${ANSI.yellow}↳ Input: ${truncate(t.needsInputReason, cols - 14)}${ANSI.reset}`);
        }
        for (const r of t.repos) {
          const prStr = r.prNumber ? ` PR #${r.prNumber}` : '';
          const ciStr = r.ciState ? ` CI:${r.ciState}` : '';
          const wtStr = r.worktreePath ? ` (${r.worktreePath})` : '';
          lines.push(
            `    ${ANSI.blue}├─ ${r.fullRepo}${ANSI.reset}${prStr}${ciStr}${ANSI.gray}${truncate(wtStr, Math.max(16, cols - 50))}${ANSI.reset}`
          );
          for (const tri of r.ciTriage ?? []) {
            lines.push(
              `    ${ANSI.yellow}│  CI Triage [${tri.checkName}] ${tri.classification} (${tri.actionTaken}): ${truncate(tri.summary, Math.max(20, cols - 48))}${ANSI.reset}`
            );
          }
        }
        if (expanded && t.events.length > 0) {
          lines.push(`    ${ANSI.gray}Recent Activity:${ANSI.reset}`);
          for (const ev of t.events.slice(-6).reverse()) {
            lines.push(`      ${ANSI.gray}${timeAgo(ev.ts).padStart(4)}${ANSI.reset} ${truncate(ev.message, cols - 14)}`);
          }
        }
        if (selected) {
          selectedStartLine = startLine;
          selectedEndLine = lines.length - 1;
        }
      });
    }
  } else if (ui.view === 'plans') {
    itemCount = cache.plans.length;
    if (cache.plans.length === 0) {
      lines.push(`  ${ANSI.gray}No plans yet. Run /devflow:plan "<story or new project>" in Claude Code.${ANSI.reset}`);
    } else {
      const clampedIdx = Math.max(0, Math.min(ui.selectedIdx, cache.plans.length - 1));
      ui.selectedIdx = clampedIdx;
      cache.plans.forEach((p, idx) => {
        const startLine = lines.length;
        const selected = idx === clampedIdx;
        const pointer = selected ? `${ANSI.cyan}▶${ANSI.reset}` : ' ';
        const done = p.subtasks.filter((s) => s.status === 'merged' || s.status === 'completed').length;
        lines.push(
          `${pointer} ${colorStatus(p.status)} ${ANSI.bold}${truncate(p.title, cols - 40)}${ANSI.reset} ${ANSI.gray}(${p.id} · ${p.prStrategy} · ${done}/${p.subtasks.length})${ANSI.reset}`
        );
        for (const st of p.subtasks) {
          const stack = st.baseBranch ? `${st.baseBranch} ← ${st.branch || 'pending'}` : st.branch || '';
          const pr = st.prNumber ? ` PR #${st.prNumber}` : '';
          lines.push(
            `    ${ANSI.cyan}${st.id}${ANSI.reset} ${colorStatus(st.status)} ${truncate(st.title, 40)} ${ANSI.gray}[${st.repo}] ${truncate(stack, 32)}${pr}${ANSI.reset}`
          );
        }
        if (selected) {
          selectedStartLine = startLine;
          selectedEndLine = lines.length - 1;
        }
      });
    }
  } else if (ui.view === 'workspace') {
    const wtList = cache.workspace.worktrees ?? [];
    const repoList = cache.workspace.repos ?? [];
    itemCount = wtList.length + repoList.length;
    lines.push(`${ANSI.bold}Active Worktrees (./devflow/worktrees/ — ALL edits happen here):${ANSI.reset}`);
    if (wtList.length === 0) {
      lines.push(`  ${ANSI.gray}None active.${ANSI.reset}`);
    } else {
      for (const w of wtList) {
        const pr = w.prNumber ? ` PR #${w.prNumber}` : '';
        lines.push(`  • ${ANSI.cyan}${w.taskSlug}${ANSI.reset}  ${ANSI.bold}${w.fullRepo}${ANSI.reset}  ${w.baseBranch} ← ${w.branch}${pr}`);
        lines.push(`    ${ANSI.gray}${truncate(w.relativePath, cols - 6)}${ANSI.reset}`);
      }
    }
    lines.push('');
    lines.push(`${ANSI.bold}Read-Only Base Clones (./devflow/repos/ — hook-protected):${ANSI.reset}`);
    if (repoList.length === 0) {
      lines.push(`  ${ANSI.gray}None cloned yet. Run /devflow:setup.${ANSI.reset}`);
    } else {
      for (const r of repoList) {
        lines.push(
          `  • ${ANSI.bold}${r.fullRepo}${ANSI.reset} ${ANSI.gray}[${r.defaultBranch}] ${r.primaryLanguage || ''} → ${truncate(r.relativePath, cols - 40)}${ANSI.reset}`
        );
      }
    }
  } else {
    const report = cache.integrations;
    itemCount = report.mcps.length;
    lines.push(
      `${ANSI.bold}Superpowers Plugin:${ANSI.reset} ${
        report.superpowers.installed
          ? `${ANSI.green}INSTALLED${ANSI.reset} (brainstorming, writing-plans, systematic-debugging, TDD)`
          : `${ANSI.yellow}NOT DETECTED${ANSI.reset} — install via: ${report.superpowers.installHint}`
      }`
    );
    lines.push('');
    lines.push(`${ANSI.bold}Configured MCP Servers (${report.mcps.length}):${ANSI.reset}`);
    if (report.mcps.length === 0) {
      lines.push(`  ${ANSI.gray}No MCP servers detected in ~/.claude.json or .mcp.json.${ANSI.reset}`);
    } else {
      for (const m of report.mcps) {
        lines.push(
          `  • ${ANSI.cyan}${m.name}${ANSI.reset} ${ANSI.gray}[${m.category}] (${m.transport}) — ${m.scope}${ANSI.reset}`
        );
      }
    }
  }

  return { lines, selectedStartLine, selectedEndLine, itemCount };
}

function renderFrame(ui: TuiState, cache: DataCache, once: boolean): string {
  const cols = Math.min(process.stdout.columns || 100, 140);
  const rows = process.stdout.rows || 32;
  const tasks = cache.state.tasks;
  const plans = cache.plans;
  const workspace = cache.workspace;

  const workingCount = tasks.filter((t) => t.status === 'working' || t.status === 'reviewing').length;
  const draftPlans = plans.filter((p) => p.status === 'draft').length;
  const inputCount = tasks.filter((t) => t.status === 'needs_input' || t.status === 'error').length + draftPlans;
  const idleCount = tasks.filter((t) => t.status === 'idle').length;
  const doneCount = tasks.filter((t) => t.status === 'completed').length;

  const headerLines: string[] = [];
  headerLines.push(
    `${ANSI.bold}${ANSI.cyan}◆ DEVFLOW TUI${ANSI.reset}  ${ANSI.gray}${truncate(workspace.workspaceRoot, cols - 20)}${ANSI.reset}`
  );
  headerLines.push(
    `  ${ANSI.yellow}${ANSI.bold}Needs Input: ${inputCount}${ANSI.reset}  ` +
      `${ANSI.green}${ANSI.bold}Working: ${workingCount}${ANSI.reset}  ` +
      `${ANSI.gray}Idle: ${idleCount}${ANSI.reset}  ` +
      `${ANSI.magenta}Plans: ${plans.length}${ANSI.reset}  ` +
      `${ANSI.cyan}Done: ${doneCount}${ANSI.reset}  ` +
      `${ANSI.dim}Repos: ${workspace.repos.length} | Worktrees: ${workspace.worktrees.length}${ANSI.reset}`
  );
  headerLines.push(hr(cols));

  const tab = (key: string, v: ViewMode, label: string): string =>
    ui.view === v
      ? `${ANSI.inverse}${ANSI.bold} [${key}] ${label} ${ANSI.reset}`
      : `${ANSI.gray} [${key}] ${label} ${ANSI.reset}`;

  headerLines.push(
    `${tab('1', 'tasks', 'Tasks & PRs')}  ${tab('2', 'plans', 'Plans & Stacks')}  ${tab('3', 'workspace', 'Repos & Worktrees')}  ${tab('4', 'integrations', 'Plugins & MCPs')}`
  );

  const attentionTasks = tasks.filter((t) => t.status === 'needs_input' || t.status === 'error');
  const attentionPlans = plans.filter((p) => p.status === 'draft');
  if (attentionTasks.length > 0 || attentionPlans.length > 0) {
    headerLines.push(hr(cols));
    headerLines.push(`${ANSI.yellow}${ANSI.bold}▲ ACTION NEEDED (${attentionTasks.length + attentionPlans.length})${ANSI.reset}`);
    for (const p of attentionPlans.slice(0, 2)) {
      headerLines.push(
        `  ${ANSI.yellow}• [PLAN] ${truncate(p.title, 40)} (${p.id})${ANSI.reset} — ${p.subtasks.length} subtasks awaiting approval (press 'p')`
      );
    }
    for (const t of attentionTasks.slice(0, 2)) {
      headerLines.push(
        `  ${ANSI.yellow}• ${truncate(t.title, 34)} (${t.id})${ANSI.reset} — ${truncate(t.needsInputReason || t.statusDetail, Math.max(20, cols - 48))}`
      );
    }
  }
  headerLines.push(hr(cols));

  const footerLines: string[] = [hr(cols)];
  if (ui.flashMessage) {
    footerLines.push(`${ANSI.green}${truncate(ui.flashMessage, cols - 2)}${ANSI.reset}`);
  }
  footerLines.push(
    `${ANSI.gray}${truncate('Keys: [1-4] tabs | [↑/↓ j/k] move | [Enter] logs | [a/n/w/i/c] filter | [p] approve | [x] ack | [r] refresh | [q] quit', cols)}${ANSI.reset}`
  );

  const body = buildBodyLines(ui, cache, cols);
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
      const scrollHint = `${ANSI.gray}  Lines ${ui.scrollOffset + 1}-${Math.min(body.lines.length, ui.scrollOffset + maxBodyRows)}/${body.lines.length} (↑/↓ or PgUp/PgDn)${ANSI.reset}`;
      visibleBody = [...slice.slice(0, Math.max(1, maxBodyRows - 1)), scrollHint];
    } else {
      ui.scrollOffset = 0;
    }
  }

  const allLines = [...headerLines, ...visibleBody, ...footerLines];

  if (once) {
    return `${allLines.join('\n')}\n`;
  }

  // Zero-flicker synchronized repaint using line-level clear + clear-below
  const painted = allLines.map((line) => `${line}${ANSI.clearLine}`).join('\n');
  return `${ANSI.syncStart}${ANSI.home}${painted}\n${ANSI.clearBelow}${ANSI.syncEnd}`;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const baseDir = typeof args.dir === 'string' ? args.dir : undefined;
  const once = Boolean(args.once) || !process.stdin.isTTY;
  const projectCwd = baseDir ? path.dirname(path.resolve(baseDir)) : process.cwd();

  const ui: TuiState = {
    view: (typeof args.view === 'string' ? args.view : 'tasks') as ViewMode,
    filter: (typeof args.filter === 'string' ? args.filter : 'all') as TaskFilter,
    selectedIdx: 0,
    scrollOffset: 0,
    expandedIds: new Set<string>(),
    flashMessage: '',
  };

  // Single fast initial load (zero blocking CLI subprocesses)
  const initialWorkspace = initWorkspace(baseDir);
  const cache: DataCache = {
    workspace: initialWorkspace,
    state: loadState(baseDir),
    plans: loadAllPlans(baseDir),
    integrations: discoverIntegrations(projectCwd, { includeCli: false }),
    fingerprint: computeDiskFingerprint(baseDir),
    lastTimestampTick: Date.now(),
  };

  const renderNow = (): void => {
    process.stdout.write(renderFrame(ui, cache, once));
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

  // Enter alternate screen buffer + raw mode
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
          if (!filename || filename === 'state.json' || filename === 'workspace.json' || filename.endsWith('.json')) {
            scheduleDiskReload();
          }
        })
      );
    } catch {
      // interval fallback covers platforms where fs.watch is unavailable
    }
  };

  watchDir(initialWorkspace.workspaceRoot);
  watchDir(getPlansDir(baseDir));

  // Lightweight mtime check every 2s (only redraws if files changed or 15s elapsed for relative times)
  const timer = setInterval(() => {
    if (closed) return;
    const changed = reloadDiskIfChanged(false);
    const timeTickDue = Date.now() - cache.lastTimestampTick >= 15000;
    if (changed || timeTickDue) {
      cache.lastTimestampTick = Date.now();
      renderNow();
    }
  }, 2000);

  const onResize = (): void => {
    if (!closed) renderNow();
  };
  process.stdout.on('resize', onResize);

  const cleanup = (): void => {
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
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  const currentItemCount = (): number => {
    if (ui.view === 'tasks') return filterTasks(cache.state.tasks, ui.filter).length;
    if (ui.view === 'plans') return cache.plans.length;
    if (ui.view === 'workspace') return (cache.workspace.worktrees?.length ?? 0) + (cache.workspace.repos?.length ?? 0);
    return cache.integrations.mcps.length;
  };

  process.stdin.on('keypress', (_str: string, key: readline.Key) => {
    if (!key) return;
    ui.flashMessage = '';

    if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
      cleanup();
      return;
    }

    const count = currentItemCount();

    if (key.name === '1') { ui.view = 'tasks'; ui.selectedIdx = 0; ui.scrollOffset = 0; }
    else if (key.name === '2') { ui.view = 'plans'; ui.selectedIdx = 0; ui.scrollOffset = 0; }
    else if (key.name === '3') { ui.view = 'workspace'; ui.selectedIdx = 0; ui.scrollOffset = 0; }
    else if (key.name === '4') { ui.view = 'integrations'; ui.selectedIdx = 0; ui.scrollOffset = 0; refreshIntegrationsBg(); }
    else if (key.name === 'up' || key.name === 'k') {
      ui.selectedIdx = Math.max(0, ui.selectedIdx - 1);
    } else if (key.name === 'down' || key.name === 'j') {
      ui.selectedIdx = count > 0 ? Math.min(count - 1, ui.selectedIdx + 1) : 0;
    } else if (key.name === 'pageup') {
      ui.selectedIdx = Math.max(0, ui.selectedIdx - 5);
    } else if (key.name === 'pagedown') {
      ui.selectedIdx = count > 0 ? Math.min(count - 1, ui.selectedIdx + 5) : 0;
    } else if (key.name === 'g' && !key.shift) {
      ui.selectedIdx = 0;
    } else if (key.name === 'g' && key.shift) {
      ui.selectedIdx = Math.max(0, count - 1);
    } else if (key.name === 'a') { ui.view = 'tasks'; ui.filter = 'all'; ui.selectedIdx = 0; ui.scrollOffset = 0; }
    else if (key.name === 'n') { ui.view = 'tasks'; ui.filter = 'needs_input'; ui.selectedIdx = 0; ui.scrollOffset = 0; }
    else if (key.name === 'w') { ui.view = 'tasks'; ui.filter = 'working'; ui.selectedIdx = 0; ui.scrollOffset = 0; }
    else if (key.name === 'i') { ui.view = 'tasks'; ui.filter = 'idle'; ui.selectedIdx = 0; ui.scrollOffset = 0; }
    else if (key.name === 'c') { ui.view = 'tasks'; ui.filter = 'completed'; ui.selectedIdx = 0; ui.scrollOffset = 0; }
    else if (key.name === 'r') {
      reloadDiskIfChanged(true);
      refreshIntegrationsBg();
      ui.flashMessage = 'Refreshed workspace, plans & MCPs.';
    } else if (key.name === 'return') {
      if (ui.view === 'tasks') {
        const visible = filterTasks(cache.state.tasks, ui.filter);
        const sel = visible[Math.min(ui.selectedIdx, visible.length - 1)];
        if (sel) {
          if (ui.expandedIds.has(sel.id)) ui.expandedIds.delete(sel.id);
          else ui.expandedIds.add(sel.id);
        }
      }
    } else if (key.name === 'p') {
      const target =
        ui.view === 'plans'
          ? cache.plans[Math.min(ui.selectedIdx, Math.max(0, cache.plans.length - 1))]
          : cache.plans.find((p) => p.status === 'draft');
      if (target && target.status === 'draft') {
        approvePlanById(target.id, baseDir);
        reloadDiskIfChanged(true);
        ui.flashMessage = `Approved plan "${target.id}"!`;
      }
    } else if (key.name === 'x') {
      const visible = filterTasks(cache.state.tasks, ui.filter);
      const sel = visible[Math.min(ui.selectedIdx, Math.max(0, visible.length - 1))];
      if (sel && (sel.status === 'needs_input' || sel.status === 'error')) {
        sel.status = 'idle' as TaskStatus;
        delete sel.needsInputReason;
        sel.statusDetail = 'Acknowledged from TUI';
        sel.updatedAt = new Date().toISOString();
        saveState(cache.state, baseDir);
        cache.fingerprint = computeDiskFingerprint(baseDir);
        ui.flashMessage = `Acknowledged "${sel.id}" (marked idle).`;
      }
    }

    // Instant in-memory redraw (<1ms)
    renderNow();
  });

  // Render immediately, then warm MCP CLI discovery asynchronously in background
  renderNow();
  refreshIntegrationsBg();
}

main();
