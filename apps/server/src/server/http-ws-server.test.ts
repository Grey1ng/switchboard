import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { FakeAcpServer } from '@switchboard/acp-client';
import { startCliServer } from '../cli.js';
import { runGit } from '../git/git-exec.js';
import { LocalSecretStore } from '../integrations/secret-store.js';
import { createSwitchboardServer, type SwitchboardServerInstance } from './index.js';
import { OutboxRunner } from '../storage/index.js';

describe('Local HTTP/WS Server & Security Guard', () => {
  let server: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('binds strictly to 127.0.0.1 and rejects missing/wrong token (401) and disallowed Origin (403) on HTTP and WS', async () => {
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
    });

    expect(server.host).toBe('127.0.0.1');
    expect(server.token.length).toBeGreaterThanOrEqual(32);

    // 1. Missing token -> 401
    const noToken = await fetch(`${server.baseUrl}/api/health`);
    expect(noToken.status).toBe(401);

    // 2. Wrong token -> 401
    const badToken = await fetch(`${server.baseUrl}/api/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(badToken.status).toBe(401);

    // 3. Disallowed external Origin (even with valid token) -> 403
    const badOrigin = await fetch(`${server.baseUrl}/api/health`, {
      headers: {
        Authorization: `Bearer ${server.token}`,
        Origin: 'https://evil.attacker.example',
      },
    });
    expect(badOrigin.status).toBe(403);

    // 4. Valid token + allowed local Origin -> 200
    const okRes = await fetch(`${server.baseUrl}/api/health`, {
      headers: {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
      },
    });
    expect(okRes.status).toBe(200);
    const healthJson = (await okRes.json()) as { ok: boolean; bindHost: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.bindHost).toBe('127.0.0.1');

    // 5. WebSocket with disallowed Origin -> rejected (403)
    const wsBadOriginStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${server!.wsUrl}?token=${server!.token}`, {
        headers: { Origin: 'https://evil.attacker.example' },
      });
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.on('open', () => {
        ws.close();
        resolve(200);
      });
    });
    expect(wsBadOriginStatus).toBe(403);

    // 6. WebSocket with wrong token -> rejected (401)
    const wsBadTokenStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${server!.wsUrl}?token=bad`, {
        headers: { Origin: server!.baseUrl },
      });
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.on('open', () => {
        ws.close();
        resolve(200);
      });
    });
    expect(wsBadTokenStatus).toBe(401);
  });

  it('executes /api/commands, serves /api/snapshot & /api/providers/health, and broadcasts events over /ws', async () => {
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      skipDefaultStrategySeed: true,
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          executablePath: 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe',
          version: '1.6.4',
          acpSupported: true,
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
        {
          providerId: 'qodercli',
          available: false,
          acpSupported: false,
          error: 'Not found in PATH',
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
      ],
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };

    // Connect authenticated WebSocket (attach message listener before open so initial 'hello' is never missed)
    const receivedFrames: Array<{ kind: string; event?: { type: string; seq: number } }> = [];
    const ws = new WebSocket(`${server.wsUrl}?token=${server.token}`, {
      headers: { Origin: server.baseUrl },
    });

    let resolveEvent!: () => void;
    const gotEvent = new Promise<void>((resolve) => {
      resolveEvent = resolve;
    });

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as {
        kind: string;
        event?: { type: string; seq: number };
      };
      receivedFrames.push(parsed);
      if (parsed.kind === 'event' && parsed.event?.type === 'project.created') {
        resolveEvent();
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    // POST /api/commands
    const cmdRes = await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        type: 'project.create',
        payload: {
          id: 'proj-http',
          name: 'Switchboard',
          repoPath: 'E:\\switchboard',
          defaultBaseBranch: 'main',
        },
      }),
    });
    expect(cmdRes.status).toBe(200);
    await gotEvent;

    expect(receivedFrames.some((f) => f.kind === 'hello')).toBe(true);
    expect(
      receivedFrames.some((f) => f.kind === 'event' && f.event?.type === 'project.created' && f.event.seq === 1),
    ).toBe(true);

    // GET /api/snapshot
    const snapRes = await fetch(`${server.baseUrl}/api/snapshot`, { headers: authHeaders });
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as { latestSeq: number; projects: Record<string, { name: string }> };
    expect(snap.latestSeq).toBe(1);
    expect(snap.projects['proj-http']?.name).toBe('Switchboard');

    // GET /api/providers/health
    const provRes = await fetch(`${server.baseUrl}/api/providers/health`, { headers: authHeaders });
    expect(provRes.status).toBe(200);
    const provs = (await provRes.json()) as { providers: Array<{ providerId: string; available: boolean }> };
    expect(provs.providers).toHaveLength(2);
    expect(provs.providers[0]?.providerId).toBe('agy');
    expect(provs.providers[0]?.available).toBe(true);

    // WS subscribe catch-up from lastSeq=0 replays seq=1
    const catchupPromise = new Promise<{ kind: string; event?: { seq: number } }>((resolve) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as { kind: string; event?: { seq: number } };
        if (parsed.kind === 'event' && parsed.event?.seq === 1) {
          resolve(parsed);
        }
      });
    });
    ws.send(JSON.stringify({ kind: 'subscribe', lastSeq: 0 }));
    const replayed = await catchupPromise;
    expect(replayed.event?.seq).toBe(1);

    ws.close();
  });

  it('probes real local CLI providers via /api/providers/health without throwing', async () => {
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
    });
    const res = await fetch(`${server.baseUrl}/api/providers/health`, {
      headers: {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      providers: Array<{ providerId: string; available: boolean; acpSupported?: boolean; version?: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.providers.map((p) => p.providerId)).toEqual([
      'agy',
      'qoderclicn',
      'qodercli',
      'workbuddy',
      'doubao',
      'trae',
      'claude',
      'codex',
      'opencode',
      'gemini',
      'dsh',
    ]);
    const agy = body.providers.find((p) => p.providerId === 'agy');
    expect(agy?.available).toBe(true);
    expect(agy?.version).toBeTruthy();
    const qoderCn = body.providers.find((p) => p.providerId === 'qoderclicn');
    expect(qoderCn?.available).toBe(true);
    expect(qoderCn?.acpSupported).toBe(true);
    expect(qoderCn?.version).toContain('1.2.6');
  });

  it('auto-increments port when preferred port is occupied and prints quick-connect URL', async () => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const occupiedPort = (blocker.address() as { port: number }).port;
    const logs: string[] = [];

    try {
      const started = await startCliServer({
        port: occupiedPort,
        dbPath: ':memory:',
        runtime: false,
        logger: (line) => logs.push(line),
      });
      server = started.server;

      expect(started.requestedPort).toBe(occupiedPort);
      expect(started.boundPort).toBeGreaterThan(occupiedPort);
      expect(started.quickConnectUrl).toBe(
        `http://localhost:5173/?serverUrl=http://127.0.0.1:${started.boundPort}&token=${server.token}`,
      );
      expect(logs.some((l) => l.includes(started.quickConnectUrl))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('protects /api/system/* with LocalAuthGuard and supports pick-folder, inspect-folder, and init-git', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-sys-folder-'));
    const gitRepoDir = path.join(tempBase, '真实Git仓库');
    const plainDir = path.join(tempBase, '普通目录');
    const missingDir = path.join(tempBase, '不存在目录');
    await fs.mkdir(gitRepoDir, { recursive: true });
    await fs.mkdir(plainDir, { recursive: true });

    await runGit(['init', '-b', 'main'], { cwd: gitRepoDir });
    await runGit(['config', 'user.email', 'test@switchboard.local'], { cwd: gitRepoDir });
    await runGit(['config', 'user.name', 'Test'], { cwd: gitRepoDir });
    await fs.writeFile(path.join(gitRepoDir, 'README.md'), '# demo\n', 'utf8');
    await runGit(['add', '.'], { cwd: gitRepoDir });
    await runGit(['commit', '-m', 'init'], { cwd: gitRepoDir });
    // Leave an uncommitted edit to test hasUncommittedChanges
    await fs.writeFile(path.join(gitRepoDir, 'README.md'), '# demo modified\n', 'utf8');

    let pickerResult: { cancelled: boolean; path?: string } = { cancelled: false, path: gitRepoDir };

    try {
      server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        runtime: false,
        folderPicker: async () => pickerResult,
      });

      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };

      // LocalAuthGuard: missing token -> 401; disallowed Origin -> 403
      expect((await fetch(`${server.baseUrl}/api/system/pick-folder`, { method: 'POST' })).status).toBe(401);
      expect(
        (
          await fetch(`${server.baseUrl}/api/system/inspect-folder`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${server.token}`,
              Origin: 'https://evil.example',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ path: gitRepoDir }),
          })
        ).status,
      ).toBe(403);
      expect((await fetch(`${server.baseUrl}/api/system/init-git`, { method: 'POST' })).status).toBe(401);

      // 1. pick-folder returns injected path + folder inspection
      const pickRes = await fetch(`${server.baseUrl}/api/system/pick-folder`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: '选择测试目录' }),
      });
      expect(pickRes.status).toBe(200);
      const pickBody = (await pickRes.json()) as {
        ok: boolean;
        cancelled: boolean;
        path: string;
        inspection: { name: string; isGitRepo: boolean; defaultBranch: string; hasUncommittedChanges: boolean };
      };
      expect(pickBody.ok).toBe(true);
      expect(pickBody.cancelled).toBe(false);
      expect(path.resolve(pickBody.path)).toBe(path.resolve(gitRepoDir));
      expect(pickBody.inspection).toMatchObject({
        name: '真实Git仓库',
        isGitRepo: true,
        defaultBranch: 'main',
        hasUncommittedChanges: true,
      });

      // Cancelled picker
      pickerResult = { cancelled: true };
      const cancelRes = await fetch(`${server.baseUrl}/api/system/pick-folder`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect((await cancelRes.json()) as { cancelled: boolean }).toMatchObject({ ok: true, cancelled: true });

      // 2. inspect-folder on non-git dir and missing dir
      const plainInspect = (await (
        await fetch(`${server.baseUrl}/api/system/inspect-folder`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ path: plainDir }),
        })
      ).json()) as { exists: boolean; isDirectory: boolean; isGitRepo: boolean; name: string };
      expect(plainInspect).toMatchObject({
        exists: true,
        isDirectory: true,
        isGitRepo: false,
        name: '普通目录',
      });

      const missingInspect = (await (
        await fetch(`${server.baseUrl}/api/system/inspect-folder`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ path: missingDir }),
        })
      ).json()) as { exists: boolean; isGitRepo: boolean };
      expect(missingInspect).toMatchObject({ exists: false, isGitRepo: false });

      // 3. init-git initializes non-git directory with branch main
      const initRes = await fetch(`${server.baseUrl}/api/system/init-git`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ path: plainDir }),
      });
      expect(initRes.status).toBe(200);
      const initBody = (await initRes.json()) as {
        ok: boolean;
        initialized: boolean;
        alreadyGitRepo: boolean;
        isGitRepo: boolean;
        defaultBranch: string;
      };
      expect(initBody).toMatchObject({
        ok: true,
        initialized: true,
        alreadyGitRepo: false,
        isGitRepo: true,
        defaultBranch: 'main',
      });

      // Calling init-git again is idempotent (alreadyGitRepo: true)
      const secondInit = (await (
        await fetch(`${server.baseUrl}/api/system/init-git`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ path: plainDir }),
        })
      ).json()) as { initialized: boolean; alreadyGitRepo: boolean };
      expect(secondInit).toMatchObject({ initialized: false, alreadyGitRepo: true });
    } finally {
      await fs.rm(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });

  it('authenticates /mcp strictly by MCP session token and never accepts the server token', async () => {
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      runtime: false,
    });
    const mcpToken = server.tokenRegistry.issue({ projectId: 'p-mcp', runId: 'r-mcp', role: 'WORKER', taskId: 't-1' });

    const postRpc = (authorization?: string) =>
      fetch(`${server!.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authorization ? { Authorization: authorization } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });

    expect((await postRpc()).status).toBe(401);
    expect((await postRpc('Bearer random-invalid-token')).status).toBe(401);
    // Server access token must NEVER authenticate /mcp
    expect((await postRpc(`Bearer ${server.token}`)).status).toBe(401);

    // Valid MCP token works even with Origin header that would fail UI CORS checks
    const okRes = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mcpToken}`,
        Origin: 'http://127.0.0.1:12345',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { result: { serverInfo: { name: string } } };
    expect(okBody.result.serverInfo.name).toBe('switchboard-mcp-bus');

    // tools/list for WORKER returns only worker tools and rejects board_create_tasks
    const listRes = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listBody.result.tools.map((t) => t.name);
    expect(toolNames).toContain('task_submit_handoff');
    expect(toolNames).not.toContain('board_create_tasks');

    // Revoke token -> subsequent calls 401
    expect(server.tokenRegistry.revoke(mcpToken)).toBe(true);
    expect((await postRpc(`Bearer ${mcpToken}`)).status).toBe(401);
  });

  it('serves authenticated GET /api/runs/:runId/diff and GET /api/projects/:projectId/memory endpoints', async () => {
    const memoryRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-mem-'));
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      runtime: false,
      memoryRootDir,
    });
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const cmd = (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ type, payload }),
      });

    expect((await cmd('project.create', { id: 'p-q', name: 'P', repoPath: 'E:\\sb-repo' })).status).toBe(200);
    expect((await cmd('run.create', { id: 'r-q', projectId: 'p-q', title: 'Run Q', mode: 'single' })).status).toBe(200);

    // Unauthorized without server token
    expect((await fetch(`${server.baseUrl}/api/runs/r-q/diff`)).status).toBe(401);
    expect((await fetch(`${server.baseUrl}/api/projects/p-q/memory`)).status).toBe(401);

    const diffRes = await fetch(`${server.baseUrl}/api/runs/r-q/diff`, { headers: authHeaders });
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as { ok: boolean; runId: string; diff: string };
    expect(diffBody.ok).toBe(true);
    expect(diffBody.runId).toBe('r-q');
    expect(typeof diffBody.diff).toBe('string');

    await server.memoryStore.writeMemory({
      projectId: 'p-q',
      slug: 'arch',
      content: 'HTTP 查询记忆内容',
    });
    const memRes = await fetch(`${server.baseUrl}/api/projects/p-q/memory`, { headers: authHeaders });
    expect(memRes.status).toBe(200);
    const memBody = (await memRes.json()) as { ok: boolean; memories: Array<{ slug: string; version: number }> };
    expect(memBody.ok).toBe(true);
    expect(memBody.memories).toHaveLength(1);
    expect(memBody.memories[0]).toMatchObject({ slug: 'arch', version: 1 });

    const singleMem = await fetch(`${server.baseUrl}/api/projects/p-q/memory?slug=arch`, { headers: authHeaders });
    expect(singleMem.status).toBe(200);

    expect((await fetch(`${server.baseUrl}/api/runs/missing-run/diff`, { headers: authHeaders })).status).toBe(404);
    await fs.rm(memoryRootDir, { recursive: true, force: true });
  });

  it('OutboxRunner handles reentrant drain() via drainAgain flag without dropping items enqueued during handler', async () => {
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      runtime: false,
    });
    const sink = server.sink;
    sink.commitCommand({
      type: 'project.create',
      payload: {
        id: 'p-ob',
        name: 'OB',
        repoPath: 'E:\\ob',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    sink.commitCommand({
      type: 'run.create',
      payload: { id: 'r-ob', projectId: 'p-ob', title: 'OB Run', goal: '', mode: 'single' },
    });
    sink.commitCommand({
      type: 'task.createDraft',
      payload: {
        runId: 'r-ob',
        tasks: [
          { id: 't-ob-1', title: 'A', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
          { id: 't-ob-2', title: 'B', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        ],
      },
    });

    const processedTaskIds: string[] = [];
    let simulateMissOnce = false;
    const handlers = {
      DISPATCH_WORKER: async (record: { payload: unknown }) => {
        const taskId = (record.payload as { taskId: string }).taskId;
        processedTaskIds.push(taskId);
        if (taskId === 't-ob-1') {
          // Reentrant drain call inside a running drain must return immediately (0) and set drainAgain
          const nested = await runner.drain();
          expect(nested).toBe(0);
          // Simulate outer while loop missing newly enqueued work on its next claim check
          simulateMissOnce = true;
        }
      },
    };
    const runner = new OutboxRunner(sink, handlers);
    const originalClaim = sink.claimNextPendingOutbox.bind(sink);
    const spy = vi.spyOn(sink, 'claimNextPendingOutbox').mockImplementation((now?: string) => {
      if (simulateMissOnce) {
        simulateMissOnce = false;
        return null;
      }
      return originalClaim(now);
    });

    try {
      sink.commitCommand({ type: 'plan.approve', payload: { runId: 'r-ob' } });
      expect(sink.listOutbox('PENDING')).toHaveLength(2);

      const drained = await runner.drain();
      expect(drained).toBe(2);
      expect(processedTaskIds.sort()).toEqual(['t-ob-1', 't-ob-2']);
      expect(sink.listOutbox('PENDING')).toHaveLength(0);
      expect(sink.listOutbox('COMPLETED')).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('serves authenticated GET /api/projects/:projectId/files (Chinese paths, ranking, limit, non-git fallback) and coordinator meta/turns/reset endpoints', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-files-api-'));
    const gitRepo = path.join(tempBase, '中文项目 仓库');
    const plainRepo = path.join(tempBase, '普通目录');
    await fs.mkdir(path.join(gitRepo, 'src', '组件'), { recursive: true });
    await fs.mkdir(path.join(gitRepo, 'docs'), { recursive: true });
    await fs.mkdir(path.join(plainRepo, 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(plainRepo, 'src'), { recursive: true });

    await runGit(['init', '-b', 'main'], { cwd: gitRepo });
    await fs.writeFile(path.join(gitRepo, '.gitignore'), 'ignored.log\n', 'utf8');
    await fs.writeFile(path.join(gitRepo, 'ignored.log'), 'secret\n', 'utf8');
    await fs.writeFile(path.join(gitRepo, 'src', '组件', '对话面板.tsx'), 'export {};\n', 'utf8');
    await fs.writeFile(path.join(gitRepo, 'src', 'index.ts'), 'export {};\n', 'utf8');
    await fs.writeFile(path.join(gitRepo, 'docs', '对话面板说明.md'), '# doc\n', 'utf8');
    await fs.writeFile(path.join(gitRepo, 'README.md'), '# hi\n', 'utf8');

    await fs.writeFile(path.join(plainRepo, 'node_modules', 'pkg', 'skip.js'), '// skip\n', 'utf8');
    await fs.writeFile(path.join(plainRepo, 'src', 'app.ts'), 'export {};\n', 'utf8');

    try {
      server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        runtime: false,
      });

      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };

      await fetch(`${server.baseUrl}/api/commands`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          type: 'project.create',
          payload: { id: 'p-git', name: 'GitProj', repoPath: gitRepo },
        }),
      });
      await fetch(`${server.baseUrl}/api/commands`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          type: 'project.create',
          payload: { id: 'p-plain', name: 'PlainProj', repoPath: plainRepo },
        }),
      });
      await fetch(`${server.baseUrl}/api/commands`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          type: 'run.create',
          payload: { id: 'r-files', projectId: 'p-git', title: 'R', mode: 'single' },
        }),
      });

      // Auth guard: missing token -> 401; bad Origin -> 403
      expect((await fetch(`${server.baseUrl}/api/projects/p-git/files`)).status).toBe(401);
      expect(
        (
          await fetch(`${server.baseUrl}/api/projects/p-git/files`, {
            headers: { Authorization: `Bearer ${server.token}`, Origin: 'https://evil.example' },
          })
        ).status,
      ).toBe(403);
      expect((await fetch(`${server.baseUrl}/api/runs/r-files/coordinator/meta`)).status).toBe(401);
      expect((await fetch(`${server.baseUrl}/api/runs/r-files/coordinator/turns`)).status).toBe(401);

      // Query Chinese filename -> finds both files, ignores .gitignore'd ignored.log, never leaks drive letters
      const qRes = await fetch(
        `${server.baseUrl}/api/projects/p-git/files?q=${encodeURIComponent('对话面板')}`,
        { headers: authHeaders },
      );
      expect(qRes.status).toBe(200);
      const qBody = (await qRes.json()) as {
        ok: boolean;
        files: Array<{ path: string; name: string; dir: string }>;
      };
      expect(qBody.ok).toBe(true);
      expect(qBody.files.map((f) => f.path)).toEqual([
        'src/组件/对话面板.tsx',
        'docs/对话面板说明.md',
      ]);
      expect(qBody.files[0]).toEqual({
        path: 'src/组件/对话面板.tsx',
        name: '对话面板.tsx',
        dir: 'src/组件',
      });
      for (const f of qBody.files) {
        expect(f.path).not.toMatch(/^[a-zA-Z]:/u);
      }

      // Limit truncation + gitignore filtering
      const limRes = await fetch(`${server.baseUrl}/api/projects/p-git/files?limit=2`, {
        headers: authHeaders,
      });
      const limBody = (await limRes.json()) as { files: Array<{ path: string }> };
      expect(limBody.files).toHaveLength(2);
      expect(limBody.files.some((f) => f.path.includes('ignored.log'))).toBe(false);

      // Non-git fallback skips node_modules
      const plainRes = await fetch(`${server.baseUrl}/api/projects/p-plain/files`, {
        headers: authHeaders,
      });
      const plainBody = (await plainRes.json()) as { files: Array<{ path: string }> };
      expect(plainBody.files.map((f) => f.path)).toEqual(['src/app.ts']);

      // Coordinator meta / reset / turns routes work with auth
      const metaRes = await fetch(`${server.baseUrl}/api/runs/r-files/coordinator/meta`, {
        headers: authHeaders,
      });
      expect(metaRes.status).toBe(200);
      const metaBody = (await metaRes.json()) as {
        ok: boolean;
        commands: Array<{ name: string; source: string }>;
      };
      expect(metaBody.commands.map((c) => c.name)).toEqual(['new', 'model', 'effort', 'clear']);

      const resetRes = await fetch(`${server.baseUrl}/api/runs/r-files/coordinator/reset`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ reason: '清空上下文' }),
      });
      expect(resetRes.status).toBe(200);

      const turnsRes = await fetch(`${server.baseUrl}/api/runs/r-files/coordinator/turns`, {
        headers: authHeaders,
      });
      const turnsBody = (await turnsRes.json()) as {
        ok: boolean;
        turns: Array<{ origin: string; seqNumber: number }>;
      };
      expect(turnsBody.turns).toHaveLength(1);
      expect(turnsBody.turns[0]).toMatchObject({ origin: 'SYSTEM_RESET', seqNumber: 1 });
    } finally {
      await fs.rm(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });

  it('isolates in-memory/test server cacheDir away from %LOCALAPPDATA%\\Switchboard\\cache', async () => {
    const fakeLocalAppData = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-fake-localappdata-'));
    const prevLocalAppData = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = fakeLocalAppData;

    try {
      server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        runtime: false,
        providerProber: async () => [
          {
            providerId: 'agy',
            available: false,
            acpSupported: false,
            checkedAt: new Date().toISOString(),
          },
        ],
      });

      const res = await fetch(`${server.baseUrl}/api/providers/catalog?refresh=true`, {
        headers: {
          Authorization: `Bearer ${server.token}`,
          Origin: server.baseUrl,
        },
      });
      expect(res.status).toBe(200);

      const globalCatalogPath = path.join(
        fakeLocalAppData,
        'Switchboard',
        'cache',
        'provider-catalog.json',
      );
      await expect(fs.access(globalCatalogPath)).rejects.toThrow();
    } finally {
      if (prevLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = prevLocalAppData;
      }
      await fs.rm(fakeLocalAppData, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe('Terminal HTTP API 与独立 PTY WebSocket', () => {
  let localServer: SwitchboardServerInstance | null = null;
  const dirsToClean: string[] = [];

  afterEach(async () => {
    if (localServer) {
      await localServer.close();
      localServer = null;
    }
    for (const dir of dirsToClean.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function makeWsUrl(baseUrl: string, terminalId: string, token?: string): string {
    const u = new URL(baseUrl);
    u.protocol = 'ws:';
    u.pathname = `/ws/terminals/${encodeURIComponent(terminalId)}`;
    if (token !== undefined) u.searchParams.set('token', token);
    return u.toString();
  }

  function wsRejectStatus(url: string, headers?: Record<string, string>): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.on('open', () => {
        ws.close();
        resolve(200);
      });
      ws.on('error', () => undefined);
    });
  }

  async function seedProjectWithTask(opts: {
    projectId: string;
    taskId: string;
    repoPath: string;
    worktreePath?: string;
  }): Promise<void> {
    const srv = localServer!;
    srv.sink.commitCommand({
      type: 'project.create',
      payload: {
        id: opts.projectId,
        name: opts.projectId,
        repoPath: opts.repoPath,
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    srv.sink.commitCommand({
      type: 'run.create',
      payload: { id: `r-${opts.projectId}`, projectId: opts.projectId, title: 'Run', goal: '', mode: 'single' },
    });
    srv.sink.commitCommand({
      type: 'task.createDraft',
      payload: {
        runId: `r-${opts.projectId}`,
        tasks: [{ id: opts.taskId, title: '终端任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    srv.sink.commitCommand({
      type: 'plan.approve',
      payload: { runId: `r-${opts.projectId}` },
    });
    if (opts.worktreePath) {
      srv.sink.commitCommand({
        type: 'task.dispatch',
        payload: {
          taskId: opts.taskId,
          sessionId: `s-${opts.taskId}`,
          worktreePath: opts.worktreePath,
        },
      });
    }
  }

  it('鉴权 401/403、目录越权防护、参数错误码（404/400）全覆盖', async () => {
    localServer = await createSwitchboardServer({ dbPath: ':memory:', port: 0, runtime: false });
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-term-'));
    dirsToClean.push(repoDir);
    const wtDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-wt-'));
    dirsToClean.push(wtDir);
    await seedProjectWithTask({ projectId: 'p-term', taskId: 't-term', repoPath: repoDir, worktreePath: wtDir });
    await seedProjectWithTask({ projectId: 'p-other', taskId: 't-other', repoPath: repoDir });

    const headers = { Authorization: `Bearer ${localServer.token}` };
    // 缺 token -> 401
    expect((await fetch(`${localServer.baseUrl}/api/terminals`)).status).toBe(401);
    // 错 token -> 401
    expect((await fetch(`${localServer.baseUrl}/api/terminals`, { headers: { Authorization: 'Bearer bad' } })).status).toBe(401);
    // 非法 Origin -> 403（即便 token 正确）
    expect(
      (
        await fetch(`${localServer.baseUrl}/api/terminals`, {
          headers: { ...headers, Origin: 'https://evil.example.com' },
        })
      ).status,
    ).toBe(403);
    // 跨域预检不允许 DELETE 之外的方法或非法 Origin
    expect(
      (
        await fetch(`${localServer.baseUrl}/api/terminals`, {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil.example.com' },
        })
      ).status,
    ).toBe(403);

    // WS 鉴权：无 token 401、非法 Origin 403、不存在终端 404
    expect(await wsRejectStatus(makeWsUrl(localServer.baseUrl, 'term-x'))).toBe(401);
    expect(
      await wsRejectStatus(makeWsUrl(localServer.baseUrl, 'term-x', localServer.token), {
        Origin: 'https://evil.example.com',
      }),
    ).toBe(403);

    // 项目不存在 -> 404
    expect(
      (
        await fetch(`${localServer.baseUrl}/api/terminals`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: 'missing' }),
        })
      ).status,
    ).toBe(404);

    // taskId 不属于 projectId -> 400
    expect(
      (
        await fetch(`${localServer.baseUrl}/api/terminals`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: 'p-term', taskId: 't-other' }),
        })
      ).status,
    ).toBe(400);

    // 目标目录不存在 -> 400
    const ghost = path.join(repoDir, '不存在目录-ghost');
    await localServer.sink.commitCommand({
      type: 'project.create',
      payload: {
        id: 'p-ghost',
        name: 'ghost',
        repoPath: ghost,
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    expect(
      (
        await fetch(`${localServer.baseUrl}/api/terminals`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: 'p-ghost' }),
        })
      ).status,
    ).toBe(400);

    // resize / delete 不存在 -> 404
    expect(
      (
        await fetch(`${localServer.baseUrl}/api/terminals/none/resize`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ cols: 80, rows: 24 }),
        })
      ).status,
    ).toBe(404);
    expect(
      (await fetch(`${localServer.baseUrl}/api/terminals/none`, { method: 'DELETE', headers })).status,
    ).toBe(404);
  });

  it('真实创建 Worktree 终端：目录由服务端解析不可伪造，WS snapshot/output/resize/pong 与 DELETE 销毁全链路', async () => {
    localServer = await createSwitchboardServer({ dbPath: ':memory:', port: 0, runtime: false });
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-repo-中文-'));
    dirsToClean.push(repoDir);
    const wtDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-wt-中文-'));
    dirsToClean.push(wtDir);
    await seedProjectWithTask({ projectId: 'p-live', taskId: 't-live', repoPath: repoDir, worktreePath: wtDir });

    const headers = { Authorization: `Bearer ${localServer.token}`, 'Content-Type': 'application/json' };
    const createRes = await fetch(`${localServer.baseUrl}/api/terminals`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: 'p-live',
        taskId: 't-live',
        // 尝试伪造任意路径，服务端必须忽略并使用快照中的 worktreePath
        cwd: process.env.SystemRoot ?? 'C:\\Windows',
        shell: 'powershell',
        cols: 90,
        rows: 30,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      terminal: { id: string; cwd: string; cwdScope: string; taskId?: string; cols: number; rows: number; status: string };
    };
    expect(created.ok).toBe(true);
    expect(created.terminal.cwdScope).toBe('worktree');
    expect(path.resolve(created.terminal.cwd)).toBe(path.resolve(wtDir));
    expect(created.terminal.taskId).toBe('t-live');

    const listRes = await fetch(`${localServer.baseUrl}/api/terminals?projectId=p-live&taskId=t-live`, { headers });
    const listed = (await listRes.json()) as { terminals: unknown[] };
    expect(listed.terminals).toHaveLength(1);

    const ws = new WebSocket(makeWsUrl(localServer.baseUrl, created.terminal.id, localServer.token));
    const frames: Array<Record<string, unknown>> = [];
    let rawOut = '';
    ws.on('message', (raw) => {
      const f = JSON.parse(String(raw)) as Record<string, unknown>;
      frames.push(f);
      if (f.type === 'snapshot') rawOut += String(f.data);
      if (f.type === 'output') rawOut += String(f.data);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const waitForWs = async (pred: () => boolean, label: string) => {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > 15_000) throw new Error(`WS timeout: ${label}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };

    await waitForWs(() => frames.some((f) => f.type === 'snapshot'), 'snapshot 帧');
    await waitForWs(() => rawOut.includes('PS '), 'PowerShell 提示符');

    ws.send(JSON.stringify({ type: 'input', data: 'Write-Output "WS输出中文通过"\r' }));
    await waitForWs(() => rawOut.includes('WS输出中文通过'), '命令 output');

    ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 41 }));
    await waitForWs(
      () => localServer!.terminalManager.getSession(created.terminal.id)?.cols === 120,
      'resize 生效',
    );
    expect(localServer.terminalManager.getSession(created.terminal.id)?.rows).toBe(41);

    ws.send(JSON.stringify({ type: 'ping' }));
    await waitForWs(() => frames.some((f) => f.type === 'pong'), 'pong 帧');

    // HTTP resize 接口
    const httpResize = await fetch(`${localServer.baseUrl}/api/terminals/${created.terminal.id}/resize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cols: 110, rows: 35 }),
    });
    expect(httpResize.status).toBe(200);
    expect(localServer.terminalManager.getSession(created.terminal.id)?.cols).toBe(110);

    // DELETE 销毁后 WS 不再存在该终端
    const delRes = await fetch(`${localServer.baseUrl}/api/terminals/${created.terminal.id}`, {
      method: 'DELETE',
      headers,
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, id: created.terminal.id });
    expect(localServer.terminalManager.getSession(created.terminal.id)).toBeUndefined();
    expect(await wsRejectStatus(makeWsUrl(localServer.baseUrl, created.terminal.id, localServer.token))).toBe(404);
  }, 40_000);

  it('serves authenticated checkpoint diff & rollback endpoints with 409 ACTIVE_TASKS_RUNNING guard and quiesceActive rollback', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-cp-rb-'));
    const repoDir = path.join(tempBase, '回滚接口测试仓');
    const wtRoot = path.join(tempBase, 'wt');
    const memRoot = path.join(tempBase, 'mem');
    await fs.mkdir(repoDir, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: repoDir });
    await runGit(['config', 'user.name', 'Test'], { cwd: repoDir });
    await runGit(['config', 'user.email', 'test@switchboard.local'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'base.txt'), 'v0\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'init'], { cwd: repoDir });

    let rbServer: SwitchboardServerInstance | null = null;
    try {
      rbServer = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        runtime: false,
        worktreeRoot: wtRoot,
        memoryRootDir: memRoot,
      });

      const headers = {
        Authorization: `Bearer ${rbServer.token}`,
        Origin: rbServer.baseUrl,
        'Content-Type': 'application/json',
      };

      const postCmd = (type: string, payload: Record<string, unknown>) =>
        fetch(`${rbServer!.baseUrl}/api/commands`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ type, payload }),
        });

      await postCmd('project.create', { id: 'p-rb', name: 'RB', repoPath: repoDir });
      await postCmd('run.create', {
        id: 'r-rb',
        projectId: 'p-rb',
        title: 'Rollback HTTP',
        mode: 'multi',
        integrationBranch: 'collab/r-rb',
      });
      await rbServer.worktreeManager.ensureIntegrationBranch({
        repoPath: repoDir,
        branchName: 'collab/r-rb',
        baseBranch: 'main',
      });
      await postCmd('task.createDraft', {
        runId: 'r-rb',
        tasks: [
          { id: 't1', title: 'Task 1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
          { id: 't2', title: 'Task 2', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
          { id: 't3', title: 'Task 3', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        ],
      });
      await postCmd('plan.approve', { runId: 'r-rb' });

      // Integrate t1 -> cp1
      const wt1 = await rbServer.worktreeManager.createTaskWorktree({
        repoPath: repoDir,
        taskId: 't1',
        baseBranch: 'main',
        startPoint: 'collab/r-rb',
      });
      await fs.writeFile(path.join(wt1.worktreePath, 'f1.txt'), 'from t1\n', 'utf8');
      const m1 = await rbServer.worktreeManager.mergeTaskBranchIntoIntegration({
        repoPath: repoDir,
        projectId: 'p-rb',
        runId: 'r-rb',
        taskId: 't1',
        taskTitle: 'Task 1',
        baseBranch: 'main',
        integrationBranch: 'collab/r-rb',
        taskBranch: wt1.branchName,
        taskWorktreePath: wt1.worktreePath,
        checkpointStore: rbServer.checkpointStore,
      });
      await postCmd('task.dispatch', { taskId: 't1', sessionId: 's1', worktreePath: wt1.worktreePath, branchName: wt1.branchName });
      await postCmd('task.markRunning', { taskId: 't1' });
      await postCmd('task.submitHandoff', { taskId: 't1', handoffPath: 'h/t1.md' });
      await postCmd('task.verificationCompleted', { taskId: 't1', passed: true, exitCode: 0 });
      await postCmd('task.reviewVerdict', { taskId: 't1', verdict: 'PASS', summary: 'ok', comments: [] });
      await postCmd('task.mergeCompleted', {
        taskId: 't1',
        outcome: 'INTEGRATED',
        conflictFiles: [],
        commitSha: m1.commitSha,
        checkpointRef: m1.postMergeCheckpoint!.gitRef,
      });

      const cp1 = Object.values(rbServer.sink.getSnapshot().checkpoints)[0]!;

      // Integrate t2 -> cp2
      const wt2 = await rbServer.worktreeManager.createTaskWorktree({
        repoPath: repoDir,
        taskId: 't2',
        baseBranch: 'main',
        startPoint: 'collab/r-rb',
      });
      await fs.writeFile(path.join(wt2.worktreePath, 'f2.txt'), 'from t2\n', 'utf8');
      const m2 = await rbServer.worktreeManager.mergeTaskBranchIntoIntegration({
        repoPath: repoDir,
        projectId: 'p-rb',
        runId: 'r-rb',
        taskId: 't2',
        taskTitle: 'Task 2',
        baseBranch: 'main',
        integrationBranch: 'collab/r-rb',
        taskBranch: wt2.branchName,
        taskWorktreePath: wt2.worktreePath,
        checkpointStore: rbServer.checkpointStore,
      });
      await postCmd('task.dispatch', { taskId: 't2', sessionId: 's2', worktreePath: wt2.worktreePath, branchName: wt2.branchName });
      await postCmd('task.markRunning', { taskId: 't2' });
      await postCmd('task.submitHandoff', { taskId: 't2', handoffPath: 'h/t2.md' });
      await postCmd('task.verificationCompleted', { taskId: 't2', passed: true, exitCode: 0 });
      await postCmd('task.reviewVerdict', { taskId: 't2', verdict: 'PASS', summary: 'ok', comments: [] });
      await postCmd('task.mergeCompleted', {
        taskId: 't2',
        outcome: 'INTEGRATED',
        conflictFiles: [],
        commitSha: m2.commitSha,
        checkpointRef: m2.postMergeCheckpoint!.gitRef,
      });

      // Keep t3 RUNNING
      await postCmd('task.dispatch', { taskId: 't3', sessionId: 's3' });
      await postCmd('task.markRunning', { taskId: 't3' });

      // Auth check on new routes
      expect((await fetch(`${rbServer.baseUrl}/api/runs/r-rb/checkpoints/${cp1.id}/diff`)).status).toBe(401);
      expect(
        (await fetch(`${rbServer.baseUrl}/api/runs/r-rb/checkpoints/${cp1.id}/rollback`, { method: 'POST' })).status,
      ).toBe(401);

      // Diff preview shows f2.txt added after cp1
      const diffRes = await fetch(`${rbServer.baseUrl}/api/runs/r-rb/checkpoints/${cp1.id}/diff`, {
        headers,
      });
      expect(diffRes.status).toBe(200);
      const diffBody = (await diffRes.json()) as { ok: boolean; diff: string };
      expect(diffBody.ok).toBe(true);
      expect(diffBody.diff).toContain('f2.txt');

      // Bare rollback without quiesceActive -> 409 ACTIVE_TASKS_RUNNING
      const bareRb = await fetch(`${rbServer.baseUrl}/api/runs/r-rb/checkpoints/${cp1.id}/rollback`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      expect(bareRb.status).toBe(409);
      const bareBody = (await bareRb.json()) as { ok: boolean; code: string; activeTaskIds: string[] };
      expect(bareBody.code).toBe('ACTIVE_TASKS_RUNNING');
      expect(bareBody.activeTaskIds).toEqual(['t3']);

      // Rollback with quiesceActive: true -> 200, backup created, Git reset, t2 reverted to READY preserving branch/worktree, memory marker appended
      const quiesceRb = await fetch(`${rbServer.baseUrl}/api/runs/r-rb/checkpoints/${cp1.id}/rollback`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ quiesceActive: true, reason: 'HTTP 联调回滚' }),
      });
      expect(quiesceRb.status).toBe(200);
      const rbBody = (await quiesceRb.json()) as {
        ok: boolean;
        revertedTaskIds: string[];
        targetCommitSha: string;
        backupCheckpoint: { kind: string; gitRef: string };
      };
      expect(rbBody.ok).toBe(true);
      expect(rbBody.targetCommitSha).toBe(m1.commitSha);
      expect(rbBody.revertedTaskIds).toEqual(['t2']);
      expect(rbBody.backupCheckpoint.kind).toBe('PRE_ROLLBACK_BACKUP');

      const headSha = (await runGit(['rev-parse', 'collab/r-rb'], { cwd: repoDir })).stdout.trim();
      expect(headSha).toBe(m1.commitSha);

      const snapAfter = rbServer.sink.getSnapshot();
      expect(snapAfter.tasks.t1?.status).toBe('INTEGRATED');
      expect(snapAfter.tasks.t2?.status).toBe('READY');
      expect(snapAfter.tasks.t2?.branchName).toBe(wt2.branchName);
      expect(snapAfter.tasks.t2?.worktreePath).toBe(wt2.worktreePath);
      expect(snapAfter.tasks.t3?.status).toBe('PAUSED_ESCALATED');

      const rollbackLog = await rbServer.memoryStore.read({
        projectId: 'p-rb',
        slug: 'checkpoint-rollback-log',
      });
      expect(rollbackLog?.content).toContain(cp1.id);
      expect(rollbackLog?.content).toContain('HTTP 联调回滚');
    } finally {
      if (rbServer) {
        await rbServer.close();
        rbServer = null;
      }
      await fs.rm(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });
});

describe('CP-3 HTTP 记忆 CAS/删除/镜像开关与漂移接口鉴权', () => {
  let server: SwitchboardServerInstance | null = null;

  it('鉴权保护 + PUT/DELETE/GET includeContent + CAS 409 latest + 镜像热切换保留文件', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-mem-cp3-'));
    try {
      const repoDir = path.join(tempBase, '业务仓库');
      await fs.mkdir(repoDir, { recursive: true });
      server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        memoryRootDir: path.join(tempBase, 'memory'),
        worktreeRoot: path.join(tempBase, 'wt'),
        runtime: false,
        providerProber: async () => [],
      });
      const headers = {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };
      const base = server.baseUrl;

      // Unauthenticated -> 401
      expect((await fetch(`${base}/api/runs/r-x/drift`)).status).toBe(401);
      expect((await fetch(`${base}/api/runs/r-x/sync-base`, { method: 'POST' })).status).toBe(401);
      expect(
        (await fetch(`${base}/api/projects/p-mem/memory/a`, { method: 'PUT', body: '{}' })).status,
      ).toBe(401);
      expect(
        (await fetch(`${base}/api/projects/p-mem/memory/a`, { method: 'DELETE' })).status,
      ).toBe(401);
      expect(
        (await fetch(`${base}/api/projects/p-mem/memory-sync`, { method: 'POST', body: '{}' })).status,
      ).toBe(401);

      const projRes = await fetch(`${base}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'project.create',
          payload: { id: 'p-mem', name: '记忆项目', repoPath: repoDir, defaultBaseBranch: 'main' },
        }),
      });
      expect(projRes.status).toBe(200);
      const runRes = await fetch(`${base}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'run.create',
          payload: { id: 'r-mem', projectId: 'p-mem', title: 'R', mode: 'single' },
        }),
      });
      expect(runRes.status).toBe(200);

      expect((await fetch(`${base}/api/runs/not-exist/drift`, { headers })).status).toBe(404);
      expect((await fetch(`${base}/api/runs/not-exist/sync-base`, { method: 'POST', headers })).status).toBe(404);

      // Create v1, update to v2, stale write -> 409 CAS_CONFLICT with latest
      const put1 = await fetch(`${base}/api/projects/p-mem/memory/m1`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ topic: '主题一', content: 'v1 正文' }),
      });
      expect(put1.status).toBe(200);
      expect(((await put1.json()) as { memory: { version: number } }).memory.version).toBe(1);

      const put2 = await fetch(`${base}/api/projects/p-mem/memory/m1`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ content: 'v2 正文', expectedVersion: 1 }),
      });
      expect(put2.status).toBe(200);
      expect(((await put2.json()) as { memory: { version: number } }).memory.version).toBe(2);

      const stale = await fetch(`${base}/api/projects/p-mem/memory/m1`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ content: '旧版覆盖', expectedVersion: 1 }),
      });
      expect(stale.status).toBe(409);
      const staleBody = (await stale.json()) as {
        code: string;
        latest: { version: number; content: string };
      };
      expect(staleBody.code).toBe('CAS_CONFLICT');
      expect(staleBody.latest.version).toBe(2);
      expect(staleBody.latest.content).toContain('v2 正文');

      // Bad input & path traversal
      expect(
        (await fetch(`${base}/api/projects/p-mem/memory/m1`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ content: 123 }),
        })).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${base}/api/projects/p-mem/memory/..%2F..%2Fevil`, {
            method: 'PUT',
            headers,
            body: JSON.stringify({ content: 'hack' }),
          })
        ).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/api/projects/p-mem/memory/..%2F..%2Fevil`, { method: 'DELETE', headers })).status,
      ).toBe(400);

      // GET list default includeContent=true, ?includeContent=false omits
      const listDefault = (await (
        await fetch(`${base}/api/projects/p-mem/memory`, { headers })
      ).json()) as { memories: Array<{ content: string }> };
      expect(listDefault.memories.some((m) => m.content.includes('v2 正文'))).toBe(true);
      const listNoContent = (await (
        await fetch(`${base}/api/projects/p-mem/memory?includeContent=false`, { headers })
      ).json()) as { memories: Array<{ content: string }> };
      expect(listNoContent.memories.every((m) => m.content === '')).toBe(true);

      // Handoffs includeContent option
      await server!.memoryStore.writeHandoff({
        projectId: 'p-mem',
        runId: 'r-mem',
        taskId: 't-ho',
        slug: 't-ho',
        topic: '交接',
        content: '交接正文内容',
        updatedByRole: 'WORKER',
      });
      const hoDefault = (await (
        await fetch(`${base}/api/projects/p-mem/memory?includeHandoffs=true&runId=r-mem`, { headers })
      ).json()) as { handoffs: Array<{ content: string }> };
      expect(hoDefault.handoffs[0]!.content).toContain('交接正文内容');
      const hoNoContent = (await (
        await fetch(
          `${base}/api/projects/p-mem/memory?includeHandoffs=true&runId=r-mem&includeContent=false`,
          { headers },
        )
      ).json()) as { handoffs: Array<{ content: string }> };
      expect(hoNoContent.handoffs[0]!.content).toBe('');

      // Default syncMemoryToRepo false -> zero .agent-collab in repo
      const collabDir = path.join(repoDir, '.agent-collab');
      await expect(fs.access(collabDir)).rejects.toThrow();

      // Toggle sync ON -> mirrors immediately and sets project flag via event
      const syncOn = await fetch(`${base}/api/projects/p-mem/memory-sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ syncMemoryToRepo: true }),
      });
      expect(syncOn.status).toBe(200);
      expect(((await syncOn.json()) as { mirroredCount: number }).mirroredCount).toBeGreaterThanOrEqual(1);
      expect(server!.sink.getSnapshot().projects['p-mem']?.syncMemoryToRepo).toBe(true);
      const mirrorFile = path.join(collabDir, 'memory', 'm1.md');
      expect((await fs.readFile(mirrorFile, 'utf8'))).toContain('v2 正文');

      // Toggle sync OFF -> keep existing files, stop updating new writes
      const syncOff = await fetch(`${base}/api/projects/p-mem/memory-sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ syncMemoryToRepo: false }),
      });
      expect(syncOff.status).toBe(200);
      expect(server!.sink.getSnapshot().projects['p-mem']?.syncMemoryToRepo).toBe(false);

      const putAfterOff = await fetch(`${base}/api/projects/p-mem/memory/m1`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ content: '关闭镜像后的新正文' }),
      });
      expect(putAfterOff.status).toBe(200);
      const mirrorAfterOff = await fs.readFile(mirrorFile, 'utf8');
      expect(mirrorAfterOff).not.toContain('关闭镜像后的新正文');
      expect(mirrorAfterOff).toContain('v2 正文');

      // DELETE removes memory, 404 on missing, handoff slug collision untouched
      await fetch(`${base}/api/projects/p-mem/memory/t-ho`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ content: '同名记忆可删' }),
      });
      const delOk = await fetch(`${base}/api/projects/p-mem/memory/t-ho`, { method: 'DELETE', headers });
      expect(delOk.status).toBe(200);
      expect(await delOk.json()).toMatchObject({ ok: true, deleted: true, slug: 't-ho' });
      expect((await fetch(`${base}/api/projects/p-mem/memory/t-ho`, { method: 'DELETE', headers })).status).toBe(404);
      const hoAfterDel = await server!.memoryStore.read({
        projectId: 'p-mem',
        slug: 't-ho',
        runId: 'r-mem',
        kind: 'handoff',
      });
      expect(hoAfterDel?.content).toContain('交接正文内容');
    } finally {
      if (server) {
        await server.close();
        server = null;
      }
      await fs.rm(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });
});

describe('Static SPA hosting & path traversal protection (TASK-011)', () => {
  let server: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('serves static assets with MIME/cache headers, SPA fallback, blocks path traversal, and preserves /api auth', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-static-spa-'));
    const webDir = path.join(tempBase, 'web');
    const assetsDir = path.join(webDir, 'assets');
    await fs.mkdir(assetsDir, { recursive: true });
    await fs.writeFile(path.join(webDir, 'index.html'), '<!doctype html><html><body>Switchboard SPA</body></html>', 'utf8');
    await fs.writeFile(path.join(assetsDir, 'app-123.js'), 'console.log("ok");', 'utf8');
    await fs.writeFile(path.join(assetsDir, 'style-123.css'), 'body{margin:0}', 'utf8');
    await fs.writeFile(path.join(webDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8');
    await fs.writeFile(path.join(tempBase, 'secret.txt'), 'TOP_SECRET', 'utf8');

    try {
      server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        webDistDir: webDir,
        runtime: false,
        providerProber: async () => [],
      });

      // 1. Root serves index.html with no-store without requiring Bearer token
      const rootRes = await fetch(`${server.baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-type')).toContain('text/html');
      expect(rootRes.headers.get('cache-control')).toBe('no-store');
      expect(await rootRes.text()).toContain('Switchboard SPA');

      // 2. HEAD request returns headers with empty body
      const headRes = await fetch(`${server.baseUrl}/assets/app-123.js`, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-type')).toContain('application/javascript');
      expect(headRes.headers.get('cache-control')).toContain('immutable');
      expect(await headRes.text()).toBe('');

      // 3. CSS & SVG MIME types
      const cssRes = await fetch(`${server.baseUrl}/assets/style-123.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toContain('text/css');

      const svgRes = await fetch(`${server.baseUrl}/favicon.svg`);
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get('content-type')).toContain('image/svg+xml');

      // 4. Non-existent SPA route (no extension) falls back to index.html with no-store
      const spaRes = await fetch(`${server.baseUrl}/runs/run-42/detail`);
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get('cache-control')).toBe('no-store');
      expect(await spaRes.text()).toContain('Switchboard SPA');

      // 5. Missing file WITH extension returns 404 (not index.html)
      const missingAsset = await fetch(`${server.baseUrl}/assets/does-not-exist.js`);
      expect(missingAsset.status).toBe(404);

      // 6. Path traversal attempts (raw .., encoded %2e%2e, backslash) -> 403
      const rawStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: server!.port, path: '/../secret.txt', method: 'GET' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(rawStatus).toBe(403);

      const encodedStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: server!.port, path: '/%2e%2e/secret.txt', method: 'GET' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(encodedStatus).toBe(403);

      const backslashStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: server!.port, path: '/..%5csecret.txt', method: 'GET' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(backslashStatus).toBe(403);

      // 7. /api/* still requires authentication (401) and rejects evil Origin (403)
      const apiNoAuth = await fetch(`${server.baseUrl}/api/health`);
      expect(apiNoAuth.status).toBe(401);

      const staticBadOrigin = await fetch(`${server.baseUrl}/`, {
        headers: { Origin: 'https://evil.attacker.example' },
      });
      expect(staticBadOrigin.status).toBe(403);

      const apiAuth = await fetch(`${server.baseUrl}/api/health`, {
        headers: { Authorization: `Bearer ${server.token}` },
      });
      expect(apiAuth.status).toBe(200);
    } finally {
      if (server) {
        await server.close();
        server = null;
      }
      await fs.rm(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });

  it('startCliServer emits machine-readable SWITCHBOARD_READY JSON line when emitReadyJson is enabled', async () => {
    const lines: string[] = [];
    const started = await startCliServer({
      dbPath: ':memory:',
      port: 0,
      emitReadyJson: true,
      runtime: false,
      providerProber: async () => [],
      logger: (line) => lines.push(line),
    });
    server = started.server;

    const readyLine = lines.find((line) => line.startsWith('SWITCHBOARD_READY:'));
    expect(readyLine).toBeDefined();
    const payload = JSON.parse(readyLine!.slice('SWITCHBOARD_READY:'.length)) as {
      baseUrl: string;
      wsUrl: string;
      port: number;
      token: string;
    };
    expect(payload.baseUrl).toBe(started.server.baseUrl);
    expect(payload.wsUrl).toBe(started.server.wsUrl);
    expect(payload.port).toBe(started.boundPort);
    expect(payload.token).toBe(started.server.token);
  });
});

describe('TASK-013 归档/安全删除 HTTP 端点与业务仓库硬红线', () => {
  let server: SwitchboardServerInstance | null = null;
  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('LocalAuthGuard 保护 4 端点、409 中文拒绝、SQLite 重启持久化、安全清理 Worktree/内部记忆且不动业务仓库', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-arch-中文-'));
    const repoPath = path.join(tempDir, 'biz-repo');
    const worktreeRoot = path.join(tempDir, 'wt-root');
    const memoryRootDir = path.join(tempDir, 'memory-root');
    const outsideWt = path.join(tempDir, 'outside-worktree');
    const dbPath = path.join(tempDir, 'switchboard.db');
    const insideWt = path.join(worktreeRoot, 'wt-task-inside');
    const decoyWt = path.join(worktreeRoot, 'wt-other-task');

    try {
      await fs.mkdir(repoPath, { recursive: true });
      await runGit(['init', '-b', 'main'], { cwd: repoPath });
      await runGit(['config', 'user.email', 'test@switchboard.local'], { cwd: repoPath });
      await runGit(['config', 'user.name', 'Test'], { cwd: repoPath });
      await fs.writeFile(path.join(repoPath, 'README.md'), '# 业务仓库\n', 'utf8');
      await runGit(['add', '.'], { cwd: repoPath });
      await runGit(['commit', '-m', 'init'], { cwd: repoPath });
      await fs.mkdir(path.join(repoPath, '.agent-collab'), { recursive: true });
      await fs.writeFile(path.join(repoPath, '.agent-collab', 'keep.md'), '业务记忆不可删除\n', 'utf8');
      await fs.mkdir(insideWt, { recursive: true });
      await fs.writeFile(path.join(insideWt, 'tmp.txt'), 'isolated', 'utf8');
      await fs.mkdir(decoyWt, { recursive: true });
      await fs.mkdir(outsideWt, { recursive: true });
      await fs.writeFile(path.join(outsideWt, 'keep.txt'), '外部目录不可删', 'utf8');

      server = await createSwitchboardServer({
        dbPath,
        port: 0,
        token: 'tok-task-013-fixed-secret-0123456789abcdef',
        worktreeRoot,
        memoryRootDir,
        runtime: false,
      });
      const baseUrl = server.baseUrl;
      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        Origin: baseUrl,
        'Content-Type': 'application/json',
      };
      const token = server.token;
      const command = async (body: unknown) =>
        fetch(`${baseUrl}/api/commands`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify(body),
        });

      // 1. 401 鉴权
      expect((await fetch(`${baseUrl}/api/projects/p1/archive`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/runs/r1/archive`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/projects/p1`, { method: 'DELETE' })).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/runs/r1`, { method: 'DELETE' })).status).toBe(401);

      // 2. 通过 POST /api/commands 创建数据并派发带 worktreePath 的任务
      expect((await command({
        type: 'project.create',
        payload: {
          id: 'p1', name: '业务项目', repoPath, defaultBaseBranch: 'main', verifyCommands: [],
          roleBindings: {}, syncMemoryToRepo: false, permissionMode: 'GRADED', commandWhitelist: [],
          maxReviewRejects: 2, maxConsecutiveErrors: 3, maxProcessCrashes: 2,
          silentTimeoutMinutes: 10, maxClarificationRounds: 3,
        },
      })).status).toBe(200);
      expect((await command({
        type: 'project.create',
        payload: {
          id: 'p2', name: '保留项目', repoPath, defaultBaseBranch: 'main', verifyCommands: [],
          roleBindings: {}, syncMemoryToRepo: false, permissionMode: 'GRADED', commandWhitelist: [],
          maxReviewRejects: 2, maxConsecutiveErrors: 3, maxProcessCrashes: 2,
          silentTimeoutMinutes: 10, maxClarificationRounds: 3,
        },
      })).status).toBe(200);
      for (const [runId, projectId] of [['r1', 'p1'], ['r2', 'p1'], ['r3', 'p1']] as const) {
        expect((await command({
          type: 'run.create',
          payload: { id: runId, projectId, title: `对话-${runId}`, goal: '', mode: 'multi' },
        })).status).toBe(200);
      }
      expect((await command({
        type: 'task.createDraft',
        payload: {
          runId: 'r1',
          tasks: [{ id: 't1', title: '活跃任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
        },
      })).status).toBe(200);
      expect((await command({ type: 'plan.approve', payload: { runId: 'r1' } })).status).toBe(200);
      expect((await command({
        type: 'task.dispatch',
        payload: { taskId: 't1', sessionId: 's-t1', worktreePath: insideWt },
      })).status).toBe(200);
      expect((await command({ type: 'task.markRunning', payload: { taskId: 't1', sessionId: 's-t1' } })).status).toBe(200);

      // 另一个 decoy worktree 归属另一个 run 的任务，删除 r1 时不得误删
      expect((await command({
        type: 'task.createDraft',
        payload: {
          runId: 'r2',
          tasks: [{ id: 't-decoy', title: '保留任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
        },
      })).status).toBe(200);
      expect((await command({ type: 'plan.approve', payload: { runId: 'r2' } })).status).toBe(200);
      expect((await command({
        type: 'task.dispatch',
        payload: { taskId: 't-decoy', sessionId: 's-decoy', worktreePath: decoyWt },
      })).status).toBe(200);

      // 3. 有活跃任务时归档项目与对话均返回 409 中文提示
      const busyProjArchive = await fetch(`${baseUrl}/api/projects/p1/archive`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ archived: true }),
      });
      expect(busyProjArchive.status).toBe(409);
      expect(((await busyProjArchive.json()) as { error: string }).error).toContain('该项目存在进行中的任务，请先等待完成或暂停后再归档');

      const busyRunArchive = await fetch(`${baseUrl}/api/runs/r1/archive`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ archived: true }),
      });
      expect(busyRunArchive.status).toBe(409);
      expect(((await busyRunArchive.json()) as { error: string }).error).toContain('该对话存在进行中的任务，请先等待完成或暂停后再归档');

      expect((await fetch(`${baseUrl}/api/projects/p1/archive`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ archived: 'bad' }),
      })).status).toBe(400);

      // 暂停 t1 后即可正常归档
      expect((await command({ type: 'task.pause', payload: { taskId: 't1', reason: '暂停测试' } })).status).toBe(200);
      expect((await command({ type: 'task.pause', payload: { taskId: 't-decoy', reason: '暂停测试' } })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/projects/p1/archive`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ archived: true }),
      })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/runs/r2/archive`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ archived: true }),
      })).status).toBe(200);

      // 4. 重启服务验证归档持久化
      await server.close();
      server = null;
      server = await createSwitchboardServer({
        dbPath, port: 0, token: 'tok-task-013-fixed-secret-0123456789abcdef', worktreeRoot, memoryRootDir, runtime: false,
      });
      expect(server.token).toBe(token);
      const auth2 = {
        Authorization: `Bearer ${token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };
      const snapAfterRestart = (await (await fetch(`${server.baseUrl}/api/snapshot`, { headers: auth2 })).json()) as {
        projects: Record<string, { archivedAt?: string }>;
        runs: Record<string, { archivedAt?: string; status?: string }>;
      };
      expect(snapAfterRestart.projects['p1']?.archivedAt).toBeTruthy();
      expect(snapAfterRestart.runs['r2']?.archivedAt).toBeTruthy();

      // 取消归档持久化 + POST /api/commands 兼容 project.archive/run.archive
      expect((await fetch(`${server.baseUrl}/api/projects/p1/archive`, {
        method: 'POST', headers: auth2, body: JSON.stringify({ archived: false }),
      })).status).toBe(200);
      expect((await fetch(`${server.baseUrl}/api/commands`, {
        method: 'POST', headers: auth2, body: JSON.stringify({ type: 'run.archive', payload: { runId: 'r2', archived: false } }),
      })).status).toBe(200);
      expect((await fetch(`${server.baseUrl}/api/commands`, {
        method: 'POST', headers: auth2, body: JSON.stringify({ type: 'run.archive', payload: { runId: 'r3', archived: true } }),
      })).status).toBe(200);

      // 准备内部记忆目录（两种目录形态）与业务仓库 .agent-collab 对照
      const memDirA = path.join(memoryRootDir, 'p1');
      const memDirB = path.join(memoryRootDir, 'projects', 'p1');
      await fs.mkdir(memDirA, { recursive: true });
      await fs.mkdir(memDirB, { recursive: true });
      await fs.writeFile(path.join(memDirA, 'm.md'), '内部记忆A', 'utf8');
      await fs.writeFile(path.join(memDirB, 'm.md'), '内部记忆B', 'utf8');

      const runCloseSpy = vi.spyOn(server.terminalManager, 'closeByRun');
      const projCloseSpy = vi.spyOn(server.terminalManager, 'closeByProject');

      // 5. 删除对话 r1（deleteSharedMemory 不涉及对话删除）：清理 insideWt，保留 decoyWt 与 outsideWt
      const delRunRes = await fetch(`${server.baseUrl}/api/runs/r1`, {
        method: 'DELETE', headers: auth2, body: JSON.stringify({}),
      });
      expect(delRunRes.status).toBe(200);
      expect(runCloseSpy.mock.calls.some((c) => c[0] === 'r1')).toBe(true);
      await expect(fs.stat(insideWt)).rejects.toThrow();
      expect((await fs.stat(decoyWt)).isDirectory()).toBe(true);

      // 6. deleteSharedMemory: false 保留内部记忆目录（删除 p2 同理或单独项目验证）
      await fs.mkdir(path.join(memoryRootDir, 'p2'), { recursive: true });
      const delP2KeepMem = await fetch(`${server.baseUrl}/api/projects/p2`, {
        method: 'DELETE', headers: auth2, body: JSON.stringify({ deleteSharedMemory: false }),
      });
      expect(delP2KeepMem.status).toBe(200);
      expect((await fs.stat(path.join(memoryRootDir, 'p2'))).isDirectory()).toBe(true);

      // 7. deleteSharedMemory: true 删除内部记忆目录（query/body 兼容），不动业务仓库
      const delP1DelMem = await fetch(`${server.baseUrl}/api/projects/p1?deleteSharedMemory=true`, {
        method: 'DELETE', headers: auth2,
      });
      expect(delP1DelMem.status).toBe(200);
      expect(projCloseSpy.mock.calls.some((c) => c[0] === 'p1')).toBe(true);
      await expect(fs.stat(memDirA)).rejects.toThrow();
      await expect(fs.stat(memDirB)).rejects.toThrow();

      // 不存在的项目/对话返回 404
      expect((await fetch(`${server.baseUrl}/api/projects/p1`, { method: 'DELETE', headers: auth2 })).status).toBe(404);
      expect((await fetch(`${server.baseUrl}/api/runs/r1`, { method: 'DELETE', headers: auth2 })).status).toBe(404);

      // 8. 再次重启验证已删除记录绝不复活
      await server.close();
      server = null;
      server = await createSwitchboardServer({
        dbPath, port: 0, token: 'tok-task-013-fixed-secret-0123456789abcdef', worktreeRoot, memoryRootDir, runtime: false,
      });
      const finalSnap = (await (await fetch(`${server.baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${token}` },
      })).json()) as { projects: Record<string, unknown>; runs: Record<string, unknown>; tasks: Record<string, unknown> };
      expect(finalSnap.projects['p1']).toBeUndefined();
      expect(finalSnap.projects['p2']).toBeUndefined();
      expect(finalSnap.runs['r1']).toBeUndefined();
      expect(finalSnap.runs['r2']).toBeUndefined();
      expect(finalSnap.runs['r3']).toBeUndefined();
      expect(finalSnap.tasks['t1']).toBeUndefined();

      // 硬红线断言：业务仓库及 .agent-collab、非 worktreeRoot 目录 100% 完好
      expect((await fs.stat(repoPath)).isDirectory()).toBe(true);
      expect(await fs.readFile(path.join(repoPath, 'README.md'), 'utf8')).toContain('业务仓库');
      expect(await fs.readFile(path.join(repoPath, '.agent-collab', 'keep.md'), 'utf8')).toContain('不可删除');
      expect(await fs.readFile(path.join(outsideWt, 'keep.txt'), 'utf8')).toBe('外部目录不可删');
      const branchCheck = await runGit(['branch', '--show-current'], { cwd: repoPath });
      expect(branchCheck.stdout.trim()).toBe('main');
      runCloseSpy.mockRestore();
      projCloseSpy.mockRestore();
    } finally {
      if (server) {
        await server.close();
        server = null;
      }
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('TASK-015 默认策略幂等预置、MCP 动态解析与引用删前拦截', () => {
  it('seeds default collaboration strategy idempotently on first boot and never duplicates after restart or rename', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-strategy-seed-'));
    const dbPath = path.join(tempDir, 'switchboard.db');
    const cacheDir = path.join(tempDir, 'cache');
    await fs.mkdir(cacheDir, { recursive: true });
    // Pre-seed provider catalog cache so ensureDefaultStrategy picks recommended models without slow ACP probes
    await fs.writeFile(
      path.join(cacheDir, 'provider-catalog.json'),
      JSON.stringify({
        savedAt: '2026-12-29T00:00:00.000Z',
        entries: [
          {
            providerId: 'agy',
            available: true,
            acpSupported: true,
            probeSource: 'acp',
            defaultModel: 'gemini-4-neon',
            defaultEffort: 'high',
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
            models: [
              { id: 'gemini-4-neon', name: 'Gemini 4 Neon', locked: false, recommendedDefaultAllowed: true },
              { id: 'claude-4-sonnet', name: 'Claude 4 Sonnet', locked: false, recommendedDefaultAllowed: false },
            ],
            probedAt: '2026-12-29T00:00:00.000Z',
          },
          {
            providerId: 'qoderclicn',
            available: true,
            acpSupported: true,
            probeSource: 'acp',
            defaultModel: 'kmodel',
            defaultEffort: 'medium',
            supportedEfforts: ['low', 'medium', 'high'],
            models: [
              { id: 'kmodel', name: 'Kimi-K3.2-Flash', locked: false, recommendedDefaultAllowed: true },
            ],
            probedAt: '2026-12-29T00:00:00.000Z',
          },
          {
            providerId: 'trae',
            available: true,
            acpSupported: false,
            probeSource: 'bridge',
            runtimeKind: 'client-bridge',
            supportsCoordinator: false,
            models: [
              { id: 'trae-desktop-default', name: 'TRAE 桌面端', locked: false, recommendedDefaultAllowed: true },
            ],
            probedAt: '2026-12-29T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );

    let srv: SwitchboardServerInstance | null = null;
    try {
      srv = await createSwitchboardServer({
        dbPath,
        cacheDir,
        port: 0,
        runtime: false,
      });

      const strategies1 = Object.values(srv.sink.getSnapshot().strategies);
      expect(strategies1).toHaveLength(1);
      const seeded = strategies1[0]!;
      expect(seeded.name).toBe('默认多引擎协作');
      expect(seeded.isDefault).toBe(true);
      expect(seeded.coordinatorProvider).toBe('agy');
      expect(seeded.coordinatorModel).toBe('gemini-4-neon');
      expect(seeded.coordinatorEffort).toBe('high');
      expect(seeded.availableProviders).toEqual(['agy', 'qoderclicn', 'trae']);
      expect(seeded.allowedModelsByProvider).toEqual({
        agy: ['gemini-4-neon'],
        qoderclicn: ['kmodel'],
      });
      expect(seeded.permissionMode).toBe('GRADED');
      expect(seeded.autoApprovePlan).toBe(false);

      // Calling ensureDefaultStrategy again is strictly idempotent
      await srv.ensureDefaultStrategy();
      expect(Object.values(srv.sink.getSnapshot().strategies)).toHaveLength(1);

      // Rename the seeded strategy via HTTP command
      const renameRes = await fetch(`${srv.baseUrl}/api/commands`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'strategy.update',
          payload: { strategyId: seeded.id, name: '我的自定义主力策略' },
        }),
      });
      expect(renameRes.status).toBe(200);
      await srv.close();
      srv = null;

      // Restart server on same DB -> must NOT seed a duplicate default strategy
      srv = await createSwitchboardServer({
        dbPath,
        cacheDir,
        port: 0,
        runtime: false,
      });
      const strategiesAfterRestart = Object.values(srv.sink.getSnapshot().strategies);
      expect(strategiesAfterRestart).toHaveLength(1);
      expect(strategiesAfterRestart[0]?.id).toBe(seeded.id);
      expect(strategiesAfterRestart[0]?.name).toBe('我的自定义主力策略');
      expect(strategiesAfterRestart[0]?.isDefault).toBe(true);
    } finally {
      if (srv) await srv.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('propagates strategy.updated dynamically to MCP getProjectAvailableProviders / getProjectAllowedModels and rejects deleting in-use strategy', async () => {
    let srv: SwitchboardServerInstance | null = null;
    try {
      srv = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        runtime: false,
        skipDefaultStrategySeed: true,
      });
      const authHeaders = {
        Authorization: `Bearer ${srv.token}`,
        Origin: srv.baseUrl,
        'Content-Type': 'application/json',
      };
      const sendCmd = async (cmd: unknown) =>
        fetch(`${srv!.baseUrl}/api/commands`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify(cmd),
        });

      expect(
        (
          await sendCmd({
            type: 'strategy.create',
            payload: {
              id: 'strat-1',
              name: '策略 1',
              coordinatorProvider: 'agy',
              coordinatorModel: 'gemini-4-neon',
              availableProviders: ['agy', 'qoderclicn'],
              allowedModelsByProvider: {
                agy: ['gemini-4-neon'],
                qoderclicn: ['kmodel'],
              },
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await sendCmd({
            type: 'strategy.create',
            payload: {
              id: 'strat-2',
              name: '策略 2',
              coordinatorProvider: 'agy',
              availableProviders: ['agy'],
            },
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await sendCmd({
            type: 'project.create',
            payload: {
              id: 'p-mcp',
              name: 'MCP 动态策略项目',
              repoPath: 'E:\\mcp-dyn',
              defaultBaseBranch: 'main',
              strategyId: 'strat-1',
            },
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await sendCmd({
            type: 'run.create',
            payload: {
              id: 'r-mcp',
              projectId: 'p-mcp',
              title: 'Run MCP',
              goal: '',
              mode: 'multi',
            },
          })
        ).status,
      ).toBe(200);

      // Deleting strat-1 while bound by p-mcp must return HTTP 409 STRATEGY_IN_USE
      const delRes = await sendCmd({
        type: 'strategy.delete',
        payload: { strategyId: 'strat-1' },
      });
      expect(delRes.status).toBe(409);
      const delBody = (await delRes.json()) as { ok: boolean; code: string; error: string };
      expect(delBody.ok).toBe(false);
      expect(delBody.code).toBe('STRATEGY_IN_USE');
      expect(delBody.error).toContain('MCP 动态策略项目');

      // Issue a coordinator MCP token and call board_create_tasks via /mcp
      const coordToken = srv.tokenRegistry.issue({
        projectId: 'p-mcp',
        runId: 'r-mcp',
        role: 'COORDINATOR',
      });
      const callMcp = async (id: number, name: string, args: Record<string, unknown>) => {
        const resp = await fetch(`${srv!.baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${coordToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        return (await resp.json()) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
      };

      // Before updating strategy: workbuddy is rejected by MCP bus
      const blockedBefore = await callMcp(1, 'board_create_tasks', {
        tasks: [{ id: 't-wb-1', title: 'WB', spec: 's', providerId: 'workbuddy' }],
      });
      expect(blockedBefore.result?.isError).toBe(true);

      // Update strategy dynamically: add workbuddy and switch qoderclicn whitelist to qmodel
      expect(
        (
          await sendCmd({
            type: 'strategy.update',
            payload: {
              strategyId: 'strat-1',
              availableProviders: ['agy', 'qoderclicn', 'workbuddy'],
              allowedModelsByProvider: {
                agy: ['gemini-4-neon'],
                qoderclicn: ['qmodel'],
              },
            },
          })
        ).status,
      ).toBe(200);

      // After updating strategy: old qoderclicn model kmodel is rejected immediately by MCP bus
      const blockedOldModel = await callMcp(2, 'board_create_tasks', {
        tasks: [
          {
            id: 't-old-model',
            title: 'Old model',
            spec: 's',
            providerId: 'qoderclicn',
            model: 'kmodel',
          },
        ],
      });
      expect(blockedOldModel.result?.isError).toBe(true);

      // And newly allowed workbuddy + qmodel succeed immediately via MCP bus!
      const allowedAfter = await callMcp(3, 'board_create_tasks', {
        tasks: [
          { id: 't-wb-ok', title: 'WB OK', spec: 's', providerId: 'workbuddy' },
          {
            id: 't-qmodel-ok',
            title: 'QModel OK',
            spec: 's',
            providerId: 'qoderclicn',
            model: 'qmodel',
          },
        ],
      });
      expect(allowedAfter.result?.isError).toBeFalsy();
      expect(srv.sink.getSnapshot().tasks['t-wb-ok']).toBeDefined();
      expect(srv.sink.getSnapshot().tasks['t-qmodel-ok']?.model).toBe('qmodel');
    } finally {
      if (srv) await srv.close();
    }
  });
});

describe('TASK-017 自定义 ACP 缓存失效、目录刷新、连通测试端点与 MCP 扩展引擎放行', () => {
  let srv: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('upserting/deleting custom ACP invalidates catalog cache, MCP board_create_tasks accepts opencode & custom-acp:*, and POST /api/providers/custom-acp/test verifies connectivity', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-custom-acp-'));
    try {
      const fakeCfg = FakeAcpServer.createSpawnConfig();
      const nonAcpJs = path.join(tempDir, 'non-acp.cjs');
      await fs.writeFile(nonAcpJs, 'process.exit(1);\n', 'utf8');

      srv = await createSwitchboardServer({
        dbPath: ':memory:',
        cacheDir: path.join(tempDir, 'cache'),
        port: 0,
        runtime: false,
        skipDefaultStrategySeed: true,
        providerProber: async () => [
          {
            providerId: 'agy',
            available: true,
            version: '1.6.4',
            acpSupported: true,
            runtimeKind: 'acp-cli',
            supportsCoordinator: true,
            checkedAt: new Date().toISOString(),
          },
          {
            providerId: 'opencode',
            available: true,
            version: '0.15.0',
            acpSupported: true,
            runtimeKind: 'acp-cli',
            supportsCoordinator: true,
            checkedAt: new Date().toISOString(),
          },
        ],
      });

      const headers = {
        Authorization: `Bearer ${srv.token}`,
        Origin: srv.baseUrl,
        'Content-Type': 'application/json',
      };

      // 1. Auth guard on POST /api/providers/custom-acp/test
      expect(
        (
          await fetch(`${srv.baseUrl}/api/providers/custom-acp/test`, {
            method: 'POST',
            body: JSON.stringify({ command: fakeCfg.command, args: fakeCfg.args }),
          })
        ).status,
      ).toBe(401);

      // 2. Prime catalog cache before adding custom ACP
      const cat1Res = await fetch(`${srv.baseUrl}/api/providers/catalog`, { headers });
      expect(cat1Res.status).toBe(200);
      const cat1 = (await cat1Res.json()) as {
        providers: Array<{ providerId: string; displayName?: string }>;
      };
      expect(cat1.providers.some((p) => p.providerId === 'opencode')).toBe(true);
      expect(cat1.providers.some((p) => p.providerId === 'custom-acp:demo-acp')).toBe(false);

      // 3. Upsert custom ACP provider via /api/commands -> auto-invalidates catalog cache
      const upsertRes = await fetch(`${srv.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'provider.customAcp.upsert',
          payload: {
            slug: 'demo-acp',
            name: '演示 ACP 引擎',
            command: fakeCfg.command,
            args: fakeCfg.args,
          },
        }),
      });
      expect(upsertRes.status).toBe(200);

      // Without ?refresh=true, catalog must immediately include the newly upserted custom ACP!
      const cat2Res = await fetch(`${srv.baseUrl}/api/providers/catalog`, { headers });
      expect(cat2Res.status).toBe(200);
      const cat2 = (await cat2Res.json()) as {
        providers: Array<{ providerId: string; displayName?: string; available: boolean }>;
      };
      const customEntry = cat2.providers.find((p) => p.providerId === 'custom-acp:demo-acp');
      expect(customEntry).toBeDefined();
      expect(customEntry?.displayName).toBe('演示 ACP 引擎');
      expect(customEntry?.available).toBe(true);

      // 4. POST /api/providers/custom-acp/test — reachable FakeAcpServer -> ok: true, acpSupported: true
      const testOkRes = await fetch(`${srv.baseUrl}/api/providers/custom-acp/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ providerId: 'custom-acp:demo-acp' }),
      });
      expect(testOkRes.status).toBe(200);
      const testOk = (await testOkRes.json()) as {
        ok: boolean;
        available: boolean;
        acpSupported: boolean;
        executablePath?: string;
      };
      expect(testOk.ok).toBe(true);
      expect(testOk.available).toBe(true);
      expect(testOk.acpSupported).toBe(true);
      expect(testOk.executablePath).toBeTruthy();

      // Non-ACP executable -> available: true, acpSupported: false, ok: false
      const testNonAcpRes = await fetch(`${srv.baseUrl}/api/providers/custom-acp/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ command: process.execPath, args: [nonAcpJs] }),
      });
      expect(testNonAcpRes.status).toBe(200);
      const testNonAcp = (await testNonAcpRes.json()) as {
        ok: boolean;
        available: boolean;
        acpSupported: boolean;
      };
      expect(testNonAcp.ok).toBe(false);
      expect(testNonAcp.available).toBe(true);
      expect(testNonAcp.acpSupported).toBe(false);

      // Missing executable -> available: false, acpSupported: false, ok: false
      const testMissingRes = await fetch(`${srv.baseUrl}/api/providers/custom-acp/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ command: path.join(tempDir, 'definitely-does-not-exist-cli.exe') }),
      });
      expect(testMissingRes.status).toBe(200);
      const testMissing = (await testMissingRes.json()) as {
        ok: boolean;
        available: boolean;
        acpSupported: boolean;
      };
      expect(testMissing.ok).toBe(false);
      expect(testMissing.available).toBe(false);
      expect(testMissing.acpSupported).toBe(false);

      // 5. MCP board_create_tasks accepts new built-in opencode & custom-acp:demo-acp
      await fetch(`${srv.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'project.create',
          payload: {
            id: 'proj-ext',
            name: '扩展引擎项目',
            repoPath: tempDir,
            defaultBaseBranch: 'main',
            coordinatorProvider: 'agy',
            availableProviders: ['agy', 'opencode', 'custom-acp:demo-acp'],
          },
        }),
      });
      await fetch(`${srv.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'run.create',
          payload: { id: 'run-ext', projectId: 'proj-ext', title: 'R', mode: 'multi' },
        }),
      });
      const mcpToken = srv.tokenRegistry.issue({
        projectId: 'proj-ext',
        runId: 'run-ext',
        role: 'COORDINATOR',
      });
      const mcpRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'board_create_tasks',
            arguments: {
              tasks: [
                { id: 't-oc', title: 'OpenCode 任务', spec: 's', providerId: 'opencode' },
                { id: 't-ca', title: 'Custom ACP 任务', spec: 's', providerId: 'custom-acp:demo-acp' },
              ],
            },
          },
        }),
      });
      expect(mcpRes.status).toBe(200);
      const mcpBody = (await mcpRes.json()) as { result?: { isError?: boolean } };
      expect(mcpBody.result?.isError).toBeFalsy();
      expect(srv.sink.getSnapshot().tasks['t-oc']?.providerId).toBe('opencode');
      expect(srv.sink.getSnapshot().tasks['t-ca']?.providerId).toBe('custom-acp:demo-acp');

      // Deleting custom-acp while referenced by proj-ext -> rejected with 409 PROVIDER_IN_USE
      const delBlocked = await fetch(`${srv.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'provider.customAcp.delete',
          payload: { providerId: 'custom-acp:demo-acp' },
        }),
      });
      expect(delBlocked.status).toBe(409);

      // Delete project, then delete custom ACP -> succeeds & invalidates catalog cache
      await fetch(`${srv.baseUrl}/api/projects/proj-ext`, { method: 'DELETE', headers });
      const delOk = await fetch(`${srv.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'provider.customAcp.delete',
          payload: { providerId: 'custom-acp:demo-acp' },
        }),
      });
      expect(delOk.status).toBe(200);

      const cat3Res = await fetch(`${srv.baseUrl}/api/providers/catalog`, { headers });
      const cat3 = (await cat3Res.json()) as { providers: Array<{ providerId: string }> };
      expect(cat3.providers.some((p) => p.providerId === 'custom-acp:demo-acp')).toBe(false);
    } finally {
      if (srv) {
        await srv.close();
        srv = null;
      }
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe('TASK-018C 一键安装 HTTP 端点鉴权、白名单与生命周期', () => {
  let srv: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('4 个 /api/providers/install* 端点走鉴权守卫、返回规格并支持 mock 启停/取消与 400/404', async () => {
    const { EventEmitter } = await import('node:events');
    const { ProviderInstallerService } = await import('./provider-installer.js');
    const spawned: Array<{ command: string; args: string[]; shell?: boolean }> = [];
    const installer = new ProviderInstallerService({
      npmCommandResolver: () => 'npm-mock-bin',
      onInstallSucceeded: () => undefined,
      spawnImpl: ((command: string, args: string[], options: { shell?: boolean }) => {
        spawned.push({ command, args, shell: options?.shell });
        return Object.assign(new EventEmitter(), {
          pid: 999999,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
        });
      }) as never,
    });

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-http-install-'));
    try {
      srv = await createSwitchboardServer({
        dbPath: ':memory:',
        cacheDir: path.join(tempDir, 'cache'),
        port: 0,
        runtime: false,
        skipDefaultStrategySeed: true,
        providerInstaller: installer,
      });
      const auth = {
        Authorization: `Bearer ${srv.token}`,
        Origin: srv.baseUrl,
        'Content-Type': 'application/json',
      };
      const base = srv.baseUrl;

      // 1. 未带 token 4 个端点全部 401
      expect((await fetch(`${base}/api/providers/install-specs`)).status).toBe(401);
      expect(
        (
          await fetch(`${base}/api/providers/install`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ providerId: 'opencode' }),
          })
        ).status,
      ).toBe(401);
      expect((await fetch(`${base}/api/providers/install/pinst-x`)).status).toBe(401);
      expect(
        (await fetch(`${base}/api/providers/install/pinst-x/cancel`, { method: 'POST' })).status,
      ).toBe(401);

      // 2. 白名单规格查询
      const specsRes = await fetch(`${base}/api/providers/install-specs`, { headers: auth });
      expect(specsRes.status).toBe(200);
      const specsBody = (await specsRes.json()) as {
        ok: boolean;
        specs: Array<{ providerId: string; method: string }>;
      };
      expect(specsBody.ok).toBe(true);
      expect(specsBody.specs).toHaveLength(11);
      expect(specsBody.specs.filter((s) => s.method === 'npm')).toHaveLength(9);

      // 3. 非白名单 / manual / 非法 variant 全部 400 中文错误
      for (const badBody of [
        { providerId: 'agy' },
        { providerId: 'trae' },
        { providerId: 'custom-acp:abc' },
        { providerId: 'unknown-cli' },
        { providerId: 'claude', variant: 'bad-variant' },
        {},
      ]) {
        const res = await fetch(`${base}/api/providers/install`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify(badBody),
        });
        expect(res.status).toBe(400);
        const data = (await res.json()) as { ok: boolean; error: string };
        expect(data.ok).toBe(false);
        expect(data.error.length).toBeGreaterThan(0);
      }
      expect(spawned).toHaveLength(0);

      // 4. 合法启动 -> 轮询 -> 取消；未知 jobId 404
      const startRes = await fetch(`${base}/api/providers/install`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ providerId: 'codex' }),
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as {
        ok: boolean;
        job: { id: string; status: string; packages: string[] };
      };
      expect(started.ok).toBe(true);
      expect(started.job.status).toBe('running');
      expect(started.job.packages).toEqual(['@openai/codex', '@agentclientprotocol/codex-acp']);
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.shell).toBe(false);

      const getRes = await fetch(`${base}/api/providers/install/${started.job.id}`, {
        headers: auth,
      });
      expect(getRes.status).toBe(200);
      expect(((await getRes.json()) as { job: { id: string } }).job.id).toBe(started.job.id);

      expect((await fetch(`${base}/api/providers/install/missing`, { headers: auth })).status).toBe(404);
      expect(
        (await fetch(`${base}/api/providers/install/missing/cancel`, { method: 'POST', headers: auth })).status,
      ).toBe(404);

      const cancelRes = await fetch(
        `${base}/api/providers/install/${started.job.id}/cancel`,
        { method: 'POST', headers: auth },
      );
      expect(cancelRes.status).toBe(200);
      expect(((await cancelRes.json()) as { job: { status: string } }).job.status).toBe('cancelled');

      // 5. close() 调用 dispose 清理安装器
      await srv.close();
      srv = null;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe('TASK-019 /api/providers/api 直连 API 渠道端点与零明文密钥隔离', () => {
  it('enforces 401 auth, handles CRUD + test + PROVIDER_IN_USE, keeps API key out of SQLite/HTTP/snapshot, and allows Anthropic Claude models by default', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-api-http-中文-'));
    const dbPath = path.join(tempDir, 'switchboard.db');
    const secretFile = path.join(tempDir, 'secrets', 'credentials.dpapi.json');
    const secretKey = 'sk-ant-SUPER-SECRET-TOKEN-99887766';
    const tempProbeKey = 'sk-temp-PROBE-ONLY-NEVER-PERSIST-5544';
    let srv: SwitchboardServerInstance | null = null;

    try {
      const secretStore = new LocalSecretStore({ filePath: secretFile });
      const mockApiFetch = vi.fn(async (url: string, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        if (url.includes('/models') && hdrs['x-api-key']) {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
                { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      });

      srv = await createSwitchboardServer({
        dbPath,
        port: 0,
        runtime: false,
        secretStore,
        apiProviderFetch: mockApiFetch,
        providerProber: async () => [],
      });

      const base = srv.baseUrl;
      const auth = {
        Authorization: `Bearer ${srv.token}`,
        'Content-Type': 'application/json',
      };

      // 1. All 5 endpoints require auth (401 without token)
      expect((await fetch(`${base}/api/providers/api`)).status).toBe(401);
      expect((await fetch(`${base}/api/providers/api`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(`${base}/api/providers/api/api:x`, { method: 'PATCH', body: '{}' })).status).toBe(401);
      expect((await fetch(`${base}/api/providers/api/api:x`, { method: 'DELETE' })).status).toBe(401);
      expect((await fetch(`${base}/api/providers/api/api:x/test`, { method: 'POST', body: '{}' })).status).toBe(401);

      // 2. GET returns all 13 vendor presets
      const initialListRes = await fetch(`${base}/api/providers/api`, { headers: auth });
      expect(initialListRes.status).toBe(200);
      const initialList = (await initialListRes.json()) as {
        ok: boolean;
        presets: Array<{ vendor: string }>;
        providers: unknown[];
      };
      expect(initialList.ok).toBe(true);
      expect(initialList.presets).toHaveLength(13);
      expect(initialList.providers).toHaveLength(0);

      // 3. POST creates Anthropic channel with encrypted DPAPI secret
      const createRes = await fetch(`${base}/api/providers/api`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          slug: 'anthropic-pro',
          name: 'Anthropic 直连',
          vendor: 'anthropic',
          models: [
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', enabled: true },
            { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', enabled: true },
          ],
          defaultModel: 'claude-sonnet-4-6',
          apiKey: secretKey,
        }),
      });
      expect(createRes.status).toBe(200);
      const createText = await createRes.text();
      expect(createText).not.toContain(secretKey);
      const created = JSON.parse(createText) as {
        ok: boolean;
        provider: { id: string; hasApiKey: boolean; apiKeyHint?: string };
      };
      expect(created.ok).toBe(true);
      expect(created.provider.id).toBe('api:anthropic-pro');
      expect(created.provider.hasApiKey).toBe(true);
      expect(created.provider.apiKeyHint).toBe('sk-a...7766');

      // 4. Verify ZERO plaintext key in secret file, SQLite DB file, HTTP GET list, and /api/snapshot
      const secretFileRaw = await fs.readFile(secretFile, 'utf8');
      expect(secretFileRaw).not.toContain(secretKey);
      const dbRaw = (await fs.readFile(dbPath)).toString('latin1');
      expect(dbRaw).not.toContain(secretKey);

      const listText = await (await fetch(`${base}/api/providers/api`, { headers: auth })).text();
      expect(listText).not.toContain(secretKey);
      const snapText = await (await fetch(`${base}/api/snapshot`, { headers: auth })).text();
      expect(snapText).not.toContain(secretKey);

      // 5. Catalog exposes api:anthropic-pro as api-agent with supportsCoordinator=true and Claude recommendedDefaultAllowed=true
      const catalogRes = await fetch(`${base}/api/providers/catalog?refresh=true`, { headers: auth });
      expect(catalogRes.status).toBe(200);
      const catalogData = (await catalogRes.json()) as {
        ok: boolean;
        providers: Array<{
          providerId: string;
          available: boolean;
          runtimeKind: string;
          supportsCoordinator: boolean;
          models: Array<{ id: string; recommendedDefaultAllowed: boolean }>;
        }>;
      };
      const apiEntry = catalogData.providers.find((p) => p.providerId === 'api:anthropic-pro');
      expect(apiEntry).toBeTruthy();
      expect(apiEntry?.available).toBe(true);
      expect(apiEntry?.runtimeKind).toBe('api-agent');
      expect(apiEntry?.supportsCoordinator).toBe(true);
      expect(
        apiEntry?.models.every((m) => m.recommendedDefaultAllowed === true),
      ).toBe(true);

      // 6. Test connection (both stored DPAPI key and unsaved inline key)
      const testRes = await fetch(`${base}/api/providers/api/api%3Aanthropic-pro/test`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(testRes.status).toBe(200);
      const testData = (await testRes.json()) as { ok: boolean; models: Array<{ id: string }> };
      expect(testData.ok).toBe(true);
      expect(testData.models.some((m) => m.id === 'claude-opus-4-6')).toBe(true);

      const inlineTestRes = await fetch(`${base}/api/providers/api/_preview/test`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ vendor: 'anthropic', apiKey: tempProbeKey }),
      });
      const inlineText = await inlineTestRes.text();
      expect(inlineText).not.toContain(tempProbeKey);
      expect((await fs.readFile(secretFile, 'utf8'))).not.toContain(tempProbeKey);

      // 7. PATCH updates metadata & clears key -> catalog reports unavailable ("尚未配置 API Key")
      const patchRes = await fetch(`${base}/api/providers/api/api%3Aanthropic-pro`, {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({ name: 'Anthropic 更新名', clearApiKey: true }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        provider: { name: string; hasApiKey: boolean };
      };
      expect(patched.provider.name).toBe('Anthropic 更新名');
      expect(patched.provider.hasApiKey).toBe(false);

      const catalogAfterClear = (await (
        await fetch(`${base}/api/providers/catalog?refresh=true`, { headers: auth })
      ).json()) as {
        providers: Array<{ providerId: string; available: boolean; error?: string }>;
      };
      const clearedEntry = catalogAfterClear.providers.find(
        (p) => p.providerId === 'api:anthropic-pro',
      );
      expect(clearedEntry?.available).toBe(false);
      expect(clearedEntry?.error).toContain('API Key');

      // 8. Reference in strategy -> DELETE blocked with 409 PROVIDER_IN_USE
      srv.sink.commitCommand({
        type: 'strategy.create',
        payload: {
          id: 'strat-use-api',
          name: '使用 Anthropic 的策略',
          coordinatorProvider: 'api:anthropic-pro',
          availableProviders: ['api:anthropic-pro'],
        },
      });
      const blockedDel = await fetch(`${base}/api/providers/api/api%3Aanthropic-pro`, {
        method: 'DELETE',
        headers: auth,
      });
      expect(blockedDel.status).toBe(409);
      const blockedJson = (await blockedDel.json()) as { code?: string };
      expect(blockedJson.code).toBe('PROVIDER_IN_USE');

      // Remove reference -> DELETE succeeds and removes secret
      srv.sink.commitCommand({
        type: 'strategy.update',
        payload: {
          strategyId: 'strat-use-api',
          coordinatorProvider: 'agy',
          availableProviders: ['agy'],
        },
      });
      const okDel = await fetch(`${base}/api/providers/api/api%3Aanthropic-pro`, {
        method: 'DELETE',
        headers: auth,
      });
      expect(okDel.status).toBe(200);
      expect(await secretStore.hasSecret('api-provider:api:anthropic-pro')).toBe(false);

      await srv.close();
      srv = null;
    } finally {
      if (srv) await srv.close().catch(() => undefined);
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
