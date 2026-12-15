import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execGh, execGit, parseArgs } from './gh.ts';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');

function bumpSemver(current: string, level: 'patch' | 'minor' | 'major'): string {
  const [maj = 0, min = 0, pat = 0] = current.split('.').map((n) => Number(n) || 0);
  if (level === 'major') return `${maj + 1}.0.0`;
  if (level === 'minor') return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${pat + 1}`;
}

function syncVersionFiles(nextVersion?: string, level: 'patch' | 'minor' | 'major' = 'patch', repoSlug?: string): {
  prevVersion: string;
  version: string;
} {
  const pluginPath = path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json');
  const mktPath = path.join(PLUGIN_ROOT, '.claude-plugin', 'marketplace.json');
  const pkgPath = path.join(PLUGIN_ROOT, 'package.json');

  const plugin = JSON.parse(fs.readFileSync(pluginPath, 'utf8')) as Record<string, unknown>;
  const prevVersion = String(plugin.version || '0.1.0');
  const version = nextVersion || bumpSemver(prevVersion, level);

  plugin.version = version;
  if (repoSlug) {
    plugin.repository = `https://github.com/${repoSlug}`;
  }
  fs.writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8');

  const mkt = JSON.parse(fs.readFileSync(mktPath, 'utf8')) as {
    name: string;
    plugins?: Array<Record<string, unknown>>;
  };
  if (Array.isArray(mkt.plugins)) {
    for (const p of mkt.plugins) {
      if (p.name === plugin.name) {
        p.version = version;
      }
    }
  }
  fs.writeFileSync(mktPath, `${JSON.stringify(mkt, null, 2)}\n`, 'utf8');

  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    pkg.version = version;
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }

  return { prevVersion, version };
}

function enableAutoUpdateInSettings(repoSlug: string, settingsPath: string): {
  settingsPath: string;
  backupPath?: string;
  marketplaceName: string;
  pluginKey: string;
  repo: string;
} {
  const mktPath = path.join(PLUGIN_ROOT, '.claude-plugin', 'marketplace.json');
  const pluginPath = path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json');
  const mkt = JSON.parse(fs.readFileSync(mktPath, 'utf8')) as { name: string };
  const plugin = JSON.parse(fs.readFileSync(pluginPath, 'utf8')) as { name: string };
  const marketplaceName = mkt.name || 'devflow-marketplace';
  const pluginKey = `${plugin.name || 'devflow'}@${marketplaceName}`;

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  let cfg: Record<string, unknown> = {};
  let backupPath: string | undefined;
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8').trim();
    if (raw) {
      backupPath = `${settingsPath}.bak-${Date.now()}`;
      fs.copyFileSync(settingsPath, backupPath);
      cfg = JSON.parse(raw) as Record<string, unknown>;
    }
  }

  const extra = (cfg.extraKnownMarketplaces && typeof cfg.extraKnownMarketplaces === 'object'
    ? cfg.extraKnownMarketplaces
    : {}) as Record<string, unknown>;

  extra[marketplaceName] = {
    source: {
      source: 'github',
      repo: repoSlug,
    },
    autoUpdate: true,
  };
  cfg.extraKnownMarketplaces = extra;

  const enabled = (cfg.enabledPlugins && typeof cfg.enabledPlugins === 'object' && !Array.isArray(cfg.enabledPlugins)
    ? cfg.enabledPlugins
    : {}) as Record<string, unknown>;
  enabled[pluginKey] = true;
  cfg.enabledPlugins = enabled;

  fs.writeFileSync(settingsPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  return { settingsPath, backupPath, marketplaceName, pluginKey, repo: repoSlug };
}

function runClaudeBestEffort(args: string[]): { ok: boolean; output: string } {
  try {
    const out = execFileSync('claude', args, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    return { ok: true, output: out };
  } catch (err: unknown) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    return { ok: false, output: (e.stderr || e.stdout || e.message || '').trim() };
  }
}

function detectGithubSlugFromRemote(): string {
  try {
    const remote = execGit(['remote', 'get-url', 'origin'], PLUGIN_ROOT);
    const ssh = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
    if (ssh) return ssh[1];
  } catch {
    // no origin remote yet
  }
  return '';
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (!command || command === 'help') {
    console.log(
      JSON.stringify(
        {
          usage: [
            'publish.ts bump [--level patch|minor|major] [--version x.y.z]',
            'publish.ts push --repo <owner/repo> [--private|--public] [--bump patch|minor|major] [--message "msg"] [--no-settings]',
            'publish.ts enable-autoupdate --repo <owner/repo> [--settings ~/.claude/settings.json]',
            'publish.ts update-now',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'bump') {
    const level = (typeof args.level === 'string' ? args.level : 'patch') as 'patch' | 'minor' | 'major';
    const explicit = typeof args.version === 'string' ? args.version : undefined;
    const res = syncVersionFiles(explicit, level);
    console.log(JSON.stringify({ status: 'bumped', ...res }, null, 2));
    return;
  }

  if (command === 'enable-autoupdate') {
    const repo = String(args.repo || detectGithubSlugFromRemote() || '').trim();
    if (!repo || !repo.includes('/')) {
      throw new Error('--repo <owner/repo> is required');
    }
    const settingsPath =
      typeof args.settings === 'string'
        ? path.resolve(args.settings)
        : path.join(os.homedir(), '.claude', 'settings.json');
    const res = enableAutoUpdateInSettings(repo, settingsPath);
    console.log(JSON.stringify({ status: 'configured', ...res }, null, 2));
    return;
  }

  if (command === 'update-now') {
    const mkt = runClaudeBestEffort(['plugin', 'marketplace', 'update', 'devflow-marketplace']);
    const upd = runClaudeBestEffort(['plugin', 'update', 'devflow@devflow-marketplace']);
    console.log(
      JSON.stringify(
        {
          marketplaceUpdate: mkt,
          pluginUpdate: upd,
          nextStep: 'Run /reload-plugins inside Claude Code (or restart Claude Code) to activate the new version.',
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'push') {
    let repoSlug = String(args.repo || detectGithubSlugFromRemote() || '').trim();
    if (!repoSlug) {
      const ghUser = execGh(['api', 'user', '--jq', '.login']);
      repoSlug = `${ghUser}/devflow-plugin`;
    } else if (!repoSlug.includes('/')) {
      const ghUser = execGh(['api', 'user', '--jq', '.login']);
      repoSlug = `${ghUser}/${repoSlug}`;
    }

    const visibility = args.public ? '--public' : '--private';

    // Ensure git repo exists in PLUGIN_ROOT
    if (!fs.existsSync(path.join(PLUGIN_ROOT, '.git'))) {
      execGit(['init', '-b', 'main'], PLUGIN_ROOT);
    }

    // Optional version bump before pushing
    let bumped: { prevVersion: string; version: string } | null = null;
    if (typeof args.bump === 'string') {
      bumped = syncVersionFiles(undefined, args.bump as 'patch' | 'minor' | 'major', repoSlug);
    } else {
      // Keep repository URL populated in plugin.json without forced bump
      const pluginPath = path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json');
      const plugin = JSON.parse(fs.readFileSync(pluginPath, 'utf8')) as Record<string, unknown>;
      if (plugin.repository !== `https://github.com/${repoSlug}`) {
        plugin.repository = `https://github.com/${repoSlug}`;
        fs.writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8');
      }
    }

    execGit(['add', '-A'], PLUGIN_ROOT);
    const dirty = execGit(['status', '--porcelain'], PLUGIN_ROOT);
    if (dirty) {
      const msg =
        typeof args.message === 'string'
          ? args.message
          : bumped
            ? `chore(release): v${bumped.version}`
            : 'chore: update devflow plugin';
      execGit(['commit', '-m', msg], PLUGIN_ROOT);
    }

    // Create GitHub repo if origin remote doesn't exist yet
    const hasOrigin = (() => {
      try {
        execGit(['remote', 'get-url', 'origin'], PLUGIN_ROOT);
        return true;
      } catch {
        return false;
      }
    })();

    let repoCreated = false;
    if (!hasOrigin) {
      let existsRemote = false;
      try {
        execGh(['repo', 'view', repoSlug, '--json', 'name']);
        existsRemote = true;
      } catch {
        existsRemote = false;
      }

      if (existsRemote) {
        execGit(['remote', 'add', 'origin', `https://github.com/${repoSlug}.git`], PLUGIN_ROOT);
        execGit(['push', '-u', 'origin', 'main'], PLUGIN_ROOT);
      } else {
        execGh(['repo', 'create', repoSlug, visibility, '--source', PLUGIN_ROOT, '--remote', 'origin', '--push']);
        repoCreated = true;
      }
    } else {
      execGit(['push', '-u', 'origin', 'main'], PLUGIN_ROOT);
    }

    // Configure ~/.claude/settings.json with GitHub marketplace + autoUpdate: true
    let settingsResult: ReturnType<typeof enableAutoUpdateInSettings> | null = null;
    if (!args['no-settings']) {
      const settingsPath =
        typeof args.settings === 'string'
          ? path.resolve(args.settings)
          : path.join(os.homedir(), '.claude', 'settings.json');
      settingsResult = enableAutoUpdateInSettings(repoSlug, settingsPath);
    }

    // Switch local Claude marketplace registration to GitHub repo
    const rmOld = runClaudeBestEffort(['plugin', 'marketplace', 'remove', 'devflow-marketplace']);
    const addGh = runClaudeBestEffort(['plugin', 'marketplace', 'add', repoSlug]);
    const installRes = runClaudeBestEffort(['plugin', 'install', 'devflow@devflow-marketplace']);

    console.log(
      JSON.stringify(
        {
          status: 'published',
          repo: repoSlug,
          repoUrl: `https://github.com/${repoSlug}`,
          repoCreated,
          bumped,
          settings: settingsResult,
          claudeCli: { removeOldMarketplace: rmOld, addGithubMarketplace: addGh, installPlugin: installRes },
          nextStep: 'Restart Claude Code (or run /reload-plugins) and verify in /plugin -> Marketplaces -> devflow-marketplace that Auto-update is enabled.',
        },
        null,
        2
      )
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main();
