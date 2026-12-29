import { describe, expect, it } from 'vitest';
import {
  ExternalIssueCommentSchema,
  ExternalIssueSchema,
  ExternalSubIssueSchema,
  IntegrationStatusSchema,
  LinearTeamInfoSchema,
  MergeLocalStrategySchema,
  PrCheckItemSchema,
  RunPrSnapshotSchema,
} from './index.js';
import {
  AGENT_RUNTIME_KINDS,
  API_PROVIDER_ID_REGEX,
  API_PROVIDER_VENDORS,
  ApiProviderChannelSchema,
  ApiProviderModelSchema,
  ApiProviderPublicSummarySchema,
  ApiProviderVendorPresetSchema,
  ApiProviderVendorSchema,
  applySnapshotEvent,
  createEmptySnapshot,
  BUILTIN_CLI_PROVIDER_IDS,
  BuiltinCliProviderIdSchema,
  CLI_PROVIDER_IDS,
  CUSTOM_ACP_PROVIDER_ID_REGEX,
  CustomAcpProviderSchema,
  EXTERNAL_BRIDGE_TASK_STATUSES,
  ExternalBridgeTaskSchema,
  AgentRuntimeKindSchema,
  AcpNormalizedUpdateSchema,
  TerminalCreateRequestSchema,
  TerminalCwdScopeSchema,
  TerminalSessionInfoSchema,
  TerminalShellKindSchema,
  TerminalStatusSchema,
  TerminalWsClientFrameSchema,
  TerminalWsServerFrameSchema,
  AcpSlashCommandSchema,
  AgentRoleSchema,
  AgentSessionSchema,
  ApprovalRequestSchema,
  CheckpointSchema,
  CliProviderIdSchema,
  ClientCommandSchema,
  CollaborationStrategySchema,
  CoordinatorTraceItemSchema,
  CoordinatorTurnOriginSchema,
  CoordinatorTurnSchema,
  CoordinatorTurnStatusSchema,
  CoordinatorUsageSchema,
  DiffLineCommentSchema,
  LeaderboardSnapshotSchema,
  PermissionModeSchema,
  ProjectSchema,
  ProviderCatalogEntrySchema,
  ProviderHealthSchema,
  ProviderModelOptionSchema,
  REASONING_EFFORTS,
  ReasoningEffortSchema,
  ReviewCycleSchema,
  RunModeSchema,
  RunBranchDriftSchema,
  RunSchema,
  RunSyncBaseResultSchema,
  RunStatusSchema,
  ServerEventSchema,
  SharedMemoryMetaSchema,
  SnapshotResponseSchema,
  TASK_STATUSES,
  TaskCardSchema,
  TaskStatusSchema,
  WsEnvelopeSchema,
  isApiProviderId,
  isBuiltinCliProviderId,
  isCoordinatorCapableProvider,
  isCustomAcpProviderId,
  isProtocolNoiseUpdate,
  isValidCliProviderId,
  reduceTraceUpdate,
  resolveEffectiveProject,
  type AcpNormalizedUpdate,
  type CollaborationStrategy,
  type CoordinatorTraceItem,
  type Project,
} from './index.js';

describe('@switchboard/contracts schemas', () => {
  it('validates all required role, permission, provider, run, and task enums', () => {
    expect(AgentRoleSchema.options).toEqual([
      'COORDINATOR',
      'WORKER',
      'REVIEWER',
      'CONFLICT_RESOLVER',
    ]);
    expect(PermissionModeSchema.options).toEqual(['GRADED', 'SUPERVISED', 'FULL_ACCESS']);
    expect(BuiltinCliProviderIdSchema.options).toEqual([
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
    expect(CLI_PROVIDER_IDS).toEqual(BUILTIN_CLI_PROVIDER_IDS);
    expect(RunModeSchema.options).toEqual(['multi', 'single']);
    expect(RunStatusSchema.options).toEqual([
      'ACTIVE',
      'READY_FOR_FINAL_REVIEW',
      'PR_OPEN',
      'MERGED',
      'DONE',
    ]);
    expect(TASK_STATUSES).toEqual([
      'DRAFT',
      'BLOCKED',
      'READY',
      'DISPATCHED',
      'RUNNING',
      'AWAITING_APPROVAL',
      'AWAITING_CLARIFICATION',
      'VERIFYING',
      'IN_REVIEW',
      'CHANGES_REQUESTED',
      'MERGING',
      'CONFLICT_RESOLVING',
      'INTEGRATED',
      'READY_FOR_FINAL_REVIEW',
      'PAUSED_ESCALATED',
      'CANCELLED',
    ]);
    for (const status of TASK_STATUSES) {
      expect(TaskStatusSchema.parse(status)).toBe(status);
    }
    expect(() => TaskStatusSchema.parse('INVALID_STATE')).toThrow();
  });

  it('validates core domain entities with defaults and rejects malformed input', () => {
    const now = '2026-12-27T12:00:00.000Z';

    const project = ProjectSchema.parse({
      id: 'proj-1',
      name: 'Switchboard',
      repoPath: 'E:\\repos\\demo-app',
      defaultBaseBranch: 'main',
      verifyCommands: ['pnpm test'],
      createdAt: now,
      updatedAt: now,
    });
    expect(project.permissionMode).toBe('GRADED');
    expect(project.syncMemoryToRepo).toBe(false);
    expect(project.maxReviewRejects).toBe(2);
    expect(project.maxConsecutiveErrors).toBe(3);
    expect(project.maxClarificationRounds).toBe(3);

    const run = RunSchema.parse({
      id: 'run-1',
      projectId: 'proj-1',
      title: 'Foundation',
      goal: 'Build foundation',
      mode: 'multi',
      status: 'ACTIVE',
      baseBranch: 'main',
      integrationBranch: 'collab/run1-foundation',
      createdAt: now,
      updatedAt: now,
    });
    expect(run.mode).toBe('multi');

    const task = TaskCardSchema.parse({
      id: 'task-1',
      projectId: 'proj-1',
      runId: 'run-1',
      title: 'Contracts',
      spec: 'Define Zod schemas',
      status: 'DRAFT',
      dependsOn: [],
      providerId: 'agy',
      createdAt: now,
      updatedAt: now,
    });
    expect(task.role).toBe('WORKER');
    expect(task.reviewRejectCount).toBe(0);
    expect(task.clarificationCount).toBe(0);

    const session = AgentSessionSchema.parse({
      id: 'sess-1',
      projectId: 'proj-1',
      runId: 'run-1',
      taskId: 'task-1',
      role: 'WORKER',
      providerId: 'agy',
      cwd: 'E:\\.sb-wt\\swit\\t001',
      status: 'RUNNING',
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
    });
    expect(session.providerId).toBe('agy');

    const approval = ApprovalRequestSchema.parse({
      id: 'appr-1',
      projectId: 'proj-1',
      runId: 'run-1',
      taskId: 'task-1',
      kind: 'TOOL_PERMISSION',
      action: 'shell.exec',
      command: 'git push origin main',
      riskLevel: 'HIGH',
      riskTags: ['git-push'],
      description: 'Push to remote',
      status: 'PENDING',
      createdAt: now,
    });
    expect(approval.status).toBe('PENDING');

    const review = ReviewCycleSchema.parse({
      id: 'rev-1',
      projectId: 'proj-1',
      runId: 'run-1',
      taskId: 'task-1',
      cycleNumber: 1,
      verdict: 'REQUEST_CHANGES',
      summary: 'Need edge case test',
      comments: [
        {
          filePath: 'src/index.ts',
          line: 12,
          severity: 'MAJOR',
          body: 'Handle empty input',
        },
      ],
      createdAt: now,
    });
    expect(review.comments).toHaveLength(1);

    const checkpoint = CheckpointSchema.parse({
      id: 'cp-1',
      projectId: 'proj-1',
      runId: 'run-1',
      seq: 1,
      gitRef: 'refs/switchboard/checkpoints/run-1/1',
      commitSha: 'a'.repeat(40),
      eventSeq: 10,
      label: 'Post merge task-1',
      kind: 'POST_MERGE',
      taskStatuses: { 'task-1': 'INTEGRATED' },
      createdAt: now,
    });
    expect(checkpoint.eventSeq).toBe(10);

    const diffComment = DiffLineCommentSchema.parse({
      id: 'dc-1',
      projectId: 'proj-1',
      runId: 'run-1',
      taskId: 'task-1',
      filePath: 'apps/server/src/index.ts',
      startLine: 10,
      endLine: 15,
      side: 'NEW',
      body: 'Validate origin header',
      status: 'DRAFT',
      createdAt: now,
      updatedAt: now,
    });
    expect(diffComment.side).toBe('NEW');

    const memory = SharedMemoryMetaSchema.parse({
      id: 'mem-1',
      projectId: 'proj-1',
      topic: 'architecture',
      filePath: 'C:\\Users\\demo\\AppData\\Local\\Switchboard\\projects\\proj-1\\memory\\architecture.md',
      version: 1,
      contentHash: 'sha256:abc',
      mirroredToRepo: false,
      updatedAt: now,
    });
    expect(memory.version).toBe(1);

    const providerHealth = ProviderHealthSchema.parse({
      providerId: 'agy',
      available: true,
      executablePath: 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe',
      version: '1.6.4',
      acpSupported: true,
      checkedAt: now,
    });
    expect(providerHealth.available).toBe(true);
  });

  it('validates ClientCommand, ServerEvent (with monotonic seq), WsEnvelope, SnapshotResponse, and AcpNormalizedUpdate', () => {
    const now = '2026-12-27T12:00:00.000Z';

    const cmd = ClientCommandSchema.parse({
      type: 'plan.approve',
      payload: {
        runId: 'run-1',
      },
    });
    expect(cmd.type).toBe('plan.approve');

    const event = ServerEventSchema.parse({
      seq: 1,
      id: 'evt-1',
      timestamp: now,
      projectId: 'proj-1',
      runId: 'run-1',
      taskId: 'task-1',
      type: 'task.statusChanged',
      payload: {
        taskId: 'task-1',
        fromStatus: 'DRAFT',
        toStatus: 'READY',
        reason: 'Plan approved by human',
      },
    });
    expect(event.seq).toBe(1);

    expect(() =>
      ServerEventSchema.parse({
        seq: 0,
        id: 'evt-bad',
        timestamp: now,
        type: 'task.statusChanged',
        payload: { taskId: 'task-1', fromStatus: 'DRAFT', toStatus: 'READY' },
      }),
    ).toThrow();

    const wsEventFrame = WsEnvelopeSchema.parse({
      kind: 'event',
      event,
    });
    expect(wsEventFrame.kind).toBe('event');

    const snapshot = SnapshotResponseSchema.parse({
      latestSeq: 1,
      projects: {},
      runs: {},
      tasks: {},
      sessions: {},
      approvals: {},
      reviewCycles: {},
      checkpoints: {},
      diffComments: {},
      sharedMemories: {},
    });
    expect(snapshot.latestSeq).toBe(1);

    const update = AcpNormalizedUpdateSchema.parse({
      sessionId: 'acp-sess-1',
      kind: 'assistant_delta',
      text: 'Hello',
      timestamp: now,
    });
    expect(update.kind).toBe('assistant_delta');
  });

  it('validates TASK-003D reasoning efforts, model whitelist, coordinator config update, provider catalog, and leaderboard schemas', () => {
    const now = '2026-12-27T14:00:00.000Z';
    expect(REASONING_EFFORTS).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(ReasoningEffortSchema.parse('xhigh')).toBe('xhigh');
    expect(() => ReasoningEffortSchema.parse('ultra')).toThrow();

    const project = ProjectSchema.parse({
      id: 'proj-003d',
      name: 'Switchboard',
      repoPath: 'E:\\demo',
      coordinatorProvider: 'agy',
      coordinatorModel: 'gemini-4-neon',
      coordinatorEffort: 'high',
      availableProviders: ['agy', 'qoderclicn'],
      allowedModelsByProvider: {
        agy: ['gemini-4-neon', 'gemini-helium'],
        qoderclicn: ['kmodel', 'qmodel_latest'],
      },
      createdAt: now,
      updatedAt: now,
    });
    expect(project.coordinatorModel).toBe('gemini-4-neon');
    expect(project.coordinatorEffort).toBe('high');
    expect(project.allowedModelsByProvider?.agy).toEqual(['gemini-4-neon', 'gemini-helium']);

    const updateCmd = ClientCommandSchema.parse({
      type: 'run.updateCoordinatorConfig',
      payload: {
        runId: 'run-1',
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'xhigh',
      },
    });
    expect(updateCmd.type).toBe('run.updateCoordinatorConfig');

    const updateEvt = ServerEventSchema.parse({
      seq: 2,
      id: 'evt-cfg-1',
      timestamp: now,
      projectId: 'proj-003d',
      runId: 'run-1',
      type: 'run.coordinatorConfigUpdated',
      payload: {
        runId: 'run-1',
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'xhigh',
      },
    });
    expect(updateEvt.type).toBe('run.coordinatorConfigUpdated');

    const modelOpt = ProviderModelOptionSchema.parse({
      id: 'kmodel',
      name: 'Kimi-K3.2-Flash',
      creditMultiplier: 0.1,
      creditLabel: '0.10x Credit',
      recommendedDefaultAllowed: true,
      aihotRank: 19,
      aihotScore: 69.9,
      aihotMatchedModel: 'Kimi K3.2 Flash',
    });
    expect(modelOpt.aihotScore).toBe(69.9);

    const catalogEntry = ProviderCatalogEntrySchema.parse({
      providerId: 'qoderclicn',
      available: true,
      acpSupported: true,
      probeSource: 'acp',
      defaultModel: 'kmodel',
      models: [modelOpt],
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      probedAt: now,
    });
    expect(catalogEntry.models).toHaveLength(1);

    const leaderboard = LeaderboardSnapshotSchema.parse({
      source: 'https://aihot.news/leaderboard/category/coding.md',
      category: 'coding',
      updatedAtSource: '2026-12-27 20:05（北京时间）',
      fetchedAt: now,
      stale: false,
      entries: [
        {
          rank: 6,
          model: 'Gemini 4 Neon',
          vendor: 'Google',
          score: 75.3,
        },
      ],
    });
    expect(leaderboard.entries[0]?.score).toBe(75.3);
  });

  it('validates TASK-003F coordinator turn schemas, new ACP update frames, and reduceTraceUpdate coalescing', () => {
    const t1 = '2026-12-27T15:00:00.000Z';
    const t2 = '2026-12-27T15:00:01.000Z';
    const t3 = '2026-12-27T15:00:02.000Z';

    const cmd = AcpSlashCommandSchema.parse({
      name: 'compact',
      description: 'Compact context',
      inputHint: '<focus>',
    });
    expect(cmd.source).toBe('acp');

    const usage = CoordinatorUsageSchema.parse({ used: 1200, size: 128000, updatedAt: t1 });
    expect(usage.used).toBe(1200);
    expect(() => CoordinatorUsageSchema.parse({ used: 0, size: 0, updatedAt: t1 })).toThrow();

    expect(CoordinatorTurnOriginSchema.options).toEqual([
      'USER',
      'SYSTEM_REVIEW',
      'SYSTEM_CLARIFICATION',
      'SYSTEM_RESET',
    ]);
    expect(CoordinatorTurnStatusSchema.options).toEqual([
      'STREAMING',
      'COMPLETED',
      'CANCELLED',
      'ERROR',
    ]);

    const updates: AcpNormalizedUpdate[] = [
      AcpNormalizedUpdateSchema.parse({
        sessionId: 's1',
        kind: 'config_updated',
        configOptions: [{ id: 'model' }],
        timestamp: t1,
      }),
      AcpNormalizedUpdateSchema.parse({
        sessionId: 's1',
        kind: 'commands_updated',
        commands: [cmd],
        timestamp: t1,
      }),
      AcpNormalizedUpdateSchema.parse({
        sessionId: 's1',
        kind: 'usage_updated',
        used: 1200,
        size: 128000,
        timestamp: t1,
      }),
      { sessionId: 's1', kind: 'raw', updateType: 'config_option_update', data: { big: true }, timestamp: t1 },
      { sessionId: 's1', kind: 'thinking', text: '', timestamp: t1 },
      { sessionId: 's1', kind: 'thinking', text: '第一步思考，', timestamp: t1 },
      { sessionId: 's1', kind: 'thinking', text: '第二步补充。', timestamp: t2 },
      {
        sessionId: 's1',
        kind: 'tool_started',
        toolCallId: 'tc-1',
        title: '读取文件',
        toolKind: 'read',
        input: { path: 'README.md' },
        timestamp: t2,
      },
      {
        sessionId: 's1',
        kind: 'tool_completed',
        toolCallId: 'tc-1',
        status: 'completed',
        output: { lines: 20 },
        timestamp: t3,
      },
      {
        sessionId: 's1',
        kind: 'tool_completed',
        toolCallId: 'tc-orphan',
        status: 'failed',
        output: 'boom',
        timestamp: t3,
      },
      { sessionId: 's1', kind: 'file_diff', filePath: 'src/a.ts', oldText: 'a', newText: 'b', timestamp: t3 },
      {
        sessionId: 's1',
        kind: 'permission_requested',
        requestId: 7,
        title: 'Run shell',
        options: [{ optionId: 'allow_once', name: 'Allow' }],
        timestamp: t3,
      },
      { sessionId: 's1', kind: 'error', message: 'timeout', code: 504, timestamp: t3 },
      { sessionId: 's1', kind: 'assistant_delta', text: '最终回复', timestamp: t3 },
      { sessionId: 's1', kind: 'turn_completed', stopReason: 'end_turn', timestamp: t3 },
    ];

    expect(isProtocolNoiseUpdate(updates[0]!)).toBe(true);
    expect(isProtocolNoiseUpdate(updates[1]!)).toBe(true);
    expect(isProtocolNoiseUpdate(updates[2]!)).toBe(true);
    expect(isProtocolNoiseUpdate(updates[3]!)).toBe(true);
    expect(isProtocolNoiseUpdate(updates[5]!)).toBe(false);

    let trace: CoordinatorTraceItem[] = [];
    for (const u of updates) {
      trace = reduceTraceUpdate(trace, u);
    }

    expect(trace).toHaveLength(6);
    expect(trace[0]).toMatchObject({
      kind: 'thinking',
      text: '第一步思考，第二步补充。',
      startedAt: t1,
      updatedAt: t2,
    });
    expect(trace[1]).toMatchObject({
      kind: 'tool',
      toolCallId: 'tc-1',
      title: '读取文件',
      status: 'completed',
      output: { lines: 20 },
      startedAt: t2,
      completedAt: t3,
    });
    expect(trace[2]).toMatchObject({
      kind: 'tool',
      toolCallId: 'tc-orphan',
      status: 'failed',
    });
    expect(trace[3]).toMatchObject({ kind: 'file_diff', filePath: 'src/a.ts' });
    expect(trace[4]).toMatchObject({ kind: 'permission', requestId: 7, title: 'Run shell' });
    expect(trace[5]).toMatchObject({ kind: 'error', message: 'timeout', code: 504 });

    for (const item of trace) {
      expect(() => CoordinatorTraceItemSchema.parse(item)).not.toThrow();
    }

    const turn = CoordinatorTurnSchema.parse({
      id: 'turn-1',
      projectId: 'p1',
      runId: 'r1',
      seqNumber: 1,
      userPrompt: '请审查代码',
      assistantText: '已完成审查',
      traceItems: trace,
      status: 'COMPLETED',
      providerId: 'agy',
      model: 'gemini-4-neon',
      effort: 'high',
      usageUsed: 1200,
      usageSize: 128000,
      startedAt: t1,
      completedAt: t3,
    });
    expect(turn.origin).toBe('USER');

    const startCmd = ClientCommandSchema.parse({
      type: 'coordinator.startTurn',
      payload: {
        turnId: 'turn-1',
        runId: 'r1',
        userPrompt: '请审查代码',
        providerId: 'agy',
      },
    });
    expect(startCmd.type).toBe('coordinator.startTurn');

    const finishEvt = ServerEventSchema.parse({
      seq: 10,
      id: 'evt-turn-1',
      timestamp: t3,
      projectId: 'p1',
      runId: 'r1',
      type: 'coordinator.turnFinished',
      payload: { turn },
    });
    expect(finishEvt.type).toBe('coordinator.turnFinished');

    const streamWithTurn = ServerEventSchema.parse({
      seq: 10,
      id: 'evt-stream-turn',
      timestamp: t3,
      projectId: 'p1',
      runId: 'r1',
      type: 'agent.streamUpdate',
      payload: {
        turnId: 'turn-1',
        update: updates[13]!,
      },
    });
    expect(streamWithTurn.type).toBe('agent.streamUpdate');
  });
});

describe('Terminal contracts', () => {
  it('TerminalCreateRequestSchema 应用默认值并校验尺寸与 shell 范围', () => {
    expect(TerminalShellKindSchema.options).toEqual(['auto', 'powershell', 'pwsh', 'cmd']);
    expect(TerminalCwdScopeSchema.options).toEqual(['worktree', 'project']);
    expect(TerminalStatusSchema.options).toEqual(['RUNNING', 'EXITED']);

    const parsed = TerminalCreateRequestSchema.parse({ projectId: 'p1' });
    expect(parsed).toMatchObject({ projectId: 'p1', shell: 'auto', cols: 100, rows: 28 });
    expect(parsed.cwdScope).toBeUndefined();

    expect(() => TerminalCreateRequestSchema.parse({ projectId: 'p1', cols: 10 })).toThrow();
    expect(() => TerminalCreateRequestSchema.parse({ projectId: 'p1', rows: 500 })).toThrow();
    expect(() => TerminalCreateRequestSchema.parse({ projectId: 'p1', shell: 'bash' })).toThrow();
    expect(
      TerminalCreateRequestSchema.parse({
        projectId: 'p1',
        taskId: 't1',
        cwdScope: 'worktree',
        shell: 'cmd',
        cols: 20,
        rows: 200,
      }),
    ).toMatchObject({ cwdScope: 'worktree', shell: 'cmd', cols: 20, rows: 200 });
  });

  it('TerminalSessionInfoSchema 与 WS 帧 Schema 校验', () => {
    const session = TerminalSessionInfoSchema.parse({
      id: 'term-1',
      projectId: 'p1',
      taskId: 't1',
      title: 'Worktree 终端',
      cwd: 'E:/wt/任务一',
      cwdScope: 'worktree',
      shell: 'powershell.exe',
      cols: 100,
      rows: 28,
      status: 'RUNNING',
      createdAt: '2026-12-28T00:00:00.000Z',
      lastActivityAt: '2026-12-28T00:00:00.000Z',
    });
    expect(session.exitCode).toBeUndefined();

    expect(TerminalWsClientFrameSchema.parse({ type: 'input', data: 'ls\r' })).toEqual({
      type: 'input',
      data: 'ls\r',
    });
    expect(TerminalWsClientFrameSchema.parse({ type: 'resize', cols: 80, rows: 24 })).toEqual({
      type: 'resize',
      cols: 80,
      rows: 24,
    });
    expect(TerminalWsClientFrameSchema.parse({ type: 'ping' })).toEqual({ type: 'ping' });
    expect(() => TerminalWsClientFrameSchema.parse({ type: 'unknown' })).toThrow();

    expect(TerminalWsServerFrameSchema.parse({ type: 'snapshot', session, data: 'hi' }).type).toBe(
      'snapshot',
    );
    expect(TerminalWsServerFrameSchema.parse({ type: 'output', data: 'out' }).type).toBe('output');
    expect(TerminalWsServerFrameSchema.parse({ type: 'exit', exitCode: null }).type).toBe('exit');
    expect(TerminalWsServerFrameSchema.parse({ type: 'pong' })).toEqual({ type: 'pong' });
    expect(TerminalWsServerFrameSchema.parse({ type: 'error', message: 'x' }).type).toBe('error');
  });

  it('validates TASK-005 commands and events: task.pause, task.updateDependencies, checkpoint.rollback', () => {
    const now = '2026-12-28T08:00:00.000Z';
    const backupCp = CheckpointSchema.parse({
      id: 'cp-backup-1',
      projectId: 'p1',
      runId: 'r1',
      seq: 3,
      gitRef: 'refs/switchboard/checkpoints/r1/3',
      commitSha: 'b'.repeat(40),
      eventSeq: 12,
      label: 'PRE_ROLLBACK_BACKUP',
      kind: 'PRE_ROLLBACK_BACKUP',
      taskStatuses: { t1: 'INTEGRATED', t2: 'INTEGRATED' },
      createdAt: now,
    });

    const pauseCmd = ClientCommandSchema.parse({
      type: 'task.pause',
      payload: { taskId: 't1', reason: '等待依赖接口稳定', pausedBy: 'COORDINATOR' },
    });
    expect(pauseCmd.type).toBe('task.pause');

    const updateDepsCmd = ClientCommandSchema.parse({
      type: 'task.updateDependencies',
      payload: { taskId: 't2', dependsOn: ['t1'] },
    });
    expect(updateDepsCmd.type).toBe('task.updateDependencies');

    const rollbackCmd = ClientCommandSchema.parse({
      type: 'checkpoint.rollback',
      payload: {
        runId: 'r1',
        targetCheckpointId: 'cp-1',
        backupCheckpoint: backupCp,
        reason: '回退有回归的合并',
      },
    });
    expect(rollbackCmd.type).toBe('checkpoint.rollback');

    const depsEvt = ServerEventSchema.parse({
      seq: 20,
      id: 'evt-deps',
      timestamp: now,
      projectId: 'p1',
      runId: 'r1',
      taskId: 't2',
      type: 'task.dependenciesUpdated',
      payload: { taskId: 't2', dependsOn: ['t1'] },
    });
    expect(depsEvt.type).toBe('task.dependenciesUpdated');

    const rolledBackEvt = ServerEventSchema.parse({
      seq: 21,
      id: 'evt-rb',
      timestamp: now,
      projectId: 'p1',
      runId: 'r1',
      type: 'checkpoint.rolledBack',
      payload: {
        runId: 'r1',
        targetCheckpointId: 'cp-1',
        backupCheckpoint: backupCp,
        revertedTaskIds: ['t2'],
        restoredStatuses: { t2: 'READY' },
        reason: '回退有回归的合并',
      },
    });
    expect(rolledBackEvt.type).toBe('checkpoint.rolledBack');
  });
});

describe('CP-2.5 multi-engine contracts', () => {
  const now = '2026-12-28T12:00:00.000Z';

  it('validates AgentRuntimeKind, ExternalBridgeTaskStatus and ProviderCatalogEntry bridge fields', () => {
    expect(AgentRuntimeKindSchema.options).toEqual([...AGENT_RUNTIME_KINDS]);
    expect(AGENT_RUNTIME_KINDS).toEqual(['acp-cli', 'headless-cli', 'client-bridge', 'api-agent']);
    expect(EXTERNAL_BRIDGE_TASK_STATUSES).toEqual([
      'AWAITING_CLAIM',
      'CLAIMED',
      'SUBMITTED',
      'CLOSED',
    ]);

    const entry = ProviderCatalogEntrySchema.parse({
      providerId: 'trae',
      available: true,
      acpSupported: false,
      probeSource: 'bridge',
      runtimeKind: 'client-bridge',
      supportsCoordinator: false,
      models: [
        {
          id: 'trae-desktop-default',
          name: 'TRAE 桌面端当前模型',
          description: '由 TRAE 桌面端界面选择模型，经合规 MCP/HTTP 桥接执行',
          locked: false,
          recommendedDefaultAllowed: true,
        },
      ],
      probedAt: now,
    });
    expect(entry.probeSource).toBe('bridge');
    expect(entry.runtimeKind).toBe('client-bridge');
    expect(entry.supportsCoordinator).toBe(false);
  });

  it('validates ExternalBridgeTask without exposing full token fields', () => {
    const parsed = ExternalBridgeTaskSchema.parse({
      taskId: 't-1',
      runId: 'r-1',
      projectId: 'p-1',
      providerId: 'trae',
      taskTitle: '桥接任务',
      worktreePath: 'C:/wt/t1',
      branchName: 'task/t1',
      status: 'AWAITING_CLAIM',
      mcpUrl: 'http://127.0.0.1:4310/mcp',
      bridgeCommand: 'node',
      bridgeArgs: ['stdio-bridge.js', '--url', 'http://127.0.0.1:4310/mcp'],
      mcpTokenHint: 'abc123...wxyz',
      bridgeConfigJson: '{}',
      promptText: '请认领任务',
      createdAt: now,
      updatedAt: now,
    });
    expect(parsed.status).toBe('AWAITING_CLAIM');
    expect(parsed.claimedAt).toBeUndefined();
    expect(ExternalBridgeTaskSchema.safeParse({ ...parsed, status: 'UNKNOWN' }).success).toBe(false);
  });

  it('validates RunBranchDrift / RunSyncBaseResult and CP-3 commands/events', () => {
    const drift = RunBranchDriftSchema.parse({
      runId: 'r-1',
      baseBranch: 'main',
      integrationBranch: 'collab/r-1',
      baseSha: 'abc123',
      integrationSha: 'def456',
      aheadCount: 4,
      behindCount: 2,
      drifted: true,
      checkedAt: now,
    });
    expect(drift.drifted).toBe(true);
    expect(RunBranchDriftSchema.safeParse({ ...drift, behindCount: -1 }).success).toBe(false);

    const syncRes = RunSyncBaseResultSchema.parse({
      runId: 'r-1',
      synced: true,
      alreadyUpToDate: false,
      behindBefore: 2,
      integrationSha: 'fedcba',
      backupRef: 'refs/switchboard/checkpoints/r-1/3',
    });
    expect(syncRes.behindBefore).toBe(2);
    expect(
      RunSyncBaseResultSchema.safeParse({ ...syncRes, integrationSha: '' }).success,
    ).toBe(false);

    expect(
      ClientCommandSchema.safeParse({
        type: 'diffComment.remove',
        payload: { runId: 'r-1', taskId: 't-1', commentId: 'c-1' },
      }).success,
    ).toBe(true);
    expect(
      ClientCommandSchema.safeParse({
        type: 'project.updateMemorySync',
        payload: { projectId: 'p-1', syncMemoryToRepo: true },
      }).success,
    ).toBe(true);
    expect(
      ServerEventSchema.safeParse({
        seq: 1,
        id: 'e-1',
        timestamp: now,
        type: 'diffComment.removed',
        payload: { runId: 'r-1', taskId: 't-1', commentId: 'c-1' },
      }).success,
    ).toBe(true);
    expect(
      ServerEventSchema.safeParse({
        seq: 2,
        id: 'e-2',
        timestamp: now,
        type: 'project.memorySyncUpdated',
        payload: { projectId: 'p-1', syncMemoryToRepo: false },
      }).success,
    ).toBe(true);
  });
});

describe('TASK-007A CP-4 contracts', () => {
  const now = '2026-12-28T12:30:00.000Z';

  it('validates integration schemas and Project.autoWritebackLinear backward compatibility', () => {
    expect(MergeLocalStrategySchema.options).toEqual(['merge', 'squash', 'rebase']);
    expect(MergeLocalStrategySchema.safeParse('rebase').success).toBe(true);
    expect(MergeLocalStrategySchema.safeParse('fast-forward').success).toBe(false);

    for (const st of ['PENDING', 'PASSING', 'FAILING', 'NEUTRAL'] as const) {
      expect(PrCheckItemSchema.safeParse({ name: 'ci/build', status: st }).success).toBe(true);
    }
    expect(PrCheckItemSchema.safeParse({ name: 'ci/build', status: 'QUEUED' }).success).toBe(false);

    const snapshot = RunPrSnapshotSchema.parse({
      runId: 'r-1',
      prNumber: 42,
      prUrl: 'https://github.com/acme/demo/pull/42',
      prStatus: 'CHECKS_PENDING',
      state: 'OPEN',
      checks: [{ name: 'ci/build', status: 'PENDING' }],
      checkedAt: now,
    });
    expect(snapshot.checks).toHaveLength(1);
    expect(
      RunPrSnapshotSchema.safeParse({ ...snapshot, checks: [{ name: 'x' }] }).success,
    ).toBe(false);

    expect(
      ExternalIssueCommentSchema.safeParse({ author: 'bob', body: 'lgtm', createdAt: now }).success,
    ).toBe(true);
    expect(ExternalSubIssueSchema.safeParse({ identifier: 'ENG-1', title: 's', state: 'Todo' }).success).toBe(true);

    const linearIssue = ExternalIssueSchema.parse({
      source: 'linear',
      externalId: 'uuid-142',
      identifier: 'ENG-142',
      title: '外部问题',
      body: '描述',
      state: 'In Progress',
      url: 'https://linear.app/acme/issue/ENG-142',
      labels: ['backend'],
      teamKey: 'ENG',
      subIssues: [{ identifier: 'ENG-143', title: '子任务', state: 'Todo' }],
      comments: [{ author: 'alice', body: '评论', createdAt: now }],
      updatedAt: now,
    });
    expect(linearIssue.subIssues?.[0]?.identifier).toBe('ENG-143');
    expect(
      ExternalIssueSchema.safeParse({ ...linearIssue, source: 'gitlab' }).success,
    ).toBe(false);

    expect(LinearTeamInfoSchema.safeParse({ id: 't1', key: 'ENG', name: 'Eng' }).success).toBe(true);
    const status = IntegrationStatusSchema.parse({
      github: { available: true, authenticated: true, account: 'Grey1ng', checkedAt: now },
      linear: { configured: true, storageKind: 'dpapi', maskedKeyHint: 'lin_...4321' },
    });
    expect(status.linear.storageKind).toBe('dpapi');
    expect(
      IntegrationStatusSchema.safeParse({
        github: { available: false, authenticated: false, checkedAt: now },
        linear: { configured: false, storageKind: 'vault' },
      }).success,
    ).toBe(false);

    const baseProject = {
      id: 'p-1',
      name: 'P',
      repoPath: 'E:/repo',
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
      createdAt: now,
      updatedAt: now,
    };
    expect(ProjectSchema.parse(baseProject).autoWritebackLinear).toBeUndefined();
    expect(
      ProjectSchema.parse({ ...baseProject, autoWritebackLinear: true }).autoWritebackLinear,
    ).toBe(true);
  });

  it('validates project.updateIntegrations command and project.integrationsUpdated event', () => {
    expect(
      ClientCommandSchema.safeParse({
        type: 'project.updateIntegrations',
        payload: {
          projectId: 'p-1',
          githubRepo: 'acme/demo',
          linearTeamId: null,
          autoWritebackLinear: true,
        },
      }).success,
    ).toBe(true);
    expect(
      ClientCommandSchema.safeParse({
        type: 'project.updateIntegrations',
        payload: { projectId: 'p-1', githubRepo: '' },
      }).success,
    ).toBe(true);
    expect(
      ClientCommandSchema.safeParse({
        type: 'project.updateIntegrations',
        payload: { projectId: '' },
      }).success,
    ).toBe(false);

    expect(
      ServerEventSchema.safeParse({
        seq: 10,
        id: 'ev-int-1',
        timestamp: now,
        type: 'project.integrationsUpdated',
        payload: { projectId: 'p-1', githubRepo: null, linearTeamId: 'team-1', autoWritebackLinear: false },
      }).success,
    ).toBe(true);
  });
});

describe('TASK-013 项目/对话归档与删除契约', () => {
  const ts = '2026-12-28T08:00:00.000Z';

  it('Project/Run archivedAt 可选且向后兼容旧数据，取消归档不破坏 status', () => {
    const projectBase = {
      id: 'p1',
      name: '旧项目',
      repoPath: 'E:/legacy-repo',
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
      createdAt: ts,
      updatedAt: ts,
    };
    const legacyProject = ProjectSchema.parse(projectBase);
    expect(legacyProject.archivedAt).toBeUndefined();
    expect(ProjectSchema.parse({ ...projectBase, archivedAt: ts }).archivedAt).toBe(ts);
    expect(ProjectSchema.safeParse({ ...projectBase, archivedAt: 123 }).success).toBe(false);

    const runBase = {
      id: 'r1',
      projectId: 'p1',
      title: '旧对话',
      goal: '',
      mode: 'multi',
      status: 'PR_OPEN',
      baseBranch: 'main',
      integrationBranch: 'collab/run-r1',
      createdAt: ts,
      updatedAt: ts,
    };
    const legacyRun = RunSchema.parse(runBase);
    expect(legacyRun.archivedAt).toBeUndefined();
    const archivedRun = RunSchema.parse({ ...runBase, archivedAt: ts });
    expect(archivedRun.archivedAt).toBe(ts);
    expect(archivedRun.status).toBe('PR_OPEN');
  });

  it('4 条 ClientCommand 与 4 条 ServerEvent 强类型校验', () => {
    const commands = [
      { type: 'project.archive', payload: { projectId: 'p1', archived: true } },
      { type: 'project.delete', payload: { projectId: 'p1', deleteSharedMemory: true } },
      { type: 'project.delete', payload: { projectId: 'p1' } },
      { type: 'run.archive', payload: { runId: 'r1', archived: false } },
      { type: 'run.delete', payload: { runId: 'r1' } },
    ];
    for (const cmd of commands) {
      expect(ClientCommandSchema.safeParse(cmd).success).toBe(true);
    }
    expect(
      ClientCommandSchema.safeParse({ type: 'project.archive', payload: { projectId: 'p1', archived: 'yes' } }).success,
    ).toBe(false);
    expect(
      ClientCommandSchema.safeParse({ type: 'project.delete', payload: { projectId: '' } }).success,
    ).toBe(false);
    expect(
      ClientCommandSchema.safeParse({ type: 'run.delete', payload: { runId: '' } }).success,
    ).toBe(false);

    const base = { seq: 99, id: 'ev-arch', timestamp: ts };
    const events = [
      { ...base, type: 'project.archived', payload: { projectId: 'p1', archivedAt: ts } },
      { ...base, type: 'project.archived', payload: { projectId: 'p1', archivedAt: null } },
      { ...base, type: 'project.deleted', payload: { projectId: 'p1', deletedRunIds: ['r1'], deletedTaskIds: ['t1'] } },
      { ...base, type: 'run.archived', payload: { projectId: 'p1', runId: 'r1', archivedAt: ts } },
      { ...base, type: 'run.deleted', payload: { projectId: 'p1', runId: 'r1', deletedTaskIds: ['t1'] } },
    ];
    for (const evt of events) {
      expect(ServerEventSchema.safeParse(evt).success).toBe(true);
    }
    expect(
      ServerEventSchema.safeParse({
        ...base,
        type: 'project.archived',
        payload: { projectId: 'p1', archivedAt: 123 },
      }).success,
    ).toBe(false);
    expect(
      ServerEventSchema.safeParse({
        ...base,
        type: 'project.deleted',
        payload: { projectId: 'p1', deletedRunIds: 'r1', deletedTaskIds: [] },
      }).success,
    ).toBe(false);
  });
});

describe('TASK-015 模型协作策略契约与 resolveEffectiveProject', () => {
  const ts = '2026-12-29T08:00:00.000Z';

  it('validates CollaborationStrategy entity and strategy.* / project.updateConfig commands & events', () => {
    const strategy = CollaborationStrategySchema.parse({
      id: 'strat-1',
      name: '  默认多引擎协作  ',
      coordinatorProvider: 'agy',
      coordinatorModel: 'gemini-4-neon',
      coordinatorEffort: 'high',
      availableProviders: ['agy', 'qoderclicn'],
      allowedModelsByProvider: {
        agy: ['gemini-4-neon'],
        qoderclicn: ['kmodel'],
      },
      createdAt: ts,
      updatedAt: ts,
    });
    expect(strategy.name).toBe('默认多引擎协作');
    expect(strategy.isDefault).toBe(false);
    expect(strategy.permissionMode).toBe('GRADED');
    expect(strategy.autoApprovePlan).toBe(false);

    expect(
      CollaborationStrategySchema.safeParse({
        id: 'strat-bad-empty',
        name: '空引擎池',
        coordinatorProvider: 'agy',
        availableProviders: [],
        createdAt: ts,
        updatedAt: ts,
      }).success,
    ).toBe(false);

    expect(
      CollaborationStrategySchema.safeParse({
        id: 'strat-bad-trae',
        name: '非法总控',
        coordinatorProvider: 'trae',
        availableProviders: ['trae'],
        createdAt: ts,
        updatedAt: ts,
      }).success,
    ).toBe(false);

    expect(isCoordinatorCapableProvider('agy')).toBe(true);
    expect(isCoordinatorCapableProvider('qoderclicn')).toBe(true);
    expect(isCoordinatorCapableProvider('trae')).toBe(false);

    const commands = [
      {
        type: 'project.create',
        payload: {
          name: '新项目',
          repoPath: 'E:/repo-new',
          strategyId: 'strat-1',
        },
      },
      {
        type: 'strategy.create',
        payload: {
          name: '高效方案',
          coordinatorProvider: 'agy',
          coordinatorModel: 'gemini-4-neon',
          coordinatorEffort: 'high',
          availableProviders: ['agy', 'qoderclicn'],
          allowedModelsByProvider: { agy: ['gemini-4-neon'] },
          permissionMode: 'SUPERVISED',
          autoApprovePlan: true,
          isDefault: true,
        },
      },
      {
        type: 'strategy.update',
        payload: {
          strategyId: 'strat-1',
          name: '改名策略',
          coordinatorModel: null,
          coordinatorEffort: null,
          availableProviders: ['agy', 'workbuddy'],
          autoApprovePlan: true,
        },
      },
      {
        type: 'strategy.delete',
        payload: { strategyId: 'strat-1' },
      },
      {
        type: 'strategy.setDefault',
        payload: { strategyId: 'strat-1' },
      },
      {
        type: 'project.updateConfig',
        payload: {
          projectId: 'p1',
          strategyId: 'strat-1',
          verifyCommands: ['pnpm test'],
        },
      },
      {
        type: 'project.updateConfig',
        payload: {
          projectId: 'p1',
          strategyId: null,
        },
      },
    ];
    for (const cmd of commands) {
      expect(ClientCommandSchema.safeParse(cmd).success).toBe(true);
    }

    expect(
      ClientCommandSchema.safeParse({
        type: 'strategy.create',
        payload: {
          name: '   ',
          coordinatorProvider: 'agy',
          availableProviders: ['agy'],
        },
      }).success,
    ).toBe(false);

    expect(
      ClientCommandSchema.safeParse({
        type: 'strategy.create',
        payload: {
          name: '空池',
          coordinatorProvider: 'agy',
          availableProviders: [],
        },
      }).success,
    ).toBe(false);

    const base = { seq: 100, id: 'ev-strat', timestamp: ts };
    const events = [
      {
        ...base,
        type: 'strategy.created',
        payload: { strategy, previousDefaultId: 'strat-0' },
      },
      {
        ...base,
        type: 'strategy.updated',
        payload: { strategy },
      },
      {
        ...base,
        type: 'strategy.deleted',
        payload: { strategyId: 'strat-1', promotedDefaultId: 'strat-2' },
      },
      {
        ...base,
        type: 'strategy.defaultChanged',
        payload: { strategyId: 'strat-2' },
      },
      {
        ...base,
        type: 'project.configUpdated',
        payload: { projectId: 'p1', strategyId: 'strat-2', verifyCommands: ['pnpm typecheck'] },
      },
      {
        ...base,
        type: 'project.configUpdated',
        payload: { projectId: 'p1', strategyId: null },
      },
    ];
    for (const evt of events) {
      expect(ServerEventSchema.safeParse(evt).success).toBe(true);
    }

    const snapWithoutStrategies = SnapshotResponseSchema.parse({
      latestSeq: 1,
      projects: {},
      runs: {},
      tasks: {},
      sessions: {},
      approvals: {},
      reviewCycles: {},
      checkpoints: {},
      diffComments: {},
      sharedMemories: {},
    });
    expect(snapWithoutStrategies.strategies).toBeUndefined();

    const snapWithStrategies = SnapshotResponseSchema.parse({
      latestSeq: 2,
      projects: {},
      strategies: { [strategy.id]: strategy },
      runs: {},
      tasks: {},
      sessions: {},
      approvals: {},
      reviewCycles: {},
      checkpoints: {},
      diffComments: {},
      sharedMemories: {},
    });
    expect(snapWithStrategies.strategies?.['strat-1']?.name).toBe('默认多引擎协作');
  });

  it('resolveEffectiveProject overlays bound strategy dynamically and falls back cleanly for legacy projects', () => {
    const legacyProject: Project = ProjectSchema.parse({
      id: 'proj-legacy',
      name: '老项目',
      repoPath: 'E:/legacy',
      defaultBaseBranch: 'main',
      verifyCommands: ['pnpm typecheck', 'pnpm test'],
      coordinatorProvider: 'agy',
      coordinatorModel: 'gemini-4-neon',
      coordinatorEffort: 'medium',
      availableProviders: ['agy'],
      allowedModelsByProvider: { agy: ['gemini-4-neon'] },
      autoApprovePlan: false,
      roleBindings: {
        COORDINATOR: { providerId: 'agy', model: 'gemini-4-neon', effort: 'medium' },
        WORKER: { providerId: 'agy' },
        REVIEWER: { providerId: 'agy' },
      },
      syncMemoryToRepo: true,
      permissionMode: 'GRADED',
      commandWhitelist: ['pnpm test'],
      githubRepo: 'Grey1ng/switchboard',
      linearTeamId: 'team-1',
      createdAt: ts,
      updatedAt: ts,
    });

    const boundProject: Project = {
      ...legacyProject,
      id: 'proj-bound',
      strategyId: 'strat-pro',
    };

    const strategy: CollaborationStrategy = CollaborationStrategySchema.parse({
      id: 'strat-pro',
      name: '主力多引擎策略',
      isDefault: true,
      coordinatorProvider: 'qoderclicn',
      coordinatorModel: 'kmodel',
      coordinatorEffort: 'high',
      availableProviders: ['qoderclicn', 'agy', 'workbuddy'],
      allowedModelsByProvider: {
        qoderclicn: ['kmodel'],
        agy: ['gemini-4-neon', 'gemini-helium'],
      },
      permissionMode: 'SUPERVISED',
      autoApprovePlan: true,
      createdAt: ts,
      updatedAt: ts,
    });

    const strategies = { [strategy.id]: strategy };

    // Legacy project without strategyId returns untouched
    expect(resolveEffectiveProject(legacyProject, strategies)).toBe(legacyProject);

    // Project with missing strategyId in map falls back untouched
    expect(resolveEffectiveProject(boundProject, {})).toBe(boundProject);

    // Bound project overlays strategy fields while preserving repo-scoped fields
    const effective = resolveEffectiveProject(boundProject, strategies);
    expect(effective.coordinatorProvider).toBe('qoderclicn');
    expect(effective.coordinatorModel).toBe('kmodel');
    expect(effective.coordinatorEffort).toBe('high');
    expect(effective.availableProviders).toEqual(['qoderclicn', 'agy', 'workbuddy']);
    expect(effective.allowedModelsByProvider).toEqual({
      qoderclicn: ['kmodel'],
      agy: ['gemini-4-neon', 'gemini-helium'],
    });
    expect(effective.permissionMode).toBe('SUPERVISED');
    expect(effective.autoApprovePlan).toBe(true);
    expect(effective.roleBindings).toEqual({
      COORDINATOR: { providerId: 'qoderclicn', model: 'kmodel', effort: 'high' },
      WORKER: { providerId: 'qoderclicn' },
      REVIEWER: { providerId: 'qoderclicn' },
    });
    // Repo-scoped fields preserved intact
    expect(effective.verifyCommands).toEqual(['pnpm typecheck', 'pnpm test']);
    expect(effective.syncMemoryToRepo).toBe(true);
    expect(effective.commandWhitelist).toEqual(['pnpm test']);
    expect(effective.githubRepo).toBe('Grey1ng/switchboard');
    expect(effective.linearTeamId).toBe('team-1');

    // When strategy omits optional model/effort/whitelist, old project fields must not leak
    const minimalStrategy: CollaborationStrategy = CollaborationStrategySchema.parse({
      id: 'strat-pro',
      name: '极简策略',
      isDefault: true,
      coordinatorProvider: 'agy',
      availableProviders: ['agy'],
      permissionMode: 'FULL_ACCESS',
      autoApprovePlan: false,
      createdAt: ts,
      updatedAt: ts,
    });
    const resolvedMinimal = resolveEffectiveProject(boundProject, {
      'strat-pro': minimalStrategy,
    });
    expect(resolvedMinimal.coordinatorModel).toBeUndefined();
    expect(resolvedMinimal.coordinatorEffort).toBeUndefined();
    expect(resolvedMinimal.allowedModelsByProvider).toBeUndefined();
    expect(resolvedMinimal.permissionMode).toBe('FULL_ACCESS');
  });
});

describe('TASK-017 extensible CliProviderId & CustomAcpProvider contracts', () => {
  const ts = '2026-12-29T12:00:00.000Z';

  it('accepts all 11 built-in IDs, valid custom-acp:<slug>, and valid api:<slug>, and rejects malformed IDs', () => {
    expect(BUILTIN_CLI_PROVIDER_IDS).toHaveLength(11);
    for (const id of BUILTIN_CLI_PROVIDER_IDS) {
      expect(CliProviderIdSchema.parse(id)).toBe(id);
      expect(isBuiltinCliProviderId(id)).toBe(true);
      expect(isValidCliProviderId(id)).toBe(true);
    }

    expect(CliProviderIdSchema.parse('custom-acp:my-agent')).toBe('custom-acp:my-agent');
    expect(CliProviderIdSchema.parse('custom-acp:a1-b2-c3')).toBe('custom-acp:a1-b2-c3');
    expect(isCustomAcpProviderId('custom-acp:my-agent')).toBe(true);
    expect(isValidCliProviderId('custom-acp:my-agent')).toBe(true);
    expect(CUSTOM_ACP_PROVIDER_ID_REGEX.test('custom-acp:my-agent')).toBe(true);

    expect(CliProviderIdSchema.parse('api:deepseek-main')).toBe('api:deepseek-main');
    expect(isApiProviderId('api:deepseek-main')).toBe(true);
    expect(isValidCliProviderId('api:deepseek-main')).toBe(true);
    expect(API_PROVIDER_ID_REGEX.test('api:deepseek-main')).toBe(true);

    const invalidIds = [
      '',
      'unknown-cli',
      'custom-acp:',
      'custom-acp:-leading-dash',
      'custom-acp:UpperCase',
      'custom-acp:has space',
      `custom-acp:${'a'.repeat(41)}`,
      'api:',
      'api:Bad_Slug',
      'api:with space',
      `api:${'x'.repeat(41)}`,
      'other:foo',
    ];
    for (const bad of invalidIds) {
      expect(CliProviderIdSchema.safeParse(bad).success).toBe(false);
      expect(isValidCliProviderId(bad)).toBe(false);
    }

    expect(AgentRuntimeKindSchema.parse('api-agent')).toBe('api-agent');
    expect(isCoordinatorCapableProvider('trae')).toBe(false);
    expect(isCoordinatorCapableProvider('opencode')).toBe(true);
    expect(isCoordinatorCapableProvider('custom-acp:my-agent')).toBe(true);
    expect(isCoordinatorCapableProvider('api:deepseek-main')).toBe(true);
  });

  it('validates CustomAcpProviderSchema, provider.customAcp.* commands/events, and optional snapshot customAcpProviders', () => {
    const provider = CustomAcpProviderSchema.parse({
      id: 'custom-acp:my-agent',
      name: '我的 ACP 代理',
      command: 'my-agent-cli',
      args: ['--acp'],
      envKeys: ['MY_AGENT_TOKEN'],
      createdAt: ts,
      updatedAt: ts,
    });
    expect(provider.enabled).toBe(true);

    expect(
      CustomAcpProviderSchema.safeParse({
        id: 'invalid-id',
        name: 'Bad',
        command: 'cmd',
        createdAt: ts,
        updatedAt: ts,
      }).success,
    ).toBe(false);

    const upsertCmd = ClientCommandSchema.parse({
      type: 'provider.customAcp.upsert',
      payload: {
        slug: 'my-agent',
        name: '我的 ACP 代理',
        command: 'my-agent-cli',
        args: ['--acp'],
        enabled: true,
      },
    });
    expect(upsertCmd.type).toBe('provider.customAcp.upsert');

    const deleteCmd = ClientCommandSchema.parse({
      type: 'provider.customAcp.delete',
      payload: { providerId: 'custom-acp:my-agent' },
    });
    expect(deleteCmd.type).toBe('provider.customAcp.delete');

    const upsertedEvt = ServerEventSchema.parse({
      seq: 1,
      id: 'evt-up',
      timestamp: ts,
      type: 'provider.customAcp.upserted',
      payload: { provider },
    });
    expect(upsertedEvt.type).toBe('provider.customAcp.upserted');

    const deletedEvt = ServerEventSchema.parse({
      seq: 2,
      id: 'evt-del',
      timestamp: ts,
      type: 'provider.customAcp.deleted',
      payload: { providerId: 'custom-acp:my-agent' },
    });
    expect(deletedEvt.type).toBe('provider.customAcp.deleted');

    const snapWithoutCustom = SnapshotResponseSchema.parse({
      latestSeq: 0,
      projects: {},
      runs: {},
      tasks: {},
      sessions: {},
      approvals: {},
      reviewCycles: {},
      checkpoints: {},
      diffComments: {},
      sharedMemories: {},
    });
    expect(snapWithoutCustom.customAcpProviders).toBeUndefined();

    const snapWithCustom = SnapshotResponseSchema.parse({
      ...snapWithoutCustom,
      customAcpProviders: { [provider.id]: provider },
    });
    expect(snapWithCustom.customAcpProviders?.[provider.id]?.name).toBe('我的 ACP 代理');

    const healthWithDisplay = ProviderHealthSchema.parse({
      providerId: 'custom-acp:my-agent',
      displayName: '我的 ACP 代理',
      available: true,
      acpSupported: true,
      runtimeKind: 'acp-cli',
      supportsCoordinator: true,
      checkedAt: ts,
    });
    expect(healthWithDisplay.displayName).toBe('我的 ACP 代理');
  });

  it('validates TASK-019 13 API provider vendors, zero-secret ApiProviderChannel, commands/events, and snapshot projection', () => {
    const ts = '2026-12-29T10:00:00.000Z';
    expect(API_PROVIDER_VENDORS).toHaveLength(13);
    for (const vendor of API_PROVIDER_VENDORS) {
      expect(ApiProviderVendorSchema.parse(vendor)).toBe(vendor);
    }
    expect(ApiProviderVendorSchema.safeParse('unknown-vendor').success).toBe(false);

    // Strips any accidental plaintext apiKey field and validates strict schema
    const channel = ApiProviderChannelSchema.parse({
      id: 'api:anthropic-main',
      name: 'Anthropic 官方',
      vendor: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      enabled: true,
      models: [
        ApiProviderModelSchema.parse({
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          contextWindow: 200_000,
          supportsReasoning: true,
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        }),
      ],
      defaultModel: 'claude-sonnet-4-6',
      defaultEffort: 'high',
      apiKey: 'sk-ant-MUST-BE-STRIPPED',
      createdAt: ts,
      updatedAt: ts,
    });
    expect(channel.id).toBe('api:anthropic-main');
    expect('apiKey' in channel).toBe(false);
    expect(JSON.stringify(channel)).not.toContain('sk-ant-MUST-BE-STRIPPED');

    const preset = ApiProviderVendorPresetSchema.parse({
      vendor: 'ollama',
      label: 'Ollama',
      sdkKind: 'openai-compatible',
      defaultBaseUrl: 'http://127.0.0.1:11434/v1',
      requiresApiKey: false,
      defaultEfforts: ['low', 'medium', 'high'],
      defaultModels: [],
      note: 'Local Ollama',
    });
    expect(preset.requiresApiKey).toBe(false);

    const summary = ApiProviderPublicSummarySchema.parse({
      ...channel,
      hasApiKey: true,
      apiKeyHint: 'sk-a...9999',
      storageKind: 'dpapi',
    });
    expect(summary.hasApiKey).toBe(true);

    const upsertCmd = ClientCommandSchema.parse({
      type: 'provider.api.upsert',
      payload: {
        slug: 'anthropic-main',
        name: 'Anthropic 官方',
        vendor: 'anthropic',
        models: channel.models,
      },
    });
    expect(upsertCmd.type).toBe('provider.api.upsert');

    const deleteCmd = ClientCommandSchema.parse({
      type: 'provider.api.delete',
      payload: { providerId: 'api:anthropic-main' },
    });
    expect(deleteCmd.type).toBe('provider.api.delete');

    const upsertedEvt = ServerEventSchema.parse({
      seq: 1,
      id: 'evt-api-1',
      timestamp: ts,
      type: 'provider.api.upserted',
      payload: { provider: channel },
    });
    const deletedEvt = ServerEventSchema.parse({
      seq: 2,
      id: 'evt-api-2',
      timestamp: ts,
      type: 'provider.api.deleted',
      payload: { providerId: 'api:anthropic-main' },
    });

    const empty = createEmptySnapshot();
    expect(empty.apiProviders).toEqual({});
    const afterUpsert = applySnapshotEvent(empty, upsertedEvt);
    expect(afterUpsert.apiProviders?.['api:anthropic-main']?.name).toBe('Anthropic 官方');
    const afterDelete = applySnapshotEvent(afterUpsert, deletedEvt);
    expect(afterDelete.apiProviders?.['api:anthropic-main']).toBeUndefined();
  });
});
