import { execFileSync } from 'node:child_process';

export interface PrContext {
  owner: string;
  repo: string;
  fullRepo: string;
  number: number;
  url: string;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
}

export function execGh(args: string[], stdin?: string, cwd?: string): string {
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      input: stdin,
      cwd,
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (err: unknown) {
    const error = err as { stderr?: string; message?: string };
    const detail = error.stderr?.trim() || error.message || 'Unknown gh CLI error';
    throw new Error(`gh ${args.join(' ')} failed: ${detail}`);
  }
}

export function execGit(args: string[], cwd?: string): string {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      cwd,
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (err: unknown) {
    const error = err as { stderr?: string; message?: string };
    const detail = error.stderr?.trim() || error.message || 'Unknown git error';
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

export function ghJson<T>(args: string[], stdin?: string, cwd?: string): T {
  const raw = execGh(args, stdin, cwd);
  return JSON.parse(raw) as T;
}

export function ghGraphql<T>(query: string, variables: Record<string, unknown> = {}): T {
  const payload = JSON.stringify({ query, variables });
  const res = ghJson<{ data?: T; errors?: Array<{ message: string }> }>(
    ['api', 'graphql', '--input', '-'],
    payload
  );
  if (res.errors && res.errors.length > 0) {
    throw new Error(`GraphQL error: ${res.errors.map((e) => e.message).join('; ')}`);
  }
  if (!res.data) {
    throw new Error('GraphQL response contained no data');
  }
  return res.data;
}

export function getCurrentUser(): string {
  return execGh(['api', 'user', '--jq', '.login']);
}

export function parseArgs(argv: string[]): Record<string, string | boolean | string[]> {
  const out: Record<string, string | boolean | string[]> = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      out[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }

  if (positional.length > 0) {
    out._ = positional[0];
    out._all = positional;
  }
  return out;
}

function parseOwnerRepoFromPrUrl(prUrl: string): { owner: string; repo: string } | null {
  try {
    const u = new URL(prUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    const pullIdx = parts.lastIndexOf('pull');
    if (pullIdx >= 2) {
      return { owner: parts[pullIdx - 2], repo: parts[pullIdx - 1] };
    }
  } catch {
    const m = prUrl.match(/\/([^/]+)\/([^/]+)\/pull\/\d+/);
    if (m) return { owner: m[1], repo: m[2] };
  }
  return null;
}

export function resolvePrContext(prArg?: string, repoArg?: string, cwd?: string): PrContext {
  const args = ['pr', 'view'];
  if (prArg) args.push(prArg);
  if (repoArg) args.push('--repo', repoArg);
  args.push(
    '--json',
    'number,url,headRefName,baseRefName,headRefOid,headRepository,headRepositoryOwner'
  );

  interface RawPrView {
    number: number;
    url: string;
    headRefName: string;
    baseRefName: string;
    headRefOid: string;
    headRepository?: { name?: string };
    headRepositoryOwner?: { login?: string };
  }

  const data = ghJson<RawPrView>(args, undefined, cwd);
  const fromUrl = parseOwnerRepoFromPrUrl(data.url);
  const fromArg = repoArg && repoArg.includes('/') ? repoArg.split('/') : null;

  const owner = fromUrl?.owner ?? fromArg?.[0] ?? data.headRepositoryOwner?.login ?? '';
  const repo = fromUrl?.repo ?? fromArg?.[1] ?? data.headRepository?.name ?? '';

  if (!owner || !repo) {
    throw new Error(`Could not determine owner/repo for PR #${data.number} from URL "${data.url}"`);
  }

  return {
    owner,
    repo,
    fullRepo: `${owner}/${repo}`,
    number: data.number,
    url: data.url,
    headRefName: data.headRefName,
    baseRefName: data.baseRefName,
    headRefOid: data.headRefOid,
  };
}
