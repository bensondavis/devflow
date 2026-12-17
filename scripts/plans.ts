import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './gh.ts';
import { upsertTask } from './state.ts';
import { getWorkspacePaths } from './workspace.ts';

export type PlanStatus = 'draft' | 'approved' | 'in_progress' | 'completed' | 'cancelled';
export type SubtaskStatus =
  | 'pending'
  | 'working'
  | 'pr_open'
  | 'merged'
  | 'completed'
  | 'blocked'
  | 'needs_input';

export interface PlanSubtask {
  id: string;
  title: string;
  description: string;
  repo: string;
  dependsOn: string[];
  baseBranch?: string;
  branch?: string;
  worktreePath?: string;
  prNumber?: number;
  prUrl?: string;
  verificationSteps: string[];
  status: SubtaskStatus;
}

export interface DevflowPlan {
  id: string;
  title: string;
  sourceStory: string;
  status: PlanStatus;
  prStrategy: 'single' | 'stacked' | 'independent';
  affectedRepos: string[];
  mcpContextUsed: string[];
  createdAt: string;
  approvedAt?: string;
  updatedAt: string;
  subtasks: PlanSubtask[];
}

export function getPlansDir(baseDir?: string): string {
  return getWorkspacePaths(baseDir).plansDir;
}

function slugify(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function loadAllPlans(baseDir?: string): DevflowPlan[] {
  const dir = getPlansDir(baseDir);
  if (!fs.existsSync(dir)) return [];
  const plans: DevflowPlan[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      plans.push(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as DevflowPlan);
    } catch {
      // ignore malformed
    }
  }
  return plans.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function loadPlan(id: string, baseDir?: string): DevflowPlan | null {
  const filePath = path.join(getPlansDir(baseDir), `${slugify(id)}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as DevflowPlan;
}

function renderPlanMarkdown(plan: DevflowPlan): string {
  const lines: string[] = [
    `# Plan: ${plan.title}`,
    '',
    `- **ID**: \`${plan.id}\``,
    `- **Status**: \`${plan.status}\``,
    `- **PR Strategy**: \`${plan.prStrategy}\``,
    `- **Affected Repos**: ${plan.affectedRepos.map((r) => `\`${r}\``).join(', ') || 'TBD'}`,
    ...(plan.mcpContextUsed.length > 0
      ? [`- **MCP Context Used**: ${plan.mcpContextUsed.join(', ')}`]
      : []),
    '',
    '## Source Story',
    plan.sourceStory,
    '',
    '## Internal Subtasks',
    '',
  ];

  for (const st of plan.subtasks) {
    lines.push(`### ${st.id}: ${st.title} (\`${st.status}\`)`);
    lines.push(`- **Repo**: \`${st.repo}\``);
    if (st.dependsOn.length > 0) lines.push(`- **Depends On**: ${st.dependsOn.join(', ')}`);
    if (st.baseBranch) lines.push(`- **Stack Base Branch**: \`${st.baseBranch}\``);
    if (st.branch) lines.push(`- **Branch**: \`${st.branch}\``);
    if (st.prUrl) lines.push(`- **PR**: [#${st.prNumber}](${st.prUrl})`);
    lines.push(`- **Details**: ${st.description}`);
    if (st.verificationSteps.length > 0) {
      lines.push(`- **Verification**: ${st.verificationSteps.join('; ')}`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export function savePlan(plan: DevflowPlan, baseDir?: string): { jsonPath: string; mdPath: string } {
  const dir = getPlansDir(baseDir);
  fs.mkdirSync(dir, { recursive: true });
  plan.updatedAt = new Date().toISOString();
  const jsonPath = path.join(dir, `${plan.id}.json`);
  const mdPath = path.join(dir, `${plan.id}.md`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdPath, renderPlanMarkdown(plan), 'utf8');
  return { jsonPath, mdPath };
}

export function approvePlanById(id: string, baseDir?: string): DevflowPlan {
  const plan = loadPlan(id, baseDir);
  if (!plan) throw new Error(`Plan "${id}" not found`);
  plan.status = 'approved';
  plan.approvedAt = new Date().toISOString();
  savePlan(plan, baseDir);

  upsertTask(
    {
      id: plan.id,
      title: plan.title,
      type: 'work',
      status: 'working',
      statusDetail: `Plan approved (${plan.subtasks.length} subtasks ready)`,
      needsInputReason: null,
      event: {
        level: 'success',
        message: `Plan "${plan.id}" approved — ready to execute ${plan.subtasks.length} subtask(s)`,
      },
    },
    baseDir
  );

  return plan;
}

function getNextRunnableSubtasks(plan: DevflowPlan): PlanSubtask[] {
  const completedIds = new Set(
    plan.subtasks
      .filter((s) => s.status === 'merged' || s.status === 'completed' || s.status === 'pr_open')
      .map((s) => s.id)
  );
  // For stacked PRs, a child subtask can start once its parent subtask has a branch / PR open (or merged)
  return plan.subtasks.filter((st) => {
    if (st.status !== 'pending') return false;
    return st.dependsOn.every((depId) => completedIds.has(depId));
  });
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
            'plans.ts create --file <plan-draft.json> [--dir ./devflow]',
            'plans.ts list [--dir ./devflow]',
            'plans.ts show --id <plan-id> [--dir ./devflow]',
            'plans.ts approve --id <plan-id> [--dir ./devflow]',
            'plans.ts next --id <plan-id> [--dir ./devflow]',
            'plans.ts update-subtask --id <plan-id> --subtask <ST-1> [--status pending|working|pr_open|merged|completed|blocked] [--branch name] [--base-branch name] [--worktree path] [--pr 12] [--pr-url url]',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  const verbose = Boolean(args.verbose);
  const summarizePlan = (p: DevflowPlan): Record<string, unknown> => ({
    id: p.id,
    title: p.title,
    status: p.status,
    prStrategy: p.prStrategy,
    affectedRepos: p.affectedRepos,
    doneSubtasks: p.subtasks.filter((s) => s.status === 'merged' || s.status === 'completed').length,
    totalSubtasks: p.subtasks.length,
    updatedAt: p.updatedAt,
  });

  if (command === 'list') {
    const all = loadAllPlans(dirOverride);
    console.log(
      verbose
        ? JSON.stringify({ plansDir: getPlansDir(dirOverride), plans: all }, null, 2)
        : JSON.stringify({ plansDir: getPlansDir(dirOverride), count: all.length, plans: all.map(summarizePlan) })
    );
    return;
  }

  if (command === 'create') {
    const file = String(args.file || '').trim();
    if (!file) throw new Error('--file <plan-draft.json> is required');
    const draft = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DevflowPlan>;

    const id = slugify(draft.id || draft.title || `plan-${Date.now()}`);
    const now = new Date().toISOString();
    const subtasks: PlanSubtask[] = (draft.subtasks ?? []).map((st, idx) => ({
      id: st.id || `ST-${idx + 1}`,
      title: st.title || `Subtask ${idx + 1}`,
      description: st.description || '',
      repo: st.repo || (draft.affectedRepos?.[0] ?? ''),
      dependsOn: st.dependsOn ?? [],
      baseBranch: st.baseBranch,
      branch: st.branch,
      worktreePath: st.worktreePath,
      prNumber: st.prNumber,
      prUrl: st.prUrl,
      verificationSteps: st.verificationSteps ?? [],
      status: st.status ?? 'pending',
    }));

    const plan: DevflowPlan = {
      id,
      title: draft.title || id,
      sourceStory: draft.sourceStory || '',
      status: 'draft',
      prStrategy: draft.prStrategy ?? (subtasks.length > 1 ? 'stacked' : 'single'),
      affectedRepos:
        draft.affectedRepos ??
        [...new Set(subtasks.map((s) => s.repo).filter(Boolean))],
      mcpContextUsed: draft.mcpContextUsed ?? [],
      createdAt: now,
      updatedAt: now,
      subtasks,
    };

    const paths = savePlan(plan, dirOverride);

    upsertTask(
      {
        id: plan.id,
        title: plan.title,
        type: 'work',
        status: 'needs_input',
        statusDetail: `Plan draft ready (${plan.subtasks.length} subtasks, ${plan.prStrategy} PRs)`,
        needsInputReason: `Awaiting your approval for plan "${plan.id}" (${plan.subtasks.length} subtasks) before creating worktrees and implementing.`,
        event: {
          level: 'warn',
          message: `Created plan "${plan.id}" with ${plan.subtasks.length} subtasks — waiting for approval`,
        },
      },
      dirOverride
    );

    console.log(verbose ? JSON.stringify({ status: 'created', ...paths, plan }, null, 2) : JSON.stringify({ status: 'created', ...paths, plan: summarizePlan(plan) }));
    return;
  }

  if (command === 'show') {
    const id = String(args.id || args._ || '').trim();
    const plan = loadPlan(id, dirOverride);
    if (!plan) throw new Error(`Plan "${id}" not found`);
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  if (command === 'approve') {
    const id = String(args.id || args._ || '').trim();
    if (!id) throw new Error('--id is required');
    const plan = approvePlanById(id, dirOverride);
    console.log(verbose ? JSON.stringify({ status: 'approved', plan }, null, 2) : JSON.stringify({ status: 'approved', plan: summarizePlan(plan) }));
    return;
  }

  if (command === 'next') {
    const id = String(args.id || args._ || '').trim();
    const plan = loadPlan(id, dirOverride);
    if (!plan) throw new Error(`Plan "${id}" not found`);
    if (plan.status === 'draft') {
      console.log(JSON.stringify({ ready: false, reason: 'Plan is not approved yet', next: [] }, null, 2));
      return;
    }
    const next = getNextRunnableSubtasks(plan);
    console.log(JSON.stringify({ ready: next.length > 0, planStatus: plan.status, next }, null, 2));
    return;
  }

  if (command === 'update-subtask') {
    const id = String(args.id || '').trim();
    const subtaskId = String(args.subtask || '').trim();
    if (!id || !subtaskId) throw new Error('--id and --subtask are required');

    const plan = loadPlan(id, dirOverride);
    if (!plan) throw new Error(`Plan "${id}" not found`);
    const st = plan.subtasks.find((s) => s.id.toLowerCase() === subtaskId.toLowerCase());
    if (!st) throw new Error(`Subtask "${subtaskId}" not found in plan "${id}"`);

    if (typeof args.status === 'string') st.status = args.status as SubtaskStatus;
    if (typeof args.branch === 'string') st.branch = args.branch;
    if (typeof args['base-branch'] === 'string') st.baseBranch = args['base-branch'];
    if (typeof args.worktree === 'string') st.worktreePath = args.worktree;
    if (typeof args.pr === 'string') st.prNumber = Number(args.pr);
    if (typeof args['pr-url'] === 'string') st.prUrl = args['pr-url'];

    const allDone = plan.subtasks.every((s) => s.status === 'merged' || s.status === 'completed');
    if (allDone) plan.status = 'completed';
    else if (plan.status === 'approved') plan.status = 'in_progress';

    savePlan(plan, dirOverride);
    console.log(JSON.stringify({ status: 'updated', planStatus: plan.status, subtask: st }, null, 2));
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
