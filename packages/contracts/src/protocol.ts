import { z } from 'zod';
import {
  AcpSlashCommandSchema,
  AgentSessionSchema,
  ApiProviderChannelSchema,
  ApiProviderModelSchema,
  ApiProviderVendorSchema,
  ApprovalRequestSchema,
  CheckpointSchema,
  CollaborationStrategySchema,
  CoordinatorTraceItemSchema,
  CoordinatorTurnOriginSchema,
  CoordinatorTurnSchema,
  CustomAcpProviderSchema,
  DiffLineCommentSchema,
  IsoDateStringSchema,
  IssueRefSchema,
  ProjectSchema,
  ReviewCommentSchema,
  ReviewCycleSchema,
  RoleBindingsSchema,
  RunSchema,
  SharedMemoryMetaSchema,
  TaskCardSchema,
} from './entities.js';
import {
  AgentRoleSchema,
  ApiProviderIdSchema,
  ApprovalDecisionSchema,
  ApprovalKindSchema,
  CircuitBreakerReasonSchema,
  CliProviderIdSchema,
  CustomAcpProviderIdSchema,
  PermissionModeSchema,
  PrStatusSchema,
  ReasoningEffortSchema,
  ReviewVerdictSchema,
  RunModeSchema,
  RunStatusSchema,
  TaskStatusSchema,
} from './enums.js';

export const AcpNormalizedUpdateSchema = z.discriminatedUnion('kind', [
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('thinking'),
    text: z.string(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('assistant_delta'),
    text: z.string(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('tool_started'),
    toolCallId: z.string().min(1),
    title: z.string(),
    toolKind: z.string().optional(),
    input: z.unknown().optional(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('tool_completed'),
    toolCallId: z.string().min(1),
    status: z.enum(['completed', 'failed', 'cancelled']),
    output: z.unknown().optional(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('file_diff'),
    filePath: z.string().min(1),
    oldText: z.string().optional(),
    newText: z.string().optional(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('permission_requested'),
    requestId: z.union([z.string(), z.number()]),
    title: z.string(),
    toolKind: z.string().optional(),
    options: z.array(
      z.object({
        optionId: z.string().min(1),
        name: z.string(),
        kind: z.string().optional(),
      }),
    ),
    rawInput: z.unknown().optional(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('turn_completed'),
    stopReason: z.string().optional(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('error'),
    message: z.string(),
    code: z.number().optional(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('commands_updated'),
    commands: z.array(AcpSlashCommandSchema),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('usage_updated'),
    used: z.number().int().nonnegative(),
    size: z.number().int().positive(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('config_updated'),
    configOptions: z.array(z.unknown()),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    sessionId: z.string().min(1),
    kind: z.literal('raw'),
    updateType: z.string(),
    data: z.unknown(),
    timestamp: IsoDateStringSchema,
  }),
]);
export type AcpNormalizedUpdate = z.infer<typeof AcpNormalizedUpdateSchema>;

export const TaskDraftInputSchema = z.object({
  id: z.string().min(1).optional(),
  title: z.string().min(1),
  spec: z.string().default(''),
  role: z.enum(['WORKER', 'CONFLICT_RESOLVER']).default('WORKER'),
  dependsOn: z.array(z.string().min(1)).default([]),
  providerId: CliProviderIdSchema.default('agy'),
  routingReason: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: ReasoningEffortSchema.optional(),
  permissionModeOverride: PermissionModeSchema.optional(),
  sourceIssueRef: IssueRefSchema.optional(),
});
export type TaskDraftInput = z.infer<typeof TaskDraftInputSchema>;

export const ClientCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('project.create'),
    payload: z.object({
      id: z.string().min(1).optional(),
      name: z.string().min(1),
      repoPath: z.string().min(1),
      defaultBaseBranch: z.string().min(1).default('main'),
      verifyCommands: z.array(z.string()).default([]),
      strategyId: z.string().min(1).optional(),
      coordinatorProvider: CliProviderIdSchema.optional(),
      coordinatorModel: z.string().min(1).optional(),
      coordinatorEffort: ReasoningEffortSchema.optional(),
      availableProviders: z.array(CliProviderIdSchema).min(1).optional(),
      allowedModelsByProvider: z.record(z.string(), z.array(z.string().min(1))).optional(),
      autoApprovePlan: z.boolean().optional(),
      roleBindings: RoleBindingsSchema.optional(),
      syncMemoryToRepo: z.boolean().default(false),
      permissionMode: PermissionModeSchema.default('GRADED'),
      commandWhitelist: z.array(z.string()).default([]),
      maxReviewRejects: z.number().int().positive().default(2),
      maxConsecutiveErrors: z.number().int().positive().default(3),
      maxProcessCrashes: z.number().int().positive().default(2),
      silentTimeoutMinutes: z.number().int().positive().default(10),
      maxClarificationRounds: z.number().int().positive().default(3),
      githubRepo: z.string().min(1).optional(),
      linearTeamId: z.string().min(1).optional(),
    }),
  }),
  z.object({
    type: z.literal('run.create'),
    payload: z.object({
      id: z.string().min(1).optional(),
      projectId: z.string().min(1),
      title: z.string().min(1),
      goal: z.string().default(''),
      mode: RunModeSchema.default('multi'),
      baseBranch: z.string().min(1).optional(),
      integrationBranch: z.string().min(1).optional(),
      coordinatorModel: z.string().min(1).optional(),
      coordinatorEffort: ReasoningEffortSchema.optional(),
      sourceIssueRef: IssueRefSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('run.updateCoordinatorConfig'),
    payload: z.object({
      runId: z.string().min(1),
      coordinatorModel: z.string().min(1).optional(),
      coordinatorEffort: ReasoningEffortSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('task.createDraft'),
    payload: z.object({
      runId: z.string().min(1),
      tasks: z.array(TaskDraftInputSchema).min(1),
    }),
  }),
  z.object({
    type: z.literal('plan.approve'),
    payload: z.object({
      runId: z.string().min(1),
      taskIds: z.array(z.string().min(1)).optional(),
    }),
  }),
  z.object({
    type: z.literal('task.dispatch'),
    payload: z.object({
      taskId: z.string().min(1),
      sessionId: z.string().min(1),
      worktreePath: z.string().min(1).optional(),
      branchName: z.string().min(1).optional(),
    }),
  }),
  z.object({
    type: z.literal('task.markRunning'),
    payload: z.object({
      taskId: z.string().min(1),
      sessionId: z.string().min(1).optional(),
    }),
  }),
  z.object({
    type: z.literal('task.submitHandoff'),
    payload: z.object({
      taskId: z.string().min(1),
      handoffPath: z.string().min(1),
      summary: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('task.verificationCompleted'),
    payload: z.object({
      taskId: z.string().min(1),
      passed: z.boolean(),
      exitCode: z.number().int(),
      command: z.string().optional(),
      summary: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('task.reviewVerdict'),
    payload: z.object({
      taskId: z.string().min(1),
      verdict: ReviewVerdictSchema,
      summary: z.string().min(1),
      comments: z.array(ReviewCommentSchema).default([]),
      reviewerSessionId: z.string().min(1).optional(),
      reassignProviderId: CliProviderIdSchema.optional(),
      reassignModel: z.string().min(1).optional(),
      reassignEffort: ReasoningEffortSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('task.mergeCompleted'),
    payload: z.object({
      taskId: z.string().min(1),
      outcome: z.enum(['INTEGRATED', 'CONFLICT']),
      conflictFiles: z.array(z.string()).default([]),
      commitSha: z.string().min(1).optional(),
      checkpointRef: z.string().min(1).optional(),
    }),
  }),
  z.object({
    type: z.literal('task.conflictResolved'),
    payload: z.object({
      taskId: z.string().min(1),
      handoffPath: z.string().min(1).optional(),
    }),
  }),
  z.object({
    type: z.literal('task.requestApproval'),
    payload: z.object({
      taskId: z.string().min(1),
      approvalId: z.string().min(1).optional(),
      sessionId: z.string().min(1).optional(),
      acpRequestId: z.union([z.string(), z.number()]).optional(),
      kind: ApprovalKindSchema.default('TOOL_PERMISSION'),
      action: z.string().min(1),
      targetPath: z.string().optional(),
      command: z.string().optional(),
      riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']).default('MEDIUM'),
      riskTags: z.array(z.string()).default([]),
      description: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('approval.resolve'),
    payload: z.object({
      approvalId: z.string().min(1),
      decision: ApprovalDecisionSchema,
      note: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('task.requestClarification'),
    payload: z.object({
      taskId: z.string().min(1),
      clarificationId: z.string().min(1).optional(),
      question: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('task.answerClarification'),
    payload: z.object({
      taskId: z.string().min(1),
      answer: z.string().optional(),
      answeredBy: z.enum(['COORDINATOR', 'HUMAN']),
      escalateToHuman: z.boolean().default(false),
    }),
  }),
  z.object({
    type: z.literal('task.reportError'),
    payload: z.object({
      taskId: z.string().min(1),
      kind: z.enum(['ERROR', 'CRASH', 'SILENT_TIMEOUT']),
      message: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('task.resumeEscalated'),
    payload: z.object({
      taskId: z.string().min(1),
      resetCounters: z.boolean().default(true),
      note: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('task.pause'),
    payload: z.object({
      taskId: z.string().min(1),
      reason: z.string().optional(),
      pausedBy: z.enum(['COORDINATOR', 'HUMAN']).optional(),
    }),
  }),
  z.object({
    type: z.literal('task.updateDependencies'),
    payload: z.object({
      taskId: z.string().min(1),
      dependsOn: z.array(z.string().min(1)),
    }),
  }),
  z.object({
    type: z.literal('checkpoint.rollback'),
    payload: z.object({
      runId: z.string().min(1),
      targetCheckpointId: z.string().min(1),
      backupCheckpoint: CheckpointSchema,
      reason: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('task.cancel'),
    payload: z.object({
      taskId: z.string().min(1),
      reason: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('run.openPr'),
    payload: z.object({
      runId: z.string().min(1),
      prNumber: z.number().int().positive(),
      prUrl: z.string().url(),
    }),
  }),
  z.object({
    type: z.literal('run.updatePrStatus'),
    payload: z.object({
      runId: z.string().min(1),
      prStatus: PrStatusSchema,
    }),
  }),
  z.object({
    type: z.literal('run.mergeLocal'),
    payload: z.object({
      runId: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('run.complete'),
    payload: z.object({
      runId: z.string().min(1),
      reason: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('diffComment.add'),
    payload: z.object({
      id: z.string().min(1).optional(),
      runId: z.string().min(1),
      taskId: z.string().min(1),
      filePath: z.string().min(1),
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive(),
      side: z.enum(['OLD', 'NEW']),
      codeSnippet: z.string().optional(),
      body: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('diffComment.dispatch'),
    payload: z.object({
      runId: z.string().min(1),
      taskId: z.string().min(1),
      commentIds: z.array(z.string().min(1)).min(1),
    }),
  }),
  z.object({
    type: z.literal('diffComment.remove'),
    payload: z.object({
      runId: z.string().min(1),
      taskId: z.string().min(1),
      commentId: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('project.updateMemorySync'),
    payload: z.object({
      projectId: z.string().min(1),
      syncMemoryToRepo: z.boolean(),
    }),
  }),
  z.object({
    type: z.literal('project.updateIntegrations'),
    payload: z.object({
      projectId: z.string().min(1),
      githubRepo: z.string().nullable().optional(),
      linearTeamId: z.string().nullable().optional(),
      autoWritebackLinear: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('coordinator.startTurn'),
    payload: z.object({
      turnId: z.string().min(1).optional(),
      runId: z.string().min(1),
      origin: CoordinatorTurnOriginSchema.optional(),
      userPrompt: z.string(),
      providerId: CliProviderIdSchema,
      model: z.string().min(1).optional(),
      effort: ReasoningEffortSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('coordinator.finishTurn'),
    payload: z.object({
      turnId: z.string().min(1),
      runId: z.string().min(1),
      status: z.enum(['COMPLETED', 'CANCELLED', 'ERROR']),
      assistantText: z.string(),
      traceItems: z.array(CoordinatorTraceItemSchema),
      stopReason: z.string().optional(),
      errorMessage: z.string().optional(),
      usageUsed: z.number().int().nonnegative().optional(),
      usageSize: z.number().int().positive().optional(),
    }),
  }),
  z.object({
    type: z.literal('coordinator.resetSession'),
    payload: z.object({
      runId: z.string().min(1),
      reason: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('project.archive'),
    payload: z.object({
      projectId: z.string().min(1),
      archived: z.boolean(),
    }),
  }),
  z.object({
    type: z.literal('project.delete'),
    payload: z.object({
      projectId: z.string().min(1),
      deleteSharedMemory: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('run.archive'),
    payload: z.object({
      runId: z.string().min(1),
      archived: z.boolean(),
    }),
  }),
  z.object({
    type: z.literal('run.delete'),
    payload: z.object({
      runId: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('strategy.create'),
    payload: z.object({
      id: z.string().min(1).optional(),
      name: z.string().trim().min(1).max(60),
      coordinatorProvider: CliProviderIdSchema,
      coordinatorModel: z.string().min(1).optional(),
      coordinatorEffort: ReasoningEffortSchema.optional(),
      availableProviders: z.array(CliProviderIdSchema).min(1),
      allowedModelsByProvider: z.record(z.string(), z.array(z.string())).optional(),
      permissionMode: PermissionModeSchema.optional(),
      autoApprovePlan: z.boolean().optional(),
      isDefault: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('strategy.update'),
    payload: z.object({
      strategyId: z.string().min(1),
      name: z.string().trim().min(1).max(60).optional(),
      coordinatorProvider: CliProviderIdSchema.optional(),
      coordinatorModel: z.string().min(1).nullable().optional(),
      coordinatorEffort: ReasoningEffortSchema.nullable().optional(),
      availableProviders: z.array(CliProviderIdSchema).min(1).optional(),
      allowedModelsByProvider: z.record(z.string(), z.array(z.string())).nullable().optional(),
      permissionMode: PermissionModeSchema.optional(),
      autoApprovePlan: z.boolean().optional(),
      isDefault: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('strategy.delete'),
    payload: z.object({
      strategyId: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('strategy.setDefault'),
    payload: z.object({
      strategyId: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('project.updateConfig'),
    payload: z.object({
      projectId: z.string().min(1),
      strategyId: z.string().min(1).nullable().optional(),
      verifyCommands: z.array(z.string()).optional(),
    }),
  }),
  z.object({
    type: z.literal('provider.customAcp.upsert'),
    payload: z.object({
      id: z.string().min(1).optional(),
      slug: z.string().min(1).optional(),
      name: z.string().trim().min(1).max(60),
      command: z.string().trim().min(1),
      args: z.array(z.string()).optional(),
      envKeys: z.array(z.string().trim().min(1)).optional(),
      enabled: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('provider.customAcp.delete'),
    payload: z.object({
      providerId: z.string().min(1),
    }),
  }),
  z.object({
    type: z.literal('provider.api.upsert'),
    payload: z.object({
      id: z.string().min(1).optional(),
      slug: z.string().min(1).optional(),
      name: z.string().trim().min(1).max(60),
      vendor: ApiProviderVendorSchema,
      baseUrl: z.string().trim().min(1).nullable().optional(),
      enabled: z.boolean().optional(),
      models: z.array(ApiProviderModelSchema).optional(),
      defaultModel: z.string().trim().min(1).nullable().optional(),
      defaultEffort: ReasoningEffortSchema.nullable().optional(),
    }),
  }),
  z.object({
    type: z.literal('provider.api.delete'),
    payload: z.object({
      providerId: z.string().min(1),
    }),
  }),
]);
export type ClientCommand = z.infer<typeof ClientCommandSchema>;

const EventEnvelopeBase = {
  seq: z.number().int().positive(),
  id: z.string().min(1),
  timestamp: IsoDateStringSchema,
  projectId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
};

export const ServerEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('project.created'),
    payload: z.object({ project: ProjectSchema }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('project.whitelistUpdated'),
    payload: z.object({ projectId: z.string().min(1), command: z.string().min(1) }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('run.created'),
    payload: z.object({ run: RunSchema }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('run.coordinatorConfigUpdated'),
    payload: z.object({
      runId: z.string().min(1),
      coordinatorModel: z.string().min(1).optional(),
      coordinatorEffort: ReasoningEffortSchema.optional(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('run.statusChanged'),
    payload: z.object({
      runId: z.string().min(1),
      fromStatus: RunStatusSchema,
      toStatus: RunStatusSchema,
      reason: z.string().optional(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('run.prUpdated'),
    payload: z.object({
      runId: z.string().min(1),
      prNumber: z.number().int().positive().optional(),
      prUrl: z.string().url().optional(),
      prStatus: PrStatusSchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('task.created'),
    payload: z.object({ task: TaskCardSchema }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('task.statusChanged'),
    payload: z.object({
      taskId: z.string().min(1),
      fromStatus: TaskStatusSchema,
      toStatus: TaskStatusSchema,
      reason: z.string().optional(),
      sessionId: z.string().min(1).optional(),
      providerId: CliProviderIdSchema.optional(),
      model: z.string().min(1).optional(),
      effort: ReasoningEffortSchema.optional(),
      worktreePath: z.string().min(1).optional(),
      branchName: z.string().min(1).optional(),
      handoffPath: z.string().min(1).optional(),
      reviewRejectCount: z.number().int().nonnegative().optional(),
      consecutiveErrorCount: z.number().int().nonnegative().optional(),
      crashCount: z.number().int().nonnegative().optional(),
      resetCounters: z.boolean().optional(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('task.dependenciesUpdated'),
    payload: z.object({
      taskId: z.string().min(1),
      dependsOn: z.array(z.string().min(1)),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('task.clarificationRequested'),
    payload: z.object({
      taskId: z.string().min(1),
      clarificationId: z.string().min(1),
      question: z.string().min(1),
      round: z.number().int().positive(),
      escalatedToHuman: z.boolean(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('task.clarificationEscalated'),
    payload: z.object({
      taskId: z.string().min(1),
      clarificationId: z.string().min(1),
      reason: z.string().min(1),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('task.clarificationAnswered'),
    payload: z.object({
      taskId: z.string().min(1),
      clarificationId: z.string().min(1),
      answer: z.string().min(1),
      answeredBy: z.enum(['COORDINATOR', 'HUMAN']),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('task.escalated'),
    payload: z.object({
      taskId: z.string().min(1),
      fromStatus: TaskStatusSchema,
      reason: CircuitBreakerReasonSchema,
      detail: z.string().min(1),
      reviewRejectCount: z.number().int().nonnegative(),
      consecutiveErrorCount: z.number().int().nonnegative(),
      crashCount: z.number().int().nonnegative(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('approval.created'),
    payload: z.object({ approval: ApprovalRequestSchema }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('approval.resolved'),
    payload: z.object({
      approvalId: z.string().min(1),
      decision: ApprovalDecisionSchema,
      note: z.string().optional(),
      decidedAt: IsoDateStringSchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('reviewCycle.recorded'),
    payload: z.object({ reviewCycle: ReviewCycleSchema }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('checkpoint.created'),
    payload: z.object({ checkpoint: CheckpointSchema }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('checkpoint.rolledBack'),
    payload: z.object({
      runId: z.string().min(1),
      targetCheckpointId: z.string().min(1),
      backupCheckpoint: CheckpointSchema,
      revertedTaskIds: z.array(z.string().min(1)),
      restoredStatuses: z.record(z.string(), TaskStatusSchema),
      reason: z.string().optional(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('diffComment.added'),
    payload: z.object({ comment: DiffLineCommentSchema }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('diffComment.dispatched'),
    payload: z.object({
      runId: z.string().min(1),
      taskId: z.string().min(1),
      commentIds: z.array(z.string().min(1)),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('diffComment.removed'),
    payload: z.object({
      runId: z.string().min(1),
      taskId: z.string().min(1),
      commentId: z.string().min(1),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('project.memorySyncUpdated'),
    payload: z.object({
      projectId: z.string().min(1),
      syncMemoryToRepo: z.boolean(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('project.integrationsUpdated'),
    payload: z.object({
      projectId: z.string().min(1),
      githubRepo: z.string().nullable().optional(),
      linearTeamId: z.string().nullable().optional(),
      autoWritebackLinear: z.boolean().optional(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('project.archived'),
    payload: z.object({
      projectId: z.string().min(1),
      archivedAt: z.string().nullable(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('project.deleted'),
    payload: z.object({
      projectId: z.string().min(1),
      deletedRunIds: z.array(z.string().min(1)),
      deletedTaskIds: z.array(z.string().min(1)),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('run.archived'),
    payload: z.object({
      projectId: z.string().min(1),
      runId: z.string().min(1),
      archivedAt: z.string().nullable(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('run.deleted'),
    payload: z.object({
      projectId: z.string().min(1),
      runId: z.string().min(1),
      deletedTaskIds: z.array(z.string().min(1)),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('coordinator.turnStarted'),
    payload: z.object({
      turn: CoordinatorTurnSchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('coordinator.turnFinished'),
    payload: z.object({
      turn: CoordinatorTurnSchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('strategy.created'),
    payload: z.object({
      strategy: CollaborationStrategySchema,
      previousDefaultId: z.string().min(1).optional(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('strategy.updated'),
    payload: z.object({
      strategy: CollaborationStrategySchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('strategy.deleted'),
    payload: z.object({
      strategyId: z.string().min(1),
      promotedDefaultId: z.string().min(1).optional(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('strategy.defaultChanged'),
    payload: z.object({
      strategyId: z.string().min(1),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('project.configUpdated'),
    payload: z.object({
      projectId: z.string().min(1),
      strategyId: z.string().min(1).nullable().optional(),
      verifyCommands: z.array(z.string()).optional(),
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('provider.customAcp.upserted'),
    payload: z.object({
      provider: CustomAcpProviderSchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('provider.customAcp.deleted'),
    payload: z.object({
      providerId: CustomAcpProviderIdSchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('provider.api.upserted'),
    payload: z.object({
      provider: ApiProviderChannelSchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('provider.api.deleted'),
    payload: z.object({
      providerId: ApiProviderIdSchema,
    }),
  }),
  z.object({
    ...EventEnvelopeBase,
    type: z.literal('agent.streamUpdate'),
    payload: z.object({
      update: AcpNormalizedUpdateSchema,
      turnId: z.string().min(1).optional(),
    }),
  }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;

export const SnapshotResponseSchema = z.object({
  latestSeq: z.number().int().nonnegative(),
  projects: z.record(z.string(), ProjectSchema),
  strategies: z.record(z.string(), CollaborationStrategySchema).optional(),
  customAcpProviders: z.record(z.string(), CustomAcpProviderSchema).optional(),
  apiProviders: z.record(z.string(), ApiProviderChannelSchema).optional(),
  runs: z.record(z.string(), RunSchema),
  tasks: z.record(z.string(), TaskCardSchema),
  sessions: z.record(z.string(), AgentSessionSchema),
  approvals: z.record(z.string(), ApprovalRequestSchema),
  reviewCycles: z.record(z.string(), ReviewCycleSchema),
  checkpoints: z.record(z.string(), CheckpointSchema),
  diffComments: z.record(z.string(), DiffLineCommentSchema),
  sharedMemories: z.record(z.string(), SharedMemoryMetaSchema),
  coordinatorTurns: z.record(z.string(), CoordinatorTurnSchema).optional(),
});
export type SnapshotResponse = z.infer<typeof SnapshotResponseSchema>;

export const WsEnvelopeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('hello'),
    serverVersion: z.string(),
    latestSeq: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('snapshot'),
    snapshot: SnapshotResponseSchema,
  }),
  z.object({
    kind: z.literal('event'),
    event: ServerEventSchema,
  }),
  z.object({
    kind: z.literal('subscribe'),
    lastSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal('command'),
    requestId: z.string().min(1),
    command: ClientCommandSchema,
  }),
  z.object({
    kind: z.literal('command_ack'),
    requestId: z.string().min(1),
    ok: z.boolean(),
    events: z.array(ServerEventSchema).optional(),
    error: z.string().optional(),
  }),
  z.object({
    kind: z.literal('ping'),
    ts: z.number(),
  }),
  z.object({
    kind: z.literal('pong'),
    ts: z.number(),
  }),
  z.object({
    kind: z.literal('error'),
    code: z.string(),
    message: z.string(),
  }),
]);
export type WsEnvelope = z.infer<typeof WsEnvelopeSchema>;
