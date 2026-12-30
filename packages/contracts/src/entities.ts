import { z } from 'zod';
import {
  AgentRoleSchema,
  AgentRuntimeKindSchema,
  AgentSessionStatusSchema,
  ApiProviderIdSchema,
  ApprovalDecisionSchema,
  ApprovalKindSchema,
  ApprovalStatusSchema,
  CircuitBreakerReasonSchema,
  CliProviderIdSchema,
  CustomAcpProviderIdSchema,
  ExternalBridgeTaskStatusSchema,
  PermissionModeSchema,
  PrStatusSchema,
  ReasoningEffortSchema,
  ReviewVerdictSchema,
  RunModeSchema,
  RunStatusSchema,
  TaskStatusSchema,
} from './enums.js';

export const IsoDateStringSchema = z.string().min(1);

export const IssueRefSchema = z.object({
  source: z.enum(['github', 'linear']),
  externalId: z.string().min(1),
  identifier: z.string().min(1),
  url: z.string().url().optional(),
  title: z.string().min(1).optional(),
});
export type IssueRef = z.infer<typeof IssueRefSchema>;

export const RoleProviderBindingSchema = z.object({
  providerId: CliProviderIdSchema,
  model: z.string().min(1).optional(),
  effort: ReasoningEffortSchema.optional(),
});
export type RoleProviderBinding = z.infer<typeof RoleProviderBindingSchema>;

export const RoleBindingsSchema = z
  .object({
    COORDINATOR: RoleProviderBindingSchema.optional(),
    WORKER: RoleProviderBindingSchema.optional(),
    REVIEWER: RoleProviderBindingSchema.optional(),
    CONFLICT_RESOLVER: RoleProviderBindingSchema.optional(),
  })
  .default({});
export type RoleBindings = z.infer<typeof RoleBindingsSchema>;

export const CollaborationStrategySchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(60),
  isDefault: z.boolean().default(false),
  coordinatorProvider: CliProviderIdSchema.refine((providerId) => providerId !== 'trae', {
    message: '客户端桥接引擎（trae）不支持作为总控 CLI',
  }),
  coordinatorModel: z.string().min(1).optional(),
  coordinatorEffort: ReasoningEffortSchema.optional(),
  availableProviders: z.array(CliProviderIdSchema).min(1),
  allowedModelsByProvider: z.record(z.string(), z.array(z.string().min(1))).optional(),
  permissionMode: PermissionModeSchema.default('GRADED'),
  autoApprovePlan: z.boolean().default(false),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type CollaborationStrategy = z.infer<typeof CollaborationStrategySchema>;

export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  repoPath: z.string().min(1),
  defaultBaseBranch: z.string().min(1).default('main'),
  verifyCommands: z.array(z.string()).default([]),
  strategyId: z.string().min(1).optional(),
  coordinatorProvider: CliProviderIdSchema.optional(),
  coordinatorModel: z.string().min(1).optional(),
  coordinatorEffort: ReasoningEffortSchema.optional(),
  availableProviders: z.array(CliProviderIdSchema).optional(),
  allowedModelsByProvider: z.record(z.string(), z.array(z.string().min(1))).optional(),
  autoApprovePlan: z.boolean().optional(),
  roleBindings: RoleBindingsSchema,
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
  autoWritebackLinear: z.boolean().optional(),
  archivedAt: IsoDateStringSchema.optional(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type Project = z.infer<typeof ProjectSchema>;

export const RunSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().default(''),
  mode: RunModeSchema.default('multi'),
  status: RunStatusSchema.default('ACTIVE'),
  baseBranch: z.string().min(1),
  integrationBranch: z.string().min(1).optional(),
  baseCommitSha: z.string().min(1).optional(),
  coordinatorSessionId: z.string().min(1).optional(),
  coordinatorModel: z.string().min(1).optional(),
  coordinatorEffort: ReasoningEffortSchema.optional(),
  prNumber: z.number().int().positive().optional(),
  prUrl: z.string().url().optional(),
  prStatus: PrStatusSchema.optional(),
  sourceIssueRef: IssueRefSchema.optional(),
  archivedAt: IsoDateStringSchema.optional(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type Run = z.infer<typeof RunSchema>;

export const PendingClarificationSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  requestedAt: IsoDateStringSchema,
  escalatedToHuman: z.boolean().default(false),
  round: z.number().int().positive(),
});
export type PendingClarification = z.infer<typeof PendingClarificationSchema>;

export const TaskCardSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  title: z.string().min(1),
  spec: z.string().default(''),
  role: z.enum(['WORKER', 'CONFLICT_RESOLVER']).default('WORKER'),
  status: TaskStatusSchema.default('DRAFT'),
  dependsOn: z.array(z.string().min(1)).default([]),
  providerId: CliProviderIdSchema.default('agy'),
  routingReason: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: ReasoningEffortSchema.optional(),
  permissionModeOverride: PermissionModeSchema.optional(),
  worktreePath: z.string().min(1).optional(),
  branchName: z.string().min(1).optional(),
  activeSessionId: z.string().min(1).optional(),
  handoffPath: z.string().min(1).optional(),
  reviewRejectCount: z.number().int().nonnegative().default(0),
  consecutiveErrorCount: z.number().int().nonnegative().default(0),
  crashCount: z.number().int().nonnegative().default(0),
  clarificationCount: z.number().int().nonnegative().default(0),
  pendingClarification: PendingClarificationSchema.optional(),
  escalationReason: CircuitBreakerReasonSchema.optional(),
  escalationDetail: z.string().optional(),
  sourceIssueRef: IssueRefSchema.optional(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type TaskCard = z.infer<typeof TaskCardSchema>;

export const AgentSessionSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  role: AgentRoleSchema,
  providerId: CliProviderIdSchema,
  model: z.string().min(1).optional(),
  effort: ReasoningEffortSchema.optional(),
  acpSessionId: z.string().min(1).optional(),
  cwd: z.string().min(1),
  status: AgentSessionStatusSchema,
  lastActivityAt: IsoDateStringSchema,
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type AgentSession = z.infer<typeof AgentSessionSchema>;

export const ApprovalRequestSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  acpRequestId: z.union([z.string(), z.number()]).optional(),
  kind: ApprovalKindSchema,
  action: z.string().min(1),
  targetPath: z.string().optional(),
  command: z.string().optional(),
  riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']).default('MEDIUM'),
  riskTags: z.array(z.string()).default([]),
  description: z.string().min(1),
  status: ApprovalStatusSchema.default('PENDING'),
  decision: ApprovalDecisionSchema.optional(),
  decisionNote: z.string().optional(),
  decidedAt: IsoDateStringSchema.optional(),
  createdAt: IsoDateStringSchema,
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ReviewCommentSchema = z.object({
  filePath: z.string().min(1),
  line: z.number().int().positive().optional(),
  severity: z.enum(['INFO', 'MINOR', 'MAJOR', 'CRITICAL']).default('MAJOR'),
  body: z.string().min(1),
});
export type ReviewComment = z.infer<typeof ReviewCommentSchema>;

export const ReviewCycleSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  cycleNumber: z.number().int().positive(),
  verifyCommand: z.string().optional(),
  verifyExitCode: z.number().int().optional(),
  verifySummary: z.string().optional(),
  reviewerSessionId: z.string().optional(),
  verdict: ReviewVerdictSchema.optional(),
  reassignProviderId: CliProviderIdSchema.optional(),
  reassignModel: z.string().min(1).optional(),
  reassignEffort: ReasoningEffortSchema.optional(),
  summary: z.string().optional(),
  comments: z.array(ReviewCommentSchema).default([]),
  createdAt: IsoDateStringSchema,
  completedAt: IsoDateStringSchema.optional(),
});
export type ReviewCycle = z.infer<typeof ReviewCycleSchema>;

export const CheckpointSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  seq: z.number().int().positive(),
  gitRef: z.string().min(1),
  commitSha: z.string().min(1),
  eventSeq: z.number().int().nonnegative(),
  label: z.string().min(1),
  kind: z.enum(['PRE_MERGE', 'POST_MERGE', 'PRE_ROLLBACK_BACKUP', 'MANUAL']),
  taskStatuses: z.record(z.string(), TaskStatusSchema),
  createdAt: IsoDateStringSchema,
});
export type Checkpoint = z.infer<typeof CheckpointSchema>;

export const DiffLineCommentSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  filePath: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  side: z.enum(['OLD', 'NEW']),
  codeSnippet: z.string().optional(),
  body: z.string().min(1),
  status: z.enum(['DRAFT', 'DISPATCHED', 'RESOLVED']).default('DRAFT'),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type DiffLineComment = z.infer<typeof DiffLineCommentSchema>;

export const MergeLocalStrategySchema = z.enum(['merge', 'squash', 'rebase']);
export type MergeLocalStrategy = z.infer<typeof MergeLocalStrategySchema>;

export const PrCheckItemSchema = z.object({
  name: z.string().min(1),
  status: z.enum(['PENDING', 'PASSING', 'FAILING', 'NEUTRAL']),
  conclusion: z.string().optional(),
  detailsUrl: z.string().optional(),
});
export type PrCheckItem = z.infer<typeof PrCheckItemSchema>;

export const RunPrSnapshotSchema = z.object({
  runId: z.string().min(1),
  prNumber: z.number().int().positive(),
  prUrl: z.string().min(1),
  prStatus: PrStatusSchema,
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  title: z.string().optional(),
  headBranch: z.string().optional(),
  baseBranch: z.string().optional(),
  mergeable: z.string().optional(),
  checks: z.array(PrCheckItemSchema),
  checkedAt: IsoDateStringSchema,
});
export type RunPrSnapshot = z.infer<typeof RunPrSnapshotSchema>;

export const ExternalIssueCommentSchema = z.object({
  author: z.string().min(1),
  body: z.string(),
  createdAt: z.string(),
});
export type ExternalIssueComment = z.infer<typeof ExternalIssueCommentSchema>;

export const ExternalSubIssueSchema = z.object({
  identifier: z.string().min(1),
  title: z.string(),
  state: z.string(),
});
export type ExternalSubIssue = z.infer<typeof ExternalSubIssueSchema>;

export const ExternalIssueSchema = z.object({
  source: z.enum(['github', 'linear']),
  externalId: z.string().min(1),
  identifier: z.string().min(1),
  title: z.string(),
  body: z.string(),
  state: z.string(),
  url: z.string().optional(),
  labels: z.array(z.string()),
  assignee: z.string().optional(),
  teamKey: z.string().optional(),
  subIssues: z.array(ExternalSubIssueSchema).optional(),
  comments: z.array(ExternalIssueCommentSchema).optional(),
  updatedAt: z.string().optional(),
});
export type ExternalIssue = z.infer<typeof ExternalIssueSchema>;

export const LinearTeamInfoSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  name: z.string(),
});
export type LinearTeamInfo = z.infer<typeof LinearTeamInfoSchema>;

export const IntegrationStatusSchema = z.object({
  github: z.object({
    available: z.boolean(),
    executablePath: z.string().optional(),
    authenticated: z.boolean(),
    account: z.string().optional(),
    version: z.string().optional(),
    error: z.string().optional(),
    checkedAt: IsoDateStringSchema,
  }),
  linear: z.object({
    configured: z.boolean(),
    storageKind: z.enum(['dpapi', 'custom', 'unavailable']),
    maskedKeyHint: z.string().optional(),
    viewerName: z.string().optional(),
    viewerEmail: z.string().optional(),
    teams: z.array(LinearTeamInfoSchema).optional(),
    error: z.string().optional(),
    updatedAt: z.string().optional(),
  }),
});
export type IntegrationStatus = z.infer<typeof IntegrationStatusSchema>;

export const RunBranchDriftSchema = z.object({
  runId: z.string().min(1),
  baseBranch: z.string().min(1),
  integrationBranch: z.string().min(1).optional(),
  baseSha: z.string().optional(),
  integrationSha: z.string().optional(),
  aheadCount: z.number().int().nonnegative(),
  behindCount: z.number().int().nonnegative(),
  drifted: z.boolean(),
  checkedAt: IsoDateStringSchema,
});
export type RunBranchDrift = z.infer<typeof RunBranchDriftSchema>;

export const RunSyncBaseResultSchema = z.object({
  runId: z.string().min(1),
  synced: z.boolean(),
  alreadyUpToDate: z.boolean(),
  behindBefore: z.number().int().nonnegative(),
  integrationSha: z.string().min(1),
  backupRef: z.string().optional(),
});
export type RunSyncBaseResult = z.infer<typeof RunSyncBaseResultSchema>;

export const SharedMemoryMetaSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  topic: z.string().min(1),
  filePath: z.string().min(1),
  version: z.number().int().positive(),
  contentHash: z.string().min(1),
  updatedByRole: AgentRoleSchema.optional(),
  updatedBySessionId: z.string().optional(),
  mirroredToRepo: z.boolean().default(false),
  updatedAt: IsoDateStringSchema,
});
export type SharedMemoryMeta = z.infer<typeof SharedMemoryMetaSchema>;

export const CustomAcpProviderSchema = z.object({
  id: CustomAcpProviderIdSchema,
  name: z.string().trim().min(1).max(60),
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  envKeys: z.array(z.string().trim().min(1)).optional(),
  enabled: z.boolean().default(true),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type CustomAcpProvider = z.infer<typeof CustomAcpProviderSchema>;

export const API_PROVIDER_VENDORS = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'openrouter',
  'moonshot',
  'zhipu',
  'volcengine',
  'ollama',
  'aihubmix',
  'azure',
  'cloudflare-ai-gateway',
  'custom',
] as const;
export const ApiProviderVendorSchema = z.enum(API_PROVIDER_VENDORS);
export type ApiProviderVendor = z.infer<typeof ApiProviderVendorSchema>;

export const ApiProviderSdkKindSchema = z.enum([
  'openai',
  'anthropic',
  'google',
  'openai-compatible',
]);
export type ApiProviderSdkKind = z.infer<typeof ApiProviderSdkKindSchema>;

export const ApiProviderModelSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  contextWindow: z.number().int().positive().optional(),
  supportsReasoning: z.boolean().optional(),
  supportedEfforts: z.array(ReasoningEffortSchema).optional(),
  enabled: z.boolean().default(true),
});
export type ApiProviderModel = z.infer<typeof ApiProviderModelSchema>;

export const ApiProviderChannelSchema = z.object({
  id: ApiProviderIdSchema,
  name: z.string().trim().min(1).max(60),
  vendor: ApiProviderVendorSchema,
  baseUrl: z.string().trim().min(1).optional(),
  enabled: z.boolean().default(true),
  models: z.array(ApiProviderModelSchema).default([]),
  defaultModel: z.string().trim().min(1).optional(),
  defaultEffort: ReasoningEffortSchema.optional(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type ApiProviderChannel = z.infer<typeof ApiProviderChannelSchema>;

export const ApiProviderVendorPresetSchema = z.object({
  vendor: ApiProviderVendorSchema,
  label: z.string().min(1),
  sdkKind: ApiProviderSdkKindSchema,
  defaultBaseUrl: z.string(),
  requiresApiKey: z.boolean(),
  defaultEfforts: z.array(ReasoningEffortSchema),
  defaultModels: z.array(ApiProviderModelSchema),
  note: z.string().min(1),
});
export type ApiProviderVendorPreset = z.infer<typeof ApiProviderVendorPresetSchema>;

export const ApiProviderPublicSummarySchema = ApiProviderChannelSchema.extend({
  hasApiKey: z.boolean(),
  apiKeyHint: z.string().optional(),
  storageKind: z.enum(['dpapi', 'custom', 'unavailable']).optional(),
});
export type ApiProviderPublicSummary = z.infer<typeof ApiProviderPublicSummarySchema>;

export const ProviderHealthSchema = z.object({
  providerId: CliProviderIdSchema,
  displayName: z.string().min(1).optional(),
  available: z.boolean(),
  executablePath: z.string().optional(),
  version: z.string().optional(),
  acpSupported: z.boolean(),
  runtimeKind: AgentRuntimeKindSchema.optional(),
  supportsCoordinator: z.boolean().optional(),
  error: z.string().optional(),
  checkedAt: IsoDateStringSchema,
});
export type ProviderHealth = z.infer<typeof ProviderHealthSchema>;

export const LeaderboardEntrySchema = z.object({
  rank: z.number().int().positive(),
  model: z.string().min(1),
  vendor: z.string().min(1),
  score: z.number(),
  releaseDate: z.string().optional(),
  priceText: z.string().optional(),
});
export type LeaderboardEntry = z.infer<typeof LeaderboardEntrySchema>;

export const LeaderboardSnapshotSchema = z.object({
  source: z.string().min(1),
  category: z.string().min(1).default('coding'),
  updatedAtSource: z.string().optional(),
  fetchedAt: IsoDateStringSchema,
  stale: z.boolean().default(false),
  entries: z.array(LeaderboardEntrySchema),
});
export type LeaderboardSnapshot = z.infer<typeof LeaderboardSnapshotSchema>;

export const ProviderModelOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  creditMultiplier: z.number().nonnegative().optional(),
  creditLabel: z.string().optional(),
  locked: z.boolean().default(false),
  recommendedDefaultAllowed: z.boolean().default(true),
  aihotScore: z.number().optional(),
  aihotRank: z.number().int().positive().optional(),
  aihotMatchedModel: z.string().optional(),
  aihotVendor: z.string().optional(),
});
export type ProviderModelOption = z.infer<typeof ProviderModelOptionSchema>;

export const AcpSlashCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputHint: z.string().optional(),
  source: z.enum(['acp', 'builtin']).default('acp'),
});
export type AcpSlashCommand = z.infer<typeof AcpSlashCommandSchema>;

export const ProviderCatalogEntrySchema = z.object({
  providerId: CliProviderIdSchema,
  displayName: z.string().min(1).optional(),
  available: z.boolean(),
  executablePath: z.string().optional(),
  version: z.string().optional(),
  acpSupported: z.boolean(),
  probeSource: z.enum(['acp', 'cli_fallback', 'cache', 'bridge', 'unavailable']).default('unavailable'),
  runtimeKind: AgentRuntimeKindSchema.optional(),
  supportsCoordinator: z.boolean().optional(),
  defaultModel: z.string().optional(),
  models: z.array(ProviderModelOptionSchema).default([]),
  supportedEfforts: z.array(ReasoningEffortSchema).default([]),
  defaultEffort: ReasoningEffortSchema.optional(),
  commands: z.array(AcpSlashCommandSchema).optional(),
  error: z.string().optional(),
  probedAt: IsoDateStringSchema,
});
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>;

export const ExternalBridgeTaskSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  projectId: z.string().min(1),
  providerId: CliProviderIdSchema,
  taskTitle: z.string().min(1),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1),
  status: ExternalBridgeTaskStatusSchema,
  mcpUrl: z.string().min(1),
  bridgeCommand: z.string().min(1),
  bridgeArgs: z.array(z.string()),
  mcpTokenHint: z.string(),
  bridgeConfigJson: z.string(),
  promptText: z.string(),
  claimedAt: IsoDateStringSchema.optional(),
  submittedAt: IsoDateStringSchema.optional(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
});
export type ExternalBridgeTask = z.infer<typeof ExternalBridgeTaskSchema>;

export const CoordinatorUsageSchema = z.object({
  used: z.number().int().nonnegative(),
  size: z.number().int().positive(),
  updatedAt: IsoDateStringSchema,
});
export type CoordinatorUsage = z.infer<typeof CoordinatorUsageSchema>;

export const CoordinatorTraceItemSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.string().min(1),
    kind: z.literal('thinking'),
    text: z.string(),
    startedAt: IsoDateStringSchema,
    updatedAt: IsoDateStringSchema,
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal('tool'),
    toolCallId: z.string().min(1),
    title: z.string(),
    toolKind: z.string().optional(),
    status: z.enum(['running', 'completed', 'failed', 'cancelled']),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    startedAt: IsoDateStringSchema,
    completedAt: IsoDateStringSchema.optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal('file_diff'),
    filePath: z.string().min(1),
    oldText: z.string().optional(),
    newText: z.string().optional(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal('permission'),
    requestId: z.union([z.string(), z.number()]),
    title: z.string(),
    timestamp: IsoDateStringSchema,
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal('error'),
    message: z.string(),
    code: z.number().optional(),
    timestamp: IsoDateStringSchema,
  }),
]);
export type CoordinatorTraceItem = z.infer<typeof CoordinatorTraceItemSchema>;

export const CoordinatorTurnOriginSchema = z.enum([
  'USER',
  'SYSTEM_REVIEW',
  'SYSTEM_CLARIFICATION',
  'SYSTEM_RESET',
]);
export type CoordinatorTurnOrigin = z.infer<typeof CoordinatorTurnOriginSchema>;

export const CoordinatorTurnStatusSchema = z.enum([
  'STREAMING',
  'COMPLETED',
  'CANCELLED',
  'ERROR',
]);
export type CoordinatorTurnStatus = z.infer<typeof CoordinatorTurnStatusSchema>;

export const CoordinatorTurnSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  seqNumber: z.number().int().positive(),
  origin: CoordinatorTurnOriginSchema.default('USER'),
  userPrompt: z.string(),
  assistantText: z.string().default(''),
  traceItems: z.array(CoordinatorTraceItemSchema).default([]),
  status: CoordinatorTurnStatusSchema,
  providerId: CliProviderIdSchema,
  model: z.string().min(1).optional(),
  effort: ReasoningEffortSchema.optional(),
  stopReason: z.string().optional(),
  errorMessage: z.string().optional(),
  usageUsed: z.number().int().nonnegative().optional(),
  usageSize: z.number().int().positive().optional(),
  startedAt: IsoDateStringSchema,
  completedAt: IsoDateStringSchema.optional(),
});
export type CoordinatorTurn = z.infer<typeof CoordinatorTurnSchema>;

export const ProviderInstallVariantSchema = z.enum(['default', 'cli_only', 'acp_only']);
export type ProviderInstallVariant = z.infer<typeof ProviderInstallVariantSchema>;

export const ProviderInstallSpecSchema = z.object({
  providerId: CliProviderIdSchema,
  method: z.enum(['npm', 'manual']),
  packages: z.array(z.string().min(1)),
  acpUpgradePackages: z.array(z.string().min(1)).optional(),
  commandPreview: z.string().min(1),
  downloadUrl: z.string().url().optional(),
  note: z.string().min(1),
});
export type ProviderInstallSpec = z.infer<typeof ProviderInstallSpecSchema>;

export const ProviderInstallJobSchema = z.object({
  id: z.string().min(1),
  providerId: CliProviderIdSchema,
  variant: ProviderInstallVariantSchema,
  packages: z.array(z.string().min(1)),
  commandPreview: z.string().min(1),
  status: z.enum(['running', 'succeeded', 'failed', 'cancelled']),
  logs: z.string(),
  exitCode: z.number().int().optional(),
  error: z.string().optional(),
  startedAt: IsoDateStringSchema,
  completedAt: IsoDateStringSchema.optional(),
});
export type ProviderInstallJob = z.infer<typeof ProviderInstallJobSchema>;
