import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AcpMcpServerConfig, AcpNewSessionParams, AcpPromptParams } from '@switchboard/acp-client';
import { AcpClient, FakeAcpServer } from '@switchboard/acp-client';
import type { CliProviderId } from '@switchboard/contracts';
import { runGit } from '../git/git-exec.js';
import { createSwitchboardServer, type SwitchboardServerInstance } from '../server/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 'cp15@switchboard.local'], { cwd: dir });
  await runGit(['config', 'user.name', 'Switchboard CP15'], { cwd: dir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'README.md'), '# CP-1.5 Auto Coordinator Repo\n', 'utf8');
  await fs.writeFile(path.join(dir, 'src', '.gitkeep'), '', 'utf8');
  await fs.writeFile(
    path.join(dir, 'verify.mjs'),
    [
      "import fs from 'node:fs';",
      "const p1 = 'src/part1.txt';",
      "if (fs.existsSync(p1)) {",
      "  const text = fs.readFileSync(p1, 'utf8');",
      "  if (!text.includes('VALID_BUILD')) {",
      "    console.error('VERIFY_ERROR: part1.txt missing VALID_BUILD marker');",
      '    process.exit(1);',
      '  }',
      '}',
      "console.log('VERIFY_OK');",
      '',
    ].join('\n'),
    'utf8',
  );
  await runGit(['add', '.'], { cwd: dir });
  await runGit(['commit', '-m', 'chore: init cp15 repo'], { cwd: dir });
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

function extractBearer(mcpServers: AcpMcpServerConfig[]): string {
  const httpCfg = mcpServers.find((m) => m.type === 'http' && m.name === 'switchboard');
  if (!httpCfg) throw new Error('Missing switchboard HTTP MCP server config');
  const auth = httpCfg.headers?.find((h) => h.name.toLowerCase() === 'authorization');
  if (!auth?.value.startsWith('Bearer ')) throw new Error('Missing MCP Bearer header');
  return auth.value.slice('Bearer '.length).trim();
}

async function callMcpTool(
  baseUrl: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; structuredContent: Record<string, unknown> }> {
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
    result: { isError: boolean; structuredContent: Record<string, unknown> };
  };
  return body.result;
}

describe('CP-1.5 full-auto coordinator dispatch, verification, review, reassignment, and merge loop', () => {
  let server: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    for (const dir of tempDirs.splice(0)) {
      await fs
        .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(() => undefined);
    }
  });

  it('runs zero-copy-paste end-to-end loop: split 2 dependent tasks (agy + qoderclicn) -> verify fail/retry -> coordinator review reject+reassign -> pass -> merge+checkpoints -> unlock #2 -> READY_FOR_FINAL_REVIEW', async () => {
    const baseDir = await makeTempDir('sb-cp15-e2e-');
    const repoDir = path.join(baseDir, '全自动闭环仓库');
    await fs.mkdir(repoDir, { recursive: true });
    await initRepo(repoDir);

    let rpcId = 100;
    const coordPrompts: string[] = [];
    const workerPrompts: Array<{ providerId: CliProviderId; cwd: string; content: string }> = [];
    const spawnedWorkers: Array<{ providerId: CliProviderId; cwd: string }> = [];

    let activeCoordTurns = 0;
    let maxConcurrentCoordTurns = 0;
    let task1ReviewCalls = 0;
    let task1WorkerFirstAttempt = true;
    let task2SawPart1InWorktree = false;
    let finalReviewPromptReceived = false;
    const backgroundErrors: unknown[] = [];

    const sessionMeta = new Map<
      AcpClient,
      { role: string; providerId: CliProviderId; cwd: string; token: string }
    >();

    // Track last requested provider per spawn
    const pendingSpawnProviders: Array<{ role: string; providerId: CliProviderId }> = [];

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory'),
      worktreeRoot: path.join(baseDir, 'wt'),
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          version: '1.6.4',
          acpSupported: true,
          checkedAt: new Date().toISOString(),
        },
        {
          providerId: 'qoderclicn',
          available: true,
          version: '1.2.6',
          acpSupported: true,
          checkedAt: new Date().toISOString(),
        },
        {
          providerId: 'qodercli',
          available: false,
          acpSupported: false,
          checkedAt: new Date().toISOString(),
        },
      ],
      runtime: {
        resolveSpawn: ({ role, providerId }) => {
          pendingSpawnProviders.push({ role, providerId });
          const cfg = FakeAcpServer.createSpawnConfig({ delayPromptMs: 30 });
          return { command: cfg.command, args: cfg.args, env: cfg.env };
        },
        clientFactory: (opts) => {
          const client = new AcpClient(opts);
          const spawnInfo = pendingSpawnProviders.shift() ?? { role: 'WORKER', providerId: 'agy' as CliProviderId };
          const origNewSession = client.newSession.bind(client);
          const origPrompt = client.prompt.bind(client);

          client.newSession = async (params: AcpNewSessionParams) => {
            const token = extractBearer(params.mcpServers);
            sessionMeta.set(client, {
              role: spawnInfo.role,
              providerId: spawnInfo.providerId,
              cwd: params.cwd,
              token,
            });
            if (spawnInfo.role === 'WORKER') {
              spawnedWorkers.push({ providerId: spawnInfo.providerId, cwd: params.cwd });
            }
            return origNewSession(params);
          };

          client.prompt = async (params: AcpPromptParams) => {
            const meta = sessionMeta.get(client)!;
            const content =
              typeof params.content === 'string'
                ? params.content
                : params.content.map((b) => b.text).join('');

            if (meta.role === 'COORDINATOR') {
              activeCoordTurns += 1;
              maxConcurrentCoordTurns = Math.max(maxConcurrentCoordTurns, activeCoordTurns);
              coordPrompts.push(content);
              try {
                const res = await origPrompt(params);
                const baseUrl = server!.baseUrl;

                // 1) Initial demand prompt -> coordinator creates 2 dependent tasks via /mcp
                if (content.includes('请拆解两张依赖卡')) {
                  const createRes = await callMcpTool(baseUrl, meta.token, ++rpcId, 'board_create_tasks', {
                    tasks: [
                      {
                        id: 't-1',
                        title: '实现基础模块 #1',
                        spec: '创建 src/part1.txt 并包含 VALID_BUILD 与 REVIEWED_OK',
                        providerId: 'agy',
                        routingReason: '基础模块由 agy 负责',
                        dependsOn: [],
                      },
                      {
                        id: 't-2',
                        title: '实现下游模块 #2',
                        spec: '基于 part1.txt 创建 src/part2.txt',
                        providerId: 'qoderclicn',
                        routingReason: '下游功能由 qoderclicn 负责',
                        dependsOn: ['t-1'],
                      },
                    ],
                  });
                  expect(createRes.isError).toBe(false);
                }

                // 2) Auto-review wakeup for t-1 -> 1st time REQUEST_CHANGES + reassignProviderId: 'qoderclicn', 2nd time PASS
                if (content.includes('[自动唤醒总控审查验收]') && content.includes('taskId=t-1')) {
                  task1ReviewCalls += 1;
                  expect(content).toContain('VERIFY_OK');
                  expect(content).toContain('src/part1.txt');
                  expect(content).toContain('agy, qoderclicn');

                  if (task1ReviewCalls === 1) {
                    const rejectRes = await callMcpTool(
                      baseUrl,
                      meta.token,
                      ++rpcId,
                      'review_submit_verdict',
                      {
                        taskId: 't-1',
                        verdict: 'REQUEST_CHANGES',
                        summary: '缺少 REVIEWED_OK 标记，请换 qoderclicn 在同一 Worktree 返工',
                        reassignProviderId: 'qoderclicn',
                        comments: [
                          {
                            filePath: 'src/part1.txt',
                            line: 1,
                            severity: 'MAJOR',
                            body: '请补充 REVIEWED_OK 标记',
                          },
                        ],
                      },
                    );
                    expect(rejectRes.isError).toBe(false);
                  } else {
                    expect(content).toContain('REVIEWED_OK');
                    const passRes = await callMcpTool(
                      baseUrl,
                      meta.token,
                      ++rpcId,
                      'review_submit_verdict',
                      {
                        taskId: 't-1',
                        verdict: 'PASS',
                        summary: 't-1 返工验收通过，准予合入集成分支',
                      },
                    );
                    expect(passRes.isError).toBe(false);
                  }
                }

                // 3) Auto-review wakeup for t-2 -> PASS
                if (content.includes('[自动唤醒总控审查验收]') && content.includes('taskId=t-2')) {
                  expect(content).toContain('src/part2.txt');
                  const passRes = await callMcpTool(
                    baseUrl,
                    meta.token,
                    ++rpcId,
                    'review_submit_verdict',
                    {
                      taskId: 't-2',
                      verdict: 'PASS',
                      summary: 't-2 验收通过，准予合入',
                    },
                  );
                  expect(passRes.isError).toBe(false);
                }

                // 4) Final review notification
                if (content.includes('[最终检查点汇报提示]')) {
                  finalReviewPromptReceived = true;
                }

                return res;
              } catch (err) {
                backgroundErrors.push(err);
                throw err;
              } finally {
                activeCoordTurns -= 1;
              }
            }

            // WORKER behavior
            workerPrompts.push({ providerId: meta.providerId, cwd: meta.cwd, content });
            try {
            const res = await origPrompt(params);
            const baseUrl = server!.baseUrl;

            if (content.includes('taskId=t-1')) {
              if (content.includes('[验证失败自动打回]')) {
                // Auto-fix after verify failure and resubmit handoff
                await fs.writeFile(
                  path.join(meta.cwd, 'src', 'part1.txt'),
                  'part1: VALID_BUILD\n',
                  'utf8',
                );
                await callMcpTool(baseUrl, meta.token, ++rpcId, 'task_submit_handoff', {
                  summary: 't-1 修复验证失败后重新交接',
                  content: '已补齐 VALID_BUILD 并通过 verify.mjs。',
                });
              } else if (content.includes('[返工指令]')) {
                // Reassigned qoderclicn worker continues in SAME worktree and adds REVIEWED_OK
                const existing = await fs.readFile(path.join(meta.cwd, 'src', 'part1.txt'), 'utf8');
                expect(existing).toContain('VALID_BUILD');
                await fs.writeFile(
                  path.join(meta.cwd, 'src', 'part1.txt'),
                  `${existing}REVIEWED_OK by qoderclicn\n`,
                  'utf8',
                );
                await callMcpTool(baseUrl, meta.token, ++rpcId, 'task_submit_handoff', {
                  summary: 't-1 已由 qoderclicn 返工完成',
                  content: '已按总控评论补充 REVIEWED_OK 标记。',
                });
              } else if (task1WorkerFirstAttempt) {
                task1WorkerFirstAttempt = false;
                // Deliberately omit VALID_BUILD first to test RUN_VERIFICATION failure -> auto worker retry!
                await fs.writeFile(
                  path.join(meta.cwd, 'src', 'part1.txt'),
                  'part1: initial draft missing build marker\n',
                  'utf8',
                );
                await callMcpTool(baseUrl, meta.token, ++rpcId, 'task_submit_handoff', {
                  summary: 't-1 初次提交（故意触发验证失败）',
                  content: '初次实现',
                });
              }
            } else if (content.includes('taskId=t-2')) {
              // Downstream t-2 must already see merged part1.txt from integration branch!
              const part1Path = path.join(meta.cwd, 'src', 'part1.txt');
              if (fsSync.existsSync(part1Path)) {
                const part1Content = await fs.readFile(part1Path, 'utf8');
                task2SawPart1InWorktree = part1Content.includes('REVIEWED_OK by qoderclicn');
              }
              await fs.writeFile(
                path.join(meta.cwd, 'src', 'part2.txt'),
                'part2 built on top of part1\n',
                'utf8',
              );
              await callMcpTool(baseUrl, meta.token, ++rpcId, 'task_submit_handoff', {
                summary: 't-2 实现完成并提交交接',
                content: '基于 t-1 产物完成 src/part2.txt。',
              });
            }

            return res;
            } catch (err) {
              backgroundErrors.push(err);
              throw err;
            }
          };

          return client;
        },
      },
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

    // 1. Create project with minimal config + verifyCommands
    await sendCommand('project.create', {
      id: 'proj-cp15',
      name: 'CP-1.5 全自动项目',
      repoPath: repoDir,
      defaultBaseBranch: 'main',
      coordinatorProvider: 'agy',
      availableProviders: ['agy', 'qoderclicn'],
      autoApprovePlan: false,
      verifyCommands: ['node verify.mjs'],
      permissionMode: 'GRADED',
    });

    await sendCommand('run.create', {
      id: 'run-cp15',
      projectId: 'proj-cp15',
      title: 'CP15 全自动闭环',
      goal: '端到端验证零复制粘贴闭环',
      mode: 'multi',
      integrationBranch: 'collab/run-cp15',
    });

    // 2. Ask Coordinator to split 2 dependent tasks (and fire a second user prompt concurrently to verify Turn queue serialization!)
    const [p1, p2] = await Promise.all([
      fetch(`${server.baseUrl}/api/runs/run-cp15/coordinator/prompt`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: '请拆解两张依赖卡并合理选派 CLI' }),
      }),
      fetch(`${server.baseUrl}/api/runs/run-cp15/coordinator/prompt`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: '补充提示：验收时注意检查 REVIEWED_OK' }),
      }),
    ]);
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);

    // Coordinator first prompt must include injected system prompt with availableProviders & health
    expect(coordPrompts[0]).toContain('[Switchboard 总控系统指令]');
    expect(coordPrompts[0]).toContain('qoderclicn: 可用 (1.2.6)');
    expect(coordPrompts[0]).toContain('board_create_tasks');

    const snapAfterDraft = server.sink.getSnapshot();
    expect(snapAfterDraft.tasks['t-1']?.status).toBe('DRAFT');
    expect(snapAfterDraft.tasks['t-1']?.providerId).toBe('agy');
    expect(snapAfterDraft.tasks['t-1']?.routingReason).toBe('基础模块由 agy 负责');
    expect(snapAfterDraft.tasks['t-2']?.status).toBe('DRAFT');
    expect(snapAfterDraft.tasks['t-2']?.providerId).toBe('qoderclicn');
    expect(snapAfterDraft.tasks['t-2']?.dependsOn).toEqual(['t-1']);

    // 3. Approve plan ONCE -> EVERYTHING from here to READY_FOR_FINAL_REVIEW is 100% automatic with ZERO manual intervention!
    await sendCommand('plan.approve', { runId: 'run-cp15' });

    await waitFor(
      () => {
        if (backgroundErrors.length > 0) {
          throw backgroundErrors[0];
        }
        return (
          server!.sink.getSnapshot().runs['run-cp15']?.status === 'READY_FOR_FINAL_REVIEW' &&
          finalReviewPromptReceived
        );
      },
      30_000,
      'full-auto loop reaching READY_FOR_FINAL_REVIEW and final coordinator report',
    );

    const finalSnap = server.sink.getSnapshot();
    expect(finalSnap.tasks['t-1']?.status).toBe('INTEGRATED');
    expect(finalSnap.tasks['t-1']?.providerId).toBe('qoderclicn'); // Reassigned during rework!
    expect(finalSnap.tasks['t-1']?.reviewRejectCount).toBe(1);
    expect(finalSnap.tasks['t-2']?.status).toBe('INTEGRATED');
    expect(finalSnap.tasks['t-2']?.providerId).toBe('qoderclicn');
    expect(finalSnap.runs['run-cp15']?.status).toBe('READY_FOR_FINAL_REVIEW');

    // Verify strict serial coordinator turn execution (never concurrent!)
    expect(maxConcurrentCoordTurns).toBe(1);
    expect(task1ReviewCalls).toBe(2);

    // Verify worker spawns: #1 initially agy -> reassigned qoderclicn reusing EXACT SAME worktree -> #2 qoderclicn
    expect(spawnedWorkers).toHaveLength(3);
    expect(spawnedWorkers[0]?.providerId).toBe('agy');
    expect(spawnedWorkers[1]?.providerId).toBe('qoderclicn');
    expect(path.resolve(spawnedWorkers[1]!.cwd)).toBe(path.resolve(spawnedWorkers[0]!.cwd));
    expect(spawnedWorkers[2]?.providerId).toBe('qoderclicn');

    // Verify worker #1 received automatic verification failure feedback prompt
    expect(workerPrompts.some((p) => p.content.includes('[验证失败自动打回]'))).toBe(true);
    // Verify reassigned worker #1 received coordinator review feedback + line comments
    expect(
      workerPrompts.some(
        (p) =>
          p.providerId === 'qoderclicn' &&
          p.content.includes('[返工指令]') &&
          p.content.includes('请补充 REVIEWED_OK 标记'),
      ),
    ).toBe(true);

    // Verify downstream worker #2 inherited merged part1.txt from collab/run-cp15
    expect(task2SawPart1InWorktree).toBe(true);

    // Verify hidden PRE_MERGE + POST_MERGE checkpoints exist and business main repo was untouched
    const checkpoints = await server.checkpointStore.listCheckpoints({
      repoPath: repoDir,
      runId: 'run-cp15',
    });
    expect(checkpoints.length).toBeGreaterThanOrEqual(4); // 2 tasks * (PRE_MERGE + POST_MERGE)
    expect(Object.keys(finalSnap.checkpoints)).toHaveLength(2); // 2 POST_MERGE snapshot checkpoints

    const mainBranch = (await runGit(['branch', '--show-current'], { cwd: repoDir })).stdout.trim();
    expect(mainBranch).toBe('main');
    expect(fsSync.existsSync(path.join(repoDir, 'src', 'part1.txt'))).toBe(false);
    expect(fsSync.existsSync(path.join(repoDir, 'src', 'part2.txt'))).toBe(false);

    // Integration branch contains both part1.txt and part2.txt!
    const intPart1 = (
      await runGit(['show', 'collab/run-cp15:src/part1.txt'], { cwd: repoDir })
    ).stdout;
    const intPart2 = (
      await runGit(['show', 'collab/run-cp15:src/part2.txt'], { cwd: repoDir })
    ).stdout;
    expect(intPart1).toContain('REVIEWED_OK by qoderclicn');
    expect(intPart2).toContain('part2 built on top of part1');
  }, 60_000);

  it('auto-dispatches immediately on board_create_tasks when project.autoApprovePlan is true', async () => {
    const baseDir = await makeTempDir('sb-cp15-autoapprove-');
    const repoDir = path.join(baseDir, 'auto-approve-repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initRepo(repoDir);

    let workerDispatched = false;
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory'),
      worktreeRoot: path.join(baseDir, 'wt'),
      runtime: {
        resolveSpawn: ({ role }) => {
          if (role === 'WORKER') workerDispatched = true;
          const cfg = FakeAcpServer.createSpawnConfig();
          return { command: cfg.command, args: cfg.args, env: cfg.env };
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
      id: 'proj-aa',
      name: 'AutoApprove Project',
      repoPath: repoDir,
      coordinatorProvider: 'agy',
      availableProviders: ['agy', 'qoderclicn'],
      autoApprovePlan: true,
    });
    await sendCommand('run.create', {
      id: 'run-aa',
      projectId: 'proj-aa',
      title: 'AutoApprove Run',
      mode: 'single',
    });

    const coordToken = server.tokenRegistry.issue({
      projectId: 'proj-aa',
      runId: 'run-aa',
      role: 'COORDINATOR',
    });
    const res = await callMcpTool(server.baseUrl, coordToken, 1, 'board_create_tasks', {
      tasks: [{ id: 't-aa', title: '直发卡', spec: '自动派发', providerId: 'qoderclicn' }],
    });
    expect(res.isError).toBe(false);

    await waitFor(
      () => workerDispatched && server!.sink.getSnapshot().tasks['t-aa']?.status === 'RUNNING',
      15_000,
      'auto-approved task dispatched to RUNNING without manual plan.approve',
    );
  });
});
