import { isApiProviderId, isValidCliProviderId } from '@switchboard/contracts';
import type {
  AgentRuntimeKind,
  ApprovalDecision,
  ApprovalKind,
  ApprovalStatus,
  CircuitBreakerReason,
  CliProviderId,
  ExternalBridgeTaskStatus,
  MergeLocalStrategy,
  PermissionMode,
  PrStatus,
  Project,
  ProviderCatalogEntry,
  ReasoningEffort,
  Run,
  RunStatus,
  SnapshotResponse,
  TaskStatus,
} from '@switchboard/contracts';

export type StatusTone = 'success' | 'danger' | 'accent' | 'muted';

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  DRAFT: '草稿待批',
  BLOCKED: '等待前置',
  READY: '就绪',
  DISPATCHED: '已派发',
  RUNNING: '运行中',
  AWAITING_APPROVAL: '待审批',
  AWAITING_CLARIFICATION: '待澄清',
  VERIFYING: '验证中',
  IN_REVIEW: '审查中',
  CHANGES_REQUESTED: '打回修改',
  MERGING: '合并中',
  CONFLICT_RESOLVING: '解冲中',
  INTEGRATED: '已集成',
  READY_FOR_FINAL_REVIEW: '待终审',
  PAUSED_ESCALATED: '熔断暂停',
  CANCELLED: '已取消',
};

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  ACTIVE: '进行中',
  READY_FOR_FINAL_REVIEW: '待终审',
  PR_OPEN: 'PR 已开',
  MERGED: '已合并',
  DONE: '已完成',
};

/** 左栏对话列表使用的大白话状态文案。 */
export const RUN_CONVERSATION_STATUS_LABELS: Record<RunStatus, string> = {
  ACTIVE: '进行中',
  READY_FOR_FINAL_REVIEW: '待验收',
  PR_OPEN: 'PR 已开',
  MERGED: '已合并',
  DONE: '已完成',
};

export const ROLE_LABELS: Record<string, string> = {
  COORDINATOR: '总控',
  WORKER: '执行',
  REVIEWER: '审查',
  CONFLICT_RESOLVER: '解冲',
};

export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  GRADED: '分级授权',
  SUPERVISED: '全程监督',
  FULL_ACCESS: '完全访问',
};

export const APPROVAL_KIND_LABELS: Record<ApprovalKind, string> = {
  TOOL_PERMISSION: '工具权限',
  PLAN_APPROVAL: '计划审批',
  MERGE_MAIN: '合并主干',
  GIT_PUSH: '推送远端',
  HUMAN_CLARIFICATION: '人工澄清',
};

export const APPROVAL_STATUS_LABELS: Record<ApprovalStatus, string> = {
  PENDING: '待审批',
  APPROVED: '已批准',
  DENIED: '已拒绝',
  EXPIRED: '已过期',
};

export const APPROVAL_DECISION_LABELS: Record<ApprovalDecision, string> = {
  APPROVE_ONCE: '批准本次',
  ALLOW_PROJECT_WHITELIST: '加入项目白名单',
  DENY: '拒绝',
};

export const RISK_LEVEL_LABELS: Record<'LOW' | 'MEDIUM' | 'HIGH', string> = {
  LOW: '低风险',
  MEDIUM: '中风险',
  HIGH: '高风险',
};

export const ESCALATION_REASON_LABELS: Record<CircuitBreakerReason, string> = {
  REVIEW_REJECT_LIMIT: '审查连续拒绝达到上限',
  CONSECUTIVE_ERROR_LIMIT: '连续报错达到上限',
  SILENT_TIMEOUT: '长时间静默超时',
  PROCESS_CRASH_LIMIT: '进程连续崩溃达到上限',
  CLARIFICATION_LIMIT: '澄清轮次达到上限',
  MANUAL_ESCALATION: '人工熔断',
};

export const PR_STATUS_LABELS: Record<PrStatus, string> = {
  OPEN: '已开 PR',
  CHECKS_PENDING: 'CI 进行中',
  CHECKS_PASSING: 'CI 通过',
  CHECKS_FAILING: 'CI 失败',
  MERGED: '已合并',
  CLOSED: '已关闭',
};

export const MERGE_STRATEGY_LABELS: Record<MergeLocalStrategy, string> = {
  merge: '合并提交 (--no-ff)',
  squash: '压缩合并 (Squash)',
  rebase: '线性变基 (Rebase)',
};

export const PROVIDER_LABELS: Record<string, string> = {
  agy: 'Antigravity CLI',
  qoderclicn: 'Qoder CN CLI',
  qodercli: 'Qoder CLI',
  workbuddy: 'WorkBuddy / CodeBuddy',
  doubao: '豆包 CLI',
  trae: 'TRAE 桌面端桥接',
  claude: 'Claude Code',
  codex: 'Codex CLI',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  dsh: 'DeepSeek Harness',
};

export const PROVIDER_SHORT: Record<string, string> = {
  agy: 'agy',
  qoderclicn: 'qoder-cn',
  qodercli: 'qoder',
  workbuddy: 'workbuddy',
  doubao: 'doubao',
  trae: 'trae',
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  gemini: 'gemini',
  dsh: 'dsh',
};

export const PROVIDER_DESCRIPTIONS: Record<string, string> = {
  agy: 'Antigravity CLI（agy），原生 ACP，适合总控拆卡与深度思考',
  qoderclicn: 'Qoder CN CLI（qoderclicn），本机 Qoder 中国版 ACP CLI，适合任务执行与返工',
  qodercli: 'Qoder CLI（qodercli），需安装并加入 PATH 后可用',
  workbuddy: 'WorkBuddy / CodeBuddy CLI（codebuddy），原生 ACP 与 HTTP MCP，支持免费模型池',
  doubao: '豆包 CLI（doubao），原生 ACP 配合 stdio MCP 桥接接入协作总线',
  trae: 'TRAE 桌面端（client-bridge），通过隔离 Worktree 与 MCP/HTTP 桥接合规执行，不支持担任总控',
  claude: 'Claude Code（claude），支持原版无头流式执行或检测到 ACP 适配器自动升格双向 ACP',
  codex: 'Codex CLI（codex），支持原版无头流式执行或检测到 codex-acp 自动升格双向 ACP',
  opencode: 'OpenCode（opencode），开源原生 ACP CLI，支持总控与任务执行',
  gemini: 'Gemini CLI（gemini），原生 ACP（--experimental-acp），支持总控与任务执行',
  dsh: 'DeepSeek Harness（dsh），原生 ACP（--profile acp），支持总控与任务执行',
};

export function getProviderLabel(providerId: string, customName?: string): string {
  if (customName && customName.trim()) return customName.trim();
  return PROVIDER_LABELS[providerId] ?? providerId;
}

export function getProviderShort(providerId: string): string {
  return PROVIDER_SHORT[providerId] ?? providerId.replace(/^(?:custom-acp|api):/u, '');
}

export function getProviderDescription(providerId: string): string {
  if (PROVIDER_DESCRIPTIONS[providerId]) return PROVIDER_DESCRIPTIONS[providerId];
  if (isApiProviderId(providerId)) {
    return `直连 API 渠道 ${providerId.replace(/^api:/u, '')}，基于大模型 API 直连运行，支持担任总控与任务执行`;
  }
  return `${providerId} 扩展引擎`;
}

export const PROVIDER_IDS: CliProviderId[] = [
  'agy',
  'qoderclicn',
  'qodercli',
  'workbuddy',
  'doubao',
  'claude',
  'codex',
  'opencode',
  'gemini',
  'dsh',
  'trae',
];

/** 静态可担任总控的内置引擎（排除 TRAE 客户端桥接；claude/codex 运行时再由 supportsCoordinator 细化）。 */
export const COORDINATOR_PROVIDER_IDS: CliProviderId[] = PROVIDER_IDS.filter(
  (providerId) => providerId !== 'trae',
);

export function resolveProviderDisplayName(
  providerId: CliProviderId,
  snapshot?: SnapshotResponse,
  catalog?: ProviderCatalogEntry[],
): string {
  const customName = snapshot?.customAcpProviders?.[providerId]?.name?.trim();
  if (customName) return customName;
  const apiName = snapshot?.apiProviders?.[providerId]?.name?.trim();
  if (apiName) return apiName;
  const catalogName = catalog
    ?.find((entry) => entry.providerId === providerId)
    ?.displayName?.trim();
  if (catalogName) return catalogName;
  return PROVIDER_LABELS[providerId] ?? providerId;
}

export function collectKnownProviderIds(
  catalog?: ProviderCatalogEntry[],
  snapshot?: SnapshotResponse,
): CliProviderId[] {
  const result: CliProviderId[] = [...PROVIDER_IDS];
  const seen = new Set<string>(result);
  const append = (candidate: string | undefined) => {
    if (!candidate || seen.has(candidate) || !isValidCliProviderId(candidate)) return;
    seen.add(candidate);
    result.push(candidate);
  };
  for (const id of Object.keys(snapshot?.customAcpProviders ?? {})) {
    append(id);
  }
  for (const id of Object.keys(snapshot?.apiProviders ?? {})) {
    append(id);
  }
  for (const entry of catalog ?? []) {
    append(entry.providerId);
  }
  return result;
}

export const RUNTIME_KIND_LABELS: Record<AgentRuntimeKind, string> = {
  'acp-cli': '原生 ACP',
  'headless-cli': '无头流式',
  'client-bridge': '客户端桥接',
  'api-agent': '直连 API',
};

export const BRIDGE_TASK_STATUS_LABELS: Record<ExternalBridgeTaskStatus, string> = {
  AWAITING_CLAIM: '待认领',
  CLAIMED: '已认领执行中',
  SUBMITTED: '已交接待验收',
  CLOSED: '已关闭',
};

/** 引擎运行时类型：直连 API 固定 api-agent，其余优先目录条目，兜底仅 TRAE 为客户端桥接。 */
export function providerRuntimeKind(
  providerId: CliProviderId,
  entry?: Pick<ProviderCatalogEntry, 'runtimeKind'>,
): AgentRuntimeKind {
  if (isApiProviderId(providerId)) return 'api-agent';
  if (entry?.runtimeKind) return entry.runtimeKind;
  return providerId === 'trae' ? 'client-bridge' : 'acp-cli';
}

/** 引擎是否可担任总控：优先目录条目，否则客户端桥接引擎不可任总控。 */
export function providerSupportsCoordinator(
  providerId: CliProviderId,
  entry?: Pick<ProviderCatalogEntry, 'supportsCoordinator' | 'runtimeKind'>,
): boolean {
  const runtimeKind = providerRuntimeKind(providerId, entry);
  if (entry?.supportsCoordinator !== undefined) return entry.supportsCoordinator && runtimeKind !== 'headless-cli';
  return runtimeKind !== 'client-bridge' && runtimeKind !== 'headless-cli';
}

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: '低思考',
  medium: '中思考',
  high: '高思考',
  xhigh: '超高思考',
};

export const REASONING_EFFORT_ORDER: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];

/** 未拿到模型目录时按 CLI 协议给出思考档位兜底。 */
export function defaultEffortsForProvider(providerId: CliProviderId): ReasoningEffort[] {
  return providerId === 'agy' || providerId === 'claude' || providerId === 'codex'
    ? [...REASONING_EFFORT_ORDER]
    : ['low', 'medium', 'high'];
}

/** 总控 CLI 优先级：项目极简配置 coordinatorProvider > 兼容字段 roleBindings.COORDINATOR > agy。 */
export function projectCoordinatorProvider(project: Project | undefined): CliProviderId {
  return project?.coordinatorProvider ?? project?.roleBindings.COORDINATOR?.providerId ?? 'agy';
}

/** 总控当前生效模型：Run 实时配置 > 项目配置 > 兼容 roleBindings > 模型目录默认值。 */
export function runCoordinatorModel(
  run: Run | undefined,
  project: Project | undefined,
): string | undefined {
  return (
    run?.coordinatorModel ??
    project?.coordinatorModel ??
    project?.roleBindings.COORDINATOR?.model
  );
}

/** 总控当前生效思考强度：Run 实时配置 > 项目配置 > 兼容 roleBindings > 模型目录默认值。 */
export function runCoordinatorEffort(
  run: Run | undefined,
  project: Project | undefined,
): ReasoningEffort | undefined {
  return (
    run?.coordinatorEffort ??
    project?.coordinatorEffort ??
    project?.roleBindings.COORDINATOR?.effort
  );
}

/** 项目可用 CLI 集合：优先 availableProviders，其次 roleBindings，最后兜底全部内置引擎。 */
export function projectAvailableProviders(project: Project | undefined): CliProviderId[] {
  if (project?.availableProviders && project.availableProviders.length > 0) {
    return project.availableProviders;
  }
  if (project) {
    const set = new Set<CliProviderId>();
    for (const binding of Object.values(project.roleBindings)) {
      if (binding) set.add(binding.providerId);
    }
    if (set.size > 0) return [...set];
  }
  return [...PROVIDER_IDS];
}

export const REVIEW_VERDICT_LABELS: Record<'PASS' | 'REQUEST_CHANGES', string> = {
  PASS: '通过',
  REQUEST_CHANGES: '打回返工',
};

export const REVIEW_SEVERITY_LABELS: Record<'INFO' | 'MINOR' | 'MAJOR' | 'CRITICAL', string> = {
  INFO: '提示',
  MINOR: '轻微',
  MAJOR: '严重',
  CRITICAL: '阻断',
};

export const CHECKPOINT_KIND_LABELS: Record<string, string> = {
  PRE_MERGE: '合并前快照',
  POST_MERGE: '合并后快照',
  PRE_ROLLBACK_BACKUP: '回滚前备份',
  MANUAL: '手动快照',
};

export const SESSION_STATUS_LABELS: Record<string, string> = {
  STARTING: '启动中',
  IDLE: '空闲',
  RUNNING: '运行中',
  AWAITING_APPROVAL: '待审批',
  PAUSED: '已暂停',
  COMPLETED: '已完成',
  FAILED: '失败',
  DISPOSED: '已释放',
};

export function taskStatusTone(status: TaskStatus): StatusTone {
  switch (status) {
    case 'RUNNING':
    case 'INTEGRATED':
    case 'READY_FOR_FINAL_REVIEW':
      return 'success';
    case 'PAUSED_ESCALATED':
    case 'CHANGES_REQUESTED':
    case 'CANCELLED':
      return 'danger';
    case 'READY':
    case 'DISPATCHED':
    case 'AWAITING_APPROVAL':
    case 'AWAITING_CLARIFICATION':
    case 'VERIFYING':
    case 'IN_REVIEW':
    case 'MERGING':
    case 'CONFLICT_RESOLVING':
      return 'accent';
    default:
      return 'muted';
  }
}

export const TONE_DOT_CLASS: Record<StatusTone, string> = {
  success: 'bg-success',
  danger: 'bg-destructive',
  accent: 'bg-accent',
  muted: 'bg-muted-foreground',
};

export const TONE_TEXT_CLASS: Record<StatusTone, string> = {
  success: 'text-success',
  danger: 'text-destructive',
  accent: 'text-accent-text',
  muted: 'text-muted-foreground',
};

export function prStatusTone(status: PrStatus): StatusTone {
  switch (status) {
    case 'CHECKS_PASSING':
    case 'MERGED':
      return 'success';
    case 'CHECKS_FAILING':
      return 'danger';
    case 'CHECKS_PENDING':
      return 'accent';
    case 'OPEN':
      return 'accent';
    default:
      return 'muted';
  }
}

export function runStatusTone(status: RunStatus): StatusTone {
  switch (status) {
    case 'ACTIVE':
      return 'success';
    case 'READY_FOR_FINAL_REVIEW':
    case 'PR_OPEN':
      return 'accent';
    case 'MERGED':
    case 'DONE':
      return 'success';
    default:
      return 'muted';
  }
}

export function sessionStatusTone(status: string | undefined): StatusTone {
  switch (status) {
    case 'RUNNING':
      return 'success';
    case 'AWAITING_APPROVAL':
      return 'accent';
    case 'FAILED':
      return 'danger';
    case 'IDLE':
      return 'accent';
    default:
      return 'muted';
  }
}
