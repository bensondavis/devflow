import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finishBgJob, heartbeatBgJob, registerBgJob } from './bg.ts';
import { execGh, getCurrentUser, ghGraphql, parseArgs, resolvePrContext } from './gh.ts';
import { loadState, upsertTask } from './state.ts';
import {
  mapRawThreads,
  REVIEW_THREADS_SELECTION,
  type RawReviewThreadNode,
} from './threads.ts';
import { removeWorktrees } from './worktrees.ts';

type WatchMode = 'author' | 'reviewer';

interface PrPollSnapshot {
  repository: {
    pullRequest: {
      state: 'OPEN' | 'CLOSED' | 'MERGED';
      reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
      headRefOid: string;
      comments: {
        nodes: Array<{ id: string; body: string; createdAt: string; author: { login: string } | null } | null>;
      };
      reviews: {
        nodes: Array<{ id: string; state: string; submittedAt: string | null; author: { login: string } | null } | null>;
      };
      latestOpinionatedReviews: {
        nodes: Array<{ id: string; state: string; submittedAt: string | null; author: { login: string } | null } | null>;
      };
      reviewThreads: { nodes: Array<RawReviewThreadNode | null> };
      commits: {
        nodes: Array<{
          commit: {
            oid: string;
            statusCheckRollup: {
              state: 'SUCCESS' | 'FAILURE' | 'PENDING' | 'ERROR' | 'EXPECTED';
              contexts: {
                nodes: Array<{
                  __typename: string;
                  name?: string;
                  status?: string;
                  context?: string;
                  conclusion?: string | null;
                  state?: string;
                  detailsUrl?: string;
                  targetUrl?: string;
                } | null>;
              };
            } | null;
          };
        } | null>;
      };
    };
  };
}

const POLL_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      reviewDecision
      headRefOid
      comments(last: 30) {
        nodes {
          id
          body
          createdAt
          author { login }
        }
      }
      reviews(last: 20) {
        nodes {
          id
          state
          submittedAt
          author { login }
        }
      }
      latestOpinionatedReviews(last: 100) {
        nodes {
          id
          state
          submittedAt
          author { login }
        }
      }
      ${REVIEW_THREADS_SELECTION}
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl }
                  ... on StatusContext { context state targetUrl }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

const FAILED_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'STARTUP_FAILURE',
  'ACTION_REQUIRED',
]);

function emit(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRunId(url: string): string | undefined {
  return url.match(/\/actions\/runs\/(\d+)/)?.[1];
}

export type EffectiveReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | '';

export interface ReviewDecisionSnapshot {
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | '' | null | undefined;
  latestOpinionatedReviews?: {
    nodes?: Array<{ state: string } | null> | null;
  } | null;
}

/**
 * Resolve effective PR review decision.
 * GitHub returns `reviewDecision: null` when branch rules do not require reviews
 * before merging. Fall back to `latestOpinionatedReviews` in that case so an
 * approval (with no changes requested) still counts as `APPROVED`.
 */
export function resolveReviewDecision(snap: ReviewDecisionSnapshot): EffectiveReviewDecision {
  if (snap.reviewDecision) {
    return snap.reviewDecision;
  }
  const reviews = (snap.latestOpinionatedReviews?.nodes ?? []).filter(
    (r): r is NonNullable<typeof r> => Boolean(r)
  );
  if (reviews.some((r) => r.state === 'CHANGES_REQUESTED')) {
    return 'CHANGES_REQUESTED';
  }
  if (reviews.some((r) => r.state === 'APPROVED')) {
    return 'APPROVED';
  }
  return '';
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || 'author') as WatchMode;
  const intervalSec = Number(args.interval || 30);
  const maxCycles = Number(args['max-cycles'] || 120);
  const taskId = typeof args.task === 'string' ? args.task : undefined;
  const cwdArg = typeof args.cwd === 'string' ? args.cwd : undefined;
  const sinceShaArg = typeof args['since-sha'] === 'string' ? args['since-sha'] : undefined;
  const noMerge = Boolean(args['no-merge']);

  const ctx = resolvePrContext(
    typeof args.pr === 'string' ? args.pr : undefined,
    typeof args.repo === 'string' ? args.repo : undefined,
    cwdArg
  );
  const selfLogin = getCurrentUser();

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const runNodeSh = path.join(scriptDir, 'run-node.sh');
  const watchPrTs = path.join(scriptDir, 'watch-pr.ts');
  const jobId = `watch-${mode}-${ctx.fullRepo.replace('/', '-')}-${ctx.number}`;
  const resumeCmd =
    `bash "${runNodeSh}" "${watchPrTs}" --mode ${mode} --pr ${ctx.number} --repo "${ctx.fullRepo}"` +
    (cwdArg ? ` --cwd "${cwdArg}"` : '') +
    (taskId ? ` --task "${taskId}"` : '') +
    (sinceShaArg ? ` --since-sha "${sinceShaArg}"` : '') +
    (noMerge ? ' --no-merge' : '') +
    ` --interval ${intervalSec}`;

  registerBgJob({
    id: jobId,
    kind: mode === 'reviewer' ? 'pr-reviewer-watch' : 'pr-author-watch',
    label: `Watch PR #${ctx.number} (${ctx.fullRepo}) [${mode}]`,
    taskId,
    repo: ctx.fullRepo,
    prNumber: ctx.number,
    prUrl: ctx.url,
    worktreePath: cwdArg,
    mode,
    sinceSha: sinceShaArg,
    intervalSec,
    command: resumeCmd,
    pid: process.pid,
    status: 'running',
  });

  const onSignal = (): void => {
    // Do not mark completed on SIGTERM/SIGINT so session closure leaves it recoverable as interrupted
    process.exit(0);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  let lastHeadSha = sinceShaArg ?? ctx.headRefOid;
  const seenCommentIds = new Set<string>();
  const seenIssueCommentIds = new Set<string>();
  const seenReactionKeys = new Set<string>();
  const seenReviewIds = new Set<string>();

  const initialSnap = ghGraphql<PrPollSnapshot>(POLL_QUERY, {
    owner: ctx.owner,
    repo: ctx.repo,
    number: ctx.number,
  }).repository.pullRequest;

  const initialThreads = mapRawThreads(initialSnap.reviewThreads?.nodes);
  for (const t of initialThreads) {
    for (const c of t.comments) {
      seenCommentIds.add(c.id);
      for (const r of c.reactions) seenReactionKeys.add(`${c.id}:${r.user}:${r.content}`);
    }
  }
  for (const ic of initialSnap.comments?.nodes ?? []) {
    if (ic) seenIssueCommentIds.add(ic.id);
  }
  for (const rev of initialSnap.reviews?.nodes ?? []) {
    if (rev) seenReviewIds.add(rev.id);
  }

  let lastCiState = initialSnap.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? 'NONE';
  let lastReviewDecision = resolveReviewDecision(initialSnap);

  const syncTaskState = (
    snap: PrPollSnapshot['repository']['pullRequest'],
    unresolvedCount: number,
    eventMessage?: string,
    level: 'info' | 'warn' | 'error' | 'success' = 'info',
    markCompletedIfAllMerged = false
  ): void => {
    if (!taskId) return;
    try {
      const ciState = snap.commits?.nodes?.[0]?.commit.statusCheckRollup?.state ?? 'NONE';
      let nextStatus: 'completed' | 'idle' | undefined;
      let nextDetail = eventMessage;
      if (markCompletedIfAllMerged) {
        const currentTask = loadState().tasks.find((t) => t.id === taskId);
        const siblingOpen = (currentTask?.repos ?? []).some(
          (r) =>
            r.fullRepo.toLowerCase() !== ctx.fullRepo.toLowerCase() &&
            Boolean(r.prNumber) &&
            r.prState !== 'MERGED' &&
            r.prState !== 'CLOSED'
        );
        if (siblingOpen) {
          nextStatus = 'idle';
          nextDetail = `${eventMessage ?? `PR #${ctx.number} merged`} — waiting on remaining PR(s)`;
        } else {
          nextStatus = 'completed';
        }
      }
      upsertTask({
        id: taskId,
        type: mode === 'reviewer' ? 'review' : 'work',
        ...(nextStatus ? { status: nextStatus } : {}),
        ...(nextDetail ? { statusDetail: nextDetail } : {}),
        repoUpdate: {
          fullRepo: ctx.fullRepo,
          prNumber: ctx.number,
          prUrl: ctx.url,
          prState: snap.state,
          reviewDecision: resolveReviewDecision(snap) || 'REVIEW_REQUIRED',
          ciState,
          unresolvedThreads: unresolvedCount,
        },
        event: eventMessage ? { level, message: eventMessage, repo: ctx.fullRepo, prNumber: ctx.number } : undefined,
      });
    } catch {
      // Never crash watcher on state persistence errors
    }
  };

  const handleMergedCleanup = (snap: PrPollSnapshot['repository']['pullRequest'], unresolvedCount: number): void => {
    let removedWorktrees: ReturnType<typeof removeWorktrees> = [];
    if (mode === 'author') {
      try {
        removedWorktrees = removeWorktrees({
          taskSlug: taskId,
          repo: ctx.fullRepo,
          prNumber: ctx.number,
          branch: ctx.headRefName,
          deleteBranch: true,
          force: true,
          syncBase: true,
        });
      } catch {
        // Best-effort cleanup
      }
    }
    const wtNote =
      removedWorktrees.length > 0
        ? ` and deleted worktree (${removedWorktrees.map((w) => w.worktreePath).join(', ')})`
        : '';
    syncTaskState(snap, unresolvedCount, `PR #${ctx.number} merged${wtNote}`, 'success', true);
    finishBgJob(jobId, 'completed');
    emit({
      event: 'PR_MERGED',
      pr: ctx.number,
      repo: ctx.fullRepo,
      worktreeDeleted: removedWorktrees.length > 0,
      removedWorktrees,
    });
  };

  const handleApprovedAndGreen = (
    snap: PrPollSnapshot['repository']['pullRequest'],
    unresolvedCount: number
  ): void => {
    if (noMerge) {
      syncTaskState(
        snap,
        unresolvedCount,
        `PR #${ctx.number} approved and all CI checks green (--no-merge set)`,
        'success'
      );
      finishBgJob(jobId, 'completed');
      emit({
        event: 'APPROVED_AND_GREEN',
        pr: ctx.number,
        repo: ctx.fullRepo,
        headSha: snap.headRefOid,
        autoMerged: false,
      });
      return;
    }

    try {
      // Run from os.tmpdir() so gh merges via API without failing on linked worktree branch checkouts
      execGh(['pr', 'merge', String(ctx.number), '--repo', ctx.fullRepo, '--squash'], undefined, os.tmpdir());
    } catch (err: unknown) {
      const msg = (err as { message?: string }).message ?? 'gh pr merge failed';
      if (taskId) {
        try {
          upsertTask({
            id: taskId,
            status: 'needs_input',
            statusDetail: `Auto squash-merge failed for PR #${ctx.number}`,
            needsInputReason: msg,
            event: { level: 'error', message: `Auto squash-merge failed: ${msg}`, repo: ctx.fullRepo, prNumber: ctx.number },
          });
        } catch {}
      }
      finishBgJob(jobId, 'completed');
      emit({
        event: 'MERGE_FAILED',
        pr: ctx.number,
        repo: ctx.fullRepo,
        headSha: snap.headRefOid,
        error: msg,
      });
      return;
    }

    let remoteBranchDeleted = false;
    try {
      execGh(
        ['api', '-X', 'DELETE', `repos/${ctx.owner}/${ctx.repo}/git/refs/heads/${encodeURIComponent(ctx.headRefName)}`],
        undefined,
        os.tmpdir()
      );
      remoteBranchDeleted = true;
    } catch {
      // Repo may already auto-delete head branches on merge
    }

    let removedWorktrees: ReturnType<typeof removeWorktrees> = [];
    try {
      removedWorktrees = removeWorktrees({
        taskSlug: taskId,
        repo: ctx.fullRepo,
        prNumber: ctx.number,
        branch: ctx.headRefName,
        deleteBranch: true,
        force: true,
        syncBase: true,
      });
    } catch {
      // Best-effort cleanup
    }

    const wtNote =
      removedWorktrees.length > 0
        ? ` and deleted worktree (${removedWorktrees.map((w) => w.worktreePath).join(', ')})`
        : '';
    syncTaskState(
      { ...snap, state: 'MERGED' },
      unresolvedCount,
      `PR #${ctx.number} squash-merged automatically on approval + green CI${wtNote}`,
      'success',
      true
    );
    finishBgJob(jobId, 'completed');
    emit({
      event: 'APPROVED_AND_GREEN',
      pr: ctx.number,
      repo: ctx.fullRepo,
      headSha: snap.headRefOid,
      autoMerged: true,
      remoteBranchDeleted,
      worktreeDeleted: removedWorktrees.length > 0,
      removedWorktrees,
    });
  };

  const initialUnresolved = initialThreads.filter((t) => !t.isResolved).length;
  syncTaskState(initialSnap, initialUnresolved, `Watching PR #${ctx.number} (${mode} mode)`);
  emit({
    event: 'WATCHER_STARTED',
    jobId,
    mode,
    pr: ctx.number,
    repo: ctx.fullRepo,
    selfLogin,
    headSha: lastHeadSha,
    ciState: lastCiState,
    reviewDecision: lastReviewDecision || 'REVIEW_REQUIRED',
    unresolvedThreads: initialUnresolved,
  });

  if (initialSnap.state === 'MERGED') {
    handleMergedCleanup(initialSnap, initialUnresolved);
    return;
  }

  if (initialSnap.state === 'CLOSED') {
    syncTaskState(initialSnap, initialUnresolved, `PR #${ctx.number} is CLOSED`, 'warn');
    finishBgJob(jobId, 'completed');
    emit({ event: 'PR_CLOSED', pr: ctx.number, repo: ctx.fullRepo });
    return;
  }

  if (
    mode === 'author' &&
    lastReviewDecision === 'APPROVED' &&
    initialUnresolved === 0 &&
    (lastCiState === 'SUCCESS' || lastCiState === 'NONE')
  ) {
    handleApprovedAndGreen(initialSnap, initialUnresolved);
    return;
  }

  for (let cycle = 1; cycle <= maxCycles; cycle++) {
    await sleep(intervalSec * 1000);
    heartbeatBgJob(jobId);

    let snap: PrPollSnapshot['repository']['pullRequest'];
    try {
      snap = ghGraphql<PrPollSnapshot>(POLL_QUERY, {
        owner: ctx.owner,
        repo: ctx.repo,
        number: ctx.number,
      }).repository.pullRequest;
    } catch (err: unknown) {
      emit({ event: 'POLL_ERROR', cycle, message: (err as { message?: string }).message ?? 'Transient error' });
      continue;
    }

    const threads = mapRawThreads(snap.reviewThreads?.nodes);
    const unresolvedCount = threads.filter((t) => !t.isResolved).length;

    if (snap.state === 'MERGED') {
      handleMergedCleanup(snap, unresolvedCount);
      return;
    }

    if (snap.state === 'CLOSED') {
      syncTaskState(snap, unresolvedCount, `PR #${ctx.number} is CLOSED`, 'warn');
      finishBgJob(jobId, 'completed');
      emit({ event: 'PR_CLOSED', pr: ctx.number, repo: ctx.fullRepo });
      return;
    }

    if (snap.headRefOid !== lastHeadSha) {
      const prevSha = lastHeadSha;
      lastHeadSha = snap.headRefOid;
      lastCiState = '';
      syncTaskState(snap, unresolvedCount, `New commit ${snap.headRefOid.slice(0, 7)} pushed`);
      emit({
        event: 'NEW_COMMIT',
        prevSha,
        newSha: snap.headRefOid,
        unresolvedThreads: threads.filter((t) => !t.isResolved).map((t) => ({
          threadId: t.id,
          path: t.path,
          line: t.line,
          firstComment: t.comments[0]?.body ?? '',
        })),
      });
    }

    for (const thread of threads) {
      const startedBySelf = thread.comments[0]?.author === selfLogin;
      for (const c of thread.comments) {
        if (!seenCommentIds.has(c.id)) {
          seenCommentIds.add(c.id);
          if (c.author !== selfLogin) {
            syncTaskState(snap, unresolvedCount, `New review comment from @${c.author} on ${thread.path}`, 'warn');
            emit({
              event: 'NEW_REVIEW_COMMENT',
              threadId: thread.id,
              isResolved: thread.isResolved,
              startedBySelf,
              path: thread.path,
              line: thread.line,
              author: c.author,
              body: c.body,
            });
          }
        }
        for (const r of c.reactions) {
          const key = `${c.id}:${r.user}:${r.content}`;
          if (seenReactionKeys.has(key)) continue;
          seenReactionKeys.add(key);
          if (c.author === selfLogin && r.user !== selfLogin) {
            if (r.content === 'THUMBS_DOWN' || r.content === 'CONFUSED') {
              syncTaskState(snap, unresolvedCount, `Negative reaction (${r.content}) from @${r.user}`, 'warn');
              emit({
                event: 'NEGATIVE_REACTION',
                threadId: thread.id,
                path: thread.path,
                reaction: r.content,
                reactor: r.user,
                commentBody: c.body,
              });
            } else if (r.content === 'THUMBS_UP' || r.content === 'HEART') {
              emit({
                event: 'POSITIVE_REACTION',
                threadId: thread.id,
                path: thread.path,
                reaction: r.content,
                reactor: r.user,
              });
            }
          }
        }
      }
    }

    for (const ic of snap.comments?.nodes ?? []) {
      if (!ic || seenIssueCommentIds.has(ic.id)) continue;
      seenIssueCommentIds.add(ic.id);
      const author = ic.author?.login ?? 'ghost';
      if (author !== selfLogin) {
        syncTaskState(snap, unresolvedCount, `New PR comment from @${author}`, 'warn');
        emit({ event: 'NEW_ISSUE_COMMENT', commentId: ic.id, author, body: ic.body });
      }
    }

    for (const rev of snap.reviews?.nodes ?? []) {
      if (!rev || seenReviewIds.has(rev.id)) continue;
      seenReviewIds.add(rev.id);
      const author = rev.author?.login ?? 'ghost';
      if (author !== selfLogin && rev.state !== 'COMMENTED') {
        syncTaskState(snap, unresolvedCount, `Review submitted by @${author}: ${rev.state}`);
        emit({ event: 'REVIEW_SUBMITTED', author, state: rev.state });
      }
    }

    const rollup = snap.commits?.nodes?.[0]?.commit?.statusCheckRollup;
    const ciState = rollup?.state ?? 'NONE';
    if (ciState !== lastCiState) {
      const prevCiState = lastCiState;
      lastCiState = ciState;
      if (ciState === 'FAILURE' || ciState === 'ERROR') {
        const failedChecks = (rollup?.contexts?.nodes ?? [])
          .filter((c): c is NonNullable<typeof c> => Boolean(c))
          .filter(
            (c) =>
              (c.conclusion && FAILED_CONCLUSIONS.has(c.conclusion)) ||
              c.state === 'FAILURE' ||
              c.state === 'ERROR'
          )
          .map((c) => {
            const url = c.detailsUrl ?? c.targetUrl ?? '';
            return { name: c.name ?? c.context ?? 'unknown', url, runId: extractRunId(url) };
          });
        syncTaskState(
          snap,
          unresolvedCount,
          `CI failed (${failedChecks.map((c) => c.name).join(', ')}) — starting triage`,
          'error'
        );
        emit({ event: 'CI_FAILED', headSha: snap.headRefOid, failedChecks });
      } else if (ciState === 'SUCCESS' && prevCiState !== 'SUCCESS') {
        syncTaskState(snap, unresolvedCount, `All CI checks green on ${snap.headRefOid.slice(0, 7)}`, 'success');
        emit({ event: 'CI_GREEN', headSha: snap.headRefOid });
      } else {
        syncTaskState(snap, unresolvedCount);
      }
    }

    const decision = resolveReviewDecision(snap);
    if (decision !== lastReviewDecision) {
      const prevDecision = lastReviewDecision;
      lastReviewDecision = decision;
      syncTaskState(snap, unresolvedCount, `Review decision changed: ${prevDecision || 'NONE'} -> ${decision || 'NONE'}`);
      emit({
        event: 'REVIEW_DECISION_CHANGED',
        prevDecision: prevDecision || 'NONE',
        decision: decision || 'NONE',
      });
    }

    const ciReady = ciState === 'SUCCESS' || ciState === 'NONE';
    if (mode === 'author' && decision === 'APPROVED' && unresolvedCount === 0 && ciReady) {
      handleApprovedAndGreen(snap, unresolvedCount);
      return;
    }
  }

  emit({ event: 'MAX_CYCLES_REACHED', cycles: maxCycles });
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main();
}
