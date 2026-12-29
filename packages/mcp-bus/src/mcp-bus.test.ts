import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientCommand } from '@switchboard/contracts';
import {
  CasConflictError,
  MarkdownMemoryStore,
  McpCollabBus,
  McpTokenRegistry,
  resolveStdioBridgeScriptPath,
  ROLE_TOOL_SETS,
  runStdioMcpBridge,
} from './index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createHarness(syncMemoryToRepo = false, repoPath?: string) {
  const tokenRegistry = new McpTokenRegistry();
  let currentSync = syncMemoryToRepo;
  return {
    tokenRegistry,
    setSync: (v: boolean) => {
      currentSync = v;
    },
    buildBus: async (rootDir: string) => {
      const memoryStore = new MarkdownMemoryStore({ rootDir });
      const commands: ClientCommand[] = [];
      const bus = new McpCollabBus({
        tokenRegistry,
        memoryStore,
        submitCommand: (cmd) => {
          commands.push(cmd);
          return { events: [], latestSeq: commands.length };
        },
        getProjectMemorySync: () =>
          repoPath ? { syncMemoryToRepo: currentSync, repoPath } : { syncMemoryToRepo: false },
      });
      return { bus, memoryStore, commands };
    },
  };
}

describe('McpTokenRegistry', () => {
  it('issues, verifies and revokes opaque tokens bound to session claims without persistence', () => {
    const reg = new McpTokenRegistry();
    const token = reg.issue({ projectId: 'p1', runId: 'r1', taskId: 't1', role: 'WORKER' });
    expect(token.length).toBeGreaterThanOrEqual(32);
    const claims = reg.verify(token);
    expect(claims).toEqual({ projectId: 'p1', runId: 'r1', taskId: 't1', role: 'WORKER' });
    expect(reg.verify(token + 'x')).toBeNull();
    expect(reg.verify('')).toBeNull();
    expect(reg.revoke(token)).toBe(true);
    expect(reg.verify(token)).toBeNull();
    expect(reg.revoke(token)).toBe(false);
  });
});

describe('MarkdownMemoryStore & MCP CAS / role permission rules', () => {
  it('enforces role minimum permissions over HTTP JSON-RPC and tools/list', async () => {
    const root = await makeTempDir('sb-mem-role-');
    const { tokenRegistry, buildBus } = createHarness();
    const { bus } = await buildBus(root);

    const workerToken = tokenRegistry.issue({ projectId: 'p1', runId: 'r1', taskId: 't1', role: 'WORKER' });
    const reviewerToken = tokenRegistry.issue({ projectId: 'p1', runId: 'r1', role: 'REVIEWER' });
    const coordToken = tokenRegistry.issue({ projectId: 'p1', runId: 'r1', role: 'COORDINATOR' });
    const crToken = tokenRegistry.issue({ projectId: 'p1', runId: 'r1', taskId: 't2', role: 'CONFLICT_RESOLVER' });

    const workerList = await bus.processHttp({
      method: 'POST',
      authorization: `Bearer ${workerToken}`,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(workerList.status).toBe(200);
    const workerTools = (workerList.body as { result: { tools: Array<{ name: string }> } }).result.tools.map(
      (t) => t.name,
    );
    expect([...workerTools].sort()).toEqual([...ROLE_TOOL_SETS.WORKER].sort());
    expect(workerTools).not.toContain('board_create_tasks');

    // Worker calling board_create_tasks -> isError FORBIDDEN_TOOL
    const forbiddenByWorker = await bus.processHttp({
      method: 'POST',
      authorization: `Bearer ${workerToken}`,
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'board_create_tasks', arguments: { tasks: [{ title: 'x' }] } },
      },
    });
    expect(forbiddenByWorker.status).toBe(200);
    const wResult = (forbiddenByWorker.body as {
      result: { isError: boolean; structuredContent: { code: string } };
    }).result;
    expect(wResult.isError).toBe(true);
    expect(wResult.structuredContent.code).toBe('FORBIDDEN_TOOL');

    await expect(bus.callTool(workerToken, 'board_create_tasks', { tasks: [{ title: 'x' }] })).rejects.toMatchObject({
      code: 'FORBIDDEN_TOOL',
    });

    // Reviewer calling memory_write -> rejected
    await expect(
      bus.callTool(reviewerToken, 'memory_write', { slug: 'a', content: 'nope' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN_TOOL' });

    // Reviewer calling memory_read -> allowed
    const reviewerRead = await bus.callTool(reviewerToken, 'memory_list', {});
    expect(reviewerRead.ok).toBe(true);

    // Conflict resolver cannot memory_write or board_create_tasks
    await expect(bus.callTool(crToken, 'memory_write', { slug: 'a', content: 'x' })).rejects.toMatchObject({
      code: 'FORBIDDEN_TOOL',
    });
  });

  it('submits board_create_tasks ClientCommand for COORDINATOR and memory CAS conflicts on stale version/hash', async () => {
    const root = await makeTempDir('sb-mem-cas-');
    const tokenRegistry = new McpTokenRegistry();
    const memoryStore = new MarkdownMemoryStore({ rootDir: root });
    const commands: ClientCommand[] = [];
    const bus = new McpCollabBus({
      tokenRegistry,
      memoryStore,
      submitCommand: (cmd) => {
        commands.push(cmd);
        return { events: [], latestSeq: commands.length };
      },
    });

    const coordToken = tokenRegistry.issue({ projectId: 'proj-cas', runId: 'run-1', role: 'COORDINATOR' });
    const created = await bus.callTool(coordToken, 'board_create_tasks', {
      tasks: [{ title: '任务 A', spec: '规格 A' }],
    });
    expect(created.ok).toBe(true);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.type).toBe('task.createDraft');

    const workerToken = tokenRegistry.issue({ projectId: 'proj-cas', runId: 'run-1', taskId: 'task-1', role: 'WORKER' });
    const first = await bus.callTool(workerToken, 'memory_write', {
      slug: '架构约定',
      content: '第一版架构决策',
    });
    expect(first.version).toBe(1);
    const firstHash = first.contentHash as string;

    const readBack = await bus.callTool(workerToken, 'memory_read', { slug: '架构约定' });
    expect(readBack.content).toBe('第一版架构决策');
    expect(readBack.version).toBe(1);
    expect(readBack.contentHash).toBe(firstHash);

    // Concurrent CAS writes with same expectedVersion: exactly one succeeds
    const results = await Promise.allSettled([
      bus.callTool(workerToken, 'memory_write', {
        slug: '架构约定',
        content: '并发 A',
        expectedVersion: 1,
        expectedHash: firstHash,
      }),
      bus.callTool(workerToken, 'memory_write', {
        slug: '架构约定',
        content: '并发 B',
        expectedVersion: 1,
        expectedHash: firstHash,
      }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'CAS_CONFLICT' });

    // Stale expectedHash also rejected
    await expect(
      bus.callTool(workerToken, 'memory_write', {
        slug: '架构约定',
        content: '旧哈希覆盖',
        expectedHash: firstHash,
      }),
    ).rejects.toMatchObject({ code: 'CAS_CONFLICT' });

    // Stale write through JSON-RPC returns structured isError CAS_CONFLICT
    const staleRpc = await bus.processHttp({
      method: 'POST',
      authorization: `Bearer ${workerToken}`,
      body: {
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'memory_write',
          arguments: { slug: '架构约定', content: '旧版本覆盖', expectedVersion: 1 },
        },
      },
    });
    const staleResult = (staleRpc.body as {
      result: { isError: boolean; structuredContent: { code: string } };
    }).result;
    expect(staleResult.isError).toBe(true);
    expect(staleResult.structuredContent.code).toBe('CAS_CONFLICT');

    const finalDoc = await bus.callTool(workerToken, 'memory_read', { slug: '架构约定' });
    expect(finalDoc.version).toBe(2);
    expect(finalDoc.content).toBe('并发 A');
  });

  it('defaults to zero business repo writes and only mirrors into .agent-collab/ when syncMemoryToRepo is true', async () => {
    const root = await makeTempDir('sb-mem-store-');
    const repoDir = await makeTempDir('sb-biz-repo-');
    await fs.writeFile(path.join(repoDir, 'README.md'), 'business file', 'utf8');

    const h = createHarness(false, repoDir);
    const { bus, memoryStore } = await h.buildBus(root);
    const token = h.tokenRegistry.issue({ projectId: 'p-mirror', runId: 'r-1', taskId: 't-1', role: 'WORKER' });

    await bus.callTool(token, 'memory_write', { slug: 'decision', content: '默认不镜像' });
    expect(fsSync.existsSync(path.join(repoDir, '.agent-collab'))).toBe(false);
    expect((await fs.readdir(repoDir)).sort()).toEqual(['README.md']);

    // Handoff default path uses projects/<projectId>/runs/<runId>/handoffs/<taskId>.md
    const handoff = await memoryStore.writeHandoff({
      projectId: 'p-mirror',
      runId: 'r-1',
      taskId: 't-1',
      slug: 't-1',
      content: '交接内容',
    });
    expect(handoff.filePath.replace(/\\/gu, '/')).toContain(
      'projects/p-mirror/runs/r-1/handoffs/t-1.md',
    );
    expect(await fs.readFile(handoff.filePath, 'utf8')).toContain('contentHash:');

    h.setSync(true);
    await bus.callTool(token, 'memory_write', {
      slug: 'decision',
      content: '开启镜像同步',
      expectedVersion: 1,
    });
    const mirrored = path.join(repoDir, '.agent-collab', 'memory', 'decision.md');
    expect(await fs.readFile(mirrored, 'utf8')).toContain('开启镜像同步');
  });

  it('rejects unauthorized /mcp HTTP requests without valid session token', async () => {
    const root = await makeTempDir('sb-mem-http-');
    const { bus } = await createHarness().buildBus(root);
    const res = await bus.processHttp({
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    expect(res.status).toBe(401);
    const bad = await bus.processHttp({
      method: 'POST',
      authorization: 'Bearer fake-token',
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    expect(bad.status).toBe(401);
  });

  it('enforces project availableProviders on board_create_tasks and grants COORDINATOR review_submit_verdict while denying WORKER', async () => {
    const root = await makeTempDir('sb-mem-coord-review-');
    const tokenRegistry = new McpTokenRegistry();
    const memoryStore = new MarkdownMemoryStore({ rootDir: root });
    const commands: ClientCommand[] = [];
    const bus = new McpCollabBus({
      tokenRegistry,
      memoryStore,
      submitCommand: (cmd) => {
        commands.push(cmd);
        return { events: [], latestSeq: commands.length };
      },
      getProjectAvailableProviders: () => ['agy', 'qoderclicn'],
      getReviewContext: (_session, taskId) => ({ taskId, diff: '+hello' }),
    });

    const coordToken = tokenRegistry.issue({ projectId: 'p1', runId: 'r1', role: 'COORDINATOR' });
    const workerToken = tokenRegistry.issue({ projectId: 'p1', runId: 'r1', taskId: 't1', role: 'WORKER' });

    // Coordinator tools include review_get_context & review_submit_verdict
    const coordTools = bus.listToolsForRole('COORDINATOR').map((t) => t.name);
    expect(coordTools).toContain('review_get_context');
    expect(coordTools).toContain('review_submit_verdict');

    // board_create_tasks rejects provider not in availableProviders ('qodercli')
    await expect(
      bus.callTool(coordToken, 'board_create_tasks', {
        tasks: [{ title: '越池派单', providerId: 'qodercli' }],
      }),
    ).rejects.toMatchObject({ code: 'COMMAND_REJECTED' });

    // board_create_tasks accepts 'qoderclicn' with routingReason
    const created = await bus.callTool(coordToken, 'board_create_tasks', {
      tasks: [
        {
          id: 't1',
          title: '功能开发',
          providerId: 'qoderclicn',
          routingReason: '独立功能模块优先使用 Qoder CN CLI',
        },
      ],
    });
    expect(created.ok).toBe(true);
    expect(commands[0]?.type).toBe('task.createDraft');
    if (commands[0]?.type === 'task.createDraft') {
      expect(commands[0].payload.tasks[0]?.providerId).toBe('qoderclicn');
      expect(commands[0].payload.tasks[0]?.routingReason).toBe('独立功能模块优先使用 Qoder CN CLI');
    }

    // Coordinator can call review_get_context & review_submit_verdict with valid reassignProviderId
    const ctx = await bus.callTool(coordToken, 'review_get_context', { taskId: 't1' });
    expect(ctx.ok).toBe(true);

    const verdictRes = await bus.callTool(coordToken, 'review_submit_verdict', {
      taskId: 't1',
      verdict: 'REQUEST_CHANGES',
      summary: '换 agy 返工',
      reassignProviderId: 'agy',
    });
    expect(verdictRes.ok).toBe(true);
    expect(verdictRes.reassignProviderId).toBe('agy');
    expect(commands[1]?.type).toBe('task.reviewVerdict');

    // Coordinator reassignProviderId outside availableProviders is rejected
    await expect(
      bus.callTool(coordToken, 'review_submit_verdict', {
        taskId: 't1',
        verdict: 'REQUEST_CHANGES',
        summary: '换不在池内的 CLI',
        reassignProviderId: 'qodercli',
      }),
    ).rejects.toMatchObject({ code: 'COMMAND_REJECTED' });

    // Worker calling review_submit_verdict is STILL forbidden
    await expect(
      bus.callTool(workerToken, 'review_submit_verdict', {
        taskId: 't1',
        verdict: 'PASS',
        summary: '自审越权',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN_TOOL' });
  });

  it('dispatches task.pause via board_pause_task, task.updateDependencies via board_update_dependencies, and task.conflictResolved for CONFLICT_RESOLVER handoff', async () => {
    const root = await makeTempDir('sb-mem-task005-');
    const { tokenRegistry, buildBus } = createHarness();
    const { bus, commands } = await buildBus(root);

    const coordToken = tokenRegistry.issue({ projectId: 'p1', runId: 'r1', role: 'COORDINATOR' });
    const crToken = tokenRegistry.issue({
      projectId: 'p1',
      runId: 'r1',
      taskId: 't-conflict',
      role: 'CONFLICT_RESOLVER',
    });

    const pauseRes = await bus.callTool(coordToken, 'board_pause_task', {
      taskId: 't1',
      reason: '总控暂停等待变更',
    });
    expect(pauseRes.ok).toBe(true);
    expect(pauseRes.action).toBe('task.pause');
    expect(commands[0]).toEqual({
      type: 'task.pause',
      payload: {
        taskId: 't1',
        reason: '总控暂停等待变更',
        pausedBy: 'COORDINATOR',
      },
    });

    const depsRes = await bus.callTool(coordToken, 'board_update_dependencies', {
      taskId: 't2',
      dependsOn: ['t1'],
    });
    expect(depsRes.ok).toBe(true);
    expect(commands[1]).toEqual({
      type: 'task.updateDependencies',
      payload: {
        taskId: 't2',
        dependsOn: ['t1'],
      },
    });

    const handoffRes = await bus.callTool(crToken, 'task_submit_handoff', {
      summary: '已解决合并冲突并提交',
      content: '## 解冲摘要\n已保留双方逻辑并提交。',
    });
    expect(handoffRes.ok).toBe(true);
    expect(commands[2]?.type).toBe('task.conflictResolved');
    if (commands[2]?.type === 'task.conflictResolved') {
      expect(commands[2].payload.taskId).toBe('t-conflict');
      expect(commands[2].payload.handoffPath).toBeTruthy();
    }
  });
});

describe('switchboard stdio MCP bridge (runStdioMcpBridge)', () => {
  const bridgeToken = 'bridge-secret-token-9f8e7d6c5b';

  function collectOutput(stream: PassThrough): { lines: () => unknown[]; raw: () => string } {
    let raw = '';
    stream.on('data', (chunk: Buffer | string) => {
      raw += chunk.toString();
    });
    return {
      raw: () => raw,
      lines: () =>
        raw
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l) as unknown),
    };
  }

  it('sends token only in Authorization header, propagates Mcp-Session-Id, handles 200 and 202', async () => {
    const prevToken = process.env.SWITCHBOARD_MCP_TOKEN;
    process.env.SWITCHBOARD_MCP_TOKEN = bridgeToken;
    const calls: Array<{ url: string; method?: string; headers: Record<string, string>; body: string }> = [];
    const responses = [
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }), {
        status: 200,
        headers: { 'mcp-session-id': 'session-abc-123' },
      }),
      new Response('', { status: 202 }),
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'task_report_progress' }] } }), {
        status: 200,
      }),
    ];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        ...(init?.method ? { method: init.method } : {}),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? ''),
      });
      return responses.shift()!;
    }) as typeof fetch;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const out = collectOutput(stdout);
    try {
      const runPromise = runStdioMcpBridge({
        url: 'http://127.0.0.1:4310/mcp',
        stdin,
        stdout,
        fetchImpl,
      });
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
      stdin.end();
      await runPromise;

      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(call.method).toBe('POST');
        expect(call.headers.Authorization).toBe(`Bearer ${bridgeToken}`);
        expect(call.headers['Content-Type']).toBe('application/json');
        expect(call.body).not.toContain(bridgeToken);
      }
      expect(calls[0]!.headers['Mcp-Session-Id']).toBeUndefined();
      expect(calls[1]!.headers['Mcp-Session-Id']).toBe('session-abc-123');
      expect(calls[2]!.headers['Mcp-Session-Id']).toBe('session-abc-123');
      expect(out.lines()).toHaveLength(2);
      expect(out.lines()[0]).toMatchObject({ id: 1, result: { protocolVersion: '2024-11-05' } });
      expect(out.lines()[1]).toMatchObject({ id: 2 });
      expect(out.raw()).not.toContain(bridgeToken);
    } finally {
      if (prevToken === undefined) delete process.env.SWITCHBOARD_MCP_TOKEN;
      else process.env.SWITCHBOARD_MCP_TOKEN = prevToken;
    }
  });

  it('emits -32603 error frames on network failure and invalid JSON without crashing or leaking token', async () => {
    let attempt = 0;
    const fetchImpl = (async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:4310');
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: true } }), { status: 200 });
    }) as typeof fetch;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const out = collectOutput(stdout);
    const runPromise = runStdioMcpBridge({
      url: 'http://127.0.0.1:4310/mcp',
      token: bridgeToken,
      stdin,
      stdout,
      fetchImpl,
    });
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
    stdin.write('this is not json\n');
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    stdin.end();
    await runPromise;

    const lines = out.lines() as Array<{ id: unknown; error?: { code: number; message: string }; result?: unknown }>;
    expect(lines).toHaveLength(3);
    expect(lines[0]!.id).toBe(1);
    expect(lines[0]!.error?.code).toBe(-32603);
    expect(lines[0]!.error?.message).toContain('network error');
    expect(lines[1]!.id).toBeNull();
    expect(lines[1]!.error?.code).toBe(-32603);
    expect(lines[2]!.id).toBe(2);
    expect(lines[2]!.result).toEqual({ ok: true });
    expect(out.raw()).not.toContain(bridgeToken);
  });

  it('requires MCP URL and SWITCHBOARD_MCP_TOKEN, and resolves bridge script path', async () => {
    const prevToken = process.env.SWITCHBOARD_MCP_TOKEN;
    delete process.env.SWITCHBOARD_MCP_TOKEN;
    try {
      await expect(
        runStdioMcpBridge({ url: 'http://127.0.0.1:4310/mcp', stdin: new PassThrough(), stdout: new PassThrough() }),
      ).rejects.toThrow(/SWITCHBOARD_MCP_TOKEN/u);
      await expect(
        runStdioMcpBridge({ token: 'x', stdin: new PassThrough(), stdout: new PassThrough() }),
      ).rejects.toThrow(/MCP URL/u);
    } finally {
      if (prevToken === undefined) delete process.env.SWITCHBOARD_MCP_TOKEN;
      else process.env.SWITCHBOARD_MCP_TOKEN = prevToken;
    }
    const scriptPath = resolveStdioBridgeScriptPath();
    expect(fsSync.existsSync(scriptPath)).toBe(true);
    expect(path.basename(scriptPath)).toMatch(/^stdio-bridge\.(js|ts)$/u);
  });
});


describe('MCP session authoritative runId binding (TASK-005E)', () => {
  it('board_create_tasks ignores hallucinated args.runId, uses session.runId, and hides runId in tools/list schema', async () => {
    const root = await makeTempDir('sb-authoritative-runid-');
    const { tokenRegistry, buildBus } = createHarness();
    const { bus, commands } = await buildBus(root);
    const realRunId = '98ca7123-2296-46a6-97b0-da64993d076a';
    const wrongRunId = '98ca7123-2296-46a6-a697-da64993d076a';
    const coordToken = tokenRegistry.issue({ projectId: 'p1', runId: realRunId, role: 'COORDINATOR' });

    const listRes = await bus.processHttp({
      method: 'POST',
      authorization: `Bearer ${coordToken}`,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(listRes.status).toBe(200);
    const tools = (listRes.body as {
      result: { tools: Array<{ name: string; description?: string; inputSchema: { properties?: Record<string, unknown> } }> };
    }).result.tools;
    const boardTool = tools.find((t) => t.name === 'board_create_tasks');
    const memoryReadTool = tools.find((t) => t.name === 'memory_read');
    expect(boardTool).toBeTruthy();
    expect(memoryReadTool).toBeTruthy();
    expect(boardTool!.inputSchema.properties).not.toHaveProperty('runId');
    expect(memoryReadTool!.inputSchema.properties).not.toHaveProperty('runId');
    expect(boardTool!.description).toContain('无需传 runId');

    const created = await bus.callTool(coordToken, 'board_create_tasks', {
      runId: wrongRunId,
      tasks: [{ id: 't-auth-1', title: '权威 Run 绑定验证', providerId: 'trae' }],
    });
    expect(created.ok).toBe(true);
    expect(created.runId).toBe(realRunId);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      type: 'task.createDraft',
      payload: { runId: realRunId },
    });
  });

  it('memory_read in handoff mode prioritizes session.runId over wrong args.runId', async () => {
    const root = await makeTempDir('sb-handoff-runid-');
    const { tokenRegistry, buildBus } = createHarness();
    const { bus, memoryStore } = await buildBus(root);
    const realRunId = 'run-authoritative-handoff';
    const wrongRunId = 'run-hallucinated-wrong';
    await memoryStore.writeHandoff({
      projectId: 'p1',
      runId: realRunId,
      taskId: 'task-ho-1',
      slug: 'task-ho-1',
      topic: '交接摘要',
      content: '交接正文：TRAE 已完成初版实现',
      updatedByRole: 'WORKER',
    });

    const coordToken = tokenRegistry.issue({ projectId: 'p1', runId: realRunId, role: 'COORDINATOR' });
    const doc = await bus.callTool(coordToken, 'memory_read', {
      taskId: 'task-ho-1',
      runId: wrongRunId,
    });
    expect(doc.ok).toBe(true);
    expect(String(doc.content)).toContain('TRAE 已完成初版实现');

    await expect(
      bus.callTool(coordToken, 'memory_read', { taskId: 'task-ho-1', runId: wrongRunId }),
    ).resolves.toMatchObject({ kind: 'handoff' });
  });
});

describe('CP-3 MarkdownMemoryStore handoff content, deleteMemory and mirrorAllToRepo', () => {
  it('listHandoffs includeContent 默认省略正文、true 时返回正文', async () => {
    const root = await makeTempDir('sb-handoff-list-');
    const store = new MarkdownMemoryStore({ rootDir: root });
    await store.writeHandoff({
      projectId: 'p-cp3',
      runId: 'run-1',
      taskId: 'task-1',
      slug: 'handoff-a',
      topic: '交接 A',
      content: '交接正文 alpha',
      updatedByRole: 'WORKER',
    });
    const defaultList = await store.listHandoffs('p-cp3', 'run-1');
    expect(defaultList).toHaveLength(1);
    expect(defaultList[0]!.content).toBe('');
    const fullList = await store.listHandoffs('p-cp3', 'run-1', { includeContent: true });
    expect(fullList[0]!.content).toContain('交接正文 alpha');
  });

  it('deleteMemory 只删 memory 不碰 handoffs、清理镜像文件、防路径穿越', async () => {
    const root = await makeTempDir('sb-mem-del-store-');
    const repoDir = await makeTempDir('sb-mem-del-repo-');
    const store = new MarkdownMemoryStore({ rootDir: root });
    await store.writeMemory({
      projectId: 'p1',
      slug: 'task-1',
      topic: '共享',
      content: '正文 v1',
      syncMemoryToRepo: true,
      repoPath: repoDir,
    });
    await store.writeHandoff({
      projectId: 'p1',
      runId: 'run-1',
      taskId: 'task-1',
      slug: 'task-1',
      topic: '同名交接',
      content: '同名交接正文不可删',
      updatedByRole: 'WORKER',
    });
    const mirrorFile = path.join(repoDir, '.agent-collab', 'memory', 'task-1.md');
    expect(fsSync.existsSync(mirrorFile)).toBe(true);

    const missing = await store.deleteMemory({ projectId: 'p1', slug: 'not-exist' });
    expect(missing).toEqual({ deleted: false });

    await expect(
      store.deleteMemory({ projectId: 'p1', slug: '../escape' }),
    ).rejects.toThrow();
    await expect(
      store.deleteMemory({ projectId: 'p1', slug: 'a/b' }),
    ).rejects.toThrow();

    const del = await store.deleteMemory({
      projectId: 'p1',
      slug: 'task-1',
      syncMemoryToRepo: true,
      repoPath: repoDir,
    });
    expect(del).toEqual({ deleted: true, slug: 'task-1' });
    expect(await store.read({ projectId: 'p1', slug: 'task-1' })).toBeNull();
    expect(fsSync.existsSync(mirrorFile)).toBe(false);
    const handoff = await store.read({ projectId: 'p1', slug: 'task-1', runId: 'run-1', kind: 'handoff' });
    expect(handoff?.content).toContain('同名交接正文不可删');
  });

  it('mirrorAllToRepo 全量镜像已有记忆并标记 mirroredToRepo:true 且不改变版本与 CAS', async () => {
    const root = await makeTempDir('sb-mem-mirror-store-');
    const repoDir = await makeTempDir('sb-mem-mirror-repo-');
    const store = new MarkdownMemoryStore({ rootDir: root });
    const v1 = await store.writeMemory({ projectId: 'p-m', slug: 'alpha', content: 'A1', topic: 'A' });
    await store.writeMemory({ projectId: 'p-m', slug: 'beta', content: 'B1', topic: 'B' });
    expect(fsSync.existsSync(path.join(repoDir, '.agent-collab'))).toBe(false);

    const mirror = await store.mirrorAllToRepo({ projectId: 'p-m', repoPath: repoDir });
    expect(mirror.mirroredCount).toBe(2);
    expect(mirror.files).toHaveLength(2);
    const alphaMirror = await fs.readFile(
      path.join(repoDir, '.agent-collab', 'memory', 'alpha.md'),
      'utf8',
    );
    expect(alphaMirror).toContain('mirroredToRepo: true');
    expect(alphaMirror).toContain('A1');

    const listed = await store.list({ projectId: 'p-m', includeContent: true });
    const alpha = listed.find((m) => m.slug === 'alpha')!;
    expect(alpha.version).toBe(v1.version);
    expect(alpha.mirroredToRepo).toBe(true);
    expect(alpha.content).toBe(v1.content);

    // CAS 依旧基于原版本号生效
    const updated = await store.writeMemory({
      projectId: 'p-m',
      slug: 'alpha',
      content: 'A2',
      expectedVersion: v1.version,
    });
    expect(updated.version).toBe(v1.version + 1);
  });
});
