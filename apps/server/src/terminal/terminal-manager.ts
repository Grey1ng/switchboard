import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodePtySpawn, type IPtyForkOptions } from 'node-pty';
import type {
  TerminalCwdScope,
  TerminalSessionInfo,
  TerminalShellKind,
  TerminalWsServerFrame,
} from '@switchboard/contracts';

export interface PtyProcessLike {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
}

export type PtySpawner = (
  file: string,
  args: string[],
  options: IPtyForkOptions,
) => PtyProcessLike;

export interface TerminalManagerOptions {
  maxBufferBytes?: number;
  ptySpawner?: PtySpawner;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}

export interface TerminalCreateSessionInput {
  projectId: string;
  runId?: string;
  taskId?: string;
  title?: string;
  cwd: string;
  cwdScope: TerminalCwdScope;
  shell?: TerminalShellKind;
  cols?: number;
  rows?: number;
}

interface InternalSession {
  info: TerminalSessionInfo;
  pty: PtyProcessLike;
  chunks: string[];
  bufferBytes: number;
  maxBufferBytes: number;
  listeners: Set<(frame: TerminalWsServerFrame) => void>;
  exited: boolean;
  subscriptions: Array<{ dispose(): void }>;
  closePromise: Promise<void> | null;
}

const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024;
const EXIT_WAIT_TIMEOUT_MS = 2000;
const POWERSHELL_UTF8_INIT =
  '[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); chcp 65001 > $null';

function clampDimension(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

export function findExecutableOnPath(
  exeName: string,
  pathEnv: string | undefined,
): string | null {
  if (!pathEnv) return null;
  const candidates = [exeName];
  if (!/\.(exe|cmd|bat)$/iu.test(exeName)) {
    candidates.unshift(`${exeName}.exe`);
  }
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/gu, '');
    if (!dir) continue;
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {
        // 忽略无权限目录
      }
    }
  }
  return null;
}

export function resolveShellCommand(
  shellKind: TerminalShellKind = 'auto',
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): { file: string; args: string[]; display: string } {
  if (platform !== 'win32') {
    const file = shellKind === 'auto' ? env.SHELL || '/bin/sh' : '/bin/sh';
    return { file, args: [], display: path.basename(file) };
  }

  let resolvedKind: Exclude<TerminalShellKind, 'auto'> = 'powershell';
  let file = 'powershell.exe';

  if (shellKind === 'cmd') {
    resolvedKind = 'cmd';
    file = env.COMSPEC || 'cmd.exe';
  } else if (shellKind === 'pwsh') {
    resolvedKind = 'pwsh';
    file = findExecutableOnPath('pwsh.exe', env.PATH) ?? 'pwsh.exe';
  } else if (shellKind === 'powershell') {
    resolvedKind = 'powershell';
    file = findExecutableOnPath('powershell.exe', env.PATH) ?? 'powershell.exe';
  } else {
    const pwsh = findExecutableOnPath('pwsh.exe', env.PATH);
    if (pwsh) {
      resolvedKind = 'pwsh';
      file = pwsh;
    } else {
      resolvedKind = 'powershell';
      file = findExecutableOnPath('powershell.exe', env.PATH) ?? 'powershell.exe';
    }
  }

  if (resolvedKind === 'cmd') {
    return { file, args: ['/K', 'chcp 65001>nul'], display: 'cmd.exe' };
  }
  return { file, args: ['-NoLogo', '-NoExit', '-Command', POWERSHELL_UTF8_INIT], display: file };
}

function tailUtf8Safe(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let result = '';
  let used = 0;
  const chars = Array.from(input);
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i]!;
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    result = ch + result;
    used += size;
  }
  return result;
}

function normalizeDir(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/u, '');
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export class TerminalManager {
  private readonly sessions = new Map<string, InternalSession>();
  private readonly maxBufferBytes: number;
  private readonly ptySpawner: PtySpawner;
  private readonly platform: NodeJS.Platform;
  private readonly env: Record<string, string | undefined>;

  constructor(options: TerminalManagerOptions = {}) {
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.ptySpawner =
      options.ptySpawner ?? ((file, args, opts) => nodePtySpawn(file, args, opts) as unknown as PtyProcessLike);
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
  }

  createSession(input: TerminalCreateSessionInput): TerminalSessionInfo {
    if (!fs.existsSync(input.cwd) || !fs.statSync(input.cwd).isDirectory()) {
      throw new Error(`终端目录不存在或不是目录: ${input.cwd}`);
    }
    const cols = clampDimension(input.cols, 100, 20, 400);
    const rows = clampDimension(input.rows, 28, 5, 200);
    const shellKind = input.shell ?? 'auto';
    const resolved = resolveShellCommand(shellKind, this.platform, this.env);

    const pty = this.ptySpawner(resolved.file, resolved.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: input.cwd,
      env: {
        ...this.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        PYTHONUTF8: '1',
      } as Record<string, string>,
    });

    const now = new Date().toISOString();
    const id = `term-${crypto.randomUUID().slice(0, 8)}`;
    const info: TerminalSessionInfo = {
      id,
      projectId: input.projectId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      title: input.title?.trim() || (input.cwdScope === 'worktree' ? 'Worktree 终端' : '主目录终端'),
      cwd: input.cwd,
      cwdScope: input.cwdScope,
      shell: resolved.display,
      cols,
      rows,
      status: 'RUNNING',
      createdAt: now,
      lastActivityAt: now,
    };

    const session: InternalSession = {
      info,
      pty,
      chunks: [],
      bufferBytes: 0,
      maxBufferBytes: this.maxBufferBytes,
      listeners: new Set(),
      exited: false,
      subscriptions: [],
      closePromise: null,
    };

    session.subscriptions.push(
      pty.onData((data) => {
        if (this.sessions.get(id) !== session) return;
        this.pushOutput(session, data);
        session.info.lastActivityAt = new Date().toISOString();
        this.broadcast(session, { type: 'output', data });
      }),
    );
    session.subscriptions.push(
      pty.onExit((event) => {
        if (session.exited) return;
        session.exited = true;
        session.info.status = 'EXITED';
        session.info.exitCode = event.exitCode ?? null;
        session.info.lastActivityAt = new Date().toISOString();
        this.broadcast(session, {
          type: 'exit',
          exitCode: event.exitCode ?? null,
          ...(event.signal !== undefined ? { signal: event.signal } : {}),
        });
      }),
    );

    this.sessions.set(id, session);
    return { ...info };
  }

  listSessions(filter?: {
    projectId?: string;
    runId?: string;
    taskId?: string;
  }): TerminalSessionInfo[] {
    const result: TerminalSessionInfo[] = [];
    for (const session of this.sessions.values()) {
      if (filter?.projectId && session.info.projectId !== filter.projectId) continue;
      if (filter?.runId && session.info.runId !== filter.runId) continue;
      if (filter?.taskId && session.info.taskId !== filter.taskId) continue;
      result.push({ ...session.info });
    }
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getSession(id: string): TerminalSessionInfo | undefined {
    const session = this.sessions.get(id);
    return session ? { ...session.info } : undefined;
  }

  attach(
    id: string,
    listener: (frame: TerminalWsServerFrame) => void,
  ): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    session.listeners.add(listener);
    listener({
      type: 'snapshot',
      session: { ...session.info },
      data: session.chunks.join(''),
    });
    return () => {
      session.listeners.delete(listener);
    };
  }

  write(id: string, data: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.exited || session.info.status !== 'RUNNING') return false;
    try {
      session.pty.write(data);
      session.info.lastActivityAt = new Date().toISOString();
      return true;
    } catch {
      return false;
    }
  }

  resize(id: string, cols: number, rows: number): TerminalSessionInfo | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    const nextCols = clampDimension(cols, session.info.cols, 20, 400);
    const nextRows = clampDimension(rows, session.info.rows, 5, 200);
    session.info.cols = nextCols;
    session.info.rows = nextRows;
    if (!session.exited && session.info.status === 'RUNNING') {
      try {
        session.pty.resize(nextCols, nextRows);
      } catch {
        // 进程正在退出时忽略 resize 异常
      }
    }
    return { ...session.info };
  }

  closeSession(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return Promise.resolve(false);
    if (!session.closePromise) {
      session.closePromise = this.terminateSession(id, session);
    }
    return session.closePromise.then(() => true);
  }

  async closeByWorktree(worktreePath: string): Promise<number> {
    const target = normalizeDir(worktreePath, this.platform);
    const ids = Array.from(this.sessions.entries())
      .filter(([, session]) => {
        const cwd = normalizeDir(session.info.cwd, this.platform);
        return cwd === target || cwd.startsWith(`${target}${path.sep}`);
      })
      .map(([id]) => id);
    await Promise.all(ids.map((id) => this.closeSession(id)));
    return ids.length;
  }

  async closeByTask(taskId: string): Promise<number> {
    const ids = Array.from(this.sessions.entries())
      .filter(([, session]) => session.info.taskId === taskId)
      .map(([id]) => id);
    await Promise.all(ids.map((id) => this.closeSession(id)));
    return ids.length;
  }

  async closeByRun(runId: string): Promise<number> {
    const ids = Array.from(this.sessions.entries())
      .filter(([, session]) => session.info.runId === runId)
      .map(([id]) => id);
    await Promise.all(ids.map((id) => this.closeSession(id)));
    return ids.length;
  }

  async closeByProject(projectId: string): Promise<number> {
    const ids = Array.from(this.sessions.entries())
      .filter(([, session]) => session.info.projectId === projectId)
      .map(([id]) => id);
    await Promise.all(ids.map((id) => this.closeSession(id)));
    return ids.length;
  }

  async disposeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }

  private pushOutput(session: InternalSession, data: string): void {
    if (!data) return;
    session.chunks.push(data);
    session.bufferBytes += Buffer.byteLength(data, 'utf8');
    while (session.bufferBytes > session.maxBufferBytes && session.chunks.length > 1) {
      const removed = session.chunks.shift();
      if (removed !== undefined) {
        session.bufferBytes -= Buffer.byteLength(removed, 'utf8');
      }
    }
    if (session.bufferBytes > session.maxBufferBytes && session.chunks.length === 1) {
      const trimmed = tailUtf8Safe(session.chunks[0]!, session.maxBufferBytes);
      session.chunks[0] = trimmed;
      session.bufferBytes = Buffer.byteLength(trimmed, 'utf8');
    }
  }

  private broadcast(session: InternalSession, frame: TerminalWsServerFrame): void {
    for (const listener of Array.from(session.listeners)) {
      try {
        listener(frame);
      } catch {
        // 单个观察者异常不影响其他挂载者
      }
    }
  }

  private async terminateSession(id: string, session: InternalSession): Promise<void> {
    this.sessions.delete(id);
    session.listeners.clear();

    if (!session.exited) {
      const waitExit = new Promise<void>((resolve) => {
        let settled = false;
        let sub: { dispose(): void } | null = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            sub?.dispose();
          } catch {
            // ignore
          }
          resolve();
        };
        const timer = setTimeout(finish, EXIT_WAIT_TIMEOUT_MS);
        try {
          sub = session.pty.onExit(() => finish());
        } catch {
          finish();
        }
      });

      if (this.platform === 'win32' && session.pty.pid > 0) {
        await new Promise<void>((resolve) => {
          try {
            execFile(
              'taskkill',
              ['/PID', String(session.pty.pid), '/T', '/F'],
              { windowsHide: true, timeout: 4000 },
              () => resolve(),
            );
          } catch {
            resolve();
          }
        });
      }

      try {
        session.pty.kill();
      } catch {
        // 进程已退出时忽略 kill 异常
      }

      await waitExit;
    }

    for (const sub of session.subscriptions.splice(0)) {
      try {
        sub.dispose();
      } catch {
        // ignore
      }
    }
  }
}
