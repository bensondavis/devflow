import fs from 'node:fs';
import path from 'node:path';
import { getWorkspacePaths } from './workspace.ts';

interface HookPayload {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
}

const MUTATING_FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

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

  if (toolName === 'Bash') {
    const command = String(toolInput.command ?? '');
    if (!command) return;

    if (
      ALLOWED_PLUGIN_SCRIPTS.some(
        (script) => command.includes(`/scripts/${script}`) || command.includes(`\\scripts\\${script}`)
      )
    ) {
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
