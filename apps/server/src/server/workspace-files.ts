import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.turbo',
  'coverage',
  '.next',
  'build',
]);

const MAX_FALLBACK_FILES = 20_000;

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  dir: string;
}

export interface ListProjectFilesOptions {
  query?: string;
  limit?: number;
}

function normalizeRelativePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const posix = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!posix || posix.startsWith('/') || /^[a-zA-Z]:/u.test(posix)) {
    return null;
  }
  const segments = posix.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return null;
  }
  return posix;
}

function isWithinRoot(rootResolved: string, relativePosix: string): boolean {
  const target = path.resolve(rootResolved, relativePosix);
  const rel = path.relative(rootResolved, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

async function listFilesViaGit(rootResolved: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard'],
      {
        cwd: rootResolved,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );
    const lines = stdout.split(/\r?\n/u);
    const results: string[] = [];
    for (const line of lines) {
      const normalized = normalizeRelativePath(line);
      if (normalized && isWithinRoot(rootResolved, normalized)) {
        results.push(normalized);
      }
    }
    return results;
  } catch {
    return null;
  }
}

async function listFilesViaWalk(rootResolved: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(currentDir: string, prefix: string): Promise<void> {
    if (results.length >= MAX_FALLBACK_FILES) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_FALLBACK_FILES) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        await walk(path.join(currentDir, entry.name), nextPrefix);
      } else if (entry.isFile()) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const normalized = normalizeRelativePath(rel);
        if (normalized && isWithinRoot(rootResolved, normalized)) {
          results.push(normalized);
        }
      }
    }
  }

  await walk(rootResolved, '');
  return results;
}

function toEntry(relPath: string): WorkspaceFileEntry {
  const slashIdx = relPath.lastIndexOf('/');
  if (slashIdx === -1) {
    return { path: relPath, name: relPath, dir: '' };
  }
  return {
    path: relPath,
    name: relPath.slice(slashIdx + 1),
    dir: relPath.slice(0, slashIdx),
  };
}

function scoreMatch(entry: WorkspaceFileEntry, queryLower: string): number {
  const nameLower = entry.name.toLowerCase();
  const pathLower = entry.path.toLowerCase();
  if (nameLower === queryLower) return 0;
  if (nameLower.startsWith(queryLower)) return 1;
  if (nameLower.includes(queryLower)) return 2;
  if (pathLower.startsWith(queryLower)) return 3;
  if (pathLower.includes(queryLower)) return 4;
  return -1;
}

/**
 * 安全检索项目仓库内相对路径文件（支持 Windows 中文路径与空格，绝不越界或泄露绝对盘符）。
 */
export async function listProjectFiles(
  repoPath: string,
  options: ListProjectFilesOptions = {},
): Promise<WorkspaceFileEntry[]> {
  const rootResolved = path.resolve(repoPath);
  try {
    const stat = await fs.stat(rootResolved);
    if (!stat.isDirectory()) return [];
  } catch {
    return [];
  }

  const rawLimit = options.limit ?? 40;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 40;
  const queryLower = (options.query ?? '').trim().replace(/\\/g, '/').toLowerCase();

  const gitFiles = await listFilesViaGit(rootResolved);
  const allPaths = gitFiles ?? (await listFilesViaWalk(rootResolved));

  const uniquePaths = [...new Set(allPaths)];
  const entries = uniquePaths.map(toEntry);

  if (!queryLower) {
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return entries.slice(0, limit);
  }

  const scored: Array<{ entry: WorkspaceFileEntry; score: number }> = [];
  for (const entry of entries) {
    const score = scoreMatch(entry, queryLower);
    if (score >= 0) {
      scored.push({ entry, score });
    }
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.entry.name.length !== b.entry.name.length) {
      return a.entry.name.length - b.entry.name.length;
    }
    if (a.entry.path.length !== b.entry.path.length) {
      return a.entry.path.length - b.entry.path.length;
    }
    return a.entry.path.localeCompare(b.entry.path);
  });

  return scored.slice(0, limit).map((item) => item.entry);
}
