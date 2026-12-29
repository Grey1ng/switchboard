import fs from 'node:fs/promises';
import fssync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TerminalWsServerFrame } from '@switchboard/contracts';
import {
  TerminalManager,
  findExecutableOnPath,
  resolveShellCommand,
  type PtyProcessLike,
  type PtySpawner,
} from './terminal-manager.js';

async function waitFor(condition: () => boolean, timeoutMs = 12_000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const tempDirs: string[] = [];
const managers: TerminalManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.disposeAll()));
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface FakePty extends PtyProcessLike {
  written: string[];
  resizes: Array<{ cols: number; rows: number }>;
  killed: boolean;
  emitData(data: string): void;
  emitExit(exitCode: number): void;
}

function createFakeSpawner() {
  const instances: FakePty[] = [];
  let nextPid = 900_001;
  const spawner: PtySpawner = (_file, _args, opts) => {
    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(e: { exitCode: number; signal?: number }) => void>();
    const inst: FakePty = {
      pid: nextPid++,
      written: [],
      resizes: [],
      killed: false,
      write(data) {
        inst.written.push(data);
      },
      resize(cols, rows) {
        inst.resizes.push({ cols, rows });
      },
      kill() {
        inst.killed = true;
        queueMicrotask(() => inst.emitExit(0));
      },
      onData(listener) {
        dataListeners.add(listener);
        return { dispose: () => dataListeners.delete(listener) };
      },
      onExit(listener) {
        exitListeners.add(listener);
        return { dispose: () => exitListeners.delete(listener) };
      },
      emitData(data) {
        for (const l of dataListeners) l(data);
      },
      emitExit(exitCode) {
        for (const l of exitListeners) l({ exitCode });
      },
    };
    void opts;
    instances.push(inst);
    return inst;
  };
  return { spawner, instances };
}

describe('TerminalManager 纯逻辑单元测试', () => {
  it('Shell 自动探测优先 pwsh（PATH 可解析），缺失回退 powershell', async () => {
    const fakeBin = await makeTempDir('sb-pty-bin-');
    await fs.writeFile(path.join(fakeBin, 'pwsh.exe'), '');
    expect(findExecutableOnPath('pwsh.exe', fakeBin)).toBe(path.join(fakeBin, 'pwsh.exe'));
    const autoPwsh = resolveShellCommand('auto', 'win32', { PATH: fakeBin });
    expect(autoPwsh.display).toBe(path.join(fakeBin, 'pwsh.exe'));
    expect(autoPwsh.args.join(' ')).toContain('UTF8Encoding');

    const autoPs = resolveShellCommand('auto', 'win32', { PATH: '' });
    expect(autoPs.file).toContain('powershell.exe');
    expect(autoPs.args.join(' ')).toContain('chcp 65001');

    const cmd = resolveShellCommand('cmd', 'win32', { COMSPEC: 'cmd.exe' });
    expect(cmd.file).toBe('cmd.exe');
  });

  it('Ring Buffer 超限时按 chunk 淘汰不产生半字符，多观察者同步广播，resize 自动 clamp', async () => {
    const dir = await makeTempDir('sb-pty-buf-');
    const { spawner, instances } = createFakeSpawner();
    const manager = new TerminalManager({
      ptySpawner: spawner,
      platform: 'linux',
      maxBufferBytes: 120,
    });
    managers.push(manager);

    const s = manager.createSession({
      projectId: 'p1',
      taskId: 't1',
      cwd: dir,
      cwdScope: 'project',
      cols: 10,
      rows: 500,
    });
    expect(s.cols).toBe(20);
    expect(s.rows).toBe(200);

    const f1: TerminalWsServerFrame[] = [];
    const detach1 = manager.attach(s.id, (f) => f1.push(f))!;
    instances[0]!.emitData('第一块中文标记A\n');
    instances[0]!.emitData('x'.repeat(160));
    instances[0]!.emitData('最终块B');
    expect(instances[0]!.written).toEqual([]);
    void detach1;

    const f2: TerminalWsServerFrame[] = [];
    manager.attach(s.id, (f) => f2.push(f))!;
    const snap2 = f2[0];
    expect(snap2?.type).toBe('snapshot');
    if (snap2?.type === 'snapshot') {
      expect(snap2.data).toContain('最终块B');
      expect(snap2.data).not.toContain('第一块中文标记A');
      expect(snap2.data).not.toContain('�');
    }

    expect(manager.resize(s.id, 999, 1)).toMatchObject({ cols: 400, rows: 5 });
    expect(instances[0]!.resizes.at(-1)).toEqual({ cols: 400, rows: 5 });
    manager.write(s.id, 'dir\r');
    expect(instances[0]!.written).toEqual(['dir\r']);

    // 自然退出保留 Ring Buffer，向观察者广播 exit
    instances[0]!.emitExit(0);
    expect(manager.getSession(s.id)?.status).toBe('EXITED');
    expect(f1.at(-1)).toEqual({ type: 'exit', exitCode: 0 });
    const f3: TerminalWsServerFrame[] = [];
    manager.attach(s.id, (f) => f3.push(f));
    expect(f3[0]?.type).toBe('snapshot');
    expect(manager.write(s.id, 'after exit')).toBe(false);

    expect(await manager.closeSession(s.id)).toBe(true);
    expect(manager.getSession(s.id)).toBeUndefined();
    expect(await manager.closeSession(s.id)).toBe(false);
  });

  it('closeByTask / closeByWorktree 批量清理对应会话', async () => {
    const dirA = await makeTempDir('sb-pty-a-');
    const dirB = await makeTempDir('sb-pty-b-');
    const { spawner, instances } = createFakeSpawner();
    const manager = new TerminalManager({ ptySpawner: spawner, platform: 'linux' });
    managers.push(manager);

    const a = manager.createSession({ projectId: 'p1', taskId: 'ta', cwd: dirA, cwdScope: 'worktree' });
    const b = manager.createSession({ projectId: 'p1', taskId: 'tb', cwd: dirB, cwdScope: 'worktree' });
    expect(manager.listSessions({ taskId: 'ta' })).toHaveLength(1);

    expect(await manager.closeByTask('ta')).toBe(1);
    expect(manager.getSession(a.id)).toBeUndefined();
    expect(instances[0]!.killed).toBe(true);

    expect(await manager.closeByWorktree(dirB)).toBe(1);
    expect(manager.getSession(b.id)).toBeUndefined();
    expect(instances[1]!.killed).toBe(true);
  });
});

describe.runIf(process.platform === 'win32')('TerminalManager 真实 Windows ConPTY 集成', () => {
  it('中文路径下启动 PowerShell 输出中文 UTF-8 无乱码，支持 Ring Buffer 回放', async () => {
    const dir = await makeTempDir('终端中文路径-');
    const manager = new TerminalManager();
    managers.push(manager);

    const session = manager.createSession({
      projectId: 'p-real',
      taskId: 't-real',
      cwd: dir,
      cwdScope: 'worktree',
      shell: 'auto',
      cols: 100,
      rows: 28,
    });
    expect(session.cwd).toBe(dir);

    const frames: TerminalWsServerFrame[] = [];
    let output = '';
    manager.attach(session.id, (frame) => {
      frames.push(frame);
      if (frame.type === 'output') output += frame.data;
    });

    await waitFor(() => output.includes('PS '), 15_000, 'PowerShell 提示符');
    const marker = `中文回放标记-${Date.now().toString(36)}`;
    manager.write(session.id, `Write-Output "终端中文输出正常-${marker}"\r`);
    await waitFor(() => output.includes(`终端中文输出正常-${marker}`), 15_000, '中文输出');

    // 新附加观察者第一时间收到包含历史中文的 snapshot
    let replay = '';
    const detach2 = manager.attach(session.id, (frame) => {
      if (frame.type === 'snapshot') replay = frame.data;
    });
    expect(detach2).not.toBeNull();
    expect(replay).toContain(`终端中文输出正常-${marker}`);
    detach2!();

    expect(session.status).toBe('RUNNING');
  }, 30_000);

  it('Review Focus #1：closeSession 整树清除长驻孙子进程并释放目录句柄（无 EBUSY）', async () => {
    const dir = await makeTempDir('终端进程树-中文-');
    const manager = new TerminalManager();
    managers.push(manager);

    const session = manager.createSession({
      projectId: 'p-tree',
      taskId: 't-tree',
      cwd: dir,
      cwdScope: 'worktree',
      shell: 'powershell',
    });
    const pidFile = path.join(dir, 'grandchild.pid');
    let output = '';
    manager.attach(session.id, (frame) => {
      if (frame.type === 'output') output += frame.data;
    });
    await waitFor(() => output.includes('PS '), 15_000, 'PowerShell 就绪');

    const nodeScript = `require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)`;
    manager.write(session.id, `node -e "${nodeScript}" '${pidFile}'\r`);

    await waitFor(() => fssync.existsSync(pidFile) && Number(fssync.readFileSync(pidFile, 'utf8')) > 0, 15_000, '孙子进程 PID 文件');
    const grandchildPid = Number(await fs.readFile(pidFile, 'utf8'));
    expect(grandchildPid).not.toBe(process.pid);
    expect(processAlive(grandchildPid)).toBe(true);

    await manager.closeSession(session.id);
    expect(manager.getSession(session.id)).toBeUndefined();

    await waitFor(() => !processAlive(grandchildPid), 5_000, '孙子进程彻底终止');
    expect(processAlive(grandchildPid)).toBe(false);

    // 紧接着删除工作目录必须无 EBUSY 直接成功
    await fs.rm(dir, { recursive: true, force: true });
    expect(fssync.existsSync(dir)).toBe(false);
  }, 40_000);
});
