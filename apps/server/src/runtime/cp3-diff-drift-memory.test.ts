import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AcpNewSessionParams, AcpPromptParams } from '@switchboard/acp-client';
import { AcpClient, FakeAcpServer } from '@switchboard/acp-client';
import { runGit } from '../git/git-exec.js';
import { createSwitchboardServer, type SwitchboardServerInstance } from '../server/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  label = 'condition',
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function extractBearer(mcpServers: AcpNewSessionParams['mcpServers']): string {
  const httpServer = mcpServers.find((m) => m.type === 'http' && m.name === 'switchboard');
  if (!httpServer || httpServer.type !== 'http') throw new Error('Missing switchboard http MCP server');
  const auth = httpServer.headers?.find((h) => h.name.toLowerCase() === 'authorization');
  if (!auth?.value.startsWith('Bearer ')) throw new Error('Missing MCP Bearer token');
  return auth.value.slice('Bearer '.length).trim();
}

async function callMcpTool(
  baseUrl: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result: { isError?: boolean; structuredContent?: Record<string, unknown> };
  };
  return body.result;
}

async function initCp3Repo(repoDir: string): Promise<void> {
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: repoDir });
  await runGit(['config', 'user.email', 'cp3@switchboard.local'], { cwd: repoDir });
  await runGit(['config', 'user.name', 'Switchboard CP3'], { cwd: repoDir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# CP3 仓库\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'src', 'feature.txt'), 'feature line v1\n', 'utf8');
  await fs.writeFile(
    path.join(repoDir, 'verify.mjs'),
    [
      "import fs from 'node:fs';",
      "const text = fs.readFileSync('src/feature.txt', 'utf8');",
      "if (!text.includes('feature line')) { console.error('VERIFY_FAIL'); process.exit(1); }",
      "console.log('VERIFY_OK');",
      '',
    ].join('\n'),
    'utf8',
  );
  await runGit(['add', '.'], { cwd: repoDir });
  await runGit(['commit', '-m', 'chore: initial commit'], { cwd: repoDir });
}

const providersProbe = async () => [
  {
    providerId: 'agy' as const,
    available: true,
    version: '1.6.4',
    acpSupported: true,
    runtimeKind: 'acp-cli' as const,
    supportsCoordinator: true,
    checkedAt: new Date().toISOString(),
  },
  {
    providerId: 'trae' as const,
    available: true,
    version: 'desktop-bridge',
    acpSupported: false,
    runtimeKind: 'client-bridge' as const,
    supportsCoordinator: false,
    checkedAt: new Date().toISOString(),
  },
];

function fakeAcpRuntimeHooks() {
  return {
    resolveSpawn: () => {
      const cfg = FakeAcpServer.createSpawnConfig({ delayPromptMs: 20 });
      return { command: cfg.command, args: cfg.args, ...(cfg.env ? { env: cfg.env } : {}) };
    },
  };
}

describe('CP-3 后端端到端：Diff 批注重开修补 + 基准漂移安全同步 + 共享记忆 CAS/镜像', () => {
  const servers: SwitchboardServerInstance[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close().catch(() => undefined);
    }
    for (const dir of tempDirs.splice(0)) {
      await fs
        .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(() => undefined);
    }
  });

  it('原生 ACP：INTEGRATED + READY_FOR_FINAL_REVIEW 后 Diff 批注打包打回重开，不增 reviewRejectCount 并自动合并回集成', async () => {
    const baseDir = await makeTempDir('sb-cp3-native-diff-');
    const repoDir = path.join(baseDir, '中文业务仓库');
    await initCp3Repo(repoDir);

    const clientMeta = new Map<AcpClient, { cwd: string; token: string }>();
    const workerPrompts: string[] = [];
    let reviewWakeups = 0;
    let rpcId = 5000;
    const backgroundErrors: string[] = [];
    let server: SwitchboardServerInstance | undefined;

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory'),
      worktreeRoot: path.join(baseDir, 'wt'),
      providerProber: providersProbe,
      runtime: {
        ...fakeAcpRuntimeHooks(),
        clientFactory: (opts) => {
          const client = new AcpClient(opts);
          const origNewSession = client.newSession.bind(client);
          const origPrompt = client.prompt.bind(client);

          client.newSession = async (params: AcpNewSessionParams) => {
            clientMeta.set(client, { cwd: params.cwd, token: extractBearer(params.mcpServers) });
            return origNewSession(params);
          };

          client.prompt = async (params: AcpPromptParams) => {
            const res = await origPrompt(params);
            const meta = clientMeta.get(client)!;
            const content =
              typeof params.content === 'string'
                ? params.content
                : params.content.map((b) => b.text).join('');
            try {
              if (content.includes('[自动唤醒总控审查验收]')) {
                if (content.includes('taskId=task-diff-1')) {
                  reviewWakeups += 1;
                  const verdict = await callMcpTool(
                    server!.baseUrl,
                    meta.token,
                    ++rpcId,
                    'review_submit_verdict',
                    {
                      taskId: 'task-diff-1',
                      verdict: 'PASS',
                      summary: reviewWakeups === 1 ? '初版验收通过' : 'Diff 批注修补验收通过',
                    },
                  );
                  expect(verdict.isError ?? false).toBe(false);
                }
                return res;
              }

              if (content.includes('taskId=task-diff-1') && content.includes('[人工 Diff 逐行批注打回]')) {
                workerPrompts.push(content);
                const filePath = path.join(meta.cwd, 'src', 'feature.txt');
                const existing = await fs.readFile(filePath, 'utf8');
                await fs.writeFile(
                  filePath,
                  `${existing}PATCHED_BY_DIFF_COMMENT: tighten alpha & beta\n`,
                  'utf8',
                );
                await runGit(['add', 'src/feature.txt'], { cwd: meta.cwd });
                await runGit(['commit', '-m', 'fix: apply human diff comments'], {
                  cwd: meta.cwd,
                  allowFailure: true,
                });
                const handoff = await callMcpTool(
                  server!.baseUrl,
                  meta.token,
                  ++rpcId,
                  'task_submit_handoff',
                  { summary: 'Diff 批注修补完成交接', content: '已处理两条行级批注' },
                );
                expect(handoff.isError ?? false).toBe(false);
                return res;
              }

              if (content.includes('taskId=task-diff-1')) {
                workerPrompts.push(content);
                await fs.writeFile(path.join(meta.cwd, 'src', 'feature.txt'), 'feature line v1\n', 'utf8');
                await runGit(['add', 'src/feature.txt'], { cwd: meta.cwd });
                await runGit(['commit', '-m', 'feat: initial feature line'], {
                  cwd: meta.cwd,
                  allowFailure: true,
                });
                const handoff = await callMcpTool(
                  server!.baseUrl,
                  meta.token,
                  ++rpcId,
                  'task_submit_handoff',
                  { summary: '初版功能交接', content: '初版完成' },
                );
                expect(handoff.isError ?? false).toBe(false);
              }
            } catch (err) {
              backgroundErrors.push(err instanceof Error ? err.message : String(err));
            }
            return res;
          };
          return client;
        },
      },
    });
    servers.push(server);

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const rawCommand = async (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, payload }),
      });
    const sendCommand = async (type: string, payload: Record<string, unknown>) => {
      const res = await rawCommand(type, payload);
      if (res.status !== 200) {
        throw new Error(`Command ${type} failed: ${res.status} ${await res.text()}`);
      }
      return res.json();
    };

    await sendCommand('project.create', {
      id: 'proj-diff',
      name: 'CP3 Diff 批注项目',
      repoPath: repoDir,
      defaultBaseBranch: 'main',
      coordinatorProvider: 'agy',
      availableProviders: ['agy', 'trae'],
      autoApprovePlan: false,
      verifyCommands: ['node verify.mjs'],
      permissionMode: 'GRADED',
      silentTimeoutMinutes: 1,
    });
    await sendCommand('run.create', {
      id: 'run-diff',
      projectId: 'proj-diff',
      title: 'Diff 批注闭环',
      goal: '验证已合并重开修补',
      mode: 'multi',
      integrationBranch: 'collab/run-diff',
    });
    await sendCommand('task.createDraft', {
      runId: 'run-diff',
      tasks: [
        {
          id: 'task-diff-1',
          title: '实现 feature 初版功能模块',
          spec: '在 src/feature.txt 写入 feature line v1',
          role: 'WORKER',
          dependsOn: [],
          providerId: 'agy',
        },
      ],
    });
    await sendCommand('plan.approve', { runId: 'run-diff' });

    await waitFor(
      () =>
        server!.sink.getSnapshot().tasks['task-diff-1']?.status === 'INTEGRATED' &&
        server!.sink.getSnapshot().runs['run-diff']?.status === 'READY_FOR_FINAL_REVIEW',
      45_000,
      'task-diff-1 INTEGRATED and run READY_FOR_FINAL_REVIEW',
    );
    expect(reviewWakeups).toBe(1);
    expect(server.sink.getSnapshot().tasks['task-diff-1']?.reviewRejectCount).toBe(0);

    // DRAFT task rejects diffComment.dispatch with INVALID_TASK_STATE
    await sendCommand('run.create', {
      id: 'run-draft-guard',
      projectId: 'proj-diff',
      title: '草稿守卫 Run',
      goal: '',
      mode: 'single',
    });
    await sendCommand('task.createDraft', {
      runId: 'run-draft-guard',
      tasks: [
        { id: 'task-draft-guard', title: '草稿任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
      ],
    });
    await sendCommand('diffComment.add', {
      id: 'cmt-draft-guard',
      runId: 'run-draft-guard',
      taskId: 'task-draft-guard',
      filePath: 'src/feature.txt',
      startLine: 1,
      endLine: 1,
      side: 'NEW',
      body: '草稿任务不允许派发',
    });
    const draftDispatch = await rawCommand('diffComment.dispatch', {
      runId: 'run-draft-guard',
      taskId: 'task-draft-guard',
      commentIds: ['cmt-draft-guard'],
    });
    expect(draftDispatch.status).toBe(409);
    expect(((await draftDispatch.json()) as { code: string }).code).toBe('INVALID_TASK_STATE');

    // DRAFT comment add + remove roundtrip
    await sendCommand('diffComment.add', {
      id: 'cmt-tmp-remove',
      runId: 'run-diff',
      taskId: 'task-diff-1',
      filePath: 'src/feature.txt',
      startLine: 1,
      endLine: 1,
      side: 'NEW',
      body: '临时草稿批注，稍后删除',
    });
    expect(server.sink.getSnapshot().diffComments['cmt-tmp-remove']?.status).toBe('DRAFT');
    await sendCommand('diffComment.remove', {
      runId: 'run-diff',
      taskId: 'task-diff-1',
      commentId: 'cmt-tmp-remove',
    });
    expect(server.sink.getSnapshot().diffComments['cmt-tmp-remove']).toBeUndefined();

    // Two real line comments -> dispatch -> reopen CHANGES_REQUESTED + run ACTIVE
    await sendCommand('diffComment.add', {
      id: 'cmt-alpha',
      runId: 'run-diff',
      taskId: 'task-diff-1',
      filePath: 'src/feature.txt',
      startLine: 1,
      endLine: 1,
      side: 'NEW',
      codeSnippet: 'feature line v1',
      body: '把 alpha 命名改得更清晰',
    });
    await sendCommand('diffComment.add', {
      id: 'cmt-beta',
      runId: 'run-diff',
      taskId: 'task-diff-1',
      filePath: 'src/feature.txt',
      startLine: 1,
      endLine: 1,
      side: 'NEW',
      codeSnippet: 'feature line v1',
      body: '补充 beta 边界条件说明',
    });
    await sendCommand('diffComment.dispatch', {
      runId: 'run-diff',
      taskId: 'task-diff-1',
      commentIds: ['cmt-alpha', 'cmt-beta'],
    });

    const snapAfterDispatch = server.sink.getSnapshot();
    expect(snapAfterDispatch.runs['run-diff']?.status).toBe('ACTIVE');
    expect(['CHANGES_REQUESTED', 'DISPATCHED', 'RUNNING', 'VERIFYING']).toContain(
      snapAfterDispatch.tasks['task-diff-1']?.status,
    );
    expect(snapAfterDispatch.diffComments['cmt-alpha']?.status).toBe('DISPATCHED');
    expect(snapAfterDispatch.diffComments['cmt-beta']?.status).toBe('DISPATCHED');

    // Already dispatched comment cannot be removed or re-dispatched
    const rmDispatched = await rawCommand('diffComment.remove', {
      runId: 'run-diff',
      taskId: 'task-diff-1',
      commentId: 'cmt-alpha',
    });
    expect(rmDispatched.status).toBe(409);
    expect(((await rmDispatched.json()) as { code: string }).code).toBe('COMMENT_ALREADY_DISPATCHED');
    const reDispatch = await rawCommand('diffComment.dispatch', {
      runId: 'run-diff',
      taskId: 'task-diff-1',
      commentIds: ['cmt-alpha'],
    });
    expect(reDispatch.status).toBe(409);
    expect(((await reDispatch.json()) as { code: string }).code).toBe('COMMENT_ALREADY_DISPATCHED');

    await waitFor(
      () =>
        server!.sink.getSnapshot().tasks['task-diff-1']?.status === 'INTEGRATED' &&
        server!.sink.getSnapshot().runs['run-diff']?.status === 'READY_FOR_FINAL_REVIEW' &&
        reviewWakeups === 2,
      45_000,
      'diff patch rework returns to INTEGRATED and run READY_FOR_FINAL_REVIEW',
    );

    expect(backgroundErrors).toEqual([]);
    expect(server.sink.getSnapshot().tasks['task-diff-1']?.reviewRejectCount).toBe(0);
    const diffPrompt = workerPrompts.find((p) => p.includes('[人工 Diff 逐行批注打回]'));
    expect(diffPrompt).toBeTruthy();
    expect(diffPrompt).toContain('把 alpha 命名改得更清晰');
    expect(diffPrompt).toContain('补充 beta 边界条件说明');
    expect(diffPrompt).toContain('src/feature.txt');
    expect(diffPrompt).toContain('task_submit_handoff');

    const intBranch = server.sink.getSnapshot().runs['run-diff']!.integrationBranch!;
    const mergedContent = (await runGit(['show', `${intBranch}:src/feature.txt`], { cwd: repoDir })).stdout;
    expect(mergedContent).toContain('PATCHED_BY_DIFF_COMMENT: tighten alpha & beta');
  }, 60_000);

  it('TRAE 桥接：已合并任务收到 diffComment.dispatch 后桥接状态复位、promptText 注入批注并推进 RUNNING', async () => {
    const baseDir = await makeTempDir('sb-cp3-trae-diff-');
    const repoDir = path.join(baseDir, 'trae业务仓库');
    await initCp3Repo(repoDir);

    const clientTokens = new Map<AcpClient, string>();
    let reviewWakeups = 0;
    let rpcId = 7000;
    const backgroundErrors: string[] = [];
    let server: SwitchboardServerInstance | undefined;

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory'),
      worktreeRoot: path.join(baseDir, 'wt'),
      providerProber: providersProbe,
      runtime: {
        ...fakeAcpRuntimeHooks(),
        clientFactory: (opts) => {
          const client = new AcpClient(opts);
          const origNewSession = client.newSession.bind(client);
          const origPrompt = client.prompt.bind(client);

          client.newSession = async (params: AcpNewSessionParams) => {
            clientTokens.set(client, extractBearer(params.mcpServers));
            return origNewSession(params);
          };

          client.prompt = async (params: AcpPromptParams) => {
            const res = await origPrompt(params);
            const content =
              typeof params.content === 'string'
                ? params.content
                : params.content.map((b) => b.text).join('');
            try {
              if (
                content.includes('[自动唤醒总控审查验收]') &&
                content.includes('taskId=task-trae-diff')
              ) {
                reviewWakeups += 1;
                const verdict = await callMcpTool(
                  server!.baseUrl,
                  clientTokens.get(client)!,
                  ++rpcId,
                  'review_submit_verdict',
                  { taskId: 'task-trae-diff', verdict: 'PASS', summary: 'TRAE 初版验收通过' },
                );
                expect(verdict.isError ?? false).toBe(false);
              }
            } catch (err) {
              backgroundErrors.push(err instanceof Error ? err.message : String(err));
            }
            return res;
          };
          return client;
        },
      },
    });
    servers.push(server);

    const masterHeaders = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const sendCommand = async (type: string, payload: Record<string, unknown>) => {
      const res = await fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers: masterHeaders,
        body: JSON.stringify({ type, payload }),
      });
      expect(res.status).toBe(200);
      return res.json();
    };

    await sendCommand('project.create', {
      id: 'proj-trae-cp3',
      name: 'TRAE 批注重开项目',
      repoPath: repoDir,
      defaultBaseBranch: 'main',
      coordinatorProvider: 'agy',
      availableProviders: ['agy', 'trae'],
      autoApprovePlan: false,
      verifyCommands: ['node verify.mjs'],
      permissionMode: 'GRADED',
    });
    await sendCommand('run.create', {
      id: 'run-trae-diff',
      projectId: 'proj-trae-cp3',
      title: 'TRAE 批注闭环',
      goal: '',
      mode: 'multi',
      integrationBranch: 'collab/run-trae-diff',
    });
    await sendCommand('task.createDraft', {
      runId: 'run-trae-diff',
      tasks: [
        {
          id: 'task-trae-diff',
          title: 'TRAE 实现 feature 文件',
          spec: '写入 feature line',
          role: 'WORKER',
          dependsOn: [],
          providerId: 'trae',
        },
      ],
    });
    await sendCommand('plan.approve', { runId: 'run-trae-diff' });

    await waitFor(
      () => server!.runtime!.getBridgeTask('task-trae-diff')?.status === 'AWAITING_CLAIM',
      20_000,
      'bridge task AWAITING_CLAIM',
    );
    const bridgeCfg = JSON.parse(
      server.runtime!.getBridgeTask('task-trae-diff')!.bridgeConfigJson,
    ) as { mcpServers: { switchboard: { env: Record<string, string> } } };
    const bridgeToken = bridgeCfg.mcpServers.switchboard.env.SWITCHBOARD_MCP_TOKEN!;
    const bridgeHeaders = {
      Authorization: `Bearer ${bridgeToken}`,
      'Content-Type': 'application/json',
    };

    expect((await fetch(`${server.baseUrl}/api/bridge/tasks/task-trae-diff/claim`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: '{}',
    })).status).toBe(200);

    const wtPath = server.runtime!.getBridgeTask('task-trae-diff')!.worktreePath;
    await fs.writeFile(path.join(wtPath, 'src', 'feature.txt'), 'feature line v1 trae\n', 'utf8');
    await runGit(['add', 'src/feature.txt'], { cwd: wtPath });
    await runGit(['commit', '-m', 'feat: trae initial feature line'], { cwd: wtPath });

    const handoffRes = await fetch(`${server.baseUrl}/api/bridge/tasks/task-trae-diff/handoff`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({ summary: 'TRAE 初版交接', content: '已写入 feature line' }),
    });
    expect(handoffRes.status).toBe(200);

    await waitFor(
      () =>
        server!.sink.getSnapshot().tasks['task-trae-diff']?.status === 'INTEGRATED' &&
        server!.sink.getSnapshot().runs['run-trae-diff']?.status === 'READY_FOR_FINAL_REVIEW',
      45_000,
      'TRAE bridge task INTEGRATED and run READY_FOR_FINAL_REVIEW',
    );
    expect(reviewWakeups).toBe(1);
    expect(server.runtime!.getBridgeTask('task-trae-diff')?.status).not.toBe('AWAITING_CLAIM');

    await sendCommand('diffComment.add', {
      id: 'cmt-trae-1',
      runId: 'run-trae-diff',
      taskId: 'task-trae-diff',
      filePath: 'src/feature.txt',
      startLine: 1,
      endLine: 1,
      side: 'NEW',
      codeSnippet: 'feature line v1 trae',
      body: 'TRAE 请把首行注释补充完整并检查命名',
    });
    await sendCommand('diffComment.dispatch', {
      runId: 'run-trae-diff',
      taskId: 'task-trae-diff',
      commentIds: ['cmt-trae-1'],
    });

    await waitFor(
      () => {
        const bt = server!.runtime!.getBridgeTask('task-trae-diff');
        return bt?.promptText.includes('TRAE 请把首行注释补充完整并检查命名') ?? false;
      },
      20_000,
      'bridge promptText updated with diff comments',
    );

    const bridgeAfter = server.runtime!.getBridgeTask('task-trae-diff')!;
    expect(['AWAITING_CLAIM', 'CLAIMED']).toContain(bridgeAfter.status);
    expect(bridgeAfter.promptText).toContain('[人工 Diff 逐行批注打回]');
    expect(bridgeAfter.promptText).toContain('TRAE 请把首行注释补充完整并检查命名');
    expect(bridgeAfter.promptText).toContain('src/feature.txt');
    expect(server.sink.getSnapshot().tasks['task-trae-diff']?.status).toBe('RUNNING');
    expect(server.sink.getSnapshot().runs['run-trae-diff']?.status).toBe('ACTIVE');
    expect(server.sink.getSnapshot().tasks['task-trae-diff']?.reviewRejectCount).toBe(0);
    expect(backgroundErrors).toEqual([]);

    // Bridge task is RUNNING + bridge reset to AWAITING_CLAIM/CLAIMED: sync-base guard not triggered here;
    // verify revoked token path refreshes bridgeConfigJson when token is revoked
    server.tokenRegistry.revoke(bridgeToken);
    await sendCommand('diffComment.add', {
      id: 'cmt-trae-2',
      runId: 'run-trae-diff',
      taskId: 'task-trae-diff',
      filePath: 'src/feature.txt',
      startLine: 1,
      endLine: 1,
      side: 'NEW',
      body: '第二条批注验证吊销 Token 后自动重签',
    });
    await sendCommand('diffComment.dispatch', {
      runId: 'run-trae-diff',
      taskId: 'task-trae-diff',
      commentIds: ['cmt-trae-2'],
    });
    await waitFor(
      () => server!.runtime!.getBridgeTask('task-trae-diff')!.promptText.includes('第二条批注验证吊销 Token 后自动重签'),
      20_000,
      'second bridge diff comment dispatched',
    );
    const bridgeReissued = server.runtime!.getBridgeTask('task-trae-diff')!;
    const newCfg = JSON.parse(bridgeReissued.bridgeConfigJson) as {
      mcpServers: { switchboard: { env: Record<string, string> } };
    };
    const newToken = newCfg.mcpServers.switchboard.env.SWITCHBOARD_MCP_TOKEN!;
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(bridgeToken);
    expect(server.tokenRegistry.verify(newToken)).toBeTruthy();
  }, 60_000);

  it('基准分支漂移检测与安全同步 HTTP：drift 检测、活跃任务 409、备份合并且主仓库干净、冲突 409 零污染', async () => {
    const baseDir = await makeTempDir('sb-cp3-drift-http-');
    const repoDir = path.join(baseDir, '漂移测试主仓库');
    await initCp3Repo(repoDir);

    const server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory'),
      worktreeRoot: path.join(baseDir, 'wt'),
      runtime: false,
      providerProber: providersProbe,
    });
    servers.push(server);

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const sendCommand = async (type: string, payload: Record<string, unknown>) => {
      const res = await fetch(`${server.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, payload }),
      });
      expect(res.status).toBe(200);
      return res.json();
    };

    await sendCommand('project.create', {
      id: 'proj-drift',
      name: '漂移项目',
      repoPath: repoDir,
      defaultBaseBranch: 'main',
    });
    await sendCommand('run.create', {
      id: 'run-drift-http',
      projectId: 'proj-drift',
      title: '漂移同步 Run',
      goal: '',
      mode: 'multi',
      integrationBranch: 'collab/run-drift-http',
    });
    await runGit(['branch', 'collab/run-drift-http', 'main'], { cwd: repoDir });

    // Advance main by 1 commit
    await fs.writeFile(path.join(repoDir, 'src', 'main-new.txt'), 'main new feature\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'feat: main advances while run works'], { cwd: repoDir });
    const mainSha = (await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim();
    const mainHeadBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim();

    const drift1Res = await fetch(`${server.baseUrl}/api/runs/run-drift-http/drift`, { headers });
    expect(drift1Res.status).toBe(200);
    const drift1 = (await drift1Res.json()) as {
      ok: boolean;
      drift: { drifted: boolean; behindCount: number; aheadCount: number; runId: string };
    };
    expect(drift1.ok).toBe(true);
    expect(drift1.drift.drifted).toBe(true);
    expect(drift1.drift.behindCount).toBe(1);
    expect(drift1.drift.aheadCount).toBe(0);

    // Active RUNNING task -> sync-base 409 ACTIVE_TASKS_RUNNING
    await sendCommand('task.createDraft', {
      runId: 'run-drift-http',
      tasks: [
        { id: 'task-busy', title: '执行中任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
      ],
    });
    await sendCommand('plan.approve', { runId: 'run-drift-http' });
    await sendCommand('task.dispatch', { taskId: 'task-busy', sessionId: 'sess-busy' });
    await sendCommand('task.markRunning', { taskId: 'task-busy' });
    expect(server.sink.getSnapshot().tasks['task-busy']?.status).toBe('RUNNING');

    const busySync = await fetch(`${server.baseUrl}/api/runs/run-drift-http/sync-base`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(busySync.status).toBe(409);
    expect(((await busySync.json()) as { code: string }).code).toBe('ACTIVE_TASKS_RUNNING');

    // Quiesce task via pause -> PAUSED_ESCALATED (not active execution status)
    await sendCommand('task.pause', { taskId: 'task-busy', reason: '暂停以同步基准' });
    expect(server.sink.getSnapshot().tasks['task-busy']?.status).toBe('PAUSED_ESCALATED');

    const syncRes = await fetch(`${server.baseUrl}/api/runs/run-drift-http/sync-base`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as {
      ok: boolean;
      result: { synced: boolean; alreadyUpToDate: boolean; behindBefore: number; integrationSha: string; backupRef?: string };
    };
    expect(syncBody.ok).toBe(true);
    expect(syncBody.result.synced).toBe(true);
    expect(syncBody.result.alreadyUpToDate).toBe(false);
    expect(syncBody.result.behindBefore).toBe(1);
    expect(syncBody.result.backupRef).toBeTruthy();
    const backupSha = (
      await runGit(['rev-parse', syncBody.result.backupRef!], { cwd: repoDir })
    ).stdout.trim();
    expect(backupSha.length).toBe(40);
    expect(
      (await runGit(['merge-base', '--is-ancestor', mainSha, 'collab/run-drift-http'], { cwd: repoDir })).exitCode,
    ).toBe(0);
    // Main repo untouched: still on main, HEAD unchanged, clean working tree
    expect((await runGit(['branch', '--show-current'], { cwd: repoDir })).stdout.trim()).toBe('main');
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()).toBe(mainHeadBefore);
    expect((await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('');

    const drift2 = (await (
      await fetch(`${server.baseUrl}/api/runs/run-drift-http/drift`, { headers })
    ).json()) as { drift: { drifted: boolean; behindCount: number } };
    expect(drift2.drift).toMatchObject({ drifted: false, behindCount: 0 });

    const syncAgain = (await (
      await fetch(`${server.baseUrl}/api/runs/run-drift-http/sync-base`, { method: 'POST', headers, body: '{}' })
    ).json()) as { result: { alreadyUpToDate: boolean } };
    expect(syncAgain.result.alreadyUpToDate).toBe(true);

    // Real conflict between main and integrationBranch
    const tmpIntWt = path.join(baseDir, 'tmp-int-worktree');
    await runGit(['worktree', 'add', tmpIntWt, 'collab/run-drift-http'], { cwd: repoDir });
    await fs.writeFile(path.join(tmpIntWt, 'README.md'), '# 集成分支独有改动\n', 'utf8');
    await runGit(['add', 'README.md'], { cwd: tmpIntWt });
    await runGit(['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'int readme'], { cwd: tmpIntWt });
    await runGit(['worktree', 'remove', '--force', tmpIntWt], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, 'README.md'), '# 主干独有冲突改动\n', 'utf8');
    await runGit(['add', 'README.md'], { cwd: repoDir });
    await runGit(['commit', '-m', 'main conflicting readme'], { cwd: repoDir });

    const intBeforeConflict = (await runGit(['rev-parse', 'collab/run-drift-http'], { cwd: repoDir })).stdout.trim();
    const mainHeadPreConflict = (await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim();

    const conflictRes = await fetch(`${server.baseUrl}/api/runs/run-drift-http/sync-base`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { ok: boolean; code: string; conflictFiles: string[] };
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.code).toBe('BASE_SYNC_CONFLICT');
    expect(conflictBody.conflictFiles).toContain('README.md');

    expect((await runGit(['rev-parse', 'collab/run-drift-http'], { cwd: repoDir })).stdout.trim()).toBe(intBeforeConflict);
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()).toBe(mainHeadPreConflict);
    expect((await runGit(['branch', '--show-current'], { cwd: repoDir })).stdout.trim()).toBe('main');
    expect((await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('');
    expect((await runGit(['ls-files', '-u'], { cwd: repoDir })).stdout.trim()).toBe('');
  }, 60_000);

  it('共享记忆 CAS 写删与 .agent-collab/ 镜像热切换：默认零污染、开启即全量镜像、关闭保留旧文件并防路径穿越', async () => {
    const baseDir = await makeTempDir('sb-cp3-mem-e2e-');
    const repoDir = path.join(baseDir, '记忆业务仓库');
    await fs.mkdir(repoDir, { recursive: true });

    const server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory'),
      worktreeRoot: path.join(baseDir, 'wt'),
      runtime: false,
      providerProber: providersProbe,
    });
    servers.push(server);

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const base = server.baseUrl;

    const pRes = await fetch(`${base}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'project.create',
        payload: { id: 'proj-mem-e2e', name: '记忆 E2E', repoPath: repoDir, defaultBaseBranch: 'main' },
      }),
    });
    expect(pRes.status).toBe(200);
    expect(server.sink.getSnapshot().projects['proj-mem-e2e']?.syncMemoryToRepo).toBe(false);

    const collabDir = path.join(repoDir, '.agent-collab');
    const putMem = (slug: string, body: Record<string, unknown>) =>
      fetch(`${base}/api/projects/proj-mem-e2e/memory/${encodeURIComponent(slug)}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(body),
      });

    // v1 create + v2 upgrade, zero repo pollution
    const v1Res = await putMem('arch-note', { topic: '架构约定', content: '架构 v1：模块边界清晰' });
    expect(v1Res.status).toBe(200);
    expect(((await v1Res.json()) as { memory: { version: number; content: string } }).memory.version).toBe(1);
    expect(await pathExists(collabDir)).toBe(false);

    const v2Res = await putMem('arch-note', { content: '架构 v2：补充事件溯源约定', expectedVersion: 1 });
    expect(v2Res.status).toBe(200);
    expect(((await v2Res.json()) as { memory: { version: number } }).memory.version).toBe(2);
    expect(await pathExists(collabDir)).toBe(false);

    // Stale expectedVersion -> 409 CAS_CONFLICT with latest
    const staleRes = await putMem('arch-note', { content: '过期写入', expectedVersion: 1 });
    expect(staleRes.status).toBe(409);
    const staleBody = (await staleRes.json()) as {
      code: string;
      details: { currentVersion?: number };
      latest: { version: number; content: string };
    };
    expect(staleBody.code).toBe('CAS_CONFLICT');
    expect(staleBody.latest.version).toBe(2);
    expect(staleBody.latest.content).toContain('架构 v2');

    // Path traversal rejected
    expect(
      (
        await fetch(`${base}/api/projects/proj-mem-e2e/memory/..%2F..%2Fevil`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ content: 'evil' }),
        })
      ).status,
    ).toBe(400);
    expect(await pathExists(path.join(baseDir, 'evil.md'))).toBe(false);

    // Toggle memory-sync true -> immediate full mirror + frontmatter mirroredToRepo:true
    const onRes = await fetch(`${base}/api/projects/proj-mem-e2e/memory-sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ syncMemoryToRepo: true }),
    });
    expect(onRes.status).toBe(200);
    const onBody = (await onRes.json()) as { mirroredCount: number; files: string[] };
    expect(onBody.mirroredCount).toBe(1);
    expect(onBody.files.length).toBe(1);
    expect(server.sink.getSnapshot().projects['proj-mem-e2e']?.syncMemoryToRepo).toBe(true);

    const mirrorFile = path.join(collabDir, 'memory', 'arch-note.md');
    const mirrorText = await fs.readFile(mirrorFile, 'utf8');
    expect(mirrorText).toContain('mirroredToRepo: true');
    expect(mirrorText).toContain('架构 v2：补充事件溯源约定');

    // GET memory list default includes content
    const listRes = await fetch(`${base}/api/projects/proj-mem-e2e/memory`, { headers });
    const listBody = (await listRes.json()) as {
      memories: Array<{ slug: string; content: string; version: number; mirroredToRepo: boolean }>;
    };
    const listed = listBody.memories.find((m) => m.slug === 'arch-note')!;
    expect(listed.content).toContain('架构 v2');
    expect(listed.version).toBe(2);
    expect(listed.mirroredToRepo).toBe(true);

    // Write new memory while mirror ON -> mirrored too
    await putMem('second-note', { content: '第二条共享记忆内容' });
    const secondMirror = path.join(collabDir, 'memory', 'second-note.md');
    expect((await fs.readFile(secondMirror, 'utf8'))).toContain('第二条共享记忆内容');

    // Toggle OFF -> stop future sync, keep existing files
    const offRes = await fetch(`${base}/api/projects/proj-mem-e2e/memory-sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ syncMemoryToRepo: false }),
    });
    expect(offRes.status).toBe(200);
    expect(server.sink.getSnapshot().projects['proj-mem-e2e']?.syncMemoryToRepo).toBe(false);

    await putMem('second-note', { content: '关闭镜像后修改的正文' });
    expect(await pathExists(secondMirror)).toBe(true);
    expect(await fs.readFile(secondMirror, 'utf8')).not.toContain('关闭镜像后修改的正文');

    // Turn ON again and verify deleteMemory removes mirror file, then 404 on repeat delete
    await fetch(`${base}/api/projects/proj-mem-e2e/memory-sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ syncMemoryToRepo: true }),
    });
    const del1 = await fetch(`${base}/api/projects/proj-mem-e2e/memory/second-note`, {
      method: 'DELETE',
      headers,
    });
    expect(del1.status).toBe(200);
    expect(await del1.json()).toEqual({ ok: true, deleted: true, slug: 'second-note' });
    expect(await pathExists(secondMirror)).toBe(false);
    expect(
      (await fetch(`${base}/api/projects/proj-mem-e2e/memory/second-note`, { method: 'DELETE', headers })).status,
    ).toBe(404);
    expect(await pathExists(mirrorFile)).toBe(true);
  }, 60_000);
});
