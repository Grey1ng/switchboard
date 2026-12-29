import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpClient, AcpPermissionRequest } from '@switchboard/acp-client';
import type { AcpNormalizedUpdate, ServerEvent } from '@switchboard/contracts';
import { runGit } from '../git/git-exec.js';
import { createSwitchboardServer, type SwitchboardServerInstance } from '../server/index.js';

interface RecordedPermissionResponse {
  requestId: string | number;
  decision: string;
}

interface MockAcpController {
  emitPermission: (req: Omit<AcpPermissionRequest, 'sessionId'> & { sessionId?: string }) => void;
  responses: RecordedPermissionResponse[];
  waitForResponses: (count: number) => Promise<RecordedPermissionResponse[]>;
}

function createMockAcpClient(): { client: AcpClient; controller: MockAcpController } {
  let permListener: ((req: AcpPermissionRequest) => void) | null = null;
  const responses: RecordedPermissionResponse[] = [];
  const waiters: Array<{ count: number; resolve: (list: RecordedPermissionResponse[]) => void }> = [];
  let running = false;
  let currentSessionId = `acp-mock-${Math.random().toString(36).slice(2, 8)}`;

  const notifyWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (responses.length >= w.count) {
        waiters.splice(i, 1);
        w.resolve([...responses]);
      }
    }
  };

  const client = {
    get isRunning() {
      return running;
    },
    async start() {
      running = true;
    },
    async initialize() {
      return { protocolVersion: 1 };
    },
    async newSession() {
      currentSessionId = `acp-mock-${Math.random().toString(36).slice(2, 8)}`;
      return { sessionId: currentSessionId, configOptions: [] };
    },
    async prompt() {
      return { stopReason: 'end_turn' };
    },
    async setConfigOption() {
      return { configOptions: [] };
    },
    async setModel() {
      return {};
    },
    async cancel() {
      return;
    },
    onUpdate(_cb: (update: AcpNormalizedUpdate) => void) {
      return () => undefined;
    },
    onPermissionRequest(cb: (req: AcpPermissionRequest) => void) {
      permListener = cb;
      return () => {
        if (permListener === cb) permListener = null;
      };
    },
    respondPermission(res: RecordedPermissionResponse) {
      responses.push(res);
      notifyWaiters();
    },
    async dispose() {
      running = false;
    },
  } as unknown as AcpClient;

  return {
    client,
    controller: {
      emitPermission(req) {
        permListener?.({
          ...req,
          sessionId: req.sessionId ?? currentSessionId,
        });
      },
      responses,
      waitForResponses(count) {
        if (responses.length >= count) {
          return Promise.resolve([...responses]);
        }
        return new Promise((resolve) => {
          waiters.push({ count, resolve });
        });
      },
    },
  };
}

async function initMiniRepo(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@switchboard.local'], { cwd: dir });
  await runGit(['config', 'user.name', 'Test'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'README.md'), '# test\n', 'utf8');
  await runGit(['add', '.'], { cwd: dir });
  await runGit(['commit', '-m', 'init'], { cwd: dir });
}

describe('CP-1.5 real agy 1.6.4 permission request compatibility & resilience', () => {
  const tempDirs: string[] = [];
  let server: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs
        .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(() => undefined);
    }
  });

  it('handles real agy MCP Tool requests, PascalCase Path/CommandLine params, and catches policy exceptions without crashing', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-real-agy-perm-'));
    tempDirs.push(baseDir);
    const repoDir = path.join(baseDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initMiniRepo(repoDir);

    const controllers: MockAcpController[] = [];
    const broadcastEvents: ServerEvent[] = [];

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      memoryRootDir: path.join(baseDir, 'memory'),
      worktreeRoot: path.join(baseDir, 'wt'),
      runtime: {
        resolveSpawn: () => ({ command: 'mock-agy', args: ['acp'] }),
        clientFactory: () => {
          const mock = createMockAcpClient();
          controllers.push(mock.controller);
          return mock.client;
        },
        onStreamUpdate: () => undefined,
      },
    });

    // Spy on broadcastEvent via WS / runtime by tapping sink + runtime events
    const origBroadcast = server.runtime!['options'].broadcastEvent;
    server.runtime!['options'].broadcastEvent = (evt: ServerEvent) => {
      broadcastEvents.push(evt);
      origBroadcast(evt);
    };

    server.sink.commitCommand({
      type: 'project.create',
      payload: {
        id: 'p-agy',
        name: 'AgyPerm',
        repoPath: repoDir,
        defaultBaseBranch: 'main',
        verifyCommands: [],
        coordinatorProvider: 'agy',
        availableProviders: ['agy'],
        autoApprovePlan: false,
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
    server.sink.commitCommand({
      type: 'run.create',
      payload: {
        id: 'r-agy',
        projectId: 'p-agy',
        title: 'Real Agy Permission Test',
        goal: '',
        mode: 'multi',
      },
    });

    // 1. Spawn Coordinator session
    const coordSession = await server.runtime!.ensureCoordinatorSession('r-agy');
    const coordCtrl = controllers[0]!;

    // Real agy 1.6.4 MCP Tool board_create_tasks permission request (toolKind: "execute", no command)
    coordCtrl.emitPermission({
      requestId: '1',
      title: 'MCP Tool board_create_tasks',
      toolKind: 'execute',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
      rawInput: {
        ServerName: 'switchboard',
        ToolName: 'board_create_tasks',
        Arguments: { runId: 'r-agy', tasks: [] },
      },
    });

    // Fallback: ServerName="switchboard" without ToolName, extracted from title "MCP Tool review_submit_verdict"
    coordCtrl.emitPermission({
      requestId: '2',
      title: 'MCP Tool review_submit_verdict',
      toolKind: 'execute',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
      rawInput: {
        ServerName: 'switchboard',
      },
    });

    // External non-switchboard execute tool with no command -> Coordinator AUTO_DENY (no crash)
    coordCtrl.emitPermission({
      requestId: '3',
      title: 'MCP Tool external_exec',
      toolKind: 'execute',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
      rawInput: {
        ServerName: 'other-server',
        ToolName: 'external_exec',
      },
    });

    const coordResponses = await coordCtrl.waitForResponses(3);
    expect(coordResponses).toEqual([
      { requestId: '1', decision: 'APPROVE_ONCE' },
      { requestId: '2', decision: 'APPROVE_ONCE' },
      { requestId: '3', decision: 'DENY' },
    ]);

    // 2. Dispatch a Worker task and test agy PascalCase Path & CommandLine + MCP RBAC
    server.sink.commitCommand({
      type: 'task.createDraft',
      payload: {
        runId: 'r-agy',
        tasks: [
          {
            id: 't-agy-1',
            title: 'Worker PascalCase test',
            spec: 'Test',
            role: 'WORKER',
            dependsOn: [],
            providerId: 'agy',
          },
        ],
      },
    });
    server.sink.commitCommand({
      type: 'plan.approve',
      payload: { runId: 'r-agy' },
    });
    await server.outboxRunner.drain();

    const workerSession = server.runtime!.getWorkerSession('t-agy-1');
    expect(workerSession).toBeTruthy();
    const workerCtrl = controllers[1]!;

    // agy PascalCase Path inside worktree -> AUTO_ALLOW
    workerCtrl.emitPermission({
      requestId: 'w-1',
      title: 'write_file',
      toolKind: 'edit',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      rawInput: {
        Path: path.join(workerSession!.worktreePath, 'src', 'feature.ts'),
      },
    });

    // agy PascalCase CommandLine (safe command "pnpm test") -> AUTO_ALLOW
    workerCtrl.emitPermission({
      requestId: 'w-2',
      title: 'run_command',
      toolKind: 'execute',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      rawInput: {
        CommandLine: 'pnpm test',
      },
    });

    // Worker calling allowed Switchboard MCP tool task_submit_handoff -> AUTO_ALLOW
    workerCtrl.emitPermission({
      requestId: 'w-3',
      title: 'MCP Tool task_submit_handoff',
      toolKind: 'execute',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      rawInput: {
        ServerName: 'switchboard',
        ToolName: 'task_submit_handoff',
      },
    });

    // Worker calling forbidden Coordinator MCP tool board_create_tasks -> AUTO_DENY
    workerCtrl.emitPermission({
      requestId: 'w-4',
      title: 'MCP Tool board_create_tasks',
      toolKind: 'execute',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      rawInput: {
        ServerName: 'switchboard',
        ToolName: 'board_create_tasks',
      },
    });

    const workerResponses = await workerCtrl.waitForResponses(4);
    expect(workerResponses).toEqual([
      { requestId: 'w-1', decision: 'APPROVE_ONCE' },
      { requestId: 'w-2', decision: 'APPROVE_ONCE' },
      { requestId: 'w-3', decision: 'APPROVE_ONCE' },
      { requestId: 'w-4', decision: 'DENY' },
    ]);

    // 3. PolicyEngine throws an unexpected exception -> caught safely, replies DENY, broadcasts error stream frame
    const spy = vi.spyOn(server.policyEngine, 'evaluate').mockImplementationOnce(() => {
      throw new Error('boom-unexpected-policy-error');
    });

    coordCtrl.emitPermission({
      requestId: '4',
      title: 'broken_tool',
      toolKind: 'execute',
      options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      rawInput: {},
    });

    const afterErrorResponses = await coordCtrl.waitForResponses(4);
    expect(afterErrorResponses[3]).toEqual({ requestId: '4', decision: 'DENY' });
    spy.mockRestore();

    const errorStreamEvt = broadcastEvents.find(
      (evt) =>
        evt.type === 'agent.streamUpdate' &&
        evt.payload.update.kind === 'error' &&
        evt.payload.update.message.includes('boom-unexpected-policy-error'),
    );
    expect(errorStreamEvt).toBeTruthy();
    expect(coordSession.id).toBeTruthy();
  });
});
