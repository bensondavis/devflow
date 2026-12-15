import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execGh, execGit, ghJson, parseArgs } from './gh.ts';
import { upsertTask } from './state.ts';
import {
  cloneOrSyncRepo,
  findWorkspaceRepo,
  getWorkspacePaths,
  initWorkspace,
  saveWorkspace,
  type WorkspaceConfig,
  type WorkspaceRepoEntry,
  type WorkspaceWorktreeEntry,
} from './workspace.ts';

interface GitWorktreeInfo {
  path: string;
  head: string;
  branch: string;
  isDirty: boolean;
  dirtyFiles: string[];
}

interface RepoPreflightStatus {
  fullRepo: string;
  baseRepoPath: string;
  defaultBranch: string;
  currentBranch: string;
  baseRepoClean: boolean;
  baseDirtyFiles: string[];
  activeWorktrees: GitWorktreeInfo[];
  hasOngoingActivity: boolean;
}

export interface RemovedWorktreeInfo {
  taskSlug: string;
  fullRepo: string;
  branch: string;
  worktreePath: string;
  branchDeleted: boolean;
  baseSynced: boolean;
}

function slugify(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

function parseRepoList(raw: string): string[] {
  return raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

function getDirtyFiles(repoPath: string): string[] {
  if (!fs.existsSync(repoPath)) return [];
  try {
    const out = execGit(['status', '--porcelain'], repoPath);
    return out ? out.split('\n').filter(Boolean) : [];
  } catch {
    return [];
  }
}

function listGitWorktrees(baseRepoPath: string): GitWorktreeInfo[] {
  const raw = execGit(['worktree', 'list', '--porcelain'], baseRepoPath);
  const blocks = raw.split(/\n\n+/).filter(Boolean);
  const results: GitWorktreeInfo[] = [];

  for (const block of blocks) {
    let wtPath = '';
    let head = '';
    let branch = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wtPath = line.slice(9).trim();
      else if (line.startsWith('HEAD ')) head = line.slice(5).trim();
      else if (line.startsWith('branch ')) branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    }
    if (!wtPath || path.resolve(wtPath) === path.resolve(baseRepoPath)) continue;
    const dirtyFiles = getDirtyFiles(wtPath);
    results.push({ path: wtPath, head, branch, isDirty: dirtyFiles.length > 0, dirtyFiles });
  }
  return results;
}

function inspectRepo(repo: WorkspaceRepoEntry): RepoPreflightStatus {
  const dirtyFiles = getDirtyFiles(repo.localPath);
  let currentBranch = repo.defaultBranch;
  try { currentBranch = execGit(['branch', '--show-current'], repo.localPath) || repo.defaultBranch; } catch {}
  const activeWorktrees = listGitWorktrees(repo.localPath);
  return {
    fullRepo: repo.fullRepo,
    baseRepoPath: repo.localPath,
    defaultBranch: repo.defaultBranch,
    currentBranch,
    baseRepoClean: dirtyFiles.length === 0,
    baseDirtyFiles: dirtyFiles,
    activeWorktrees,
    hasOngoingActivity: dirtyFiles.length > 0 || activeWorktrees.length > 0,
  };
}

function pullLatestDefaultBranch(repo: WorkspaceRepoEntry): {
  defaultBranch: string;
  pulledMethod: 'pull_ff_only' | 'fetch_refspec' | 'origin_ref_only';
  baseCommitSha: string;
} {
  const defaultBranch = repo.defaultBranch || 'main';
  execGit(['fetch', 'origin', '--prune'], repo.localPath);

  const dirtyFiles = getDirtyFiles(repo.localPath);
  const currentBranch = execGit(['branch', '--show-current'], repo.localPath);
  let pulledMethod: 'pull_ff_only' | 'fetch_refspec' | 'origin_ref_only';

  if (dirtyFiles.length === 0 && currentBranch === defaultBranch) {
    execGit(['pull', '--ff-only', 'origin', defaultBranch], repo.localPath);
    pulledMethod = 'pull_ff_only';
  } else if (dirtyFiles.length === 0) {
    try {
      execGit(['fetch', 'origin', `${defaultBranch}:${defaultBranch}`], repo.localPath);
      pulledMethod = 'fetch_refspec';
    } catch {
      pulledMethod = 'origin_ref_only';
    }
  } else {
    pulledMethod = 'origin_ref_only';
  }

  const baseCommitSha = execGit(['rev-parse', `origin/${defaultBranch}`], repo.localPath);
  return { defaultBranch, pulledMethod, baseCommitSha };
}

function refExists(repoPath: string, ref: string): boolean {
  try {
    execGit(['rev-parse', '--verify', ref], repoPath);
    return true;
  } catch {
    return false;
  }
}

function pickAvailableBranchName(baseRepoPath: string, desired: string): string {
  if (!refExists(baseRepoPath, `refs/heads/${desired}`)) return desired;
  for (let i = 2; i <= 50; i++) {
    const candidate = `${desired}-${i}`;
    if (!refExists(baseRepoPath, `refs/heads/${candidate}`)) return candidate;
  }
  return `${desired}-${Date.now()}`;
}

function createWorktreeForRepo(
  config: WorkspaceConfig,
  repo: WorkspaceRepoEntry,
  taskSlug: string,
  branchOverride?: string,
  baseBranchOverride?: string
): {
  status: 'created' | 'reused';
  pulledMethod: string;
  stackedOn?: string;
  entry: WorkspaceWorktreeEntry;
} {
  const worktreePath = path.join(config.worktreesDir, taskSlug, repo.owner, repo.name);
  const relativePath = path.relative(process.cwd(), worktreePath) || worktreePath;

  const existingWorktrees = listGitWorktrees(repo.localPath);
  const alreadyLinked = existingWorktrees.find((w) => path.resolve(w.path) === path.resolve(worktreePath));

  if (alreadyLinked && fs.existsSync(worktreePath)) {
    const existingEntry = config.worktrees.find(
      (w) => path.resolve(w.worktreePath) === path.resolve(worktreePath)
    );
    const entry: WorkspaceWorktreeEntry = existingEntry ?? {
      taskSlug,
      fullRepo: repo.fullRepo,
      branch: alreadyLinked.branch,
      baseBranch: baseBranchOverride || repo.defaultBranch,
      baseCommitSha: alreadyLinked.head,
      worktreePath,
      relativePath,
      createdAt: new Date().toISOString(),
    };
    if (!existingEntry) config.worktrees.push(entry);
    return { status: 'reused', pulledMethod: 'reused_existing', entry };
  }

  const syncInfo = pullLatestDefaultBranch(repo);

  let startPoint = `origin/${syncInfo.defaultBranch}`;
  let baseBranchLabel = syncInfo.defaultBranch;
  let stackedOn: string | undefined;

  if (baseBranchOverride && baseBranchOverride !== syncInfo.defaultBranch) {
    if (refExists(repo.localPath, `refs/heads/${baseBranchOverride}`)) {
      startPoint = baseBranchOverride;
    } else if (refExists(repo.localPath, `refs/remotes/origin/${baseBranchOverride}`)) {
      startPoint = `origin/${baseBranchOverride}`;
    } else {
      throw new Error(`Requested stack base branch "${baseBranchOverride}" does not exist locally or on origin`);
    }
    baseBranchLabel = baseBranchOverride;
    stackedOn = baseBranchOverride;
  }

  const baseCommitSha = execGit(['rev-parse', startPoint], repo.localPath);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const desiredBranch = branchOverride || `feat/${taskSlug}`;
  const finalBranch = pickAvailableBranchName(repo.localPath, desiredBranch);

  execGit(['worktree', 'add', '-b', finalBranch, worktreePath, startPoint], repo.localPath);

  const entry: WorkspaceWorktreeEntry = {
    taskSlug,
    fullRepo: repo.fullRepo,
    branch: finalBranch,
    baseBranch: baseBranchLabel,
    baseCommitSha,
    worktreePath,
    relativePath,
    createdAt: new Date().toISOString(),
  };

  config.worktrees = config.worktrees.filter(
    (w) => !(w.taskSlug === taskSlug && w.fullRepo.toLowerCase() === repo.fullRepo.toLowerCase())
  );
  config.worktrees.push(entry);

  return { status: 'created', pulledMethod: syncInfo.pulledMethod, stackedOn, entry };
}

export function removeWorktrees(
  options: {
    taskSlug?: string;
    repo?: string;
    prNumber?: number;
    branch?: string;
    all?: boolean;
    deleteBranch?: boolean;
    force?: boolean;
    syncBase?: boolean;
  },
  baseDir?: string
): RemovedWorktreeInfo[] {
  const paths = getWorkspacePaths(baseDir);
  if (!fs.existsSync(paths.configPath)) return [];
  const config = initWorkspace(baseDir);

  const taskSlugFilter = options.taskSlug ? slugify(options.taskSlug) : '';
  const repoFilter = options.repo ? options.repo.trim().toLowerCase() : '';
  const branchFilter = options.branch ? options.branch.trim() : '';
  const prFilter = options.prNumber ? Number(options.prNumber) : 0;

  const matches = options.all
    ? [...config.worktrees]
    : config.worktrees.filter((w) => {
        const repoOk =
          !repoFilter ||
          w.fullRepo.toLowerCase() === repoFilter ||
          w.fullRepo.split('/')[1]?.toLowerCase() === repoFilter;
        if (!repoOk) return false;

        if (prFilter && w.prNumber === prFilter) return true;
        if (branchFilter && w.branch === branchFilter) return true;
        if (taskSlugFilter && w.taskSlug === taskSlugFilter) return true;
        // If only --repo was passed with no task/pr/branch filter, do not wipe unrelated tasks unless explicitly requested
        return false;
      });

  // Also check git linked worktrees by branch if a PR was merged whose worktree wasn't registered with prNumber
  if (!options.all && matches.length === 0 && repoFilter && branchFilter) {
    const repo = findWorkspaceRepo(config, repoFilter);
    if (repo && fs.existsSync(repo.localPath)) {
      const linked = listGitWorktrees(repo.localPath).find((lw) => lw.branch === branchFilter);
      if (linked) {
        matches.push({
          taskSlug: path.basename(path.dirname(path.dirname(linked.path))) || 'merged-pr',
          fullRepo: repo.fullRepo,
          branch: linked.branch,
          baseBranch: repo.defaultBranch,
          baseCommitSha: linked.head,
          worktreePath: linked.path,
          relativePath: path.relative(process.cwd(), linked.path) || linked.path,
          prNumber: prFilter || undefined,
          createdAt: new Date().toISOString(),
        });
      }
    }
  }

  const removed: RemovedWorktreeInfo[] = [];
  const syncedRepos = new Set<string>();

  for (const wt of matches) {
    const repo = findWorkspaceRepo(config, wt.fullRepo);
    let branchDeleted = false;
    let baseSynced = false;

    if (repo && fs.existsSync(repo.localPath)) {
      if (fs.existsSync(wt.worktreePath)) {
        const rmArgs = ['worktree', 'remove'];
        if (options.force) rmArgs.push('--force');
        rmArgs.push(wt.worktreePath);
        try {
          execGit(rmArgs, repo.localPath);
        } catch {
          fs.rmSync(wt.worktreePath, { recursive: true, force: true });
        }
      }
      try {
        execGit(['worktree', 'prune'], repo.localPath);
      } catch {}

      if (options.deleteBranch && wt.branch) {
        try {
          execGit(['branch', options.force ? '-D' : '-d', wt.branch], repo.localPath);
          branchDeleted = true;
        } catch {
          // keep branch if unmerged and --force was not set
        }
      }

      if (options.syncBase && !syncedRepos.has(repo.fullRepo)) {
        try {
          cloneOrSyncRepo(config, repo.fullRepo);
          syncedRepos.add(repo.fullRepo);
          baseSynced = true;
        } catch {}
      }
    } else if (fs.existsSync(wt.worktreePath)) {
      fs.rmSync(wt.worktreePath, { recursive: true, force: true });
    }

    removed.push({
      taskSlug: wt.taskSlug,
      fullRepo: wt.fullRepo,
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      branchDeleted,
      baseSynced,
    });
  }

  if (removed.length > 0) {
    const removedPaths = new Set(removed.map((m) => path.resolve(m.worktreePath)));
    config.worktrees = config.worktrees.filter((w) => !removedPaths.has(path.resolve(w.worktreePath)));
    saveWorkspace(config, paths.configPath);

    for (const slug of new Set(removed.map((m) => m.taskSlug))) {
      const taskDir = path.join(config.worktreesDir, slug);
      if (fs.existsSync(taskDir) && !config.worktrees.some((w) => w.taskSlug === slug)) {
        try {
          // Only remove taskDir if no directories remain inside
          const entries = fs.readdirSync(taskDir);
          const hasFiles = entries.some((e) => {
            const sub = path.join(taskDir, e);
            return fs.statSync(sub).isDirectory() && fs.readdirSync(sub).length > 0;
          });
          if (!hasFiles) fs.rmSync(taskDir, { recursive: true, force: true });
        } catch {}
      }
    }
  }

  return removed;
}

/**
 * Checks all registered worktrees with an attached PR number and automatically removes
 * any worktree whose PR is already MERGED on GitHub.
 */
export function cleanupMergedWorktrees(baseDir?: string): RemovedWorktreeInfo[] {
  const paths = getWorkspacePaths(baseDir);
  if (!fs.existsSync(paths.configPath)) return [];
  const config = initWorkspace(baseDir);
  const allRemoved: RemovedWorktreeInfo[] = [];

  for (const wt of [...config.worktrees]) {
    if (!wt.prNumber) continue;
    try {
      const pr = ghJson<{ state: string }>([
        'pr',
        'view',
        String(wt.prNumber),
        '--repo',
        wt.fullRepo,
        '--json',
        'state',
      ]);
      if (pr.state === 'MERGED') {
        const res = removeWorktrees(
          {
            taskSlug: wt.taskSlug,
            repo: wt.fullRepo,
            prNumber: wt.prNumber,
            branch: wt.branch,
            deleteBranch: true,
            force: true,
            syncBase: true,
          },
          baseDir
        );
        allRemoved.push(...res);
      }
    } catch {
      // ignore transient network/gh errors
    }
  }

  return allRemoved;
}

function openPrForWorktree(
  config: WorkspaceConfig,
  configPath: string,
  options: {
    taskSlug: string;
    repo?: string;
    title?: string;
    body?: string;
    commitMsg?: string;
    baseBranch?: string;
    draft?: boolean;
  },
  baseDir?: string
): {
  status: 'opened' | 'existing';
  prNumber: number;
  prUrl: string;
  repo: string;
  branch: string;
  baseBranch: string;
  worktreePath: string;
} {
  const slug = slugify(options.taskSlug);
  const repoObj = options.repo ? findWorkspaceRepo(config, options.repo) : undefined;
  const repoFilter = (repoObj?.fullRepo ?? options.repo ?? '').trim().toLowerCase();

  const matches = config.worktrees.filter(
    (w) => w.taskSlug === slug && (!repoFilter || w.fullRepo.toLowerCase() === repoFilter)
  );
  if (matches.length === 0) {
    throw new Error(`No worktree found for task "${slug}"${options.repo ? ` and repo "${options.repo}"` : ''}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple worktrees exist for "${slug}" (${matches.map((m) => m.fullRepo).join(', ')}); pass --repo <owner/repo>`
    );
  }

  const wt = matches[0];
  if (!fs.existsSync(wt.worktreePath)) {
    throw new Error(`Worktree path does not exist: ${wt.worktreePath}`);
  }

  const dirty = getDirtyFiles(wt.worktreePath);
  if (dirty.length > 0) {
    execGit(['add', '-A'], wt.worktreePath);
    const msg = options.commitMsg || options.title || `feat: ${slug}`;
    execGit(['commit', '-m', msg], wt.worktreePath);
  }

  const baseBranch = options.baseBranch || wt.baseBranch || 'main';
  const baseRef = refExists(wt.worktreePath, `refs/remotes/origin/${baseBranch}`)
    ? `origin/${baseBranch}`
    : baseBranch;
  const aheadCount = Number(execGit(['rev-list', '--count', `${baseRef}..HEAD`], wt.worktreePath) || '0');
  if (aheadCount <= 0) {
    throw new Error(`No commits ahead of ${baseRef} in ${wt.worktreePath}; nothing to open a PR for`);
  }

  execGit(['push', '-u', 'origin', wt.branch], wt.worktreePath);

  const existingPrs = ghJson<Array<{ number: number; url: string; state: string }>>([
    'pr',
    'list',
    '--repo',
    wt.fullRepo,
    '--head',
    wt.branch,
    '--state',
    'open',
    '--json',
    'number,url,state',
  ]);

  let status: 'opened' | 'existing' = 'opened';
  let prNumber: number;
  let prUrl: string;

  if (existingPrs.length > 0) {
    status = 'existing';
    prNumber = existingPrs[0].number;
    prUrl = existingPrs[0].url;
  } else {
    const createArgs = [
      'pr',
      'create',
      '--repo',
      wt.fullRepo,
      '--head',
      wt.branch,
      '--base',
      baseBranch,
    ];
    if (options.title) {
      createArgs.push('--title', options.title, '--body', options.body ?? '');
    } else {
      createArgs.push('--fill');
      if (options.body) createArgs.push('--body', options.body);
    }
    if (options.draft) createArgs.push('--draft');

    const createdOut = execGh(createArgs, undefined, wt.worktreePath);
    const prView = ghJson<{ number: number; url: string }>([
      'pr',
      'view',
      wt.branch,
      '--repo',
      wt.fullRepo,
      '--json',
      'number,url',
    ]);
    prNumber = prView.number;
    prUrl = prView.url || createdOut;
  }

  wt.prNumber = prNumber;
  wt.prUrl = prUrl;
  saveWorkspace(config, configPath);

  try {
    upsertTask(
      {
        id: slug,
        status: 'idle',
        statusDetail: `PR #${prNumber} open — watching reviews & CI`,
        repoUpdate: {
          fullRepo: wt.fullRepo,
          branch: wt.branch,
          worktreePath: wt.worktreePath,
          prNumber,
          prUrl,
          prState: 'OPEN',
        },
        event: {
          level: 'success',
          message: `Opened PR #${prNumber} (${prUrl})`,
          repo: wt.fullRepo,
          prNumber,
        },
      },
      baseDir
    );
  } catch {
    // Non-fatal if state sync fails
  }

  return {
    status,
    prNumber,
    prUrl,
    repo: wt.fullRepo,
    branch: wt.branch,
    baseBranch,
    worktreePath: wt.worktreePath,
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
            'worktrees.ts inspect --repos <repoA,repoB> [--dir ./devflow]',
            'worktrees.ts create --task <slug> --repos <repoA,repoB> [--branch <name>] [--base-branch <parent-branch>] [--dir ./devflow]',
            'worktrees.ts restack --task <child-slug> --repo <owner/repo> --new-base <branch> [--retarget-pr] [--dir ./devflow]',
            'worktrees.ts open-pr --task <slug> [--repo <owner/repo>] [--title "text"] [--body "text"] [--commit-msg "text"] [--base <branch>] [--draft] [--dir ./devflow]',
            'worktrees.ts attach-pr --task <slug> --repo <owner/repo> --pr <num> [--url <url>] [--dir ./devflow]',
            'worktrees.ts list [--task <slug>] [--dir ./devflow]',
            'worktrees.ts remove [--task <slug>] [--repo <owner/repo>] [--pr <num>] [--branch <name>] [--delete-branch] [--force] [--sync-base] [--dir ./devflow]',
            'worktrees.ts cleanup-merged [--dir ./devflow]',
            'worktrees.ts prune-all [--delete-branch] [--force] [--dir ./devflow]',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  const paths = getWorkspacePaths(dirOverride);
  const config = initWorkspace(dirOverride);

  if (command === 'inspect') {
    const reposRaw = String(args.repos || args.repo || '');
    const targets = reposRaw
      ? parseRepoList(reposRaw).map((q) => {
          const found = findWorkspaceRepo(config, q);
          if (!found) throw new Error(`Repo "${q}" not registered in ./devflow/workspace.json`);
          return found;
        })
      : config.repos;

    const statuses = targets.map(inspectRepo);
    console.log(JSON.stringify({ worktreesDir: config.worktreesDir, inspectedCount: statuses.length, anyOngoingActivity: statuses.some((s) => s.hasOngoingActivity), repos: statuses }, null, 2));
    return;
  }

  if (command === 'create') {
    const rawTask = String(args.task || '').trim();
    const reposRaw = String(args.repos || args.repo || '').trim();
    const branchOverride = typeof args.branch === 'string' ? args.branch.trim() : undefined;
    const baseBranchOverride = typeof args['base-branch'] === 'string' ? args['base-branch'].trim() : undefined;

    if (!rawTask || !reposRaw) throw new Error('--task and --repos are required');
    const taskSlug = slugify(rawTask);
    const created: Array<ReturnType<typeof createWorktreeForRepo>> = [];

    for (const q of parseRepoList(reposRaw)) {
      const repo = findWorkspaceRepo(config, q);
      if (!repo) throw new Error(`Repo "${q}" not found in ./devflow/workspace.json`);
      created.push(createWorktreeForRepo(config, repo, taskSlug, branchOverride, baseBranchOverride));
    }

    saveWorkspace(config, paths.configPath);
    console.log(JSON.stringify({ taskSlug, taskDir: path.join(config.worktreesDir, taskSlug), worktrees: created }, null, 2));
    return;
  }

  if (command === 'restack') {
    const taskSlug = slugify(String(args.task || ''));
    const repoQuery = String(args.repo || '').trim();
    const newBase = String(args['new-base'] || '').trim();
    const retargetPr = Boolean(args['retarget-pr']);

    if (!taskSlug || !repoQuery || !newBase) {
      throw new Error('--task, --repo, and --new-base are required');
    }

    const repo = findWorkspaceRepo(config, repoQuery);
    if (!repo) throw new Error(`Repo "${repoQuery}" not found`);
    const wt = config.worktrees.find(
      (w) => w.taskSlug === taskSlug && w.fullRepo.toLowerCase() === repo.fullRepo.toLowerCase()
    );
    if (!wt) throw new Error(`Worktree not found for "${taskSlug}" in "${repo.fullRepo}"`);

    execGit(['fetch', 'origin', '--prune'], wt.worktreePath);
    const targetRef = refExists(wt.worktreePath, `refs/remotes/origin/${newBase}`) ? `origin/${newBase}` : newBase;
    execGit(['rebase', targetRef], wt.worktreePath);
    execGit(['push', '--force-with-lease'], wt.worktreePath);

    wt.baseBranch = newBase;
    wt.baseCommitSha = execGit(['rev-parse', targetRef], wt.worktreePath);
    saveWorkspace(config, paths.configPath);

    if (retargetPr && wt.prNumber) {
      execGh(['pr', 'edit', String(wt.prNumber), '--repo', wt.fullRepo, '--base', newBase]);
    }

    console.log(JSON.stringify({ status: 'restacked', worktree: wt, retargetedPr: Boolean(retargetPr && wt.prNumber) }, null, 2));
    return;
  }

  if (command === 'open-pr' || command === 'create-pr') {
    const taskSlug = String(args.task || '').trim();
    if (!taskSlug) throw new Error('--task <slug> is required');
    const result = openPrForWorktree(
      config,
      paths.configPath,
      {
        taskSlug,
        repo: typeof args.repo === 'string' ? args.repo : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
        body: typeof args.body === 'string' ? args.body : undefined,
        commitMsg: typeof args['commit-msg'] === 'string' ? args['commit-msg'] : undefined,
        baseBranch: typeof args.base === 'string' ? args.base : undefined,
        draft: Boolean(args.draft),
      },
      dirOverride
    );
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'attach-pr') {
    const taskSlug = slugify(String(args.task || ''));
    const repoQuery = String(args.repo || '').trim();
    const prNumber = Number(args.pr || 0);
    const prUrl = typeof args.url === 'string' ? args.url.trim() : undefined;
    if (!taskSlug || !repoQuery || !prNumber) throw new Error('--task, --repo, and --pr are required');

    const fullRepo = findWorkspaceRepo(config, repoQuery)?.fullRepo ?? repoQuery;
    const entry = config.worktrees.find(
      (w) => w.taskSlug === taskSlug && w.fullRepo.toLowerCase() === fullRepo.toLowerCase()
    );
    if (!entry) throw new Error(`No worktree found for "${taskSlug}" and "${fullRepo}"`);
    entry.prNumber = prNumber;
    if (prUrl) entry.prUrl = prUrl;
    saveWorkspace(config, paths.configPath);
    console.log(JSON.stringify({ status: 'updated', worktree: entry }, null, 2));
    return;
  }

  if (command === 'list') {
    const taskFilter = typeof args.task === 'string' ? slugify(args.task) : '';
    const items = (taskFilter ? config.worktrees.filter((w) => w.taskSlug === taskFilter) : config.worktrees).map(
      (w) => ({ ...w, existsOnDisk: fs.existsSync(w.worktreePath), dirtyFiles: getDirtyFiles(w.worktreePath) })
    );
    console.log(JSON.stringify({ worktreesDir: config.worktreesDir, count: items.length, worktrees: items }, null, 2));
    return;
  }

  if (command === 'cleanup-merged') {
    const removed = cleanupMergedWorktrees(dirOverride);
    console.log(JSON.stringify({ status: 'cleaned', count: removed.length, removed }, null, 2));
    return;
  }

  if (command === 'remove' || command === 'prune-all') {
    const removed = removeWorktrees(
      {
        all: command === 'prune-all',
        taskSlug: typeof args.task === 'string' ? args.task : undefined,
        repo: typeof args.repo === 'string' ? args.repo : undefined,
        prNumber: typeof args.pr === 'string' ? Number(args.pr) : undefined,
        branch: typeof args.branch === 'string' ? args.branch : undefined,
        deleteBranch: Boolean(args['delete-branch']),
        force: Boolean(args.force),
        syncBase: Boolean(args['sync-base']),
      },
      dirOverride
    );
    console.log(JSON.stringify({ status: 'removed', count: removed.length, removed }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
