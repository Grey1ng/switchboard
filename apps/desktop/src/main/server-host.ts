import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const READY_LINE_PREFIX = 'SWITCHBOARD_READY:';

export interface ServerReadyPayload {
  baseUrl: string;
  wsUrl: string;
  port: number;
  token: string;
}

export interface ResolvedServerPaths {
  nodeBin: string;
  serverEntry: string;
  webDistDir: string;
}

export interface ResolveServerPathsOptions {
  isPackaged: boolean;
  resourcesPath?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
}

export interface EmbeddedServerHostOptions {
  nodeBin: string;
  serverEntry: string;
  webDistDir?: string;
  preferredPort?: number;
  startupTimeoutMs?: number;
  shutdownGraceMs?: number;
  maxLogLines?: number;
  extraEnv?: Record<string, string | undefined>;
  cwd?: string;
  killTreeFn?: (pid: number) => Promise<void>;
}

export function resolveServerPaths(options: ResolveServerPathsOptions): ResolvedServerPaths {
  if (options.isPackaged) {
    const resourcesPath = options.resourcesPath ?? process.resourcesPath;
    return {
      nodeBin: path.join(resourcesPath, 'node', 'node.exe'),
      serverEntry: path.join(resourcesPath, 'server', 'apps', 'server', 'dist', 'cli.js'),
      webDistDir: path.join(resourcesPath, 'web'),
    };
  }

  const repoRoot = options.repoRoot ?? path.resolve(process.cwd(), '..', '..');
  const env = options.env ?? process.env;
  return {
    nodeBin: env.SWITCHBOARD_NODE_BIN || 'node',
    serverEntry: path.join(repoRoot, 'apps', 'server', 'dist', 'cli.js'),
    webDistDir: path.join(repoRoot, 'apps', 'web', 'dist'),
  };
}

export function parseReadyLine(line: string): ServerReadyPayload | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(READY_LINE_PREFIX)) {
    return null;
  }
  const jsonPart = trimmed.slice(READY_LINE_PREFIX.length).trim();
  if (!jsonPart) {
    return null;
  }
  try {
    const parsed = JSON.parse(jsonPart) as Partial<ServerReadyPayload>;
    if (
      typeof parsed.baseUrl === 'string' &&
      parsed.baseUrl.length > 0 &&
      typeof parsed.wsUrl === 'string' &&
      parsed.wsUrl.length > 0 &&
      typeof parsed.port === 'number' &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return {
        baseUrl: parsed.baseUrl,
        wsUrl: parsed.wsUrl,
        port: parsed.port,
        token: parsed.token,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function redactSensitiveText(text: string, knownSecrets: Iterable<string> = []): string {
  let sanitized = text
    .replace(/("token"\s*:\s*")([^"]*)(")/giu, '$1[REDACTED]$3')
    .replace(/(Access token:\s*)(\S+)/giu, '$1[REDACTED]')
    .replace(/(Bearer\s+)([^\s"']+)/giu, '$1[REDACTED]')
    .replace(/([?&]token=)([^&\s"']+)/giu, '$1[REDACTED]')
    .replace(/(X-Switchboard-Token\s*:\s*)(\S+)/giu, '$1[REDACTED]');

  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  return sanitized;
}

export async function killProcessTree(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000,
      });
    } catch {
      // Ignore if process already exited before taskkill ran.
    }
    return;
  }

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Ignore ESRCH if already exited.
  }
}

export class EmbeddedServerHost {
  private readonly nodeBin: string;
  private readonly serverEntry: string;
  private readonly webDistDir?: string;
  private readonly preferredPort: number;
  private readonly startupTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly maxLogLines: number;
  private readonly extraEnv?: Record<string, string | undefined>;
  private readonly cwd?: string;
  private readonly killTreeFn: (pid: number) => Promise<void>;

  private child: ChildProcess | null = null;
  private readyInfo: ServerReadyPayload | null = null;
  private readonly knownSecrets = new Set<string>();
  private readonly logs: string[] = [];
  private stopPromise: Promise<void> | null = null;
  private exitListeners = new Set<() => void>();

  constructor(options: EmbeddedServerHostOptions) {
    this.nodeBin = options.nodeBin;
    this.serverEntry = options.serverEntry;
    this.webDistDir = options.webDistDir;
    this.preferredPort = options.preferredPort ?? 4310;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.shutdownGraceMs = options.shutdownGraceMs ?? 4_000;
    this.maxLogLines = Math.max(10, options.maxLogLines ?? 200);
    this.extraEnv = options.extraEnv;
    this.cwd = options.cwd;
    this.killTreeFn = options.killTreeFn ?? ((pid) => killProcessTree(pid));
  }

  getConnectionInfo(): ServerReadyPayload | null {
    return this.readyInfo ? { ...this.readyInfo } : null;
  }

  getPid(): number | undefined {
    return this.child?.pid;
  }

  getLogs(): string[] {
    return [...this.logs];
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  private appendLog(prefix: string, rawLine: string): void {
    const clean = redactSensitiveText(rawLine, this.knownSecrets);
    const entry = prefix ? `${prefix} ${clean}` : clean;
    this.logs.push(entry);
    if (this.logs.length > this.maxLogLines) {
      this.logs.splice(0, this.logs.length - this.maxLogLines);
    }
  }

  async start(): Promise<ServerReadyPayload> {
    if (this.readyInfo && this.isRunning()) {
      return { ...this.readyInfo };
    }

    if (!fs.existsSync(this.serverEntry)) {
      throw new Error(
        `未找到 Switchboard 服务端入口文件：${this.serverEntry}。开发模式下请先在仓库根目录执行 pnpm build。`,
      );
    }

    this.stopPromise = null;
    this.readyInfo = null;

    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.extraEnv,
      SWITCHBOARD_PORT: String(this.preferredPort),
      SWITCHBOARD_READY_JSON: '1',
      SWITCHBOARD_EXIT_ON_STDIN_EOF: '1',
    };
    if (this.webDistDir) {
      mergedEnv.SWITCHBOARD_WEB_DIR = this.webDistDir;
    }

    const child = spawn(this.nodeBin, [this.serverEntry], {
      cwd: this.cwd ?? path.dirname(this.serverEntry),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: mergedEnv,
    });
    this.child = child;

    return await new Promise<ServerReadyPayload>((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';

      const finishResolve = (payload: ServerReadyPayload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...payload });
      };

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void this.stop().finally(() => {
          reject(error);
        });
      };

      const timer = setTimeout(() => {
        const recent = this.logs.slice(-10).join('\n');
        finishReject(
          new Error(
            `本地服务端在 ${this.startupTimeoutMs}ms 内未完成握手启动。最近日志：\n${recent || '(无输出)'}`,
          ),
        );
      }, this.startupTimeoutMs);

      const processStdoutLine = (line: string) => {
        const ready = parseReadyLine(line);
        if (ready) {
          this.knownSecrets.add(ready.token);
          this.readyInfo = ready;
          this.appendLog('', line);
          finishResolve(ready);
          return;
        }
        if (line.length > 0) {
          this.appendLog('', line);
        }
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/u);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          processStdoutLine(line);
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderrBuf += chunk;
        const lines = stderrBuf.split(/\r?\n/u);
        stderrBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.length > 0) {
            this.appendLog('[stderr]', line);
          }
        }
      });

      child.once('error', (err) => {
        this.appendLog('[error]', err.message);
        finishReject(new Error(`启动内置 Node 服务端失败：${err.message}`));
      });

      child.once('exit', (code, signal) => {
        if (stdoutBuf.length > 0) {
          processStdoutLine(stdoutBuf);
          stdoutBuf = '';
        }
        if (stderrBuf.length > 0) {
          this.appendLog('[stderr]', stderrBuf);
          stderrBuf = '';
        }
        for (const listener of this.exitListeners) {
          listener();
        }
        this.exitListeners.clear();
        if (!settled) {
          const recent = this.logs.slice(-10).join('\n');
          finishReject(
            new Error(
              `本地服务端在握手完成前异常退出（code=${String(code)}, signal=${String(signal)}）。最近日志：\n${recent || '(无输出)'}`,
            ),
          );
        }
      });
    });
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      this.readyInfo = null;
      return;
    }

    this.stopPromise = (async () => {
      const waitForExit = (timeoutMs: number): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve(true);
            return;
          }
          const onExit = () => {
            clearTimeout(timer);
            this.exitListeners.delete(onExit);
            resolve(true);
          };
          const timer = setTimeout(() => {
            this.exitListeners.delete(onExit);
            resolve(false);
          }, timeoutMs);
          this.exitListeners.add(onExit);
        });

      // 1. Trigger graceful SWITCHBOARD_EXIT_ON_STDIN_EOF=1 shutdown first.
      try {
        child.stdin?.end();
      } catch {
        // Ignore broken pipe
      }

      // On POSIX we can also send catchable SIGTERM; on Windows child.kill('SIGTERM')
      // terminates immediately without running graceful server.close(), so wait for stdin EOF first.
      if (process.platform !== 'win32') {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore if already exited
        }
      }

      const exitedGracefully = await waitForExit(this.shutdownGraceMs);
      if (!exitedGracefully && child.pid) {
        await this.killTreeFn(child.pid);
        await waitForExit(3_000);
      }

      try {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream cleanup errors
      }

      this.child = null;
      this.readyInfo = null;
    })();

    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }
}
