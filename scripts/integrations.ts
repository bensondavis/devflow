import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './gh.ts';
import { getWorkspacePaths } from './workspace.ts';

export type McpCategory =
  | 'observability'
  | 'communication'
  | 'issue_tracker'
  | 'database'
  | 'browser'
  | 'code_host'
  | 'docs'
  | 'custom_product';

export interface DiscoveredMcpServer {
  name: string;
  transport: string;
  scope: string;
  category: McpCategory;
  targetHint?: string;
}

export interface DiscoveredPlugin {
  name: string;
  source: string;
}

export interface IntegrationsReport {
  superpowers: {
    installed: boolean;
    recommendedSkills: {
      planning: string[];
      debugging: string[];
      implementation: string[];
    };
    installHint: string;
  };
  plugins: DiscoveredPlugin[];
  mcps: DiscoveredMcpServer[];
  mcpUsageHints: Record<string, string[]>;
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function classifyMcp(name: string, targetHint = ''): McpCategory {
  const hay = `${name} ${targetHint}`.toLowerCase();
  if (/datadog|sentry|grafana|prometheus|honeycomb|newrelic|otel|dynatrace|splunk|loki/.test(hay)) {
    return 'observability';
  }
  if (/slack|teams|discord|email|gmail|notion|confluence/.test(hay)) {
    return 'communication';
  }
  if (/jira|linear|asana|shortcut|clickup|youtrack|trello/.test(hay)) {
    return 'issue_tracker';
  }
  if (/postgres|mysql|mongo|redis|supabase|sqlite|prisma|dbhub|bigquery|snowflake/.test(hay)) {
    return 'database';
  }
  if (/playwright|puppeteer|browser|chrome|selenium/.test(hay)) {
    return 'browser';
  }
  if (/github|gitlab|bitbucket/.test(hay)) {
    return 'code_host';
  }
  if (/context7|docs|figma|storybook/.test(hay)) {
    return 'docs';
  }
  return 'custom_product';
}

function extractMcpServersObj(
  obj: unknown,
  scope: string,
  into: Map<string, DiscoveredMcpServer>
): void {
  if (!obj || typeof obj !== 'object') return;
  for (const [name, rawDef] of Object.entries(obj as Record<string, unknown>)) {
    if (!rawDef || typeof rawDef !== 'object') continue;
    const def = rawDef as Record<string, unknown>;
    const transport =
      typeof def.type === 'string'
        ? def.type
        : typeof def.command === 'string'
          ? 'stdio'
          : typeof def.url === 'string'
            ? 'http'
            : 'unknown';

    let targetHint = '';
    if (typeof def.url === 'string') {
      try {
        const u = new URL(def.url);
        targetHint = `${u.protocol}//${u.host}${u.pathname}`;
      } catch {
        targetHint = def.url.split('?')[0];
      }
    } else if (typeof def.command === 'string') {
      targetHint = path.basename(def.command);
    }

    into.set(`${scope}:${name}`, {
      name,
      transport,
      scope,
      category: classifyMcp(name, targetHint),
      targetHint: targetHint || undefined,
    });
  }
}

function discoverPlugins(cwd: string): DiscoveredPlugin[] {
  const home = os.homedir();
  const seen = new Map<string, DiscoveredPlugin>();

  const add = (name: string, source: string): void => {
    const clean = name.trim();
    if (!clean) return;
    if (!seen.has(clean.toLowerCase())) {
      seen.set(clean.toLowerCase(), { name: clean, source });
    }
  };

  const installed = readJsonSafe(path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
  if (installed) {
    const pluginsObj = (installed.plugins ?? installed) as Record<string, unknown>;
    if (pluginsObj && typeof pluginsObj === 'object') {
      for (const key of Object.keys(pluginsObj)) {
        if (key === 'version') continue;
        add(key, '~/.claude/plugins/installed_plugins.json');
      }
    }
  }

  const settingsCandidates = [
    path.join(home, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.local.json'),
  ];
  for (const filePath of settingsCandidates) {
    const cfg = readJsonSafe(filePath);
    if (!cfg) continue;
    const enabled = cfg.enabledPlugins;
    if (enabled && typeof enabled === 'object' && !Array.isArray(enabled)) {
      for (const [k, v] of Object.entries(enabled as Record<string, unknown>)) {
        if (v !== false) add(k, filePath);
      }
    } else if (Array.isArray(enabled)) {
      for (const item of enabled) {
        if (typeof item === 'string') add(item, filePath);
      }
    }
  }

  const cacheDir = path.join(home, '.claude', 'plugins', 'cache');
  if (fs.existsSync(cacheDir)) {
    try {
      for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
        if (entry.isDirectory()) add(entry.name, '~/.claude/plugins/cache');
      }
    } catch {
      // ignore
    }
  }

  return [...seen.values()];
}

function discoverMcpsFromFiles(cwd: string): Map<string, DiscoveredMcpServer> {
  const home = os.homedir();
  const map = new Map<string, DiscoveredMcpServer>();

  const claudeJson = readJsonSafe(path.join(home, '.claude.json'));
  if (claudeJson) {
    extractMcpServersObj(claudeJson.mcpServers, 'user (~/.claude.json)', map);
    const projects = claudeJson.projects as Record<string, Record<string, unknown>> | undefined;
    if (projects && typeof projects === 'object') {
      const resolvedCwd = path.resolve(cwd);
      for (const [projPath, projCfg] of Object.entries(projects)) {
        if (path.resolve(projPath) === resolvedCwd || resolvedCwd.startsWith(path.resolve(projPath))) {
          extractMcpServersObj(projCfg?.mcpServers, `local (${path.basename(projPath)})`, map);
        }
      }
    }
  }

  const cwdMcp = readJsonSafe(path.join(cwd, '.mcp.json'));
  if (cwdMcp) {
    extractMcpServersObj(cwdMcp.mcpServers ?? cwdMcp, 'project (.mcp.json)', map);
  }

  const reposDir = getWorkspacePaths(undefined, cwd).reposDir;
  if (fs.existsSync(reposDir)) {
    try {
      for (const org of fs.readdirSync(reposDir, { withFileTypes: true })) {
        if (!org.isDirectory()) continue;
        const orgPath = path.join(reposDir, org.name);
        for (const repo of fs.readdirSync(orgPath, { withFileTypes: true })) {
          if (!repo.isDirectory()) continue;
          const repoMcp = readJsonSafe(path.join(orgPath, repo.name, '.mcp.json'));
          if (repoMcp) {
            extractMcpServersObj(repoMcp.mcpServers ?? repoMcp, `repo (${org.name}/${repo.name})`, map);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return map;
}

function mergeCliOutput(out: string, map: Map<string, DiscoveredMcpServer>): void {
  for (const line of out.split('\n')) {
    const m = line.match(/^([a-zA-Z0-9._-]+):\s+(.+)$/);
    if (!m) continue;
    const name = m[1];
    const exists = [...map.values()].some((s) => s.name === name);
    if (!exists) {
      map.set(`cli:${name}`, {
        name,
        transport: /https?:\/\//.test(m[2]) ? 'http' : 'stdio',
        scope: 'claude mcp list',
        category: classifyMcp(name, m[2]),
      });
    }
  }
}

function finalizeReport(plugins: DiscoveredPlugin[], map: Map<string, DiscoveredMcpServer>): IntegrationsReport {
  const dedup = new Map<string, DiscoveredMcpServer>();
  for (const s of map.values()) dedup.set(s.name, s);
  const mcps = [...dedup.values()];

  const hasSuperpowers = plugins.some((p) => p.name.toLowerCase().includes('superpowers'));
  const byCategory: Record<string, string[]> = {};
  for (const m of mcps) {
    if (!byCategory[m.category]) byCategory[m.category] = [];
    byCategory[m.category].push(m.name);
  }

  return {
    superpowers: {
      installed: hasSuperpowers,
      recommendedSkills: {
        planning: ['superpowers:brainstorming', 'superpowers:writing-plans'],
        debugging: ['superpowers:systematic-debugging', 'superpowers:verification-before-completion'],
        implementation: [
          'superpowers:test-driven-development',
          'superpowers:verification-before-completion',
        ],
      },
      installHint: '/plugin install superpowers@claude-plugins-official',
    },
    plugins,
    mcps,
    mcpUsageHints: byCategory,
  };
}

export function discoverIntegrations(
  cwd = process.cwd(),
  options: { includeCli?: boolean } = {}
): IntegrationsReport {
  const plugins = discoverPlugins(cwd);
  const map = discoverMcpsFromFiles(cwd);

  if (options.includeCli) {
    try {
      const out = execFileSync('claude', ['mcp', 'list'], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      mergeCliOutput(out, map);
    } catch {
      // ignore if claude CLI unavailable or timed out
    }
  }

  return finalizeReport(plugins, map);
}

export function discoverIntegrationsAsync(cwd = process.cwd()): Promise<IntegrationsReport> {
  const plugins = discoverPlugins(cwd);
  const map = discoverMcpsFromFiles(cwd);

  return new Promise((resolve) => {
    execFile(
      'claude',
      ['mcp', 'list'],
      { encoding: 'utf8', timeout: 2500 },
      (err, stdout) => {
        if (!err && stdout) {
          mergeCliOutput(stdout.trim(), map);
        }
        resolve(finalizeReport(plugins, map));
      }
    );
  });
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const cwd = typeof args.cwd === 'string' ? path.resolve(args.cwd) : process.cwd();
  const fast = Boolean(args.fast);

  if (command === 'help') {
    console.log(JSON.stringify({ usage: ['integrations.ts discover [--cwd path] [--fast]'] }, null, 2));
    return;
  }

  console.log(JSON.stringify(discoverIntegrations(cwd, { includeCli: !fast }), null, 2));
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
