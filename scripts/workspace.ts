import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execGh, execGit, ghJson, parseArgs } from './gh.ts';

export interface WorkspaceRepoEntry {
  fullRepo: string;
  owner: string;
  name: string;
  url: string;
  localPath: string;
  relativePath: string;
  defaultBranch: string;
  description: string;
  primaryLanguage: string;
  summary: string;
  addedAt: string;
  lastSyncedAt: string;
}

export interface WorkspaceWorktreeEntry {
  taskSlug: string;
  fullRepo: string;
  branch: string;
  baseBranch: string;
  baseCommitSha: string;
  worktreePath: string;
  relativePath: string;
  prNumber?: number;
  prUrl?: string;
  createdAt: string;
}

export interface WorkspaceConfig {
  version: 2;
  workspaceRoot: string;
  reposDir: string;
  worktreesDir: string;
  plansDir: string;
  memoryDir: string;
  createdAt: string;
  updatedAt: string;
  orgs: string[];
  repos: WorkspaceRepoEntry[];
  worktrees: WorkspaceWorktreeEntry[];
}

export type ParsedLink =
  | { type: 'repo'; owner: string; repo: string; fullRepo: string }
  | { type: 'org'; org: string };

interface GhRepoMeta {
  nameWithOwner: string;
  name: string;
  url: string;
  description: string | null;
  defaultBranchRef: { name: string } | null;
  primaryLanguage: { name: string } | null;
  isArchived?: boolean;
}

const NESTED_DEVFLOW_RE = /[/\\]devflow[/\\](?:repos|worktrees|plans|memory)(?:[/\\]|$)/;
const DEVFLOW_SUBDIRS = new Set(['repos', 'worktrees', 'plans', 'memory']);

export function resolveDevflowRoot(baseDir?: string, startCwd?: string): string {
  if (baseDir) {
    const resolved = path.resolve(baseDir);
    const nestedIdx = resolved.search(NESTED_DEVFLOW_RE);
    if (nestedIdx > 0) {
      return path.join(resolved.slice(0, nestedIdx), 'devflow');
    }
    return resolved;
  }

  const cur = path.resolve(startCwd ?? process.cwd());
  const parts = cur.split(path.sep);

  for (let i = 1; i < parts.length; i++) {
    if (parts[i] !== 'devflow') continue;
    const candidate = parts.slice(0, i + 1).join(path.sep);
    const nextSeg = parts[i + 1];
    if (
      (nextSeg && DEVFLOW_SUBDIRS.has(nextSeg)) ||
      fs.existsSync(path.join(candidate, 'workspace.json'))
    ) {
      return candidate;
    }
  }

  let probe = cur;
  while (true) {
    const candidate = path.join(probe, 'devflow');
    if (fs.existsSync(path.join(candidate, 'workspace.json'))) {
      return candidate;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  return path.join(cur, 'devflow');
}

export function ensureClaudeIgnore(workspaceRoot: string): boolean {
  const parentDir = path.dirname(path.resolve(workspaceRoot));
  const ignorePath = path.join(parentDir, '.claudeignore');
  const requiredEntries = [
    'devflow/metrics.json',
    'devflow/state.json',
    'devflow/bg-jobs.json',
    'devflow/auto-review.json',
    'devflow/session.json',
    'devflow/tmp/',
    'devflow/*.pid.json',
  ];
  try {
    const existing = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, 'utf8') : '';
    const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const missing = requiredEntries.filter((e) => !existingLines.has(e));
    if (missing.length === 0) return false;
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    const block = `${prefix}${existing ? '\n' : ''}# devflow generated state (prevents context bloat)\n${missing.join('\n')}\n`;
    fs.writeFileSync(ignorePath, `${existing}${block}`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function getWorkspacePaths(
  baseDir?: string,
  startCwd?: string
): {
  workspaceRoot: string;
  reposDir: string;
  worktreesDir: string;
  plansDir: string;
  memoryDir: string;
  configPath: string;
} {
  const root = resolveDevflowRoot(baseDir, startCwd);
  return {
    workspaceRoot: root,
    reposDir: path.join(root, 'repos'),
    worktreesDir: path.join(root, 'worktrees'),
    plansDir: path.join(root, 'plans'),
    memoryDir: path.join(root, 'memory'),
    configPath: path.join(root, 'workspace.json'),
  };
}

export function saveWorkspace(config: WorkspaceConfig, configPath?: string): void {
  const targetPath = configPath ?? path.join(config.workspaceRoot, 'workspace.json');
  config.updatedAt = new Date().toISOString();
  fs.writeFileSync(targetPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

export function initWorkspace(baseDir?: string): WorkspaceConfig {
  const paths = getWorkspacePaths(baseDir);
  fs.mkdirSync(paths.workspaceRoot, { recursive: true });
  fs.mkdirSync(paths.reposDir, { recursive: true });
  fs.mkdirSync(paths.worktreesDir, { recursive: true });
  fs.mkdirSync(paths.plansDir, { recursive: true });
  fs.mkdirSync(paths.memoryDir, { recursive: true });
  const nvmrcPath = path.join(paths.workspaceRoot, '.nvmrc');
  if (!fs.existsSync(nvmrcPath)) fs.writeFileSync(nvmrcPath, '24\n', 'utf8');
  ensureClaudeIgnore(paths.workspaceRoot);

  if (fs.existsSync(paths.configPath)) {
    const raw = JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as Partial<WorkspaceConfig>;
    const migrated: WorkspaceConfig = {
      version: 2,
      workspaceRoot: raw.workspaceRoot ?? paths.workspaceRoot,
      reposDir: raw.reposDir ?? paths.reposDir,
      worktreesDir: raw.worktreesDir ?? paths.worktreesDir,
      plansDir: raw.plansDir ?? paths.plansDir,
      memoryDir: raw.memoryDir ?? paths.memoryDir,
      createdAt: raw.createdAt ?? new Date().toISOString(),
      updatedAt: raw.updatedAt ?? new Date().toISOString(),
      orgs: raw.orgs ?? [],
      repos: raw.repos ?? [],
      worktrees: raw.worktrees ?? [],
    };
    if (!raw.plansDir || !raw.worktreesDir || !raw.worktrees) {
      saveWorkspace(migrated, paths.configPath);
    }
    return migrated;
  }

  const now = new Date().toISOString();
  const config: WorkspaceConfig = {
    version: 2,
    workspaceRoot: paths.workspaceRoot,
    reposDir: paths.reposDir,
    worktreesDir: paths.worktreesDir,
    plansDir: paths.plansDir,
    memoryDir: paths.memoryDir,
    createdAt: now,
    updatedAt: now,
    orgs: [],
    repos: [],
    worktrees: [],
  };
  saveWorkspace(config, paths.configPath);
  return config;
}

export function findWorkspaceRepo(
  config: WorkspaceConfig,
  query: string
): WorkspaceRepoEntry | undefined {
  const normalized = query.trim().toLowerCase();
  return config.repos.find(
    (r) => r.fullRepo.toLowerCase() === normalized || r.name.toLowerCase() === normalized
  );
}

export function parseLinkInput(rawInput: string): ParsedLink | null {
  const cleaned = rawInput.trim().replace(/^<|>$/g, '').replace(/,+$/, '');
  if (!cleaned) return null;

  if (cleaned.toLowerCase().startsWith('org:')) {
    const org = cleaned.slice(4).trim().replace(/\/+$/, '');
    return org ? { type: 'org', org } : null;
  }

  const sshMatch = cleaned.match(/^git@[^:]+:([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (sshMatch) {
    return { type: 'repo', owner: sshMatch[1], repo: sshMatch[2], fullRepo: `${sshMatch[1]}/${sshMatch[2]}` };
  }

  const httpOrgMatch = cleaned.match(/^https?:\/\/github\.com\/orgs\/([^/?#]+)/i);
  if (httpOrgMatch) return { type: 'org', org: httpOrgMatch[1] };

  const httpRepoMatch = cleaned.match(/^https?:\/\/github\.com\/([^/?#]+)\/([^/?#]+)/i);
  if (httpRepoMatch) {
    const owner = httpRepoMatch[1];
    const repo = httpRepoMatch[2].replace(/\.git$/i, '');
    return { type: 'repo', owner, repo, fullRepo: `${owner}/${repo}` };
  }

  const httpSingleMatch = cleaned.match(/^https?:\/\/github\.com\/([^/?#]+)\/?$/i);
  if (httpSingleMatch) return { type: 'org', org: httpSingleMatch[1] };

  const slugMatch = cleaned.match(/^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/);
  if (slugMatch) {
    return { type: 'repo', owner: slugMatch[1], repo: slugMatch[2], fullRepo: `${slugMatch[1]}/${slugMatch[2]}` };
  }

  if (/^[a-zA-Z0-9_.-]+$/.test(cleaned)) return { type: 'org', org: cleaned };
  return null;
}

function tokenizeLinks(inputs: string[]): string[] {
  return inputs.flatMap((chunk) => chunk.split(/[\s,]+/)).map((s) => s.trim()).filter(Boolean);
}

function inspectLocalRepoSummary(localPath: string, fallbackDesc: string): string {
  const hints: string[] = [];
  if (fallbackDesc) hints.push(fallbackDesc);
  const pkgPath = path.join(localPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        description?: string;
        scripts?: Record<string, string>;
      };
      if (pkg.description && !hints.includes(pkg.description)) hints.push(pkg.description);
      const keyScripts = Object.keys(pkg.scripts ?? {}).filter((s) =>
        ['test', 'e2e', 'test:e2e', 'lint', 'typecheck', 'build'].includes(s)
      );
      if (keyScripts.length > 0) hints.push(`scripts: ${keyScripts.join(', ')}`);
    } catch {}
  }
  try {
    const topEntries = fs
      .readdirSync(localPath)
      .filter((name) => !name.startsWith('.') && name !== 'node_modules')
      .slice(0, 10);
    if (topEntries.length > 0) hints.push(`top-level: ${topEntries.join(', ')}`);
  } catch {}
  return hints.join(' | ');
}

function fetchRepoMetadata(fullRepo: string): GhRepoMeta {
  return ghJson<GhRepoMeta>([
    'repo', 'view', fullRepo, '--json',
    'nameWithOwner,name,url,description,defaultBranchRef,primaryLanguage,isArchived',
  ]);
}

function listOrgRepos(org: string, limit = 100): GhRepoMeta[] {
  const repos = ghJson<GhRepoMeta[]>([
    'repo', 'list', org, '--limit', String(limit), '--json',
    'nameWithOwner,name,url,description,defaultBranchRef,primaryLanguage,isArchived',
  ]);
  return repos.filter((r) => !r.isArchived);
}

export function cloneOrSyncRepo(
  config: WorkspaceConfig,
  fullRepo: string,
  metaOverride?: GhRepoMeta
): { status: 'cloned' | 'synced'; entry: WorkspaceRepoEntry } {
  const meta = metaOverride ?? fetchRepoMetadata(fullRepo);
  const [owner, name] = meta.nameWithOwner.split('/');
  const ownerDir = path.join(config.reposDir, owner);
  const localPath = path.join(ownerDir, name);
  const relativePath = path.relative(process.cwd(), localPath) || localPath;
  const defaultBranch = meta.defaultBranchRef?.name || 'main';

  fs.mkdirSync(ownerDir, { recursive: true });

  let status: 'cloned' | 'synced';
  if (fs.existsSync(path.join(localPath, '.git'))) {
    execGit(['fetch', 'origin', '--prune'], localPath);
    const dirty = execGit(['status', '--porcelain'], localPath);
    const currentBranch = execGit(['branch', '--show-current'], localPath);
    if (!dirty && currentBranch === defaultBranch) {
      try { execGit(['pull', '--ff-only', 'origin', defaultBranch], localPath); } catch {}
    }
    status = 'synced';
  } else {
    execGh(['repo', 'clone', meta.nameWithOwner, localPath]);
    status = 'cloned';
  }

  const now = new Date().toISOString();
  const description = meta.description ?? '';
  const summary = inspectLocalRepoSummary(localPath, description);
  const existingIdx = config.repos.findIndex(
    (r) => r.fullRepo.toLowerCase() === meta.nameWithOwner.toLowerCase()
  );

  const entry: WorkspaceRepoEntry = {
    fullRepo: meta.nameWithOwner,
    owner,
    name,
    url: meta.url,
    localPath,
    relativePath,
    defaultBranch,
    description,
    primaryLanguage: meta.primaryLanguage?.name ?? '',
    summary,
    addedAt: existingIdx >= 0 ? config.repos[existingIdx].addedAt : now,
    lastSyncedAt: now,
  };

  if (existingIdx >= 0) config.repos[existingIdx] = entry;
  else config.repos.push(entry);
  if (!config.orgs.includes(owner)) config.orgs.push(owner);
  return { status, entry };
}

function checkEnvironment(): Record<string, unknown> {
  const nodeVersion = process.version;
  const majorMinor = nodeVersion.replace(/^v/, '').split('.').map(Number);
  const nodeMajor = majorMinor[0] ?? 0;
  const node24Enforced = nodeMajor === 24;
  const nodeOk = nodeMajor >= 24 || (nodeMajor === 22 && (majorMinor[1] ?? 0) >= 18);
  const nvmDir = process.env.NVM_DIR || path.join(os.homedir(), '.nvm');
  const nvmInstalled =
    fs.existsSync(path.join(nvmDir, 'nvm.sh')) ||
    fs.existsSync('/opt/homebrew/opt/nvm/nvm.sh') ||
    fs.existsSync('/usr/local/opt/nvm/nvm.sh');
  const cachedNodeBinFile = path.join(os.homedir(), '.claude', 'devflow-node-bin');
  const cachedNodeBin = fs.existsSync(cachedNodeBinFile)
    ? fs.readFileSync(cachedNodeBinFile, 'utf8').trim()
    : '';

  let ghInstalled = false;
  let ghAuthenticated = false;
  let ghUser = '';
  let orgs: string[] = [];
  let ghError = '';

  try {
    execGh(['--version']);
    ghInstalled = true;
    ghUser = execGh(['api', 'user', '--jq', '.login']);
    ghAuthenticated = Boolean(ghUser);
    const orgsRaw = execGh(['api', 'user/orgs', '--jq', '.[].login']);
    orgs = orgsRaw ? orgsRaw.split('\n').filter(Boolean) : [];
  } catch (err: unknown) {
    ghError = (err as { message?: string }).message ?? 'GitHub CLI check failed';
  }

  const isInsideGitRepo = fs.existsSync(path.join(process.cwd(), '.git'));
  const gitignorePath = path.join(process.cwd(), '.gitignore');
  const devflowIgnored =
    isInsideGitRepo &&
    fs.existsSync(gitignorePath) &&
    fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/).some((line) => line.trim() === 'devflow/' || line.trim() === 'devflow');

  return { nodeVersion, nodePath: process.execPath, node24Enforced, nodeOk, nvmDir, nvmInstalled, cachedNodeBin, ghInstalled, ghAuthenticated, ghUser, orgs, ghError, cwd: process.cwd(), isInsideGitRepo, devflowIgnored };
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
            'workspace.ts doctor [--dir ./devflow]',
            'workspace.ts init [--dir ./devflow]',
            'workspace.ts list [--dir ./devflow]',
            'workspace.ts status [--dir ./devflow]',
            'workspace.ts list-org --org <org-name-or-url> [--limit 100]',
            'workspace.ts add --inputs "<repo-or-org-links>" [--expand-orgs] [--dir ./devflow]',
            'workspace.ts create-repo --repo <owner/repo> [--public] [--dir ./devflow]',
            'workspace.ts sync [--repo <owner/repo>] [--dir ./devflow]',
            'workspace.ts resolve --repo <owner/repo-or-name> [--dir ./devflow]',
            'workspace.ts remove --repo <owner/repo> [--delete-files] [--dir ./devflow]',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  const paths = getWorkspacePaths(dirOverride);

  if (command === 'doctor') {
    console.log(JSON.stringify({ ...checkEnvironment(), workspaceExists: fs.existsSync(paths.configPath), workspaceRoot: paths.workspaceRoot }, null, 2));
    return;
  }
  const verbose = Boolean(args.verbose);
  const summarizeWorkspace = (ws: WorkspaceConfig): Record<string, unknown> => ({
    workspaceRoot: ws.workspaceRoot,
    repoCount: ws.repos.length,
    worktreeCount: ws.worktrees.length,
    repos: ws.repos.map((r) => ({
      fullRepo: r.fullRepo,
      relativePath: r.relativePath,
      defaultBranch: r.defaultBranch,
      ...(r.primaryLanguage ? { primaryLanguage: r.primaryLanguage } : {}),
    })),
    worktrees: ws.worktrees.map((w) => ({
      taskSlug: w.taskSlug,
      fullRepo: w.fullRepo,
      branch: w.branch,
      baseBranch: w.baseBranch,
      relativePath: w.relativePath,
      ...(w.prNumber ? { prNumber: w.prNumber } : {}),
    })),
  });

  if (command === 'init') {
    const ws = initWorkspace(dirOverride);
    console.log(
      verbose
        ? JSON.stringify({ status: 'initialized', workspace: ws }, null, 2)
        : JSON.stringify({ status: 'initialized', ...summarizeWorkspace(ws) })
    );
    return;
  }
  if (command === 'list') {
    const ws = initWorkspace(dirOverride);
    console.log(verbose ? JSON.stringify(ws, null, 2) : JSON.stringify(summarizeWorkspace(ws)));
    return;
  }
  if (command === 'status') {
    const config = initWorkspace(dirOverride);
    const repos = config.repos.map((r) => {
      let dirtyCount = 0;
      if (fs.existsSync(r.localPath)) {
        try {
          const st = execGit(['status', '--porcelain'], r.localPath);
          dirtyCount = st ? st.split('\n').filter(Boolean).length : 0;
        } catch {}
      }
      return { fullRepo: r.fullRepo, relativePath: r.relativePath, defaultBranch: r.defaultBranch, primaryLanguage: r.primaryLanguage, baseCloneClean: dirtyCount === 0, lastSyncedAt: r.lastSyncedAt };
    });
    const worktrees = config.worktrees.map((w) => ({
      taskSlug: w.taskSlug, fullRepo: w.fullRepo, baseBranch: w.baseBranch, branch: w.branch,
      relativePath: w.relativePath, prNumber: w.prNumber ?? null, prUrl: w.prUrl ?? null, existsOnDisk: fs.existsSync(w.worktreePath),
    }));
    console.log(JSON.stringify({ workspaceRoot: config.workspaceRoot, repoCount: repos.length, activeWorktreeCount: worktrees.length, repos, worktrees }, null, 2));
    return;
  }
  if (command === 'list-org') {
    const rawOrg = String(args.org || args._ || '').trim();
    const parsed = parseLinkInput(rawOrg);
    const org = parsed?.type === 'org' ? parsed.org : parsed?.type === 'repo' ? parsed.owner : rawOrg;
    if (!org) throw new Error('--org is required');
    const repos = listOrgRepos(org, Number(args.limit || 100)).map((r) => ({
      fullRepo: r.nameWithOwner, url: r.url, description: r.description ?? '', primaryLanguage: r.primaryLanguage?.name ?? '', defaultBranch: r.defaultBranchRef?.name ?? 'main',
    }));
    console.log(JSON.stringify({ org, count: repos.length, repos }, null, 2));
    return;
  }
  if (command === 'create-repo') {
    const config = initWorkspace(dirOverride);
    const repoName = String(args.repo || args._ || '').trim();
    if (!repoName) throw new Error('--repo is required');
    execGh(['repo', 'create', repoName, args.public ? '--public' : '--private', '--add-readme']);
    const meta = fetchRepoMetadata(repoName);
    const cloned = cloneOrSyncRepo(config, meta.nameWithOwner, meta);
    saveWorkspace(config, paths.configPath);
    console.log(JSON.stringify({ status: 'created_and_cloned', ...cloned }, null, 2));
    return;
  }
  if (command === 'add') {
    const config = initWorkspace(dirOverride);
    const rawChunks: string[] = [];
    if (typeof args.inputs === 'string') rawChunks.push(args.inputs);
    if (Array.isArray(args._all)) rawChunks.push(...args._all);
    const tokens = tokenizeLinks(rawChunks);
    if (tokens.length === 0) throw new Error('Provide repo or org links');

    const expandOrgs = Boolean(args['expand-orgs']);
    const added: Array<{ status: string; fullRepo: string; relativePath: string }> = [];
    const orgsPendingSelection: Array<{ org: string; repoCount: number; repos: Array<{ fullRepo: string; description: string }> }> = [];
    const errors: Array<{ input: string; error: string }> = [];

    for (const token of tokens) {
      const parsed = parseLinkInput(token);
      if (!parsed) { errors.push({ input: token, error: 'Could not parse GitHub link' }); continue; }
      if (parsed.type === 'repo') {
        try {
          const result = cloneOrSyncRepo(config, parsed.fullRepo);
          added.push({ status: result.status, fullRepo: result.entry.fullRepo, relativePath: result.entry.relativePath });
        } catch (err: unknown) {
          errors.push({ input: token, error: (err as { message?: string }).message ?? 'Clone failed' });
        }
      } else {
        try {
          const orgRepos = listOrgRepos(parsed.org);
          if (expandOrgs) {
            for (const repoMeta of orgRepos) {
              try {
                const result = cloneOrSyncRepo(config, repoMeta.nameWithOwner, repoMeta);
                added.push({ status: result.status, fullRepo: result.entry.fullRepo, relativePath: result.entry.relativePath });
              } catch (err: unknown) {
                errors.push({ input: repoMeta.nameWithOwner, error: (err as { message?: string }).message ?? 'Clone failed' });
              }
            }
          } else {
            orgsPendingSelection.push({
              org: parsed.org,
              repoCount: orgRepos.length,
              repos: orgRepos.map((r) => ({ fullRepo: r.nameWithOwner, description: r.description ?? '' })),
            });
          }
        } catch (err: unknown) {
          errors.push({ input: token, error: (err as { message?: string }).message ?? 'Failed to list org repos' });
        }
      }
    }
    saveWorkspace(config, paths.configPath);
    console.log(JSON.stringify({ workspaceRoot: config.workspaceRoot, added, orgsPendingSelection, errors, totalWorkspaceRepos: config.repos.length }, null, 2));
    return;
  }
  if (command === 'sync') {
    const config = initWorkspace(dirOverride);
    const target = typeof args.repo === 'string' ? args.repo.toLowerCase() : '';
    const toSync = target ? config.repos.filter((r) => r.fullRepo.toLowerCase() === target || r.name.toLowerCase() === target) : config.repos;
    const results: Array<{ fullRepo: string; status: string; error?: string }> = [];
    for (const repo of toSync) {
      try { results.push({ fullRepo: repo.fullRepo, status: cloneOrSyncRepo(config, repo.fullRepo).status }); }
      catch (err: unknown) { results.push({ fullRepo: repo.fullRepo, status: 'error', error: (err as { message?: string }).message }); }
    }
    saveWorkspace(config, paths.configPath);
    console.log(JSON.stringify({ synced: results }, null, 2));
    return;
  }
  if (command === 'resolve') {
    const config = initWorkspace(dirOverride);
    const query = String(args.repo || args._ || '').trim();
    const match = findWorkspaceRepo(config, query);
    console.log(JSON.stringify(match ? { found: true, repo: match } : { found: false, query, available: config.repos.map((r) => r.fullRepo) }, null, 2));
    return;
  }
  if (command === 'remove') {
    const config = initWorkspace(dirOverride);
    const match = findWorkspaceRepo(config, String(args.repo || ''));
    if (!match) { console.log(JSON.stringify({ status: 'not_found' })); return; }
    config.repos = config.repos.filter((r) => r.fullRepo !== match.fullRepo);
    if (args['delete-files'] && fs.existsSync(match.localPath)) fs.rmSync(match.localPath, { recursive: true, force: true });
    saveWorkspace(config, paths.configPath);
    console.log(JSON.stringify({ status: 'removed', repo: match.fullRepo }));
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
