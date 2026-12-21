import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghGraphql, ghJson, parseArgs, resolvePrContext } from './gh.ts';

export const AI_EMOJI_PREFIX = ':sparkles:';

export function formatAiMessage(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(AI_EMOJI_PREFIX) || trimmed.startsWith('✨')) {
    return trimmed;
  }
  return `${AI_EMOJI_PREFIX} ${trimmed}`;
}

export interface ThreadComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  diffHunk: string;
  reactions: Array<{ content: string; user: string }>;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  diffHunk: string;
  comments: ThreadComment[];
}

export interface RawReviewThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  comments: {
    nodes: Array<{
      id: string;
      body: string;
      createdAt: string;
      diffHunk: string;
      author: { login: string } | null;
      reactions: {
        nodes: Array<{
          content: string;
          user: { login: string } | null;
        } | null>;
      };
    } | null>;
  };
}

interface ThreadsQueryResponse {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: Array<RawReviewThreadNode | null>;
      };
    };
  };
}

export const REVIEW_THREADS_SELECTION = `
  reviewThreads(first: 100) {
    nodes {
      id
      isResolved
      isOutdated
      path
      line
      comments(first: 50) {
        nodes {
          id
          body
          createdAt
          diffHunk
          author { login }
          reactions(first: 30) {
            nodes {
              content
              user { login }
            }
          }
        }
      }
    }
  }
`;

const LIST_THREADS_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      ${REVIEW_THREADS_SELECTION}
    }
  }
}
`;

export function mapRawThreads(nodes: Array<RawReviewThreadNode | null> | undefined): ReviewThread[] {
  return (nodes ?? [])
    .filter((t): t is RawReviewThreadNode => Boolean(t))
    .map((t) => {
      const comments: ThreadComment[] = (t.comments?.nodes ?? [])
        .filter((c): c is NonNullable<typeof c> => Boolean(c))
        .map((c) => ({
          id: c.id,
          author: c.author?.login ?? 'ghost',
          body: c.body,
          createdAt: c.createdAt,
          diffHunk: c.diffHunk ?? '',
          reactions: (c.reactions?.nodes ?? [])
            .filter((r): r is NonNullable<typeof r> => Boolean(r))
            .map((r) => ({
              content: r.content,
              user: r.user?.login ?? 'ghost',
            })),
        }));

      return {
        id: t.id,
        isResolved: t.isResolved,
        isOutdated: t.isOutdated,
        path: t.path,
        line: t.line,
        diffHunk: comments[0]?.diffHunk ?? '',
        comments,
      };
    });
}

export function fetchReviewThreads(owner: string, repo: string, number: number): ReviewThread[] {
  const data = ghGraphql<ThreadsQueryResponse>(LIST_THREADS_QUERY, { owner, repo, number });
  return mapRawThreads(data.repository.pullRequest.reviewThreads.nodes);
}

export function replyToThread(threadId: string, body: string): void {
  ghGraphql(
    `mutation($threadId: ID!, $body: String!) {
      addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
        comment { id }
      }
    }`,
    { threadId, body: formatAiMessage(body) }
  );
}

export function postPrComment(
  fullRepo: string,
  prNumber: number,
  body: string
): { id: number; html_url: string } {
  return ghJson<{ id: number; html_url: string }>(
    ['api', '-X', 'POST', `repos/${fullRepo}/issues/${prNumber}/comments`, '--input', '-'],
    JSON.stringify({ body: formatAiMessage(body) })
  );
}

export function resolveThread(threadId: string): void {
  ghGraphql(
    `mutation($threadId: ID!) {
      resolveReviewThread(input: { threadId: $threadId }) {
        thread { id isResolved }
      }
    }`,
    { threadId }
  );
}

interface ReviewDraft {
  event: 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';
  body: string;
  comments?: Array<{ path: string; line: number; side?: 'RIGHT' | 'LEFT'; body: string }>;
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (!command || command === 'help') {
    console.log(
      JSON.stringify({
        usage: [
          'threads.ts list [--pr 123] [--repo owner/repo] [--unresolved-only]',
          'threads.ts reply --thread-id <id> --body "msg"',
          'threads.ts comment --pr 123 [--repo owner/repo] --body "msg"',
          'threads.ts resolve --thread-id <id>',
          'threads.ts approve --pr 123 [--repo owner/repo]',
          'threads.ts post-review --pr 123 --repo owner/repo --file review.json',
          'threads.ts compare --repo owner/repo --base <sha> --head <sha>',
        ],
      })
    );
    return;
  }

  if (command === 'reply') {
    const threadId = String(args['thread-id'] || '');
    const body = String(args.body || '');
    if (!threadId || !body) throw new Error('--thread-id and --body are required');
    replyToThread(threadId, body);
    console.log(JSON.stringify({ status: 'replied', threadId }));
    return;
  }

  if (command === 'resolve') {
    const threadId = String(args['thread-id'] || '');
    if (!threadId) throw new Error('--thread-id is required');
    resolveThread(threadId);
    console.log(JSON.stringify({ status: 'resolved', threadId }));
    return;
  }

  const prArg = typeof args.pr === 'string' ? args.pr : undefined;
  const repoArg = typeof args.repo === 'string' ? args.repo : undefined;
  const cwdArg = typeof args.cwd === 'string' ? args.cwd : undefined;

  if (command === 'compare') {
    const base = String(args.base || '');
    const head = String(args.head || '');
    if (!base || !head) throw new Error('--base and --head SHAs are required');

    const fullRepo =
      repoArg && repoArg.includes('/') ? repoArg : resolvePrContext(prArg, repoArg, cwdArg).fullRepo;

    interface CompareResponse {
      status: string;
      ahead_by: number;
      commits: Array<{ sha: string; commit: { message: string; author: { name: string } } }>;
      files: Array<{
        filename: string;
        status: string;
        additions: number;
        deletions: number;
        patch?: string;
      }>;
    }

    const diff = ghJson<CompareResponse>(['api', `repos/${fullRepo}/compare/${base}...${head}`]);
    const verbose = Boolean(args.verbose);
    const statOnly = Boolean(args.stat);
    const maxFiles = verbose ? diff.files.length : 12;
    const maxPatchChars = verbose ? Number.POSITIVE_INFINITY : 2000;
    const mappedFiles = diff.files.slice(0, maxFiles).map((f) => ({
      filename: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      ...(!statOnly && f.patch
        ? {
            patch:
              f.patch.length > maxPatchChars
                ? `${f.patch.slice(0, maxPatchChars)}\n... [truncated ${f.patch.length - maxPatchChars} chars]`
                : f.patch,
          }
        : {}),
    }));
    console.log(
      JSON.stringify({
        status: diff.status,
        aheadBy: diff.ahead_by,
        commits: diff.commits.map((c) => ({
          sha: c.sha.slice(0, 8),
          message: c.commit.message.split('\n')[0],
          author: c.commit.author.name,
        })),
        totalFiles: diff.files.length,
        ...(diff.files.length > maxFiles ? { truncatedFiles: diff.files.length - maxFiles } : {}),
        files: mappedFiles,
      })
    );
    return;
  }

  const ctx = resolvePrContext(prArg, repoArg, cwdArg);

  if (command === 'list') {
    const verbose = Boolean(args.verbose);
    let threads = fetchReviewThreads(ctx.owner, ctx.repo, ctx.number);
    if (args['unresolved-only']) threads = threads.filter((t) => !t.isResolved);
    if (verbose) {
      console.log(JSON.stringify({ pr: ctx, threads }, null, 2));
    } else {
      const compactThreads = threads.map((t) => {
        const hunkLines = (t.diffHunk || '').split('\n');
        const trimmedHunk =
          hunkLines.length > 20 ? `${hunkLines.slice(-20).join('\n')}` : (t.diffHunk || '');
        return {
          id: t.id,
          isResolved: t.isResolved,
          isOutdated: t.isOutdated,
          path: t.path,
          line: t.line,
          diffHunk: trimmedHunk.length > 1200 ? trimmedHunk.slice(-1200) : trimmedHunk,
          comments: t.comments.map((c) => ({
            id: c.id,
            author: c.author,
            body: c.body,
            createdAt: c.createdAt,
            ...(c.reactions.length > 0 ? { reactions: c.reactions } : {}),
          })),
        };
      });
      console.log(JSON.stringify({ pr: { fullRepo: ctx.fullRepo, number: ctx.number, headRefOid: ctx.headRefOid }, threadCount: compactThreads.length, threads: compactThreads }));
    }
    return;
  }

  if (command === 'comment') {
    const body = String(args.body || '');
    if (!body.trim()) throw new Error('--body is required');
    const result = postPrComment(ctx.fullRepo, ctx.number, body);
    console.log(JSON.stringify({ status: 'commented', pr: ctx.number, repo: ctx.fullRepo, comment: result }));
    return;
  }

  if (command === 'approve') {
    const result = ghJson<{ id: number; html_url: string; state: string }>(
      ['api', '-X', 'POST', `repos/${ctx.fullRepo}/pulls/${ctx.number}/reviews`, '--input', '-'],
      JSON.stringify({ commit_id: ctx.headRefOid, event: 'APPROVE' })
    );
    console.log(JSON.stringify({ status: 'approved', pr: ctx.number, repo: ctx.fullRepo, review: result }));
    return;
  }

  if (command === 'post-review') {
    const draftFile = String(args.file || '');
    if (!draftFile) throw new Error('--file <path-to-review-json> is required');
    const draft = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as ReviewDraft;
    const payload = {
      commit_id: ctx.headRefOid,
      body: draft.event === 'APPROVE' ? '' : formatAiMessage(draft.body ?? ''),
      event: draft.event,
      comments: (draft.comments ?? []).map((c) => ({
        path: c.path,
        line: c.line,
        side: c.side ?? 'RIGHT',
        body: formatAiMessage(c.body),
      })),
    };
    const result = ghJson<{ id: number; html_url: string; state: string }>(
      ['api', '-X', 'POST', `repos/${ctx.fullRepo}/pulls/${ctx.number}/reviews`, '--input', '-'],
      JSON.stringify(payload)
    );
    console.log(JSON.stringify({ status: 'posted', review: result }));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
