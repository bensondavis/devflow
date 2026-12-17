import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCurrentUser, parseArgs } from './gh.ts';
import { getWorkspacePaths, initWorkspace } from './workspace.ts';

export interface ChannelFilter {
  id?: string;
  name: string;
}

export interface EmojiReactions {
  reviewing: string;
  approved: string;
  commented: string;
}

export interface ProcessedMessageRecord {
  key: string;
  channelId?: string;
  messageTs?: string;
  prUrl: string;
  repo: string;
  prNumber: number;
  author?: string;
  headSha?: string;
  status: 'reviewing' | 'approved' | 'commented' | 'skipped';
  updatedAt: string;
}

export interface AutoReviewConfig {
  version: 1;
  enabled: boolean;
  platform: string;
  interval: string;
  channels: ChannelFilter[];
  users: string[];
  repos: string[];
  ignoreSelf: boolean;
  autoApprove: boolean;
  emojis: EmojiReactions;
  processed: Record<string, ProcessedMessageRecord>;
  updatedAt: string;
}

export interface ParsedPrRef {
  url: string;
  owner: string;
  repo: string;
  fullRepo: string;
  prNumber: number;
}

const DEFAULT_EMOJIS: EmojiReactions = {
  reviewing: 'eyes',
  approved: 'white_check_mark',
  commented: 'speech_balloon',
};

export function getAutoReviewPath(baseDir?: string): string {
  return path.join(getWorkspacePaths(baseDir).workspaceRoot, 'auto-review.json');
}

export function createDefaultAutoReviewConfig(): AutoReviewConfig {
  return {
    version: 1,
    enabled: false,
    platform: 'slack',
    interval: '5m',
    channels: [],
    users: [],
    repos: [],
    ignoreSelf: true,
    autoApprove: true,
    emojis: { ...DEFAULT_EMOJIS },
    processed: {},
    updatedAt: new Date().toISOString(),
  };
}

export function loadAutoReviewConfig(baseDir?: string): AutoReviewConfig {
  const filePath = getAutoReviewPath(baseDir);
  if (!fs.existsSync(filePath)) return createDefaultAutoReviewConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<AutoReviewConfig>;
    return {
      version: 1,
      enabled: Boolean(raw.enabled),
      platform: raw.platform || 'slack',
      interval: raw.interval || '5m',
      channels: Array.isArray(raw.channels) ? raw.channels : [],
      users: Array.isArray(raw.users) ? raw.users : [],
      repos: Array.isArray(raw.repos) ? raw.repos : [],
      ignoreSelf: typeof raw.ignoreSelf === 'boolean' ? raw.ignoreSelf : true,
      autoApprove: typeof raw.autoApprove === 'boolean' ? raw.autoApprove : true,
      emojis: {
        reviewing: raw.emojis?.reviewing || DEFAULT_EMOJIS.reviewing,
        approved: raw.emojis?.approved || DEFAULT_EMOJIS.approved,
        commented: raw.emojis?.commented || DEFAULT_EMOJIS.commented,
      },
      processed: raw.processed && typeof raw.processed === 'object' ? raw.processed : {},
      updatedAt: raw.updatedAt || new Date().toISOString(),
    };
  } catch {
    return createDefaultAutoReviewConfig();
  }
}

export function saveAutoReviewConfig(cfg: AutoReviewConfig, baseDir?: string): void {
  const filePath = getAutoReviewPath(baseDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  cfg.updatedAt = new Date().toISOString();

  const entries = Object.entries(cfg.processed);
  if (entries.length > 200) {
    entries.sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt));
    cfg.processed = Object.fromEntries(entries.slice(0, 200));
  }

  fs.writeFileSync(filePath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

export function parseChannelList(raw: string): ChannelFilter[] {
  const out: ChannelFilter[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const colonIdx = part.indexOf(':');
    let name = part;
    let id: string | undefined;
    if (colonIdx !== -1) {
      const a = part.slice(0, colonIdx).trim();
      const b = part.slice(colonIdx + 1).trim();
      if (/^[CDG][A-Z0-9]{6,}$/.test(a)) {
        id = a;
        name = b.replace(/^#/, '');
      } else {
        name = a.replace(/^#/, '');
        id = b || undefined;
      }
    } else if (/^[CDG][A-Z0-9]{6,}$/.test(part)) {
      id = part;
      name = part;
    } else {
      name = part.replace(/^#/, '');
    }
    const key = (id || name).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...(id ? { id } : {}), name });
  }
  return out;
}

export function parseCsvTokens(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim().replace(/^@/, ''))
    .filter(Boolean);
}

export function parsePrReferences(text: string): ParsedPrRef[] {
  const results: ParsedPrRef[] = [];
  const seen = new Set<string>();

  const urlRegex = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
  for (const m of text.matchAll(urlRegex)) {
    const owner = m[1];
    const repo = m[2];
    const prNumber = Number(m[3]);
    const fullRepo = `${owner}/${repo}`;
    const key = `${fullRepo.toLowerCase()}#${prNumber}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({
        url: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        owner,
        repo,
        fullRepo,
        prNumber,
      });
    }
  }

  const shortRegex = /\b([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)\b/g;
  for (const m of text.matchAll(shortRegex)) {
    const owner = m[1];
    const repo = m[2];
    const prNumber = Number(m[3]);
    const fullRepo = `${owner}/${repo}`;
    const key = `${fullRepo.toLowerCase()}#${prNumber}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({
        url: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        owner,
        repo,
        fullRepo,
        prNumber,
      });
    }
  }

  return results;
}

function normalizeHandle(raw?: string): string {
  return (raw ?? '').trim().replace(/^[@#]/, '').toLowerCase();
}

export function matchesAutoReviewFilters(
  cfg: AutoReviewConfig,
  candidate: {
    channelId?: string;
    channelName?: string;
    sender?: string;
    prAuthor?: string;
    fullRepo?: string;
    selfLogins?: string[];
  }
): { matched: boolean; reason?: string } {
  if (cfg.channels.length > 0) {
    const candId = (candidate.channelId ?? '').trim().toLowerCase();
    const candName = normalizeHandle(candidate.channelName);
    const channelOk = cfg.channels.some((c) => {
      if (c.id && candId && c.id.toLowerCase() === candId) return true;
      if (c.name && candName && normalizeHandle(c.name) === candName) return true;
      if (c.name && candId && normalizeHandle(c.name) === candId) return true;
      return false;
    });
    if (!channelOk) {
      return { matched: false, reason: 'channel did not match configured filter' };
    }
  }

  if (cfg.ignoreSelf && candidate.selfLogins && candidate.selfLogins.length > 0) {
    const selfSet = new Set(candidate.selfLogins.map((s) => normalizeHandle(s)).filter(Boolean));
    if (
      (candidate.prAuthor && selfSet.has(normalizeHandle(candidate.prAuthor))) ||
      (candidate.sender && selfSet.has(normalizeHandle(candidate.sender)))
    ) {
      return { matched: false, reason: 'authored by self (ignoreSelf=true)' };
    }
  }

  if (cfg.users.length > 0) {
    const userSet = new Set(cfg.users.map((u) => normalizeHandle(u)).filter(Boolean));
    const senderMatch = candidate.sender ? userSet.has(normalizeHandle(candidate.sender)) : false;
    const authorMatch = candidate.prAuthor ? userSet.has(normalizeHandle(candidate.prAuthor)) : false;
    if (!senderMatch && !authorMatch) {
      return { matched: false, reason: 'sender/author did not match configured users filter' };
    }
  }

  if (cfg.repos.length > 0 && candidate.fullRepo) {
    const fullLower = candidate.fullRepo.toLowerCase();
    const shortLower = (candidate.fullRepo.split('/')[1] ?? '').toLowerCase();
    const repoOk = cfg.repos.some((r) => {
      const target = r.trim().toLowerCase();
      return target === fullLower || target === shortLower;
    });
    if (!repoOk) {
      return { matched: false, reason: `repo ${candidate.fullRepo} did not match configured repos filter` };
    }
  }

  return { matched: true };
}

export function shouldReviewMessage(
  cfg: AutoReviewConfig,
  key: string,
  prUrl: string,
  headSha?: string
): { shouldReview: boolean; reason?: string } {
  const byKey = cfg.processed[key];
  if (byKey) {
    if (!headSha || !byKey.headSha || byKey.headSha === headSha) {
      return { shouldReview: false, reason: `already ${byKey.status} for message ${key}` };
    }
  }

  const byPr = Object.values(cfg.processed).find(
    (r) =>
      r.prUrl.toLowerCase() === prUrl.toLowerCase() &&
      (!headSha || !r.headSha || r.headSha === headSha) &&
      (r.status === 'approved' || r.status === 'commented' || r.status === 'reviewing')
  );
  if (byPr) {
    return { shouldReview: false, reason: `PR already ${byPr.status} at current head SHA` };
  }

  return { shouldReview: true };
}

export function renderAutoReviewAgentPrompt(cfg: AutoReviewConfig): string {
  const channelList =
    cfg.channels.length > 0
      ? cfg.channels.map((c) => (c.id && c.id !== c.name ? `#${c.name} (${c.id})` : `#${c.name}`)).join(', ')
      : '(any configured channel)';
  const userList = cfg.users.length > 0 ? cfg.users.map((u) => `@${u}`).join(', ') : '(any user except self)';
  const repoList = cfg.repos.length > 0 ? cfg.repos.join(', ') : '(any repo)';

  return [
    `Run a ${cfg.platform} PR auto-review poll using devflow:`,
    `1. Target channels: ${channelList}`,
    `2. Target users filter: ${userList}`,
    `3. Target repos filter: ${repoList}`,
    `4. Read recent messages in each target channel via the connected ${cfg.platform} MCP/plugin tools.`,
    `5. For any message containing a GitHub PR URL or owner/repo#number, check \`gh pr view\` (skip merged/closed) and run \`auto-review.ts match\` to verify filters + deduplication.`,
    `6. When starting review on a matched PR: react with \`:${cfg.emojis.reviewing}:\` on the message and run \`auto-review.ts mark --status reviewing\`.`,
    `7. Perform the read-only \`/devflow:review\` audit (high-effort \`/code-review\` subagent + \`memory.ts\` rules + MCP context).`,
    `8. If clean${cfg.autoApprove ? ' (auto-approve enabled)' : ' (comment-only)'}: ${cfg.autoApprove ? `approve cleanly via \`threads.ts approve\` and react with \`:${cfg.emojis.approved}:\`` : `react with \`:${cfg.emojis.approved}:\``} and mark \`approved\`. If comments are posted via \`threads.ts post-review\`, react with \`:${cfg.emojis.commented}:\` and mark \`commented\`.`,
  ].join('\n');
}

function summarizeConfig(cfg: AutoReviewConfig, configPath: string, recentLimit: number): Record<string, unknown> {
  const recent = Object.values(cfg.processed)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, recentLimit)
    .map((r) => ({ prUrl: r.prUrl, status: r.status, updatedAt: r.updatedAt }));

  return {
    configPath,
    enabled: cfg.enabled,
    platform: cfg.platform,
    interval: cfg.interval,
    channels: cfg.channels,
    users: cfg.users,
    repos: cfg.repos,
    ignoreSelf: cfg.ignoreSelf,
    autoApprove: cfg.autoApprove,
    emojis: cfg.emojis,
    processedCount: Object.keys(cfg.processed).length,
    ...(recentLimit > 0 ? { recent } : {}),
  };
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const dirOverride = typeof args.dir === 'string' ? args.dir : undefined;
  const verbose = Boolean(args.verbose);

  if (!command || command === 'help') {
    console.log(
      JSON.stringify(
        {
          usage: [
            'auto-review.ts init --channels "#pr-reviews,C01234" [--users "alice,bob" | --users all] [--repos "org/repo"] [--platform slack] [--interval 5m] [--no-approve] [--eyes eyes] [--approved white_check_mark] [--commented speech_balloon] [--enable|--disable]',
            'auto-review.ts status [--verbose]',
            'auto-review.ts match [--channel <idOrName>] [--channel-id <id>] [--sender <user>] [--pr-author <login>] [--key "<channelId:ts>"] [--head-sha <sha>] --text "<message text>"',
            'auto-review.ts mark --key "<channelId:ts>" --pr "<prUrl>" --status reviewing|approved|commented|skipped [--channel-id <id>] [--ts <ts>] [--author <user>] [--head-sha <sha>]',
            'auto-review.ts prompt',
            'auto-review.ts clear-history',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  initWorkspace(dirOverride);

  if (command === 'init' || command === 'config') {
    const cfg = loadAutoReviewConfig(dirOverride);

    if (typeof args.platform === 'string' && args.platform.trim()) {
      cfg.platform = args.platform.trim().toLowerCase();
    }
    if (typeof args.interval === 'string' && args.interval.trim()) {
      cfg.interval = args.interval.trim();
    }
    if (typeof args.channels === 'string') {
      cfg.channels = parseChannelList(args.channels);
    }
    if (typeof args.users === 'string') {
      const trimmed = args.users.trim().toLowerCase();
      cfg.users = trimmed === 'all' || trimmed === '*' || trimmed === 'none' ? [] : parseCsvTokens(args.users);
    }
    if (typeof args.repos === 'string') {
      const trimmed = args.repos.trim().toLowerCase();
      cfg.repos = trimmed === 'all' || trimmed === '*' || trimmed === 'none' ? [] : parseCsvTokens(args.repos);
    }
    if (args['no-approve']) {
      cfg.autoApprove = false;
    } else if (args.approve) {
      cfg.autoApprove = true;
    }
    if (typeof args['ignore-self'] === 'string') {
      cfg.ignoreSelf = args['ignore-self'].toLowerCase() !== 'false';
    }
    if (typeof args.eyes === 'string' && args.eyes.trim()) {
      cfg.emojis.reviewing = args.eyes.trim().replace(/^:|:$/g, '');
    }
    if (typeof args.approved === 'string' && args.approved.trim()) {
      cfg.emojis.approved = args.approved.trim().replace(/^:|:$/g, '');
    }
    if (typeof args.commented === 'string' && args.commented.trim()) {
      cfg.emojis.commented = args.commented.trim().replace(/^:|:$/g, '');
    }

    if (args.disable) {
      cfg.enabled = false;
    } else if (args.enable || cfg.channels.length > 0) {
      cfg.enabled = true;
    }

    saveAutoReviewConfig(cfg, dirOverride);
    const configPath = getAutoReviewPath(dirOverride);
    if (verbose) {
      console.log(JSON.stringify({ status: 'saved', configPath, config: cfg, agentPrompt: renderAutoReviewAgentPrompt(cfg) }, null, 2));
    } else {
      console.log(JSON.stringify({ status: 'saved', ...summarizeConfig(cfg, configPath, 0) }));
    }
    return;
  }

  if (command === 'status' || command === 'show') {
    const cfg = loadAutoReviewConfig(dirOverride);
    const configPath = getAutoReviewPath(dirOverride);
    console.log(
      verbose
        ? JSON.stringify(summarizeConfig(cfg, configPath, 20), null, 2)
        : JSON.stringify(summarizeConfig(cfg, configPath, 5))
    );
    return;
  }

  if (command === 'prompt') {
    const cfg = loadAutoReviewConfig(dirOverride);
    console.log(renderAutoReviewAgentPrompt(cfg));
    return;
  }

  if (command === 'match') {
    const cfg = loadAutoReviewConfig(dirOverride);
    const text = String(args.text || '');
    const channelId = typeof args['channel-id'] === 'string' ? args['channel-id'] : undefined;
    const channelName = typeof args.channel === 'string' ? args.channel : undefined;
    const sender = typeof args.sender === 'string' ? args.sender : undefined;
    const prAuthor = typeof args['pr-author'] === 'string' ? args['pr-author'] : undefined;
    const key = typeof args.key === 'string' ? args.key : `${channelId || channelName || 'unknown'}:${args.ts || ''}`;
    const headSha = typeof args['head-sha'] === 'string' ? args['head-sha'] : undefined;

    let selfLogin = '';
    try {
      selfLogin = getCurrentUser();
    } catch {
      // ignore if gh auth unavailable
    }

    const prs = parsePrReferences(text);
    const prsToReview: Array<ParsedPrRef & { key: string }> = [];
    const skipped: Array<{ pr: string; reason: string }> = [];

    for (const pr of prs) {
      const filterRes = matchesAutoReviewFilters(cfg, {
        channelId,
        channelName,
        sender,
        prAuthor,
        fullRepo: pr.fullRepo,
        selfLogins: selfLogin ? [selfLogin] : [],
      });
      if (!filterRes.matched) {
        skipped.push({ pr: pr.url, reason: filterRes.reason ?? 'filtered out' });
        continue;
      }

      const dedupRes = shouldReviewMessage(cfg, key, pr.url, headSha);
      if (!dedupRes.shouldReview) {
        skipped.push({ pr: pr.url, reason: dedupRes.reason ?? 'already processed' });
        continue;
      }

      prsToReview.push({ ...pr, key });
    }

    console.log(JSON.stringify({ enabled: cfg.enabled, prsFound: prs.length, prsToReview, skipped }));
    return;
  }

  if (command === 'mark') {
    const cfg = loadAutoReviewConfig(dirOverride);
    const key = String(args.key || '').trim();
    const prUrl = String(args.pr || '').trim();
    const status = String(args.status || '').trim() as ProcessedMessageRecord['status'];
    if (!key || !prUrl || !['reviewing', 'approved', 'commented', 'skipped'].includes(status)) {
      throw new Error('--key, --pr, and --status (reviewing|approved|commented|skipped) are required');
    }

    const parsed = parsePrReferences(prUrl)[0];
    cfg.processed[key] = {
      key,
      channelId: typeof args['channel-id'] === 'string' ? args['channel-id'] : undefined,
      messageTs: typeof args.ts === 'string' ? args.ts : undefined,
      prUrl: parsed?.url ?? prUrl,
      repo: parsed?.fullRepo ?? (typeof args.repo === 'string' ? args.repo : ''),
      prNumber: parsed?.prNumber ?? (typeof args['pr-number'] === 'string' ? Number(args['pr-number']) : 0),
      author: typeof args.author === 'string' ? args.author : undefined,
      headSha: typeof args['head-sha'] === 'string' ? args['head-sha'] : undefined,
      status,
      updatedAt: new Date().toISOString(),
    };
    saveAutoReviewConfig(cfg, dirOverride);
    console.log(JSON.stringify({ status: 'marked', key, prUrl: cfg.processed[key].prUrl, state: status }));
    return;
  }

  if (command === 'clear-history') {
    const cfg = loadAutoReviewConfig(dirOverride);
    const cleared = Object.keys(cfg.processed).length;
    cfg.processed = {};
    saveAutoReviewConfig(cfg, dirOverride);
    console.log(JSON.stringify({ status: 'cleared', cleared }));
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
