import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { AcpMcpServerConfig, AcpNewSessionParams } from '@switchboard/acp-client';
import { AcpClient, FakeAcpServer } from '@switchboard/acp-client';
import type { ServerEvent } from '@switchboard/contracts';
import { createSwitchboardServer, type SwitchboardServerInstance } from '../server/index.js';
import { runGit } from '../git/git-exec.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 'e2e@switchboard.local'], { cwd: dir });
  await runGit(['config', 'user.name', 'Switchboard E2E'], { cwd: dir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'README.md'), '# CP1 初始内容\n', 'utf8');
  await runGit(['add', '.'], { cwd: dir });
  await runGit(['commit', '-m', 'chore: init cp1 repo'], { cwd: dir });
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 25_000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function extractBearer(mcpServers: AcpMcpServerConfig[]): string {
  const httpCfg = mcpServers.find((m) => m.type === 'http' && m.name === 'switchboard');
  expect(httpCfg).toBeDefined();
  expect(httpCfg!.url).toMatch(/\/mcp$/u);
  const authHeader = httpCfg!.headers?.find((h) => h.name.toLowerCase() === 'authorization');
  expect(authHeader?.value.startsWith('Bearer ')).toBe(true);
  return authHeader!.value.slice('Bearer '.length).trim();
}

async function mcpRpc<T = Record<string, unknown>>(
  baseUrl: string,
  token: string,
  id: number,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
  });
  const body = res.status === 202 ? ({} as T) : ((await res.json()) as T);
  return { status: res.status, body };
}

async function callMcpTool(
  baseUrl: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; structuredContent: Record<string, unknown> }> {
  const res = await mcpRpc<{
    result: { isError: boolean; structuredContent: Record<string, unknown> };
  }>(baseUrl, token, id, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  return res.body.result;
}

describe('CP-1 backend end-to-end with FakeAcpServer', () => {
  let server: SwitchboardServerInstance | null = null;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    if (server) {
      await server.close();
      server = null;
    }
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });

  it('connects coordinator prompt -> MCP draft tasks -> approve -> DISPATCH_WORKER worktree+MCP -> permission approval -> MCP handoff', async () => {
    const baseDir = await makeTempDir('sb-cp1-e2e-');
    const repoDir = path.join(baseDir, '业务仓库CP1');
    await fs.mkdir(repoDir, { recursive: true });
    await initRepo(repoDir);

    const newSessionCalls: Array<{ role: string; params: AcpNewSessionParams }> = [];
    const spawnConfigs = new Map<string, ReturnType<typeof FakeAcpServer.createSpawnConfig>>();

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory-store'),
      worktreeRoot: path.join(baseDir, 'wt'),
      runtime: {
        resolveSpawn: ({ role }) => {
          // Coordinator uses normal streaming FakeAcpServer? Use requirePermission for both:
          // COORDINATOR git push must be AUTO_DENY by policy; WORKER git push requires human approval.
          const cfg = FakeAcpServer.createSpawnConfig({ requirePermission: true });
          spawnConfigs.set(role, cfg);
          return { command: cfg.command, args: cfg.args, env: cfg.env };
        },
        clientFactory: (opts) => {
          const client = new AcpClient(opts);
          const origNewSession = client.newSession.bind(client);
          client.newSession = async (params: AcpNewSessionParams) => {
            const role = opts.clientInfo?.name?.replace('switchboard-', '').toUpperCase() ?? 'UNKNOWN';
            newSessionCalls.push({ role, params });
            return origNewSession(params);
          };
          return client;
        },
      },
    });

    // Connect WS with server token and record all broadcast events
    const wsEvents: ServerEvent[] = [];
    const ws = new WebSocket(`${server.wsUrl}?token=${server.token}`, {
      headers: { Origin: server.baseUrl },
    });
    sockets.push(ws);
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString('utf8')) as { kind: string; event?: ServerEvent };
      if (frame.kind === 'event' && frame.event) wsEvents.push(frame.event);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const sendCommand = async (type: string, payload: Record<string, unknown>) => {
      const res = await fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ type, payload }),
      });
      expect(res.status).toBe(200);
      return res.json();
    };

    // 1. Create project & multi-agent run
    await sendCommand('project.create', {
      id: 'proj-cp1',
      name: 'CP1 项目',
      repoPath: repoDir,
      defaultBaseBranch: 'main',
      permissionMode: 'GRADED',
      syncMemoryToRepo: false,
    });
    await sendCommand('run.create', {
      id: 'run-cp1',
      projectId: 'proj-cp1',
      title: 'CP1 联通',
      goal: '验证总控到 Worker 闭环',
      mode: 'multi',
      integrationBranch: 'collab/run-cp1',
    });

    // 2. Coordinator prompt via HTTP endpoint: FakeAcpServer requests `git push` -> COORDINATOR AUTO_DENY -> completes
    const promptRes = await fetch(`${server.baseUrl}/api/runs/run-cp1/coordinator/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: '请拆解登录模块任务并通过 board_create_tasks 建卡' }),
    });
    expect(promptRes.status).toBe(200);
    const promptBody = (await promptRes.json()) as { ok: boolean; sessionId: string; stopReason: string };
    expect(promptBody.ok).toBe(true);
    expect(promptBody.stopReason).toBe('end_turn');

    const coordSession = server.runtime!.getCoordinatorSession('run-cp1')!;
    expect(coordSession).toBeDefined();
    expect(path.resolve(coordSession.worktreePath)).not.toBe(path.resolve(repoDir));
    expect(fsSync.existsSync(path.join(coordSession.worktreePath, 'README.md'))).toBe(true);

    // Coordinator detached worktree has no branch checked out
    const coordBranch = (await runGit(['branch', '--show-current'], { cwd: coordSession.worktreePath })).stdout.trim();
    expect(coordBranch).toBe('');

    const coordNewSession = newSessionCalls.find((c) => c.role === 'COORDINATOR')!;
    expect(coordNewSession.params.mcpServers[0]?.url).toBe(`${server.baseUrl}/mcp`);
    const coordToken = extractBearer(coordNewSession.params.mcpServers);
    expect(coordToken).toBe(coordSession.token);

    // Coordinator's git push was AUTO_DENIED (PERMISSION_DENIED streamed, no ApprovalRequest)
    await waitFor(
      () =>
        wsEvents.some((e) => {
          if (e.type !== 'agent.streamUpdate') return false;
          const u = (e.payload as { update: { text?: string } }).update;
          return u.text === 'PERMISSION_DENIED';
        }),
      15_000,
      'coordinator PERMISSION_DENIED stream update',
    );
    expect(Object.keys(server.sink.getSnapshot().approvals)).toHaveLength(0);

    // 3. Coordinator creates DRAFT tasks through real /mcp endpoint
    const toolsList = await mcpRpc<{ result: { tools: Array<{ name: string }> } }>(
      server.baseUrl,
      coordToken,
      10,
      'tools/list',
    );
    expect(toolsList.body.result.tools.map((t) => t.name)).toContain('board_create_tasks');

    const createdTool = await callMcpTool(server.baseUrl, coordToken, 11, 'board_create_tasks', {
      tasks: [{ title: '实现用户登录', spec: '支持账号密码登录并补充测试' }],
    });
    expect(createdTool.isError).toBe(false);
    expect(createdTool.structuredContent.ok).toBe(true);

    const draftTasks = Object.values(server.sink.getSnapshot().tasks).filter((t) => t.runId === 'run-cp1');
    expect(draftTasks).toHaveLength(1);
    expect(draftTasks[0]!.status).toBe('DRAFT');
    expect(draftTasks[0]!.title).toBe('实现用户登录');

    // No worker session spawned before plan approval
    expect(newSessionCalls.filter((c) => c.role === 'WORKER')).toHaveLength(0);

    // 4. Human approves plan -> DISPATCH_WORKER outbox creates isolated worktree + worker ACP session with /mcp
    await sendCommand('plan.approve', { runId: 'run-cp1' });
    await waitFor(() => newSessionCalls.some((c) => c.role === 'WORKER'), 25_000, 'worker ACP session spawn');

    const workerNewSession = newSessionCalls.find((c) => c.role === 'WORKER')!;
    const workerToken = extractBearer(workerNewSession.params.mcpServers);
    expect(workerNewSession.params.cwd).not.toBe(path.resolve(repoDir));
    expect(path.resolve(workerNewSession.params.cwd).startsWith(path.resolve(path.join(baseDir, 'wt')))).toBe(true);

    await waitFor(() => {
      const t = server!.sink.getSnapshot().tasks[draftTasks[0]!.id];
      return t?.worktreePath !== undefined && fsSync.existsSync(t.worktreePath);
    }, 15_000, 'worker worktreePath recorded');

    // 5. Worker git push permission intercepted by GRADED policy -> ApprovalRequest + approval.created event
    await waitFor(() => {
      const s = server!.sink.getSnapshot();
      return (
        Object.values(s.approvals).some((a) => a.status === 'PENDING') &&
        s.tasks[draftTasks[0]!.id]?.status === 'AWAITING_APPROVAL'
      );
    }, 20_000, 'worker approval request');

    const approval = Object.values(server.sink.getSnapshot().approvals)[0]!;
    expect(approval.command).toBe('git push');
    expect(approval.riskLevel).toBe('HIGH');
    expect(wsEvents.some((e) => e.type === 'approval.created')).toBe(true);
    expect(spawnConfigs.get('WORKER')?.command).toBe(process.execPath);

    // Worker cannot call coordinator-only board_create_tasks via /mcp
    const forbidden = await callMcpTool(server.baseUrl, workerToken, 12, 'board_create_tasks', {
      tasks: [{ title: '越权建卡' }],
    });
    expect(forbidden.isError).toBe(true);
    expect(forbidden.structuredContent.code).toBe('FORBIDDEN_TOOL');

    // 6. Human resolves approval -> OutboxRunner NOTIFY_APPROVAL_DECISION -> respondPermission -> PERMISSION_GRANTED
    await sendCommand('approval.resolve', { approvalId: approval.id, decision: 'APPROVE_ONCE' });
    await waitFor(() => {
      const workerAcpId = server!.runtime!.listSessions().find((s) => s.role === 'WORKER')?.acpSessionId;
      return wsEvents.some((e) => {
        if (e.type !== 'agent.streamUpdate') return false;
        const u = (e.payload as { update: { sessionId?: string; text?: string } }).update;
        return u.sessionId === workerAcpId && u.text === 'PERMISSION_GRANTED';
      });
    }, 20_000, 'worker PERMISSION_GRANTED after approval.resolve');

    await waitFor(() => server!.sink.getSnapshot().tasks[draftTasks[0]!.id]?.status === 'RUNNING', 10_000, 'task RUNNING after approval');
    expect(server.sink.getSnapshot().approvals[approval.id]?.status).toBe('APPROVED');

    // 7. Worker edits tracked file in its worktree; GET /api/runs/:runId/diff returns non-empty diff
    const taskAfterRun = server.sink.getSnapshot().tasks[draftTasks[0]!.id]!;
    await fs.writeFile(path.join(taskAfterRun.worktreePath!, 'README.md'), '# CP1 初始内容\nWorker 登录实现说明\n', 'utf8');

    const diffRes = await fetch(`${server.baseUrl}/api/runs/run-cp1/diff`, { headers: authHeaders });
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as { diff: string; taskDiffs: Array<{ taskId: string; diff: string }> };
    expect(diffBody.taskDiffs.some((td) => td.taskId === taskAfterRun.id && td.diff.includes('Worker 登录实现说明'))).toBe(true);

    // 8. Worker submits handoff via real /mcp endpoint -> handoff markdown on disk + VERIFYING -> auto-verify (empty commands) -> IN_REVIEW
    const handoffRes = await callMcpTool(server.baseUrl, workerToken, 13, 'task_submit_handoff', {
      summary: '登录模块已完成',
      content: '## 完成内容\n实现登录并本地验证通过。\n',
    });
    expect(handoffRes.isError).toBe(false);
    expect(handoffRes.structuredContent.ok).toBe(true);
    const handoffPath = handoffRes.structuredContent.handoffPath as string;
    expect(handoffPath.replace(/\\/gu, '/')).toContain(`/runs/run-cp1/handoffs/${taskAfterRun.id}.md`);
    expect(fsSync.existsSync(handoffPath)).toBe(true);
    expect(await fs.readFile(handoffPath, 'utf8')).toContain('实现登录并本地验证通过。');

    const handoffEvents = (handoffRes.structuredContent.events ?? []) as Array<{
      type: string;
      payload?: { toStatus?: string };
    }>;
    expect(
      handoffEvents.some((e) => e.type === 'task.statusChanged' && e.payload?.toStatus === 'VERIFYING'),
    ).toBe(true);

    // With CP-1.5 RUN_VERIFICATION wired and verifyCommands=[], task auto-advances to IN_REVIEW
    await waitFor(
      () => server!.sink.getSnapshot().tasks[taskAfterRun.id]?.status === 'IN_REVIEW',
      10_000,
      'task auto-advance VERIFYING -> IN_REVIEW',
    );

    // Default zero repo pollution: business repo has no .agent-collab directory
    expect(fsSync.existsSync(path.join(repoDir, '.agent-collab'))).toBe(false);

    // GET /api/projects/:projectId/memory returns 200 (empty list before memory_write) and contains data after write
    const workerMemWrite = await callMcpTool(server.baseUrl, workerToken, 14, 'memory_write', {
      slug: 'login-notes',
      content: '登录采用会话 Cookie 方案',
    });
    expect(workerMemWrite.isError).toBe(false);

    const memHttp = await fetch(`${server.baseUrl}/api/projects/proj-cp1/memory`, { headers: authHeaders });
    expect(memHttp.status).toBe(200);
    const memHttpBody = (await memHttp.json()) as { ok: boolean; memories: Array<{ slug: string }> };
    expect(memHttpBody.ok).toBe(true);
    expect(memHttpBody.memories.some((m) => m.slug === 'login-notes')).toBe(true);

    expect(wsEvents.some((e) => e.type === 'agent.streamUpdate')).toBe(true);
  });

  it('auto-allows whitelisted permission requests through policy engine without human ApprovalRequest (FakeAcpServer)', async () => {
    const baseDir = await makeTempDir('sb-cp1-autoallow-');
    const repoDir = path.join(baseDir, 'auto-allow-repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initRepo(repoDir);

    const grantedSessionIds: string[] = [];
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory'),
      worktreeRoot: path.join(baseDir, 'wt'),
      runtime: {
        resolveSpawn: () => {
          const cfg = FakeAcpServer.createSpawnConfig({ requirePermission: true });
          return { command: cfg.command, args: cfg.args, env: cfg.env };
        },
        onStreamUpdate: (update) => {
          if (update.kind === 'assistant_delta' && update.text === 'PERMISSION_GRANTED') {
            grantedSessionIds.push(update.sessionId);
          }
        },
      },
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const sendCommand = (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ type, payload }),
      });

    await sendCommand('project.create', {
      id: 'proj-auto',
      name: 'Auto Allow Project',
      repoPath: repoDir,
      defaultBaseBranch: 'main',
      permissionMode: 'GRADED',
      commandWhitelist: ['git push'],
    });
    await sendCommand('run.create', {
      id: 'run-auto',
      projectId: 'proj-auto',
      title: 'AutoAllow',
      mode: 'single',
    });
    await sendCommand('task.createDraft', {
      runId: 'run-auto',
      tasks: [{ id: 'task-auto', title: 'Auto allow task', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
    });
    await sendCommand('plan.approve', { runId: 'run-auto' });

    // Policy AUTO_ALLOW responds immediately -> FakeAcpServer emits PERMISSION_GRANTED for worker session
    await waitFor(() => {
      const workerAcp = server!.runtime!.listSessions().find((s) => s.role === 'WORKER')?.acpSessionId;
      return workerAcp !== undefined && grantedSessionIds.includes(workerAcp);
    }, 25_000, 'auto-allowed PERMISSION_GRANTED stream update');

    expect(Object.keys(server.sink.getSnapshot().approvals)).toHaveLength(0);
    expect(server.sink.getSnapshot().tasks['task-auto']?.status).toBe('RUNNING');
  });
});
