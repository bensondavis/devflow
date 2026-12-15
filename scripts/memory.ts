import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from './gh.ts';

export type ExclusionSignal = 'wont_do_reply' | 'thumbs_down' | 'confused' | 'dismissed';

export interface MemoryRule {
  id: string;
  pattern: string;
  category: string;
  fileGlob: string;
  signal: ExclusionSignal;
  reason: string;
  exampleComment?: string;
  author?: string;
  learnedAt: string;
  hitCount: number;
}

export interface AuthorPreference {
  thumbsDown: number;
  thumbsUp: number;
  wontDo: number;
  notes: string[];
}

export interface RepoMemory {
  repo: string;
  updatedAt: string;
  rules: MemoryRule[];
  authorPreferences: Record<string, AuthorPreference>;
}

function resolveMemoryRoot(overrideDir?: string): string {
  if (overrideDir) return path.resolve(overrideDir);
  const localWorkspaceMemory = path.join(process.cwd(), 'devflow', 'memory');
  const localWorkspaceConfig = path.join(process.cwd(), 'devflow', 'workspace.json');
  if (fs.existsSync(localWorkspaceMemory) || fs.existsSync(localWorkspaceConfig)) return localWorkspaceMemory;
  return path.join(os.homedir(), '.claude', 'devflow-memory');
}

function memoryFilePath(fullRepo: string, memoryRoot: string): string {
  const [owner, repo] = fullRepo.split('/');
  if (!owner || !repo) throw new Error(`Invalid repo "${fullRepo}". Expected "owner/repo".`);
  return path.join(memoryRoot, owner.replace(/[^a-zA-Z0-9._-]/g, '_'), `${repo.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
}

function loadMemory(fullRepo: string, memoryRoot: string): RepoMemory {
  const filePath = memoryFilePath(fullRepo, memoryRoot);
  if (!fs.existsSync(filePath)) return { repo: fullRepo, updatedAt: new Date().toISOString(), rules: [], authorPreferences: {} };
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as RepoMemory;
}

function saveMemory(mem: RepoMemory, memoryRoot: string): void {
  const filePath = memoryFilePath(mem.repo, memoryRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  mem.updatedAt = new Date().toISOString();
  fs.writeFileSync(filePath, `${JSON.stringify(mem, null, 2)}\n`, 'utf8');
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::GLOBSTAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::GLOBSTAR::/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function matchesAnyFile(glob: string, files: string[]): boolean {
  if (!glob || glob === '**/*' || glob === '*' || files.length === 0) return true;
  const regex = globToRegex(glob);
  return files.some((f) => regex.test(f));
}

function listAllMemories(memoryRoot: string): RepoMemory[] {
  const all: RepoMemory[] = [];
  if (!fs.existsSync(memoryRoot)) return all;
  for (const ownerDir of fs.readdirSync(memoryRoot, { withFileTypes: true })) {
    if (!ownerDir.isDirectory()) continue;
    const ownerPath = path.join(memoryRoot, ownerDir.name);
    for (const file of fs.readdirSync(ownerPath)) {
      if (!file.endsWith('.json')) continue;
      try { all.push(JSON.parse(fs.readFileSync(path.join(ownerPath, file), 'utf8')) as RepoMemory); } catch {}
    }
  }
  return all;
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const repo = String(args.repo || '');
  const memoryRoot = resolveMemoryRoot(typeof args['memory-dir'] === 'string' ? args['memory-dir'] : undefined);

  if (!command || command === 'help') {
    console.log(JSON.stringify({ memoryRoot, usage: ['memory.ts query --repo owner/repo [--files a.ts,b.ts]', 'memory.ts add --repo owner/repo --pattern slug --reason "text"', 'memory.ts reaction --repo owner/repo --author user --type thumbs_down|thumbs_up|wont_do', 'memory.ts list [--repo owner/repo]', 'memory.ts remove --repo owner/repo --id mem-001'] }));
    return;
  }

  if (command === 'list' && !repo) {
    console.log(JSON.stringify({ memoryRoot, repos: listAllMemories(memoryRoot) }, null, 2));
    return;
  }
  if (!repo) throw new Error('--repo <owner/repo> is required');

  const mem = loadMemory(repo, memoryRoot);

  if (command === 'query') {
    const filesRaw = typeof args.files === 'string' ? args.files : '';
    const files = filesRaw ? filesRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const matchingRules = mem.rules.filter((r) => matchesAnyFile(r.fileGlob, files));
    for (const rule of matchingRules) rule.hitCount += 1;
    if (matchingRules.length > 0) saveMemory(mem, memoryRoot);
    console.log(JSON.stringify({ repo: mem.repo, memoryRoot, ruleCount: matchingRules.length, rules: matchingRules, authorPreferences: mem.authorPreferences }, null, 2));
    return;
  }

  if (command === 'add') {
    const pattern = String(args.pattern || '').trim();
    const reason = String(args.reason || '').trim();
    const category = String(args.category || 'general').trim();
    const signal = String(args.signal || 'wont_do_reply').trim() as ExclusionSignal;
    const fileGlob = String(args['file-glob'] || '**/*').trim();
    const author = typeof args.author === 'string' ? args.author.trim() : undefined;
    const exampleComment = typeof args.example === 'string' ? args.example.trim() : undefined;
    if (!pattern || !reason) throw new Error('--pattern and --reason are required');

    const existing = mem.rules.find((r) => r.pattern.toLowerCase() === pattern.toLowerCase() && r.fileGlob === fileGlob);
    if (existing) {
      existing.reason = reason;
      existing.signal = signal;
      existing.learnedAt = new Date().toISOString();
      if (author) existing.author = author;
      if (exampleComment) existing.exampleComment = exampleComment;
      saveMemory(mem, memoryRoot);
      console.log(JSON.stringify({ status: 'updated', memoryRoot, rule: existing }));
      return;
    }

    const rule: MemoryRule = {
      id: `mem-${String(mem.rules.length + 1).padStart(3, '0')}`,
      pattern, category, fileGlob, signal, reason, exampleComment, author,
      learnedAt: new Date().toISOString(), hitCount: 0,
    };
    mem.rules.push(rule);
    saveMemory(mem, memoryRoot);
    console.log(JSON.stringify({ status: 'added', memoryRoot, rule }));
    return;
  }

  if (command === 'reaction') {
    const author = String(args.author || '').trim();
    const type = String(args.type || '').trim();
    const note = typeof args.note === 'string' ? args.note.trim() : '';
    if (!author || !type) throw new Error('--author and --type are required');
    if (!mem.authorPreferences[author]) mem.authorPreferences[author] = { thumbsDown: 0, thumbsUp: 0, wontDo: 0, notes: [] };
    const pref = mem.authorPreferences[author];
    if (type === 'thumbs_down') pref.thumbsDown += 1;
    if (type === 'thumbs_up') pref.thumbsUp += 1;
    if (type === 'wont_do') pref.wontDo += 1;
    if (note && !pref.notes.includes(note)) pref.notes.push(note);
    saveMemory(mem, memoryRoot);
    console.log(JSON.stringify({ status: 'recorded', memoryRoot, author, preference: pref }));
    return;
  }

  if (command === 'list') { console.log(JSON.stringify({ memoryRoot, ...mem }, null, 2)); return; }

  if (command === 'remove') {
    const id = String(args.id || '').trim();
    const before = mem.rules.length;
    mem.rules = mem.rules.filter((r) => r.id !== id);
    saveMemory(mem, memoryRoot);
    console.log(JSON.stringify({ status: 'removed', removedCount: before - mem.rules.length }));
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

main();
