import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const GIT_UTF8_ARGS = ['-c', 'core.quotepath=false', '-c', 'i18n.logOutputEncoding=utf-8'] as const;

export interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitExecOptions {
  cwd: string;
  timeoutMs?: number;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
}

export class GitCommandError extends Error {
  constructor(
    public readonly args: string[],
    public readonly result: GitExecResult,
  ) {
    super(`git ${args.join(' ')} failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
    this.name = 'GitCommandError';
  }
}

const repoLocks = new Map<string, Promise<unknown>>();

function resolveNativeRealPath(targetPath: string): string {
  let cursor = path.resolve(targetPath);
  const missing: string[] = [];
  while (true) {
    try {
      const realBase = fs.realpathSync.native(cursor);
      return missing.length > 0 ? path.join(realBase, ...missing.reverse()) : realBase;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(targetPath);
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function normalizeRepoKey(repoPath: string): string {
  const canonical = resolveNativeRealPath(repoPath).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeRepoKey(repoPath);
  const prev = repoLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  repoLocks.set(key, next);
  return next.finally(() => {
    if (repoLocks.get(key) === next) {
      repoLocks.delete(key);
    }
  });
}

export function runGit(args: string[], options: GitExecOptions): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...GIT_UTF8_ARGS, ...args],
      {
        cwd: options.cwd,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
        timeout: options.timeoutMs ?? 120_000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          ...(options.env ?? {}),
        },
      },
      (error, stdout, stderr) => {
        const exitCode = error
          ? typeof (error as { code?: number | string }).code === 'number'
            ? ((error as { code: number }).code)
            : 1
          : 0;
        const result: GitExecResult = {
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode,
        };
        if (error && !options.allowFailure) {
          reject(new GitCommandError(args, result));
          return;
        }
        resolve(result);
      },
    );
  });
}

export function shortHash(input: string, length = 6): string {
  return crypto.createHash('sha1').update(input, 'utf8').digest('hex').slice(0, length);
}

export function sanitizeAsciiSegment(input: string, maxLen = 24): string {
  const ascii = input.replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, maxLen);
  if (ascii) return ascii;
  return shortHash(input, 8);
}

export function repoShort4(repoPath: string): string {
  const base = path.basename(path.resolve(repoPath)).replace(/[^a-zA-Z0-9]/g, '');
  if (base) return base.slice(0, 4).toLowerCase();
  return shortHash(path.resolve(repoPath), 4);
}
