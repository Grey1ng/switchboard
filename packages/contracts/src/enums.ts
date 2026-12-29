import { z } from 'zod';

export const AGENT_ROLES = [
  'COORDINATOR',
  'WORKER',
  'REVIEWER',
  'CONFLICT_RESOLVER',
] as const;
export const AgentRoleSchema = z.enum(AGENT_ROLES);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const PERMISSION_MODES = ['GRADED', 'SUPERVISED', 'FULL_ACCESS'] as const;
export const PermissionModeSchema = z.enum(PERMISSION_MODES);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const BUILTIN_CLI_PROVIDER_IDS = [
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
] as const;
export const CLI_PROVIDER_IDS = BUILTIN_CLI_PROVIDER_IDS;
export const BuiltinCliProviderIdSchema = z.enum(BUILTIN_CLI_PROVIDER_IDS);
export type BuiltinCliProviderId = z.infer<typeof BuiltinCliProviderIdSchema>;

export const CUSTOM_ACP_PROVIDER_PREFIX = 'custom-acp:' as const;
export const API_PROVIDER_PREFIX = 'api:' as const;
export const CUSTOM_ACP_PROVIDER_ID_REGEX = /^custom-acp:[a-z0-9][a-z0-9-]{0,39}$/;
export const API_PROVIDER_ID_REGEX = /^api:[a-z0-9][a-z0-9-]{0,39}$/;

export type CustomAcpProviderId = `custom-acp:${string}`;
export type ApiProviderId = `api:${string}`;
export type CliProviderId = BuiltinCliProviderId | CustomAcpProviderId | ApiProviderId;

const BUILTIN_CLI_PROVIDER_SET = new Set<string>(BUILTIN_CLI_PROVIDER_IDS);

export function isBuiltinCliProviderId(id: string): id is BuiltinCliProviderId {
  return BUILTIN_CLI_PROVIDER_SET.has(id);
}

export function isCustomAcpProviderId(id: string): id is CustomAcpProviderId {
  return CUSTOM_ACP_PROVIDER_ID_REGEX.test(id);
}

export function isApiProviderId(id: string): id is ApiProviderId {
  return API_PROVIDER_ID_REGEX.test(id);
}

export function isValidCliProviderId(id: string): id is CliProviderId {
  return isBuiltinCliProviderId(id) || isCustomAcpProviderId(id) || isApiProviderId(id);
}

export const CustomAcpProviderIdSchema = z
  .string()
  .refine((value): value is CustomAcpProviderId => isCustomAcpProviderId(value), {
    message: '自定义 ACP 引擎 ID 必须符合 custom-acp:<slug> 格式（小写字母/数字/连字符，最多 40 位）',
  });

export const ApiProviderIdSchema = z
  .string()
  .refine((value): value is ApiProviderId => isApiProviderId(value), {
    message: '直连 API 渠道 ID 必须符合 api:<slug> 格式（小写字母/数字/连字符，最多 40 位）',
  });

export const CliProviderIdSchema = z
  .string()
  .refine((value): value is CliProviderId => isValidCliProviderId(value), {
    message: '引擎 ID 必须为合法内置引擎、custom-acp:<slug> 或 api:<slug>',
  });

export const AGENT_RUNTIME_KINDS = [
  'acp-cli',
  'headless-cli',
  'client-bridge',
  'api-agent',
] as const;
export const AgentRuntimeKindSchema = z.enum(AGENT_RUNTIME_KINDS);
export type AgentRuntimeKind = z.infer<typeof AgentRuntimeKindSchema>;

export const EXTERNAL_BRIDGE_TASK_STATUSES = [
  'AWAITING_CLAIM',
  'CLAIMED',
  'SUBMITTED',
  'CLOSED',
] as const;
export const ExternalBridgeTaskStatusSchema = z.enum(EXTERNAL_BRIDGE_TASK_STATUSES);
export type ExternalBridgeTaskStatus = z.infer<typeof ExternalBridgeTaskStatusSchema>;

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const RUN_MODES = ['multi', 'single'] as const;
export const RunModeSchema = z.enum(RUN_MODES);
export type RunMode = z.infer<typeof RunModeSchema>;

export const RUN_STATUSES = [
  'ACTIVE',
  'READY_FOR_FINAL_REVIEW',
  'PR_OPEN',
  'MERGED',
  'DONE',
] as const;
export const RunStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const TASK_STATUSES = [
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
] as const;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const AGENT_SESSION_STATUSES = [
  'STARTING',
  'IDLE',
  'RUNNING',
  'AWAITING_APPROVAL',
  'PAUSED',
  'COMPLETED',
  'FAILED',
  'DISPOSED',
] as const;
export const AgentSessionStatusSchema = z.enum(AGENT_SESSION_STATUSES);
export type AgentSessionStatus = z.infer<typeof AgentSessionStatusSchema>;

export const APPROVAL_KINDS = [
  'TOOL_PERMISSION',
  'PLAN_APPROVAL',
  'MERGE_MAIN',
  'GIT_PUSH',
  'HUMAN_CLARIFICATION',
] as const;
export const ApprovalKindSchema = z.enum(APPROVAL_KINDS);
export type ApprovalKind = z.infer<typeof ApprovalKindSchema>;

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'DENIED', 'EXPIRED'] as const;
export const ApprovalStatusSchema = z.enum(APPROVAL_STATUSES);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const APPROVAL_DECISIONS = [
  'APPROVE_ONCE',
  'ALLOW_PROJECT_WHITELIST',
  'DENY',
] as const;
export const ApprovalDecisionSchema = z.enum(APPROVAL_DECISIONS);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const REVIEW_VERDICTS = ['PASS', 'REQUEST_CHANGES'] as const;
export const ReviewVerdictSchema = z.enum(REVIEW_VERDICTS);
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const CIRCUIT_BREAKER_REASONS = [
  'REVIEW_REJECT_LIMIT',
  'CONSECUTIVE_ERROR_LIMIT',
  'SILENT_TIMEOUT',
  'PROCESS_CRASH_LIMIT',
  'CLARIFICATION_LIMIT',
  'MANUAL_ESCALATION',
] as const;
export const CircuitBreakerReasonSchema = z.enum(CIRCUIT_BREAKER_REASONS);
export type CircuitBreakerReason = z.infer<typeof CircuitBreakerReasonSchema>;

export const PR_STATUSES = [
  'OPEN',
  'CHECKS_PENDING',
  'CHECKS_PASSING',
  'CHECKS_FAILING',
  'MERGED',
  'CLOSED',
] as const;
export const PrStatusSchema = z.enum(PR_STATUSES);
export type PrStatus = z.infer<typeof PrStatusSchema>;
