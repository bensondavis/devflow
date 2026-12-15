import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finishBgJob, loadBgRegistry, reconcileBgJobs, registerBgJob, saveBgRegistry } from './bg.ts';
import { parseArgs } from './gh.ts';
import { discoverIntegrations, discoverIntegrationsAsync, type IntegrationsReport } from './integrations.ts';
import { collectWorkspaceMetrics } from './metrics.ts';
import { approvePlanById, loadAllPlans } from './plans.ts';
import { loadState, saveState, type TaskStatus } from './state.ts';
import { getWorkspacePaths, initWorkspace } from './workspace.ts';

interface UiPidInfo {
  pid: number;
  port: number;
  url: string;
  startedAt: string;
}

const DEFAULT_PORT = 4319;
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const HTML_PATH = path.resolve(path.dirname(SCRIPT_PATH), '..', 'ui', 'index.html');

function getPidFilePath(baseDir?: string): string {
  return path.join(getWorkspacePaths(baseDir).workspaceRoot, 'ui.pid.json');
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readRunningInfo(baseDir?: string): UiPidInfo | null {
  const pidPath = getPidFilePath(baseDir);
  if (!fs.existsSync(pidPath)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as UiPidInfo;
    if (info.pid && isProcessAlive(info.pid)) return info;
  } catch {
    // stale
  }
  return null;
}

function openBrowser(url: string): void {
  if (process.platform === 'darwin') execFile('open', [url], () => {});
  else if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', url], () => {});
  else execFile('xdg-open', [url], () => {});
}

function readAllMemory(memoryDir: string): unknown[] {
  const results: unknown[] = [];
  if (!fs.existsSync(memoryDir)) return results;
  for (const ownerDir of fs.readdirSync(memoryDir, { withFileTypes: true })) {
    if (!ownerDir.isDirectory()) continue;
    const ownerPath = path.join(memoryDir, ownerDir.name);
    for (const file of fs.readdirSync(ownerPath)) {
      if (!file.endsWith('.json')) continue;
      try {
        results.push(JSON.parse(fs.readFileSync(path.join(ownerPath, file), 'utf8')));
      } catch {
        // ignore
      }
    }
  }
  return results;
}

let cachedIntegrations: IntegrationsReport | null = null;
let lastIntegrationsAt = 0;

function getIntegrationsFast(baseDir?: string): IntegrationsReport {
  const cwd = baseDir ? path.dirname(path.resolve(baseDir)) : process.cwd();
  if (!cachedIntegrations) {
    cachedIntegrations = discoverIntegrations(cwd, { includeCli: false });
  }
  if (Date.now() - lastIntegrationsAt > 30000) {
    lastIntegrationsAt = Date.now();
    discoverIntegrationsAsync(cwd).then((r) => { cachedIntegrations = r; }).catch(() => {});
  }
  return cachedIntegrations;
}

function buildSnapshot(baseDir?: string): Record<string, unknown> {
  const workspace = initWorkspace(baseDir);
  const state = loadState(baseDir);
  const plans = loadAllPlans(baseDir);
  const memory = readAllMemory(workspace.memoryDir);
  const integrations = getIntegrationsFast(baseDir);
  const bgJobs = reconcileBgJobs(baseDir);
  const metrics = collectWorkspaceMetrics(baseDir);
  return { ts: new Date().toISOString(), workspace, state, plans, memory, integrations, bgJobs, metrics };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveForeground(port: number, baseDir?: string): void {
  const workspace = initWorkspace(baseDir);
  const pidPath = getPidFilePath(baseDir);
  const clients = new Set<http.ServerResponse>();

  const broadcast = (): void => {
    if (clients.size === 0) return;
    const payload = `data: ${JSON.stringify(buildSnapshot(baseDir))}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  };

  let debounceTimer: NodeJS.Timeout | null = null;
  const scheduleBroadcast = (): void => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(broadcast, 200);
  };

  try {
    fs.watch(workspace.workspaceRoot, { persistent: false }, () => scheduleBroadcast());
  } catch {
    // fallback timer below
  }
  const pollTimer = setInterval(broadcast, 3000);

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(HTML_PATH, 'utf8'));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(buildSnapshot(baseDir)));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(collectWorkspaceMetrics(baseDir)));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify(buildSnapshot(baseDir))}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    const bgDismissMatch = pathname.match(/^\/api\/bg\/([^/]+)\/dismiss$/);
    if (req.method === 'POST' && bgDismissMatch) {
      const id = decodeURIComponent(bgDismissMatch[1]);
      const reg = loadBgRegistry(baseDir);
      for (const j of reg.jobs) {
        if (j.status === 'interrupted' && (id === 'all' || j.id === id)) {
          j.status = 'dismissed';
          j.updatedAt = new Date().toISOString();
        }
      }
      saveBgRegistry(reg, baseDir);
      scheduleBroadcast();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const approveMatch = pathname.match(/^\/api\/plans\/([^/]+)\/approve$/);
    if (req.method === 'POST' && approveMatch) {
      const id = decodeURIComponent(approveMatch[1]);
      try {
        const plan = approvePlanById(id, baseDir);
        scheduleBroadcast();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, plan }));
      } catch (err: unknown) {
        const e = err as { message?: string };
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message ?? 'Plan not found' }));
      }
      return;
    }

    const statusMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/status$/);
    if (req.method === 'POST' && statusMatch) {
      const id = decodeURIComponent(statusMatch[1]);
      const body = JSON.parse((await readBody(req)) || '{}') as { status?: TaskStatus };
      const state = loadState(baseDir);
      const task = state.tasks.find((t) => t.id === id);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Task not found' }));
        return;
      }
      if (body.status) {
        task.status = body.status;
        if (body.status !== 'needs_input' && body.status !== 'error') delete task.needsInputReason;
        task.statusDetail = `Marked as ${body.status} from dashboard`;
        task.updatedAt = new Date().toISOString();
        task.events.push({ ts: task.updatedAt, level: 'info', message: `Status updated to ${body.status} via UI` });
        saveState(state, baseDir);
        scheduleBroadcast();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task }));
      return;
    }

    const delTaskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (req.method === 'DELETE' && delTaskMatch) {
      const id = decodeURIComponent(delTaskMatch[1]);
      const state = loadState(baseDir);
      state.tasks = state.tasks.filter((t) => t.id !== id);
      saveState(state, baseDir);
      scheduleBroadcast();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const delMemMatch = pathname.match(/^\/api\/memory\/([^/]+)\/([^/]+)\/([^/]+)$/);
    if (req.method === 'DELETE' && delMemMatch) {
      const owner = decodeURIComponent(delMemMatch[1]).replace(/[^a-zA-Z0-9._-]/g, '_');
      const repo = decodeURIComponent(delMemMatch[2]).replace(/[^a-zA-Z0-9._-]/g, '_');
      const ruleId = decodeURIComponent(delMemMatch[3]);
      const memPath = path.join(workspace.memoryDir, owner, `${repo}.json`);
      if (fs.existsSync(memPath)) {
        const mem = JSON.parse(fs.readFileSync(memPath, 'utf8')) as {
          rules: Array<{ id: string }>;
          updatedAt: string;
        };
        mem.rules = mem.rules.filter((r) => r.id !== ruleId);
        mem.updatedAt = new Date().toISOString();
        fs.writeFileSync(memPath, `${JSON.stringify(mem, null, 2)}\n`, 'utf8');
        scheduleBroadcast();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const cleanup = (): void => {
    clearInterval(pollTimer);
    try {
      if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);

  const tryListen = (candidatePort: number, retriesLeft: number): void => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && retriesLeft > 0) tryListen(candidatePort + 1, retriesLeft - 1);
      else throw err;
    });
    server.listen(candidatePort, '127.0.0.1', () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : candidatePort;
      const url = `http://127.0.0.1:${boundPort}`;
      const info: UiPidInfo = { pid: process.pid, port: boundPort, url, startedAt: new Date().toISOString() };
      fs.writeFileSync(pidPath, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
      registerBgJob(
        {
          id: 'ui-server',
          kind: 'ui-server',
          label: `Web Dashboard (${url})`,
          command: `bash "${path.join(path.dirname(SCRIPT_PATH), 'run-node.sh')}" "${SCRIPT_PATH}" start --port ${boundPort}`,
          pid: process.pid,
          status: 'running',
          autoRestart: true,
        },
        baseDir
      );
    });
  };

  tryListen(port, 15);
}

async function waitForPidInfo(baseDir: string | undefined, timeoutMs: number): Promise<UiPidInfo | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const info = readRunningInfo(baseDir);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const dirOverride = typeof args.dir === 'string' ? args.dir : undefined;
  const port = Number(args.port || DEFAULT_PORT);

  if (!command || command === 'help') {
    console.log(
      JSON.stringify(
        {
          usage: [
            'ui-server.ts start [--port 4319] [--open] [--dir ./devflow]',
            'ui-server.ts stop [--dir ./devflow]',
            'ui-server.ts status [--dir ./devflow]',
          ],
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'serve') { serveForeground(port, dirOverride); return; }

  if (command === 'status') {
    const info = readRunningInfo(dirOverride);
    console.log(JSON.stringify({ running: Boolean(info), info }, null, 2));
    return;
  }

  if (command === 'stop') {
    const info = readRunningInfo(dirOverride);
    const pidPath = getPidFilePath(dirOverride);
    if (!info) {
      if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
      console.log(JSON.stringify({ status: 'not_running' }));
      return;
    }
    try { process.kill(info.pid, 'SIGTERM'); } catch {}
    if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
    finishBgJob('ui-server', 'completed', dirOverride);
    console.log(JSON.stringify({ status: 'stopped', pid: info.pid, url: info.url }));
    return;
  }

  if (command === 'start') {
    initWorkspace(dirOverride);
    const existing = readRunningInfo(dirOverride);
    if (existing) {
      if (args.open) openBrowser(existing.url);
      console.log(JSON.stringify({ status: 'already_running', ...existing }, null, 2));
      return;
    }

    const childArgs = [SCRIPT_PATH, 'serve', '--port', String(port)];
    if (dirOverride) childArgs.push('--dir', dirOverride);

    const child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: 'ignore',
      cwd: process.cwd(),
    });
    child.unref();

    const info = await waitForPidInfo(dirOverride, 4000);
    if (!info) throw new Error('UI server failed to start within timeout');
    if (args.open) openBrowser(info.url);
    console.log(JSON.stringify({ status: 'started', ...info }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main();
