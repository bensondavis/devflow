import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileBgJobs, type BgJobEntry } from './bg.ts';
import { parseArgs } from './gh.ts';
import { discoverIntegrations } from './integrations.ts';
import { loadAllPlans, type DevflowPlan } from './plans.ts';
import { loadState, type DevflowTask } from './state.ts';
import { getWorkspacePaths, type WorkspaceConfig } from './workspace.ts';

interface UiPidInfo {
  pid: number;
  port: number;
  url: string;
  startedAt: string;
}

interface HookInput {
  prompt?: string;
  cwd?: string;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readUiStatus(workspaceRoot: string): { running: boolean; url?: string; pid?: number } {
  const pidPath = path.join(workspaceRoot, 'ui.pid.json');
  if (!fs.existsSync(pidPath)) return { running: false };
  try {
    const info = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as UiPidInfo;
    if (info.pid && isProcessAlive(info.pid)) {
      return { running: true, url: info.url, pid: info.pid };
    }
  } catch {
    // stale pid file
  }
  return { running: false };
}

function countMemoryRules(memoryDir: string): { reposTracked: number; totalRules: number } {
  let reposTracked = 0;
  let totalRules = 0;
  if (!fs.existsSync(memoryDir)) return { reposTracked, totalRules };
  try {
    for (const ownerDir of fs.readdirSync(memoryDir, { withFileTypes: true })) {
      if (!ownerDir.isDirectory()) continue;
      const ownerPath = path.join(memoryDir, ownerDir.name);
      for (const file of fs.readdirSync(ownerPath)) {
        if (!file.endsWith('.json')) continue;
        reposTracked += 1;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(ownerPath, file), 'utf8')) as {
            rules?: unknown[];
          };
          totalRules += parsed.rules?.length ?? 0;
        } catch {
          // ignore malformed file
        }
      }
    }
  } catch {
    // ignore read errors
  }
  return { reposTracked, totalRules };
}

function timeAgo(iso?: string): string {
  if (!iso) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function loadWorkspaceIfInitialized(baseDir?: string): WorkspaceConfig | null {
  const paths = getWorkspacePaths(baseDir);
  if (!fs.existsSync(paths.configPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as WorkspaceConfig;
  } catch {
    return null;
  }
}

export function collectStatusData(cwd = process.cwd(), dirOverride?: string): Record<string, unknown> {
  const effectiveDir = dirOverride ? path.resolve(dirOverride) : path.join(cwd, 'devflow');
  const workspace = loadWorkspaceIfInitialized(effectiveDir);
  const integrations = discoverIntegrations(cwd, { includeCli: false });

  if (!workspace) {
    return {
      initialized: false,
      workspaceRoot: effectiveDir,
      integrations: {
        superpowersInstalled: integrations.superpowers.installed,
        mcpCount: integrations.mcps.length,
        mcps: integrations.mcps.map((m) => m.name),
      },
    };
  }

  const state = loadState(effectiveDir);
  const plans = loadAllPlans(effectiveDir);
  const ui = readUiStatus(workspace.workspaceRoot);
  const bg = reconcileBgJobs(effectiveDir);
  const memory = countMemoryRules(workspace.memoryDir);

  const tasks = state.tasks;
  const counts = {
    needsInput:
      tasks.filter((t) => t.status === 'needs_input' || t.status === 'error').length +
      plans.filter((p) => p.status === 'draft').length,
    working: tasks.filter((t) => t.status === 'working' || t.status === 'reviewing').length,
    idle: tasks.filter((t) => t.status === 'idle').length,
    completed: tasks.filter((t) => t.status === 'completed').length,
    plans: plans.length,
    repos: workspace.repos.length,
    worktrees: workspace.worktrees.length,
    memoryRules: memory.totalRules,
  };

  return {
    initialized: true,
    workspaceRoot: workspace.workspaceRoot,
    counts,
    tasks,
    plans,
    repos: workspace.repos.map((r) => ({
      fullRepo: r.fullRepo,
      defaultBranch: r.defaultBranch,
      primaryLanguage: r.primaryLanguage,
      relativePath: r.relativePath,
      lastSyncedAt: r.lastSyncedAt,
    })),
    worktrees: workspace.worktrees.map((w) => ({
      taskSlug: w.taskSlug,
      fullRepo: w.fullRepo,
      baseBranch: w.baseBranch,
      branch: w.branch,
      prNumber: w.prNumber ?? null,
      prUrl: w.prUrl ?? null,
      relativePath: w.relativePath,
      existsOnDisk: fs.existsSync(w.worktreePath),
    })),
    memory,
    ui,
    bgJobs: bg,
    integrations: {
      superpowersInstalled: integrations.superpowers.installed,
      mcpCount: integrations.mcps.length,
      mcps: integrations.mcps.map((m) => `${m.name} (${m.category})`),
    },
  };
}

export function renderStatusText(cwd = process.cwd(), dirOverride?: string): string {
  const data = collectStatusData(cwd, dirOverride) as {
    initialized: boolean;
    workspaceRoot: string;
    counts?: {
      needsInput: number;
      working: number;
      idle: number;
      completed: number;
      plans: number;
      repos: number;
      worktrees: number;
      memoryRules: number;
    };
    tasks?: DevflowTask[];
    plans?: DevflowPlan[];
    repos?: Array<{ fullRepo: string; defaultBranch: string; primaryLanguage: string; relativePath: string }>;
    worktrees?: Array<{
      taskSlug: string;
      fullRepo: string;
      baseBranch: string;
      branch: string;
      prNumber: number | null;
      prUrl: string | null;
      relativePath: string;
      existsOnDisk: boolean;
    }>;
    ui?: { running: boolean; url?: string; pid?: number };
    bgJobs?: { autoResume: boolean; running: BgJobEntry[]; interrupted: BgJobEntry[] };
    integrations: { superpowersInstalled: boolean; mcpCount: number; mcps: string[] };
  };

  const lines: string[] = [];

  if (!data.initialized) {
    lines.push('DEVFLOW STATUS — Not initialized in this directory');
    lines.push(`Expected workspace: ${data.workspaceRoot}`);
    lines.push(
      `Superpowers: ${data.integrations.superpowersInstalled ? 'installed' : 'not detected'} | MCPs: ${data.integrations.mcpCount}`
    );
    lines.push('Run /devflow:setup to initialize ./devflow/ and clone your repositories.');
    return lines.join('\n');
  }

  const c = data.counts!;
  const tasks = data.tasks ?? [];
  const plans = data.plans ?? [];
  const repos = data.repos ?? [];
  const worktrees = data.worktrees ?? [];

  lines.push(`DEVFLOW STATUS  (${data.workspaceRoot})`);
  lines.push(
    `Needs Input: ${c.needsInput} | Working: ${c.working} | Idle: ${c.idle} | Done: ${c.completed} | Plans: ${c.plans} | Repos: ${c.repos} | Worktrees: ${c.worktrees} | Memory Rules: ${c.memoryRules}`
  );
  lines.push('─'.repeat(78));

  const attentionPlans = plans.filter((p) => p.status === 'draft');
  const attentionTasks = tasks.filter((t) => t.status === 'needs_input' || t.status === 'error');
  const interruptedBg = data.bgJobs?.interrupted ?? [];
  if (attentionPlans.length > 0 || attentionTasks.length > 0 || interruptedBg.length > 0) {
    lines.push(`ACTION NEEDED (${attentionPlans.length + attentionTasks.length + interruptedBg.length}):`);
    for (const j of interruptedBg) {
      lines.push(`  ! [INTERRUPTED BG] ${j.label} (${j.id}) — run /devflow:resume to restart or /devflow:resume dismiss`);
    }
    for (const p of attentionPlans) {
      lines.push(
        `  ! [PLAN APPROVAL] ${p.title} (${p.id}) — ${p.subtasks.length} subtask(s) awaiting approval (/devflow:plan approve ${p.id})`
      );
    }
    for (const t of attentionTasks) {
      lines.push(`  ! [${t.status.toUpperCase()}] ${t.title} (${t.id}) — ${t.needsInputReason || t.statusDetail}`);
    }
    lines.push('');
  }

  lines.push(`TASKS (${tasks.length}):`);
  if (tasks.length === 0) {
    lines.push('  (none) — run /devflow:plan, /devflow:work, /devflow:debug, or /devflow:review');
  } else {
    for (const t of tasks.slice(0, 12)) {
      lines.push(`  [${t.status.toUpperCase()}] ${t.title} (${t.id}, ${timeAgo(t.updatedAt)})`);
      lines.push(`    ${t.statusDetail}`);
      for (const r of t.repos) {
        const pr = r.prNumber ? ` PR #${r.prNumber}${r.prUrl ? ` (${r.prUrl})` : ''}` : '';
        const ci = r.ciState ? ` CI:${r.ciState}` : '';
        const rev = r.reviewDecision ? ` Review:${r.reviewDecision}` : '';
        const thr = typeof r.unresolvedThreads === 'number' ? ` Threads:${r.unresolvedThreads}` : '';
        lines.push(`    - ${r.fullRepo}${pr}${ci}${rev}${thr}`);
        for (const tri of r.ciTriage ?? []) {
          lines.push(`      CI Triage [${tri.checkName}] ${tri.classification} (${tri.actionTaken}): ${tri.summary}`);
        }
      }
    }
    if (tasks.length > 12) {
      lines.push(`  ... and ${tasks.length - 12} more task(s)`);
    }
  }

  if (plans.length > 0) {
    lines.push('');
    lines.push(`PLANS (${plans.length}):`);
    for (const p of plans.slice(0, 8)) {
      const done = p.subtasks.filter((s) => s.status === 'merged' || s.status === 'completed').length;
      lines.push(`  [${p.status.toUpperCase()}] ${p.title} (${p.id} · ${p.prStrategy} · ${done}/${p.subtasks.length} done)`);
    }
  }

  lines.push('');
  lines.push(`WORKTREES (${worktrees.length}):`);
  if (worktrees.length === 0) {
    lines.push('  (none)');
  } else {
    for (const w of worktrees) {
      const pr = w.prNumber ? ` PR #${w.prNumber}` : '';
      const missing = w.existsOnDisk ? '' : ' [missing on disk]';
      lines.push(`  - ${w.taskSlug}: ${w.fullRepo} (${w.baseBranch} <- ${w.branch})${pr}${missing}`);
    }
  }

  lines.push('');
  lines.push(`REPOS (${repos.length}, read-only):`);
  if (repos.length === 0) {
    lines.push('  (none) — run /devflow:add <repo-or-org-url>');
  } else {
    for (const r of repos) {
      lines.push(`  - ${r.fullRepo} [${r.defaultBranch}]${r.primaryLanguage ? ` (${r.primaryLanguage})` : ''}`);
    }
  }

  lines.push('─'.repeat(78));
  const uiLine = data.ui?.running
    ? `Web UI: ${data.ui.url} (pid ${data.ui.pid})`
    : 'Web UI: stopped (run /devflow:ui) | TUI: /devflow:tui';
  const spLine = `Superpowers: ${data.integrations.superpowersInstalled ? 'installed' : 'not detected'}`;
  const mcpLine =
    data.integrations.mcpCount > 0
      ? `MCPs (${data.integrations.mcpCount}): ${data.integrations.mcps.slice(0, 5).join(', ')}${data.integrations.mcpCount > 5 ? ', ...' : ''}`
      : 'MCPs: none';
  lines.push(uiLine);
  lines.push(`${spLine} | ${mcpLine}`);

  return lines.join('\n');
}

function handleUserPromptHook(): void {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) return;

  let payload: HookInput;
  try {
    payload = JSON.parse(raw) as HookInput;
  } catch {
    return;
  }

  const prompt = (payload.prompt ?? '').trim();
  const match = prompt.match(/^\/devflow:status(?:\s+(.*))?$/i);
  if (!match) return;

  const extraArgs = (match[1] ?? '').trim();
  const wantJson = /(?:^|\s)--json(?:\s|$)/.test(extraArgs);
  const cwd = payload.cwd ? path.resolve(payload.cwd) : process.cwd();

  const output = wantJson
    ? JSON.stringify(collectStatusData(cwd), null, 2)
    : renderStatusText(cwd);

  process.stdout.write(
    `${JSON.stringify({
      decision: 'block',
      reason: output,
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        suppressOriginalPrompt: true,
      },
    })}\n`
  );
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.hook) {
    handleUserPromptHook();
    return;
  }

  const cwd = typeof args.cwd === 'string' ? path.resolve(args.cwd) : process.cwd();
  const dirOverride = typeof args.dir === 'string' ? args.dir : undefined;

  if (args.json) {
    console.log(JSON.stringify(collectStatusData(cwd, dirOverride), null, 2));
  } else {
    console.log(renderStatusText(cwd, dirOverride));
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
