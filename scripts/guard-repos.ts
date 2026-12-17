import fs from 'node:fs';
import path from 'node:path';
import { getWorkspacePaths } from './workspace.ts';

interface HookPayload {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
  agent_id?: string;
  agent_type?: string;
  subagent_type?: string;
}

const MUTATING_FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);

const ALLOWED_PLUGIN_SCRIPTS = [
  'workspace.ts',
  'worktrees.ts',
  'memory.ts',
  'threads.ts',
  'watch-pr.ts',
  'housekeep.ts',
  'auto-review.ts',
  'ci.ts',
  'state.ts',
  'ui-server.ts',
  'tui.ts',
  'plans.ts',
  'integrations.ts',
  'publish.ts',
  'status.ts',
  'bg.ts',
  'metrics.ts',
  'devflow-cli.sh',
  'prompt-router.sh',
  'setup.sh',
  'ensure-node24.sh',
  'run-node.sh',
];

const BLOCKED_BASH_MUTATIONS = [
  /\bgit\s+(?:-C\s+\S+\s+)?(?:add|commit|push|checkout|switch|merge|rebase|reset|cherry-pick|apply|am|stash|rm|mv)\b/,
  /\b(?:sed\s+-i|perl\s+-i|rm\s+|mv\s+|cp\s+|touch\s+|mkdir\s+|tee\s+|chmod\s+|npm\s+i(?:nstall)?|pnpm\s+i(?:nstall)?|yarn\s+(?:add|install))\b/,
  /(?:^|[^0-9])>>?\s*\S*devflow[\\/]repos\b/,
];

const HAS_PIPE_LIMITER = /\|\s*(?:head|tail|wc|jq|grep|rg|awk|cut|sort|uniq|sed\s+-n)\b/;
const HAS_FILE_REDIRECT = /(?:^|[^0-9&])>\s*\/tmp\/|(?:^|[^0-9&])>\s*\S+\.(?:txt|out|diff|json|log)\b/;

function isInsideReposDir(candidatePath: string, cwd: string): boolean {
  const reposDir = getWorkspacePaths(undefined, cwd).reposDir;
  const resolved = path.resolve(cwd, candidatePath);
  const rel = path.relative(reposDir, resolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function block(reason: string): never {
  process.stderr.write(`BLOCKED BY DEVFLOW GUARD: ${reason}\n`);
  process.exit(2);
}

function isInvokingPluginScript(command: string): boolean {
  return ALLOWED_PLUGIN_SCRIPTS.some(
    (script) =>
      command.includes(`/scripts/${script}`) ||
      command.includes(`\\scripts\\${script}`) ||
      new RegExp(`\\$[A-Za-z_][A-Za-z0-9_]*\\/${script.replace('.', '\\.')}\\b`).test(command)
  );
}

function checkMainSessionBashBloat(command: string): void {
  // 1. Block `cd` into ./devflow/repos/ (keeps shell cwd clean & prevents nested devflow dirs)
  if (/(?:^|[;&|]\s*|\(\s*)cd\s+[^;&|\n]*devflow[\\/]repos(?:[/\\\s"'`;|&)]|$)/.test(command)) {
    block(
      'Do not `cd` into ./devflow/repos/. Keep cwd at the workspace root, use Read/Grep with explicit paths, ' +
        'or delegate repo inspection to the `devflow:investigator` subagent.'
    );
  }

  const isBounded = HAS_PIPE_LIMITER.test(command) || HAS_FILE_REDIRECT.test(command);

  // 2. Block unbounded `git show <ref>:<path>` whole-file dumps into main context
  if (
    /\bgit\b[^;&|\n]*\bshow\b[^;&|\n]*:[^\s;&|]+/.test(command) &&
    !/--(?:stat|name-only|name-status|shortstat)\b/.test(command) &&
    !isBounded
  ) {
    block(
      'Unbounded `git show <ref>:<path>` dumps entire files into main-session context. ' +
        'Pipe to a line range (e.g. `| sed -n "1,120p"` or `| head -n 120`), use Read(offset, limit), ' +
        'or delegate multi-file inspection to the `devflow:investigator` subagent.'
    );
  }

  // 3. Block unbounded `cat` on files inside ./devflow/ (bypasses Read tool deduplication)
  if (
    /(?:^|[;&|]\s*)cat\s+(?!<<)[^;&|\n]*devflow[\\/]/.test(command) &&
    !isBounded
  ) {
    block(
      'Do not `cat` files inside ./devflow/ via Bash (bypasses Read deduplication and bloats main context). ' +
        'Use the Read tool with offset/limit, or delegate to the `devflow:investigator` subagent.'
    );
  }

  // 4. Block unbounded `gh pr diff` in main session
  if (
    /\bgh\s+pr\s+diff\b/.test(command) &&
    !/--name-only\b/.test(command) &&
    !isBounded
  ) {
    block(
      'Unbounded `gh pr diff` dumps the entire PR patch into main-session context. ' +
        'Use `--name-only` first, pipe to `| head -n 150`, or delegate full diff audits to `devflow:investigator` / `/devflow:review`.'
    );
  }

  // 5. Block unbounded `git log -p` / `--patch`
  if (
    /\bgit\b[^;&|\n]*\blog\b[^;&|\n]*(?:-p\b|--patch\b)/.test(command) &&
    !/(?:-n\s*\d+|--max-count(?:=|\s+)\d+|-\d+\b)/.test(command) &&
    !isBounded
  ) {
    block(
      'Unbounded `git log -p` floods main-session context. Pass `-n <count>` with `--stat` or `| head -n 120`, ' +
        'or delegate git history investigation to the `devflow:investigator` subagent.'
    );
  }

  // 6. Block multi-item shell `for`/`while` loops dumping git/gh/file contents into main stdout
  if (
    /\b(?:for\s+\w+\s+in|while\s+)\b[\s\S]*?(?:;|\n)\s*do\b/.test(command) &&
    /\b(?:git\s+(?:-C\s+\S+\s+)?(?:show|diff|log)|gh\s+(?:pr|issue|api|run)|cat\s+|devflow[\\/]repos)\b/.test(command) &&
    !isBounded
  ) {
    block(
      'Batch shell loops dumping git/gh/file output bloat main-session context. ' +
        'Delegate batch lookups to the `devflow:investigator` subagent so only a concise summary enters the main session.'
    );
  }
}

function checkMainSessionSearchScope(toolInput: Record<string, unknown>, cwd: string): void {
  const wsPaths = getWorkspacePaths(undefined, cwd);
  if (!fs.existsSync(wsPaths.configPath)) return;

  const rawPath = typeof toolInput.path === 'string' ? toolInput.path.trim() : '';
  const target = rawPath ? path.resolve(cwd, rawPath) : path.resolve(cwd);
  const workspaceParent = path.dirname(wsPaths.workspaceRoot);

  if (target === workspaceParent || target === wsPaths.workspaceRoot) {
    block(
      'Unscoped Grep/Glob at the workspace or ./devflow root searches duplicate repo clones (./devflow/repos/) ' +
        'and worktrees (./devflow/worktrees/) simultaneously. Pass an explicit `path` targeting a single repo ' +
        '(e.g. `./devflow/repos/<org>/<repo>`) or a single worktree (`./devflow/worktrees/<task>/<org>/<repo>`), ' +
        'or delegate cross-repo search to the `devflow:investigator` subagent.'
    );
  }
}

function main(): void {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) return;

  let payload: HookPayload;
  try {
    payload = JSON.parse(raw) as HookPayload;
  } catch {
    return;
  }

  const toolName = payload.tool_name ?? '';
  const toolInput = payload.tool_input ?? {};
  const cwd = payload.cwd ?? process.cwd();
  const isSubagent = Boolean(payload.agent_id || payload.agent_type || payload.subagent_type);

  // Read-only ./devflow/repos/ protection applies everywhere (main session AND subagents)
  if (MUTATING_FILE_TOOLS.has(toolName)) {
    const filePath = String(toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path ?? '');
    if (filePath && isInsideReposDir(filePath, cwd)) {
      block(
        `Direct edits inside ./devflow/repos/ are prohibited ("${filePath}"). ` +
          `All code changes must happen inside an isolated worktree under ./devflow/worktrees/.`
      );
    }
    return;
  }

  // Scoped Grep/Glob protection (main session only)
  if (SEARCH_TOOLS.has(toolName)) {
    if (!isSubagent) {
      checkMainSessionSearchScope(toolInput, cwd);
    }
    return;
  }

  if (toolName === 'Bash') {
    const command = String(toolInput.command ?? '');
    if (!command) return;

    const pluginScript = isInvokingPluginScript(command);

    // Context-bloat guard for main-session non-plugin Bash calls
    if (!isSubagent && !pluginScript) {
      checkMainSessionBashBloat(command);
    }

    if (pluginScript) {
      return;
    }

    const cwdInsideRepos = isInsideReposDir('.', cwd);
    const referencesReposDir = /(?:^|[\s"'=:/\\])devflow[\\/]repos(?:$|[\s"'/\\])/.test(command);
    if (!cwdInsideRepos && !referencesReposDir) return;

    const isReadOnlyGit = /\bgit\s+(?:-C\s+[^;&|]+\s+)?(?:status|log|diff|show|rev-parse|fetch|branch\s+--show-current|worktree\s+list)\b/.test(
      command
    );
    const hasMutatingPattern = BLOCKED_BASH_MUTATIONS.some((pattern) => pattern.test(command));

    if (hasMutatingPattern && !isReadOnlyGit) {
      block(
        `Mutating Bash command targeting ./devflow/repos/ is prohibited. ` +
          `Base clones in ./devflow/repos/ are strictly read-only. ` +
          `Run all edits, installs, commits, and PR actions inside ./devflow/worktrees/<task-slug>/<org>/<repo>.`
      );
    }
  }
}

main();
