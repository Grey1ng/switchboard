import { EventEmitter } from 'node:events';
import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProviderInstallJobSchema,
  ProviderInstallSpecSchema,
  type CliProviderId,
  type ProviderInstallJob,
  type ProviderInstallVariant,
} from '@switchboard/contracts';
import { isProcessAlive } from '@switchboard/acp-client';
import { ProviderInstallerService } from './provider-installer.js';
import {
  clearSyncWhereCache,
  clearSyncWhereCacheForTest,
  resolveProviderExecutablePath,
} from './provider-health.js';

interface FakeChildHandle {
  child: ChildProcess;
  stdout: EventEmitter;
  stderr: EventEmitter;
  emitClose: (code: number) => void;
}

function makeFakeChild(pid = 987654): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const fake = Object.assign(emitter, { pid, stdout, stderr });
  return {
    child: fake as unknown as ChildProcess,
    stdout,
    stderr,
    emitClose: (code: number) => emitter.emit('close', code),
  };
}

function makeDeferredInstaller(opts?: {
  timeoutMs?: number;
  onInstallSucceeded?: () => void;
  npmCommandResolver?: () => string | undefined;
}) {
  const calls: Array<{ command: string; args: string[]; shell?: boolean }> = [];
  const handles: FakeChildHandle[] = [];
  const installer = new ProviderInstallerService({
    npmCommandResolver: opts?.npmCommandResolver ?? (() => 'npm-test-bin'),
    timeoutMs: opts?.timeoutMs,
    ...(opts?.onInstallSucceeded ? { onInstallSucceeded: opts.onInstallSucceeded } : {}),
    spawnImpl: ((command: string, args: string[], options: { shell?: boolean }) => {
      calls.push({ command, args, shell: options?.shell });
      const handle = makeFakeChild();
      handles.push(handle);
      return handle.child;
    }) as never,
  });
  return { installer, calls, handles };
}

async function waitUntil(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 30));
  }
}

const instances: ProviderInstallerService[] = [];
const track = (svc: ProviderInstallerService): ProviderInstallerService => {
  instances.push(svc);
  return svc;
};

afterEach(async () => {
  while (instances.length) await instances.pop()!.dispose();
});

describe('ProviderInstallerService 官方白名单与档位规格', () => {
  it('返回 11 家规格：9 家 npm 精确包名 + agy/trae manual，Schema 全部通过', () => {
    const specs = track(new ProviderInstallerService()).getInstallSpecs();
    expect(specs).toHaveLength(11);
    for (const spec of specs) expect(ProviderInstallSpecSchema.safeParse(spec).success).toBe(true);

    const byId = Object.fromEntries(specs.map((s) => [s.providerId, s]));
    expect(byId.opencode?.packages).toEqual(['@opencode/cli']);
    expect(byId.gemini?.packages).toEqual(['@google/gemini-cli']);
    expect(byId.dsh?.packages).toEqual(['@deepseek-ai/dsh']);
    expect(byId.qodercli?.packages).toEqual(['@qoder-ai/qodercli']);
    expect(byId.qoderclicn?.packages).toEqual(['@qodercn-ai/qoderclicn']);
    expect(byId.workbuddy?.packages).toEqual(['@tencent-ai/codebuddy-code']);
    expect(byId.doubao?.packages).toEqual(['@bytedance/doubao-cli']);
    expect(byId.claude?.packages).toEqual([
      '@anthropic-ai/claude-code',
      '@zed-industries/claude-agent-acp',
    ]);
    expect(byId.claude?.acpUpgradePackages).toEqual(['@zed-industries/claude-agent-acp']);
    expect(byId.codex?.packages).toEqual(['@openai/codex', '@agentclientprotocol/codex-acp']);
    expect(byId.codex?.acpUpgradePackages).toEqual(['@agentclientprotocol/codex-acp']);
    expect(byId.agy?.method).toBe('manual');
    expect(byId.agy?.downloadUrl).toBeTruthy();
    expect(byId.trae?.method).toBe('manual');
    expect(byId.trae?.downloadUrl).toBe('https://www.trae.cn/');
  });

  it('claude / codex 三档 variant 精确映射包名与命令预览', async () => {
    const { installer, calls } = makeDeferredInstaller();
    track(installer);
    const expected: Record<'claude' | 'codex', Record<ProviderInstallVariant, string[]>> = {
      claude: {
        default: ['@anthropic-ai/claude-code', '@zed-industries/claude-agent-acp'],
        cli_only: ['@anthropic-ai/claude-code'],
        acp_only: ['@zed-industries/claude-agent-acp'],
      },
      codex: {
        default: ['@openai/codex', '@agentclientprotocol/codex-acp'],
        cli_only: ['@openai/codex'],
        acp_only: ['@agentclientprotocol/codex-acp'],
      },
    };
    for (const provider of ['claude', 'codex'] as const) {
      for (const variant of ['default', 'cli_only', 'acp_only'] as const) {
        const job = installer.startInstall(provider, variant);
        expect(job.packages).toEqual(expected[provider][variant]);
        expect(job.commandPreview).toBe(`npm install -g ${expected[provider][variant].join(' ')}`);
        expect(ProviderInstallJobSchema.safeParse(job).success).toBe(true);
        const lastCall = calls[calls.length - 1]!;
        expect(lastCall.args).toEqual([
          'install',
          '-g',
          '--no-audit',
          '--no-fund',
          ...expected[provider][variant],
        ]);
        expect(lastCall.shell).toBe(false);
        installer.cancel(job.id);
      }
    }
  });

  it('拒绝 agy/trae manual、未知引擎、custom-acp 与缺失 npm', () => {
    const { installer, calls } = makeDeferredInstaller();
    track(installer);
    for (const bad of ['agy', 'trae', 'custom-acp:evil', 'not-a-cli'] as unknown as CliProviderId[]) {
      expect(() => installer.startInstall(bad)).toThrow();
    }
    expect(() => installer.startInstall('trae')).toThrow(/不支持 npm 一键安装/u);
    expect(() => installer.startInstall('gemini', 'acp_only')).toThrow(/仅支持 default/u);

    const noNpm = track(
      new ProviderInstallerService({
        npmCommandResolver: () => undefined,
        spawnImpl: (() => {
          throw new Error('must not spawn');
        }) as never,
      }),
    );
    expect(() => noNpm.startInstall('gemini')).toThrow('本机未检测到 npm，请先安装 Node.js 18+ 后重试');
    expect(calls).toHaveLength(0);
  });
});

describe('ProviderInstallerService 进程执行、日志与取消', () => {
  it('实时剥离 ANSI 日志、32KB 有界截断、退出码 0 触发成功回调并允许后续重装', async () => {
    const onInstallSucceeded = vi.fn();
    const { installer, handles } = makeDeferredInstaller({ onInstallSucceeded });
    track(installer);
    expect(clearSyncWhereCacheForTest).toBe(clearSyncWhereCache);

    const job = installer.startInstall('qodercli');
    handles[0]!.stdout.emit('data', Buffer.from('\x1b[32madded 12 packages\x1b[0m\n'));
    handles[0]!.stderr.emit('data', Buffer.from('\x1b[1mnotice\x1b[0m log\n'));
    expect(job.status).toBe('running');
    expect(job.logs).toContain('added 12 packages');
    expect(job.logs).not.toContain('\x1b[');

    handles[0]!.stdout.emit('data', Buffer.from('x'.repeat(40 * 1024)));
    expect(job.logs.length).toBeLessThanOrEqual(32 * 1024);

    handles[0]!.emitClose(0);
    expect(job.status).toBe('succeeded');
    expect(job.exitCode).toBe(0);
    expect(job.completedAt).toBeTruthy();
    expect(onInstallSucceeded).toHaveBeenCalledTimes(1);
    expect(ProviderInstallJobSchema.safeParse(job).success).toBe(true);

    const second = installer.startInstall('qodercli');
    expect(second.id).not.toBe(job.id);
  });

  it('同引擎运行中并发复用同一 job，非 0 退出标记 failed 且不触发成功回调', () => {
    const onInstallSucceeded = vi.fn();
    const { installer, handles, calls } = makeDeferredInstaller({ onInstallSucceeded });
    track(installer);

    const first = installer.startInstall('gemini');
    const duplicate = installer.startInstall('gemini');
    expect(duplicate).toBe(first);
    expect(calls).toHaveLength(1);

    handles[0]!.stderr.emit('data', 'npm ERR! 404 Not Found');
    handles[0]!.emitClose(1);
    expect(first.status).toBe('failed');
    expect(first.exitCode).toBe(1);
    expect(first.error).toContain('npm 安装失败');
    expect(onInstallSucceeded).not.toHaveBeenCalled();
  });

  it('cancel(jobId) 通过 killProcessTree 清理真实子进程树并置 cancelled，dispose 亦清理残留', async () => {
    const spawned: ChildProcess[] = [];
    const installer = track(
      new ProviderInstallerService({
        npmCommandResolver: () => process.execPath,
        spawnImpl: ((_cmd: string, _args: string[], options: never) => {
          const child = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)'], options);
          spawned.push(child);
          return child;
        }) as never,
      }),
    );
    const job = installer.startInstall('codex');
    const child = spawned[0]!;
    await waitUntil(() => Boolean(child.pid && isProcessAlive(child.pid)));
    const pid = child.pid!;

    const cancelled = installer.cancel(job.id);
    expect(cancelled?.status).toBe('cancelled');
    expect(installer.getJob(job.id)?.status).toBe('cancelled');
    await installer.dispose();
    await waitUntil(() => !isProcessAlive(pid));
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('超时自动终止并标记 failed；dispose 取消全部运行中任务', async () => {
    const { installer, handles } = makeDeferredInstaller({ timeoutMs: 60 });
    const runningDispose = track(
      new ProviderInstallerService({
        npmCommandResolver: () => 'npm-test-bin',
        spawnImpl: (() => makeFakeChild().child) as never,
      }),
    );
    const timed = installer.startInstall('dsh');
    await waitUntil(() => timed.status !== 'running');
    expect(timed.status).toBe('failed');
    expect(timed.error).toContain('超时');
    handles[0]!.emitClose(1);
    expect(timed.status).toBe('failed');

    const j1 = runningDispose.startInstall('opencode');
    const j2 = runningDispose.startInstall('gemini');
    await runningDispose.dispose();
    expect(j1.status).toBe('cancelled');
    expect(j2.status).toBe('cancelled');
  });
});

describe('provider-health 同步缓存与 APPDATA/npm 兜底目录', () => {
  it('Windows 下将 %APPDATA%/npm 作为末尾兜底搜索目录，清空缓存后可立即探测到新装 shim', async () => {
    clearSyncWhereCache();
    if (process.platform !== 'win32') return;
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sb-appdata-npm-'));
    const prevAppData = process.env.APPDATA;
    const prevPath = process.env.PATH;
    try {
      const npmBinDir = path.join(tempDir, 'npm');
      await fs.promises.mkdir(npmBinDir, { recursive: true });
      process.env.APPDATA = tempDir;
      process.env.PATH = 'C:\\nonexistent-path-entry';
      clearSyncWhereCache();

      expect(await resolveProviderExecutablePath('gemini')).toBeUndefined();
      await fs.promises.writeFile(path.join(npmBinDir, 'gemini.cmd'), '@echo off\r\n', 'utf8');
      clearSyncWhereCache();
      expect(await resolveProviderExecutablePath('gemini')).toBe(
        path.join(npmBinDir, 'gemini.cmd'),
      );
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prevAppData;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      clearSyncWhereCache();
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
