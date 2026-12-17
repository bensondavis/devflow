import { execGh, ghJson, parseArgs, resolvePrContext } from './gh.ts';

interface WorkflowRun {
  databaseId: number;
  name: string;
  workflowName: string;
  status: string;
  conclusion: string | null;
  url: string;
  headSha: string;
  createdAt: string;
}

interface HeuristicResult {
  likelyCause: 'github_issue' | 'environmental' | 'preexisting_main' | 'code_issue' | 'unknown';
  signals: string[];
}

const GITHUB_INFRA_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'GitHub runner lost communication', regex: /runner has received a shutdown signal|lost communication with the server|The self-hosted runner|hosted runner/i },
  { label: 'GitHub API / registry 5xx error', regex: /HTTP (?:500|502|503|504)|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-out/i },
  { label: 'GitHub rate limit exceeded', regex: /API rate limit exceeded|secondary rate limit|too many requests|HTTP 429/i },
  { label: 'Runner disk space / OOM', regex: /No space left on device|ENOSPC|OOMKilled|Exit code 137|killed by signal 9/i },
  { label: 'Action download / checkout infra failure', regex: /Unable to download action|Failed to download action|Error: The process .* failed with exit code 128/i },
];

const ENVIRONMENTAL_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Network timeout / DNS / connection reset', regex: /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|net::ERR_CONNECTION|ERR_NAME_NOT_RESOLVED/i },
  { label: 'Container registry / image pull failure', regex: /toomanyrequests|manifest unknown|pull access denied|failed to pull image|TLS handshake timeout/i },
  { label: 'Missing CI secret / expired external credential', regex: /secret.*not found|invalid_grant|expired token|401 Unauthorized.*(aws|gcp|azure|npm|docker|vault|stripe|datadog)/i },
  { label: 'Package registry outage', regex: /registry\.npmjs\.org.*(?:500|502|503|ETIMEDOUT)|ERR_PNPM_FETCH_5/i },
  { label: 'Browser / Playwright binary download failure', regex: /Failed to download (?:chromium|firefox|webkit)|Executable doesn't exist at.*playwright/i },
  { label: 'External staging / test DB unavailable', regex: /database system is starting up|too many connections for role|staging.*(?:502|503|504|unreachable)/i },
];

const CODE_FAILURE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'TypeScript / compiler error', regex: /error TS\d+:|SyntaxError:|Cannot find module|Module not found/i },
  { label: 'Linter / formatting failure', regex: /eslint|prettier|biome|ruff|flake8|clippy/i },
  { label: 'Test / assertion failure', regex: /AssertionError|expect\(.*\)\.|FAIL\s+\S+|Tests:\s+\d+ failed|locator\(.*\).*not found|Timed out .* waiting for expect/i },
];

function trimFailedLog(rawLog: string, maxChars = 2000): string {
  const lines = rawLog.split('\n');
  const interestingIndices: number[] = [];
  const errorLineRe = /error|fail|exception|assert|timeout|502|503|504|ECONN|ETIMEDOUT|TS\d+|exit code/i;

  for (let i = 0; i < lines.length; i++) {
    if (errorLineRe.test(lines[i])) interestingIndices.push(i);
  }

  let excerpt: string;
  if (interestingIndices.length > 0) {
    const picked = new Set<number>();
    for (const idx of interestingIndices.slice(-25)) {
      for (let j = Math.max(0, idx - 2); j <= Math.min(lines.length - 1, idx + 3); j++) {
        picked.add(j);
      }
    }
    excerpt = [...picked].sort((a, b) => a - b).map((i) => lines[i]).join('\n');
  } else {
    excerpt = lines.slice(-100).join('\n');
  }

  return excerpt.length > maxChars ? `... (truncated)\n${excerpt.slice(-maxChars)}` : excerpt;
}

function classifyHeuristically(
  logExcerpt: string,
  workflowFailingOnDefaultBranch: boolean,
  prFiles: string[]
): HeuristicResult {
  const signals: string[] = [];

  if (workflowFailingOnDefaultBranch) {
    signals.push('Same workflow is also failing on the default branch (main)');
  }

  let infraHits = 0;
  for (const p of GITHUB_INFRA_PATTERNS) {
    if (p.regex.test(logExcerpt)) {
      infraHits += 1;
      signals.push(`GitHub infra signal: ${p.label}`);
    }
  }

  let envHits = 0;
  for (const p of ENVIRONMENTAL_PATTERNS) {
    if (p.regex.test(logExcerpt)) {
      envHits += 1;
      signals.push(`Environmental signal: ${p.label}`);
    }
  }

  let codeHits = 0;
  for (const p of CODE_FAILURE_PATTERNS) {
    if (p.regex.test(logExcerpt)) {
      codeHits += 1;
      signals.push(`Code/test signal: ${p.label}`);
    }
  }

  const touchedFileMentioned = prFiles.some((f) => {
    const base = f.split('/').pop() ?? f;
    return base.length > 3 && logExcerpt.includes(base);
  });
  if (touchedFileMentioned) {
    signals.push('A file modified by this PR appears directly in the failure log');
  }

  if (infraHits > 0 && !touchedFileMentioned) return { likelyCause: 'github_issue', signals };
  if (envHits > 0 && !touchedFileMentioned && codeHits === 0) return { likelyCause: 'environmental', signals };
  if (workflowFailingOnDefaultBranch && !touchedFileMentioned) return { likelyCause: 'preexisting_main', signals };
  if (touchedFileMentioned || codeHits > 0) return { likelyCause: 'code_issue', signals };
  return { likelyCause: 'unknown', signals };
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (!command || command === 'help') {
    console.log(
      JSON.stringify(
        {
          usage: [
            'ci.ts inspect --repo <owner/repo> --pr <num> [--cwd <dir>]',
            'ci.ts rerun --repo <owner/repo> --run-id <databaseId>',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'rerun') {
    const repo = String(args.repo || '').trim();
    const runId = String(args['run-id'] || '').trim();
    if (!repo || !runId) throw new Error('--repo and --run-id are required');
    execGh(['run', 'rerun', runId, '--repo', repo, '--failed']);
    console.log(JSON.stringify({ status: 'rerun_triggered', repo, runId }));
    return;
  }

  if (command === 'inspect') {
    const prArg = typeof args.pr === 'string' ? args.pr : undefined;
    const repoArg = typeof args.repo === 'string' ? args.repo : undefined;
    const cwdArg = typeof args.cwd === 'string' ? args.cwd : undefined;
    const ctx = resolvePrContext(prArg, repoArg, cwdArg);

    const prFilesRes = ghJson<{ files: Array<{ path: string }> }>([
      'pr', 'view', String(ctx.number), '--repo', ctx.fullRepo, '--json', 'files',
    ]);
    const prFiles = prFilesRes.files.map((f) => f.path);

    const branchRuns = ghJson<WorkflowRun[]>([
      'run', 'list', '--repo', ctx.fullRepo, '--commit', ctx.headRefOid, '--limit', '30',
      '--json', 'databaseId,name,workflowName,status,conclusion,url,headSha,createdAt',
    ]);
    const defaultRuns = ghJson<WorkflowRun[]>([
      'run', 'list', '--repo', ctx.fullRepo, '--branch', ctx.baseRefName, '--limit', '10',
      '--json', 'databaseId,name,workflowName,status,conclusion,url,headSha,createdAt',
    ]);

    const latestDefaultByWorkflow = new Map<string, WorkflowRun>();
    for (const r of defaultRuns) {
      if (!latestDefaultByWorkflow.has(r.workflowName)) latestDefaultByWorkflow.set(r.workflowName, r);
    }

    const failedRuns = branchRuns.filter(
      (r) =>
        r.headSha === ctx.headRefOid &&
        (r.conclusion === 'failure' || r.conclusion === 'timed_out' || r.conclusion === 'startup_failure')
    );

    const verbose = Boolean(args.verbose);
    const maxRuns = verbose ? failedRuns.length : 3;
    const maxLogChars = verbose ? 6000 : 2000;
    const reports = failedRuns.slice(0, maxRuns).map((run) => {
      let logExcerpt = '';
      try {
        const rawLog = execGh(['run', 'view', String(run.databaseId), '--repo', ctx.fullRepo, '--log-failed']);
        logExcerpt = trimFailedLog(rawLog, maxLogChars);
      } catch (err: unknown) {
        const e = err as { message?: string };
        logExcerpt = `Could not retrieve job logs: ${e.message ?? 'unknown error'}`;
      }

      const defaultLatest = latestDefaultByWorkflow.get(run.workflowName);
      const workflowFailingOnDefaultBranch =
        defaultLatest?.conclusion === 'failure' || defaultLatest?.conclusion === 'timed_out';
      const heuristic = classifyHeuristically(logExcerpt, workflowFailingOnDefaultBranch, prFiles);

      return {
        runId: String(run.databaseId),
        workflowName: run.workflowName,
        name: run.name,
        conclusion: run.conclusion,
        url: run.url,
        defaultBranchLatestConclusion: defaultLatest?.conclusion ?? 'unknown',
        workflowFailingOnDefaultBranch,
        heuristic,
        logExcerpt,
      };
    });

    const maxFiles = verbose ? prFiles.length : 30;
    console.log(
      JSON.stringify({
        pr: { fullRepo: ctx.fullRepo, number: ctx.number, headRefOid: ctx.headRefOid },
        prChangedFilesTotal: prFiles.length,
        prChangedFiles: prFiles.slice(0, maxFiles),
        totalFailedRuns: failedRuns.length,
        failedRunCount: reports.length,
        failedRuns: reports,
      })
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main();
