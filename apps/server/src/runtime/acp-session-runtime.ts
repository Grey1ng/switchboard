import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CLI_PROVIDER_IDS,
  REASONING_EFFORTS,
  isApiProviderId,
  reduceTraceUpdate,
  resolveEffectiveProject,
  type AcpSlashCommand,
  type AgentRole,
  type AgentRuntimeKind,
  type AcpNormalizedUpdate,
  type ApprovalDecision,
  type CliProviderId,
  type ClientCommand,
  type CoordinatorTraceItem,
  type CoordinatorTurn,
  type CoordinatorTurnOrigin,
  type CoordinatorUsage,
  type DiffLineComment,
  type ExternalBridgeTask,
  type Project,
  type ProviderCatalogEntry,
  type ProviderHealth,
  type ReasoningEffort,
  type ReviewCycle,
  type Run,
  type ServerEvent,
  type TaskCard,
  type TaskStatus,
} from '@switchboard/contracts';
import {
  AcpClient,
  type AcpClientOptions,
  type AcpPermissionRequest,
} from '@switchboard/acp-client';
import type { McpCollabBus, McpTokenClaims, McpTokenRegistry } from '@switchboard/mcp-bus';
import type { MarkdownMemoryStore } from '@switchboard/mcp-bus';
import {
  CheckpointStore,
  WorktreeManager,
  runGit,
  sanitizeAsciiSegment,
  shortHash,
} from '../git/index.js';
import type { LocalSecretStore } from '../integrations/secret-store.js';
import { PermissionPolicyEngine } from '../policy/index.js';
import {
  resolveProviderCommandSync,
  resolveProviderRuntimeSync,
} from '../server/provider-health.js';
import type { EventSink, OutboxHandlerMap } from '../storage/index.js';
import {
  ApiAgentRuntimeAdapter,
  apiProviderSecretName,
  type ApiAgentApprovalRequest,
  type LanguageModelFactory,
} from './api-agent/index.js';
import { unwrapWindowsCmdShim } from './cmd-unwrap.js';
import {
  AcpCliRuntimeAdapter,
  ClientBridgeRuntimeAdapter,
  HeadlessCliRuntimeAdapter,
  type RuntimeSessionHandle,
  type RuntimeSessionInput,
} from './runtime-adapter.js';

export type AcpClientFactory = (options: AcpClientOptions) => AcpClient;

export interface VerificationResultRecord {
  passed: boolean;
  command?: string;
  exitCode: number;
  summary: string;
  output: string;
  completedAt: string;
}

export const BUILTIN_COORDINATOR_COMMANDS: AcpSlashCommand[] = [
  {
    name: 'new',
    description: '重置总控会话，开启全新上下文',
    source: 'builtin',
  },
  {
    name: 'model',
    description: '切换总控模型',
    inputHint: '<model-id>',
    source: 'builtin',
  },
  {
    name: 'effort',
    description: '切换总控思考强度',
    inputHint: 'low | medium | high | xhigh',
    source: 'builtin',
  },
  {
    name: 'clear',
    description: '清空当前输入框',
    source: 'builtin',
  },
];

function normalizeRepoScope(repoPath: string): string {
  const resolved = path.resolve(repoPath).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface ManagedAgentSession {
  id: string;
  role: AgentRole;
  providerId: CliProviderId;
  model?: string;
  effort?: ReasoningEffort;
  configOptions?: unknown[];
  activeTurnId?: string;
  projectId: string;
  runId: string;
  taskId?: string;
  cwd: string;
  worktreePath: string;
  acpSessionId: string;
  client: AcpClient;
  token: string;
  systemPromptInjected?: boolean;
  lastEventAtMs: number;
  intentionalClose?: boolean;
}

export interface CoordinatorPromptTurnResult {
  turnId: string;
  sessionId: string;
  acpSessionId: string;
  stopReason: string;
  turn: CoordinatorTurn;
}

export interface CoordinatorCancelResult {
  cancelled: boolean;
  turnId?: string;
}

export interface CoordinatorResetResult {
  reset: boolean;
  runId: string;
  turn?: CoordinatorTurn;
}

export interface CoordinatorMetaResult {
  runId: string;
  sessionActive: boolean;
  activeTurnId?: string;
  commands: AcpSlashCommand[];
  usage?: CoordinatorUsage;
}

interface ActiveCoordinatorTurn {
  turnId: string;
  runId: string;
  assistantText: string;
  traceItems: CoordinatorTraceItem[];
  cancelled: boolean;
  usageUsed?: number;
  usageSize?: number;
}

export interface AcpSessionRuntimeOptions {
  sink: EventSink;
  tokenRegistry: McpTokenRegistry;
  memoryStore: MarkdownMemoryStore;
  worktreeManager: WorktreeManager;
  checkpointStore?: CheckpointStore;
  policyEngine?: PermissionPolicyEngine;
  mcpBus?: McpCollabBus;
  secretStore?: LocalSecretStore;
  apiAgentModelFactory?: LanguageModelFactory;
  apiAgentMaxSteps?: number;
  apiAgentCommandTimeoutMs?: number;
  getBaseUrl: () => string;
  broadcastEvent: (event: ServerEvent) => void;
  drainOutbox?: () => void;
  clientFactory?: AcpClientFactory;
  resolveSpawn?: (ctx: {
    role: AgentRole;
    providerId: CliProviderId;
    model?: string;
    effort?: ReasoningEffort;
  }) => { command: string; args?: string[]; env?: Record<string, string> };
  headlessCommandResolver?: (providerId: CliProviderId) => string;
  headlessArgsBuilder?: (
    input: RuntimeSessionInput,
    context?: { mcpConfigPath?: string },
  ) => string[];
  headlessTempDir?: string;
  getProviderHealth?: () => Promise<ProviderHealth[]>;
  getProviderCatalog?: () => Promise<ProviderCatalogEntry[]>;
  getCachedProviderCatalog?: () => ProviderCatalogEntry[] | null;
  requestTimeoutMs?: number;
  verifyCommandTimeoutMs?: number;
  silentTimeoutOverrideMs?: number;
  watchdogIntervalMs?: number;
  onStreamUpdate?: (update: AcpNormalizedUpdate) => void;
  worktreeInitHook?: string;
  onCleanupRunTerminals?: (runId: string) => Promise<void> | void;
}

interface ManagedHeadlessSession {
  id: string;
  handle?: RuntimeSessionHandle;
  projectId: string;
  runId: string;
  taskId: string;
  providerId: CliProviderId;
  worktreePath: string;
  token: string;
  lastEventAtMs: number;
  intentionalClose?: boolean;
}

interface ManagedApiSession {
  id: string;
  role: AgentRole;
  providerId: CliProviderId;
  model?: string;
  effort?: ReasoningEffort;
  activeTurnId?: string;
  projectId: string;
  runId: string;
  taskId?: string;
  cwd: string;
  worktreePath: string;
  token: string;
  systemPromptInjected?: boolean;
  lastEventAtMs: number;
  intentionalClose?: boolean;
}

interface PendingApiApproval {
  sessionId: string;
  resolve: (decision: ApprovalDecision) => void;
}

export interface UpdateCoordinatorConfigResult {
  runId: string;
  coordinatorModel?: string;
  coordinatorEffort?: ReasoningEffort;
  appliedLive: boolean;
  restartedSession?: boolean;
  sessionId?: string;
}

interface PendingPermission {
  sessionId: string;
  acpRequestId: string | number;
}

function truncateTail(text: string, maxChars = 4_000): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `...(truncated ${trimmed.length - maxChars} chars)...\n${trimmed.slice(-maxChars)}`;
}

async function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs = 300_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        if (child.pid && process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

export class AcpSessionRuntime {
  private readonly options: AcpSessionRuntimeOptions;
  private readonly policyEngine: PermissionPolicyEngine;
  private readonly checkpointStore: CheckpointStore;
  private readonly clientFactory: AcpClientFactory;
  private readonly sessions = new Map<string, ManagedAgentSession>();
  private readonly sessionByAcpSession = new Map<string, string>();
  private readonly coordinatorByRun = new Map<string, string>();
  private readonly workerSessionByTask = new Map<string, string>();
  private readonly coordinatorQueues = new Map<string, Promise<unknown>>();
  private readonly workerQueues = new Map<string, Promise<unknown>>();
  private readonly activeTurnByRun = new Map<string, ActiveCoordinatorTurn>();
  private readonly commandsByRun = new Map<string, AcpSlashCommand[]>();
  private readonly commandsByProviderRepo = new Map<string, AcpSlashCommand[]>();
  private readonly inFlightCommandProbes = new Map<string, Promise<void>>();
  private readonly usageByRun = new Map<string, CoordinatorUsage>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly lastVerifyResultByTask = new Map<string, VerificationResultRecord>();
  private readonly inFlightClients = new Set<AcpClient>();
  private readonly timedOutSessions = new Set<string>();
  private readonly headlessSessions = new Map<string, ManagedHeadlessSession>();
  private readonly headlessSessionByTask = new Map<string, string>();
  private readonly apiSessions = new Map<string, ManagedApiSession>();
  private readonly apiCoordinatorByRun = new Map<string, string>();
  private readonly apiWorkerByTask = new Map<string, string>();
  private readonly pendingApiApprovals = new Map<string, PendingApiApproval>();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  readonly bridgeRuntime: ClientBridgeRuntimeAdapter;
  readonly headlessRuntime: HeadlessCliRuntimeAdapter;
  readonly apiAgentRuntime: ApiAgentRuntimeAdapter;

  constructor(options: AcpSessionRuntimeOptions) {
    this.options = options;
    this.policyEngine = options.policyEngine ?? new PermissionPolicyEngine();
    this.checkpointStore = options.checkpointStore ?? new CheckpointStore();
    this.clientFactory = options.clientFactory ?? ((opts) => new AcpClient(opts));
    this.bridgeRuntime = new ClientBridgeRuntimeAdapter({
      sink: options.sink,
      tokenRegistry: options.tokenRegistry,
      memoryStore: options.memoryStore,
      worktreeManager: options.worktreeManager,
      getBaseUrl: options.getBaseUrl,
      commitAndBroadcast: (command) => this.commitAndBroadcast(command),
      broadcastEvent: options.broadcastEvent,
      ...(options.worktreeInitHook ? { worktreeInitHook: options.worktreeInitHook } : {}),
    });
    this.headlessRuntime = new HeadlessCliRuntimeAdapter({
      getMcpUrl: () => `${options.getBaseUrl()}/mcp`,
      ...(options.headlessTempDir ? { tempDir: options.headlessTempDir } : {}),
      ...(options.headlessCommandResolver
        ? { commandForProvider: options.headlessCommandResolver }
        : {}),
      ...(options.headlessArgsBuilder ? { argsBuilder: options.headlessArgsBuilder } : {}),
      onUpdate: (update, handle, task) => {
        if (this.disposed) return;
        const managed = this.headlessSessions.get(handle.id);
        if (managed) {
          managed.lastEventAtMs = Date.now();
        }
        const projectId = managed?.projectId ?? task?.projectId;
        const runId = managed?.runId ?? task?.runId;
        const taskId = managed?.taskId ?? handle.taskId ?? task?.id;
        this.options.onStreamUpdate?.(update);
        if (projectId && runId) {
          this.options.broadcastEvent({
            seq: Math.max(1, this.options.sink.getSnapshot().latestSeq),
            id: crypto.randomUUID(),
            timestamp: update.timestamp,
            projectId,
            runId,
            ...(taskId ? { taskId } : {}),
            type: 'agent.streamUpdate',
            payload: { update },
          });
        }
      },
      onExit: ({ code, signal, handle, input }) => {
        const managed = this.headlessSessions.get(handle.id);
        this.headlessSessions.delete(handle.id);
        const taskId = managed?.taskId ?? handle.taskId ?? input.task?.id;
        if (taskId && this.headlessSessionByTask.get(taskId) === handle.id) {
          this.headlessSessionByTask.delete(taskId);
        }
        const tokenToRevoke = managed?.token ?? input.mcpToken;
        if (tokenToRevoke) {
          this.options.tokenRegistry.revoke(tokenToRevoke);
        }
        if (this.disposed || managed?.intentionalClose || !taskId) return;
        if (code !== 0) {
          const latestTask = this.options.sink.getSnapshot().tasks[taskId];
          if (
            latestTask &&
            (latestTask.status === 'RUNNING' || latestTask.status === 'CONFLICT_RESOLVING')
          ) {
            try {
              this.commitAndBroadcast({
                type: 'task.reportError',
                payload: {
                  taskId,
                  kind: 'ERROR',
                  message: `Headless worker (${handle.providerId}) exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
                },
              });
            } catch {
              // ignore concurrent transition
            }
          }
        }
      },
    });
    this.apiAgentRuntime = new ApiAgentRuntimeAdapter({
      getChannel: (providerId) => this.options.sink.getSnapshot().apiProviders?.[providerId],
      getApiKey: async (providerId) =>
        this.options.secretStore?.getSecret(apiProviderSecretName(providerId)).catch(() => undefined),
      ...(options.apiAgentModelFactory ? { modelFactory: options.apiAgentModelFactory } : {}),
      ...(options.mcpBus ? { mcpBus: options.mcpBus } : {}),
      policyEngine: this.policyEngine,
      ...(options.apiAgentMaxSteps !== undefined ? { maxSteps: options.apiAgentMaxSteps } : {}),
      ...(options.apiAgentCommandTimeoutMs !== undefined
        ? { defaultCommandTimeoutMs: options.apiAgentCommandTimeoutMs }
        : {}),
      requestApproval: (req) => this.handleApiApprovalRequest(req),
      onStreamUpdate: (update, apiSession) => {
        if (this.disposed) return;
        const managed = this.apiSessions.get(apiSession.id);
        if (managed) {
          managed.lastEventAtMs = Date.now();
          if (managed.role === 'COORDINATOR') {
            if (update.kind === 'usage_updated') {
              this.usageByRun.set(managed.runId, {
                used: update.used,
                size: update.size,
                updatedAt: update.timestamp,
              });
            }
            const activeTurn = managed.activeTurnId
              ? this.activeTurnByRun.get(managed.runId)
              : undefined;
            if (activeTurn && activeTurn.turnId === managed.activeTurnId) {
              if (update.kind === 'assistant_delta') {
                activeTurn.assistantText += update.text;
              } else if (update.kind === 'usage_updated') {
                activeTurn.usageUsed = update.used;
                activeTurn.usageSize = update.size;
              } else {
                activeTurn.traceItems = reduceTraceUpdate(activeTurn.traceItems, update);
              }
            }
          }
        }
        this.options.onStreamUpdate?.(update);
        const projectId = managed?.projectId ?? apiSession.projectId;
        const runId = managed?.runId ?? apiSession.runId;
        const taskId = managed?.taskId ?? apiSession.taskId;
        this.options.broadcastEvent({
          seq: Math.max(1, this.options.sink.getSnapshot().latestSeq),
          id: crypto.randomUUID(),
          timestamp: update.timestamp,
          projectId,
          runId,
          ...(taskId ? { taskId } : {}),
          type: 'agent.streamUpdate',
          payload: {
            update,
            ...(managed?.activeTurnId ? { turnId: managed.activeTurnId } : {}),
          },
        });
      },
    });
    const watchdogIntervalMs = Math.max(10, options.watchdogIntervalMs ?? 15_000);
    this.watchdogTimer = setInterval(() => {
      this.runSilentWatchdogSweep();
    }, watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  getSession(sessionId: string): ManagedAgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(): ManagedAgentSession[] {
    return [...this.sessions.values()];
  }

  getCoordinatorSession(runId: string): ManagedAgentSession | undefined {
    const id = this.coordinatorByRun.get(runId);
    return id ? this.sessions.get(id) : undefined;
  }

  getWorkerSession(taskId: string): ManagedAgentSession | undefined {
    const id = this.workerSessionByTask.get(taskId);
    return id ? this.sessions.get(id) : undefined;
  }

  private getApiCoordinatorSession(runId: string): ManagedApiSession | undefined {
    const id = this.apiCoordinatorByRun.get(runId);
    return id ? this.apiSessions.get(id) : undefined;
  }

  private getApiWorkerSession(taskId: string): ManagedApiSession | undefined {
    const id = this.apiWorkerByTask.get(taskId);
    return id ? this.apiSessions.get(id) : undefined;
  }

  getLastVerificationResult(taskId: string): VerificationResultRecord | undefined {
    return this.lastVerifyResultByTask.get(taskId);
  }

  private getEffectiveProject(
    snapshot: ReturnType<EventSink['getSnapshot']>,
    projectId: string,
  ): Project | undefined {
    const project = snapshot.projects[projectId];
    return project ? resolveEffectiveProject(project, snapshot.strategies) : undefined;
  }

  getOutboxHandlers(): OutboxHandlerMap {
    return {
      DISPATCH_WORKER: async (record) => {
        if (record.payload.type !== 'DISPATCH_WORKER') return;
        await this.handleDispatchWorker(record.payload);
      },
      DISPATCH_DIFF_COMMENTS: async (record) => {
        if (record.payload.type !== 'DISPATCH_DIFF_COMMENTS') return;
        await this.handleDispatchDiffComments(record.payload);
      },
      RUN_VERIFICATION: async (record) => {
        if (record.payload.type !== 'RUN_VERIFICATION') return;
        await this.handleRunVerification(record.payload);
      },
      DISPATCH_REVIEWER: async (record) => {
        if (record.payload.type !== 'DISPATCH_REVIEWER') return;
        await this.handleDispatchReviewer(record.payload);
      },
      MERGE_TO_INTEGRATION: async (record) => {
        if (record.payload.type !== 'MERGE_TO_INTEGRATION') return;
        await this.handleMergeToIntegration(record.payload);
      },
      DISPATCH_CONFLICT_RESOLVER: async (record) => {
        if (record.payload.type !== 'DISPATCH_CONFLICT_RESOLVER') return;
        await this.handleDispatchConflictResolver(record.payload);
      },
      STOP_TASK_SESSION: async (record) => {
        if (record.payload.type !== 'STOP_TASK_SESSION') return;
        await this.stopTaskSession(record.payload.taskId);
      },
      DELIVER_CLARIFICATION_TO_COORDINATOR: async (record) => {
        if (record.payload.type !== 'DELIVER_CLARIFICATION_TO_COORDINATOR') return;
        await this.handleDeliverClarificationToCoordinator(record.payload);
      },
      RESUME_WORKER_AFTER_CLARIFICATION: async (record) => {
        if (record.payload.type !== 'RESUME_WORKER_AFTER_CLARIFICATION') return;
        await this.handleResumeWorkerAfterClarification(record.payload);
      },
      NOTIFY_APPROVAL_DECISION: async (record) => {
        if (record.payload.type !== 'NOTIFY_APPROVAL_DECISION') return;
        this.handleApprovalDecision(record.payload.approvalId, record.payload.decision);
      },
      NOTIFY_ESCALATION: async (record) => {
        if (record.payload.type !== 'NOTIFY_ESCALATION') return;
        this.handleNotifyEscalation(record.payload);
      },
      NOTIFY_RUN_READY_FOR_FINAL_REVIEW: async (record) => {
        if (record.payload.type !== 'NOTIFY_RUN_READY_FOR_FINAL_REVIEW') return;
        this.handleNotifyRunReadyForFinalReview(record.payload);
      },
      CLEANUP_WORKTREES: async (record) => {
        if (record.payload.type !== 'CLEANUP_WORKTREES') return;
        await this.handleCleanupRunWorktrees(record.payload.runId, record.payload.projectId);
      },
    };
  }

  commitAndBroadcast(command: ClientCommand): ServerEvent[] {
    if (this.disposed) return [];
    const committed = this.options.sink.commitCommand(command);
    for (const event of committed.events) {
      this.options.broadcastEvent(event);
    }
    this.options.drainOutbox?.();
    return committed.events;
  }

  /**
   * 服务启动自愈：将上次进程异常退出遗留在 SQLite 中的 STREAMING 态轮次自动收口为 ERROR。
   */
  recoverInterruptedTurns(): number {
    const snap = this.options.sink.getSnapshot();
    const turns = Object.values(snap.coordinatorTurns ?? {});
    let recovered = 0;
    for (const turn of turns) {
      if (turn.status !== 'STREAMING') continue;
      this.commitAndBroadcast({
        type: 'coordinator.finishTurn',
        payload: {
          turnId: turn.id,
          runId: turn.runId,
          status: 'ERROR',
          assistantText: turn.assistantText,
          traceItems: turn.traceItems,
          errorMessage: '服务端已重启，上一轮对话已中断',
          ...(turn.usageUsed !== undefined ? { usageUsed: turn.usageUsed } : {}),
          ...(turn.usageSize !== undefined ? { usageSize: turn.usageSize } : {}),
        },
      });
      recovered += 1;
    }
    return recovered;
  }

  private defaultSpawn(
    providerId: CliProviderId,
    _model?: string,
    effort?: ReasoningEffort,
  ): {
    command: string;
    args: string[];
    env?: Record<string, string>;
  } {
    const customProviders = Object.values(
      this.options.sink.getSnapshot().customAcpProviders ?? {},
    );
    const customProvider = customProviders.find((p) => p.id === providerId);
    const command = resolveProviderCommandSync(providerId, customProviders);
    const args = AcpCliRuntimeAdapter.resolveAcpArgs(providerId, effort, customProvider);
    let env: Record<string, string> | undefined;
    if (customProvider?.envKeys && customProvider.envKeys.length > 0) {
      const picked: Record<string, string> = {};
      for (const key of customProvider.envKeys) {
        const val = process.env[key];
        if (val !== undefined) picked[key] = val;
      }
      if (Object.keys(picked).length > 0) {
        env = picked;
      }
    }
    return { command, args, ...(env ? { env } : {}) };
  }

  private async resolveTargetRuntimeKind(providerId: CliProviderId): Promise<AgentRuntimeKind> {
    if (this.bridgeRuntime.supports(providerId)) {
      return 'client-bridge';
    }
    if (isApiProviderId(providerId)) {
      return 'api-agent';
    }
    // Only dual-mode providers (claude / codex) need dynamic acp-cli vs headless-cli resolution.
    if (providerId !== 'claude' && providerId !== 'codex') {
      return 'acp-cli';
    }
    if (this.options.getProviderHealth) {
      try {
        const healthList = await this.options.getProviderHealth();
        const h = healthList.find((item) => item.providerId === providerId);
        if (h?.runtimeKind) {
          return h.runtimeKind;
        }
      } catch {
        // fall through to catalog/sync detection
      }
    }
    if (this.options.getProviderCatalog) {
      try {
        const catalog = await this.options.getProviderCatalog();
        const entry = catalog.find((c) => c.providerId === providerId);
        if (entry?.runtimeKind) {
          return entry.runtimeKind;
        }
      } catch {
        // fall through to sync detection
      }
    }
    const customProviders = Object.values(
      this.options.sink.getSnapshot().customAcpProviders ?? {},
    );
    return resolveProviderRuntimeSync(providerId, customProviders).runtimeKind;
  }

  private async disposeHeadlessSession(managed: ManagedHeadlessSession): Promise<void> {
    managed.intentionalClose = true;
    this.headlessSessions.delete(managed.id);
    if (this.headlessSessionByTask.get(managed.taskId) === managed.id) {
      this.headlessSessionByTask.delete(managed.taskId);
    }
    this.options.tokenRegistry.revoke(managed.token);
    if (managed.handle) {
      await this.headlessRuntime.disposeSession(managed.handle).catch(() => undefined);
    }
  }

  private async disposeApiSession(managed: ManagedApiSession): Promise<void> {
    managed.intentionalClose = true;
    this.apiSessions.delete(managed.id);
    if (managed.taskId && this.apiWorkerByTask.get(managed.taskId) === managed.id) {
      this.apiWorkerByTask.delete(managed.taskId);
    }
    if (this.apiCoordinatorByRun.get(managed.runId) === managed.id) {
      this.apiCoordinatorByRun.delete(managed.runId);
    }
    for (const [approvalId, pending] of this.pendingApiApprovals) {
      if (pending.sessionId === managed.id) {
        this.pendingApiApprovals.delete(approvalId);
        pending.resolve('DENY');
      }
    }
    this.options.tokenRegistry.revoke(managed.token);
    await this.apiAgentRuntime.disposeSession(managed.id).catch(() => undefined);
  }

  private async handleApiApprovalRequest(
    req: ApiAgentApprovalRequest,
  ): Promise<ApprovalDecision> {
    if (this.disposed) return 'DENY';
    const managed = this.apiSessions.get(req.session.id);
    if (!managed || managed.intentionalClose || !managed.taskId) {
      return 'DENY';
    }
    const snapshot = this.options.sink.getSnapshot();
    const task = snapshot.tasks[managed.taskId];
    if (!task || (task.status !== 'RUNNING' && task.status !== 'CONFLICT_RESOLVING')) {
      return 'DENY';
    }

    const approvalId = crypto.randomUUID();
    return new Promise<ApprovalDecision>((resolve) => {
      this.pendingApiApprovals.set(approvalId, {
        sessionId: managed.id,
        resolve,
      });
      try {
        this.commitAndBroadcast({
          type: 'task.requestApproval',
          payload: {
            taskId: managed.taskId!,
            approvalId,
            sessionId: managed.id,
            kind: 'TOOL_PERMISSION',
            action: req.action,
            ...(req.targetPath ? { targetPath: req.targetPath } : {}),
            ...(req.command ? { command: req.command } : {}),
            riskLevel: req.policyResult.riskLevel,
            riskTags: req.policyResult.riskTags,
            description: `${req.description}: ${req.policyResult.reason}`,
          },
        });
      } catch {
        this.pendingApiApprovals.delete(approvalId);
        resolve('DENY');
      }
    });
  }

  private async ensureApiCoordinatorSession(runId: string): Promise<ManagedApiSession> {
    const existing = this.getApiCoordinatorSession(runId);
    if (existing && !existing.intentionalClose && this.apiAgentRuntime.getSession(existing.id)) {
      return existing;
    }

    const snapshot = this.options.sink.getSnapshot();
    const run = snapshot.runs[runId];
    if (!run) throw new Error(`Run not found: ${runId}`);
    const project = this.getEffectiveProject(snapshot, run.projectId);
    if (!project) throw new Error(`Project not found for run: ${run.projectId}`);

    const baseRef = run.integrationBranch ?? run.baseBranch;
    if (run.integrationBranch) {
      await this.options.worktreeManager.ensureIntegrationBranch({
        repoPath: project.repoPath,
        branchName: run.integrationBranch,
        baseBranch: run.baseBranch,
      });
    }
    const wt = await this.options.worktreeManager.createReadOnlyDetachedWorktree({
      repoPath: project.repoPath,
      runId: run.id,
      ref: baseRef,
    });

    const token = this.options.tokenRegistry.issue({
      projectId: project.id,
      runId: run.id,
      role: 'COORDINATOR',
    });
    const binding = project.roleBindings.COORDINATOR;
    const providerId = project.coordinatorProvider ?? binding?.providerId ?? 'agy';
    const model = run.coordinatorModel ?? project.coordinatorModel ?? binding?.model;
    const effort = run.coordinatorEffort ?? project.coordinatorEffort ?? binding?.effort;

    const apiState = this.apiAgentRuntime.createSession({
      role: 'COORDINATOR',
      providerId,
      projectId: project.id,
      runId: run.id,
      cwd: wt.worktreePath,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      mcpToken: token,
    });

    const managed: ManagedApiSession = {
      id: apiState.id,
      role: 'COORDINATOR',
      providerId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      projectId: project.id,
      runId: run.id,
      cwd: wt.worktreePath,
      worktreePath: wt.worktreePath,
      token,
      systemPromptInjected: false,
      lastEventAtMs: Date.now(),
    };
    this.apiSessions.set(managed.id, managed);
    this.apiCoordinatorByRun.set(run.id, managed.id);
    return managed;
  }

  private enqueueApiWorkerTurn(managed: ManagedApiSession, content: string): Promise<void> {
    const prev = this.workerQueues.get(managed.id) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed || managed.intentionalClose) return;
        const snap = this.options.sink.getSnapshot();
        const project = this.getEffectiveProject(snap, managed.projectId);
        const task = managed.taskId ? snap.tasks[managed.taskId] : undefined;
        managed.lastEventAtMs = Date.now();
        try {
          await this.apiAgentRuntime.runTurn(managed.id, content, {
            permissionMode: task?.permissionModeOverride ?? project?.permissionMode ?? 'GRADED',
            commandWhitelist: project?.commandWhitelist ?? [],
            defaultBaseBranch: project?.defaultBaseBranch ?? 'main',
          });
        } catch (err) {
          if (this.disposed || managed.intentionalClose || !managed.taskId) return;
          const latestTask = this.options.sink.getSnapshot().tasks[managed.taskId];
          if (
            latestTask &&
            (latestTask.status === 'RUNNING' || latestTask.status === 'CONFLICT_RESOLVING')
          ) {
            try {
              this.commitAndBroadcast({
                type: 'task.reportError',
                payload: {
                  taskId: managed.taskId,
                  kind: 'ERROR',
                  message: `Built-in API worker (${managed.providerId}) failed: ${err instanceof Error ? err.message : String(err)}`,
                },
              });
            } catch {
              // ignore concurrent transition
            }
          }
        }
      });
    const tracked = next
      .catch(() => undefined)
      .finally(() => {
        if (this.workerQueues.get(managed.id) === tracked) {
          this.workerQueues.delete(managed.id);
        }
      });
    this.workerQueues.set(managed.id, tracked);
    return next;
  }

  private async launchApiWorkerSession(params: {
    task: TaskCard;
    project: Project;
    run: Run;
    role: AgentRole;
    providerId: CliProviderId;
    model?: string;
    effort?: ReasoningEffort;
    worktreePath: string;
    branchName: string;
    promptContent: string;
    reuseExisting?: boolean;
    forceDispatchRebind?: boolean;
  }): Promise<void> {
    const {
      task,
      project,
      run,
      role,
      providerId,
      model,
      effort,
      worktreePath,
      branchName,
      promptContent,
      reuseExisting,
      forceDispatchRebind,
    } = params;

    const existingAcp = this.getWorkerSession(task.id);
    if (existingAcp) {
      await this.disposeSession(existingAcp);
    }
    const existingHeadlessId = this.headlessSessionByTask.get(task.id);
    if (existingHeadlessId) {
      const h = this.headlessSessions.get(existingHeadlessId);
      if (h) await this.disposeHeadlessSession(h);
    }

    const existingApi = this.getApiWorkerSession(task.id);
    const canReuse =
      Boolean(reuseExisting) &&
      existingApi !== undefined &&
      !existingApi.intentionalClose &&
      existingApi.providerId === providerId &&
      existingApi.role === role &&
      this.apiAgentRuntime.getSession(existingApi.id) !== undefined;

    let managed: ManagedApiSession;
    if (canReuse) {
      managed = existingApi;
      if (model !== undefined || effort !== undefined) {
        if (model !== undefined) managed.model = model;
        if (effort !== undefined) managed.effort = effort;
        this.apiAgentRuntime.updateSessionConfig(managed.id, {
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
        });
      }
    } else {
      if (existingApi) {
        await this.disposeApiSession(existingApi);
      }
      const token = this.options.tokenRegistry.issue({
        projectId: project.id,
        runId: run.id,
        taskId: task.id,
        role,
      });
      const apiState = this.apiAgentRuntime.createSession({
        role,
        providerId,
        projectId: project.id,
        runId: run.id,
        taskId: task.id,
        cwd: worktreePath,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        mcpToken: token,
      });
      managed = {
        id: apiState.id,
        role,
        providerId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        projectId: project.id,
        runId: run.id,
        taskId: task.id,
        cwd: worktreePath,
        worktreePath,
        token,
        lastEventAtMs: Date.now(),
      };
      this.apiSessions.set(managed.id, managed);
      this.apiWorkerByTask.set(task.id, managed.id);
    }

    const currentTask = this.options.sink.getSnapshot().tasks[task.id];
    if (forceDispatchRebind) {
      this.commitAndBroadcast({
        type: 'task.dispatch',
        payload: {
          taskId: task.id,
          sessionId: managed.id,
          worktreePath,
          branchName,
        },
      });
    } else if (currentTask?.status === 'READY' || currentTask?.status === 'CHANGES_REQUESTED') {
      this.commitAndBroadcast({
        type: 'task.dispatch',
        payload: {
          taskId: task.id,
          sessionId: managed.id,
          worktreePath,
          branchName,
        },
      });
      this.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId: managed.id },
      });
    } else if (currentTask?.status === 'DISPATCHED') {
      this.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId: managed.id },
      });
    }

    void this.enqueueApiWorkerTurn(managed, promptContent).catch(() => undefined);
  }

  private async launchHeadlessWorkerSession(params: {
    task: TaskCard;
    project: Project;
    run: Run;
    role: AgentRole;
    providerId: CliProviderId;
    model?: string;
    effort?: ReasoningEffort;
    worktreePath: string;
    branchName: string;
    promptContent: string;
  }): Promise<void> {
    const {
      task,
      project,
      run,
      role,
      providerId,
      model,
      effort,
      worktreePath,
      branchName,
      promptContent,
    } = params;

    const existingHeadlessId = this.headlessSessionByTask.get(task.id);
    if (existingHeadlessId) {
      const prev = this.headlessSessions.get(existingHeadlessId);
      if (prev) await this.disposeHeadlessSession(prev);
    }

    const token = this.options.tokenRegistry.issue({
      projectId: project.id,
      runId: run.id,
      taskId: task.id,
      role,
    });
    const sessionId = crypto.randomUUID();
    const managed: ManagedHeadlessSession = {
      id: sessionId,
      projectId: project.id,
      runId: run.id,
      taskId: task.id,
      providerId,
      worktreePath,
      token,
      lastEventAtMs: Date.now(),
    };

    const currentTask = this.options.sink.getSnapshot().tasks[task.id];
    if (currentTask?.status === 'READY' || currentTask?.status === 'CHANGES_REQUESTED') {
      this.commitAndBroadcast({
        type: 'task.dispatch',
        payload: {
          taskId: task.id,
          sessionId,
          worktreePath,
          branchName,
        },
      });
      this.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId },
      });
    } else if (currentTask?.status === 'DISPATCHED') {
      this.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId },
      });
    }

    this.headlessSessions.set(sessionId, managed);
    this.headlessSessionByTask.set(task.id, sessionId);

    const spawnOverride =
      !this.options.headlessCommandResolver &&
      !this.options.headlessArgsBuilder &&
      this.options.resolveSpawn
        ? this.options.resolveSpawn({
            role,
            providerId,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          })
        : undefined;

    try {
      const handle = await this.headlessRuntime.startTaskSession(
        {
          role,
          providerId,
          project,
          runId: run.id,
          task,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          cwd: worktreePath,
          mcpToken: token,
          promptText: promptContent,
        },
        {
          sessionId,
          ...(spawnOverride?.command ? { command: spawnOverride.command } : {}),
          ...(spawnOverride?.args ? { args: spawnOverride.args } : {}),
          ...(spawnOverride?.env ? { env: spawnOverride.env } : {}),
        },
      );
      managed.handle = handle;
      if (managed.intentionalClose || this.disposed) {
        await this.headlessRuntime.disposeSession(handle).catch(() => undefined);
      }
    } catch (err) {
      this.headlessSessions.delete(sessionId);
      if (this.headlessSessionByTask.get(task.id) === sessionId) {
        this.headlessSessionByTask.delete(task.id);
      }
      this.options.tokenRegistry.revoke(token);
      const latestTask = this.options.sink.getSnapshot().tasks[task.id];
      if (
        !this.disposed &&
        latestTask &&
        (latestTask.status === 'RUNNING' || latestTask.status === 'CONFLICT_RESOLVING')
      ) {
        try {
          this.commitAndBroadcast({
            type: 'task.reportError',
            payload: {
              taskId: task.id,
              kind: 'CRASH',
              message: `Failed to start headless worker (${providerId}): ${err instanceof Error ? err.message : String(err)}`,
            },
          });
        } catch {
          // ignore concurrent transition
        }
      }
      throw err;
    }
  }

  private findEffortConfigOptionId(configOptions: unknown[] | undefined): string | undefined {
    if (!Array.isArray(configOptions)) return undefined;
    for (const raw of configOptions) {
      if (!raw || typeof raw !== 'object') continue;
      const opt = raw as Record<string, unknown>;
      const id = typeof opt.id === 'string' ? opt.id : '';
      const lower = id.toLowerCase();
      const category = typeof opt.category === 'string' ? opt.category.toLowerCase() : '';
      if (lower === 'thought_level' || lower === 'reasoning_effort' || lower === 'effort') {
        return id;
      }
      if (category === 'thought_level' && id) {
        return id;
      }
    }
    return undefined;
  }

  private hasLiteralModelOption(configOptions: unknown[] | undefined, candidate: string): boolean {
    if (!Array.isArray(configOptions)) return false;
    for (const raw of configOptions) {
      if (!raw || typeof raw !== 'object') continue;
      const opt = raw as Record<string, unknown>;
      if (opt.id !== 'model' && opt.category !== 'model') continue;
      const list = Array.isArray(opt.options) ? opt.options : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        if (obj.value === candidate || obj.id === candidate) return true;
        if (Array.isArray(obj.options)) {
          for (const nested of obj.options) {
            if (nested && typeof nested === 'object') {
              const n = nested as Record<string, unknown>;
              if (n.value === candidate || n.id === candidate) return true;
            }
          }
        }
      }
    }
    return false;
  }

  private resolveModelAndEffort(
    session: ManagedAgentSession,
    model?: string,
    effort?: ReasoningEffort,
  ): { resolvedModel?: string; resolvedEffort?: ReasoningEffort } {
    let resolvedModel = model?.trim() || undefined;
    let resolvedEffort = effort;

    // Support compound IDs such as "gemini-4-neon-high" -> model="gemini-4-neon" + effort="high"
    // unless that literal string exists directly in session.configOptions.
    if (resolvedModel && !this.hasLiteralModelOption(session.configOptions, resolvedModel)) {
      const match = /^(.+)-(low|medium|high|xhigh)$/iu.exec(resolvedModel);
      if (match?.[1] && match[2]) {
        const suffix = match[2].toLowerCase();
        if ((REASONING_EFFORTS as readonly string[]).includes(suffix)) {
          resolvedModel = match[1];
          if (!resolvedEffort) {
            resolvedEffort = suffix as ReasoningEffort;
          }
        }
      }
    }

    return { resolvedModel, resolvedEffort };
  }

  private async applySessionConfigOptions(
    session: ManagedAgentSession,
    config: { model?: string; effort?: ReasoningEffort },
    options: { strict?: boolean } = {},
  ): Promise<void> {
    const { resolvedModel, resolvedEffort } = this.resolveModelAndEffort(
      session,
      config.model,
      config.effort,
    );

    if (resolvedModel) {
      let applied = false;
      let lastErr: unknown;
      try {
        const res = await session.client.setConfigOption({
          sessionId: session.acpSessionId,
          configId: 'model',
          value: resolvedModel,
        });
        if (Array.isArray(res.configOptions)) {
          session.configOptions = res.configOptions;
        }
        applied = true;
      } catch (err) {
        lastErr = err;
        try {
          await session.client.setModel({
            sessionId: session.acpSessionId,
            modelId: resolvedModel,
          });
          applied = true;
        } catch (fallbackErr) {
          lastErr = fallbackErr;
        }
      }
      if (applied) {
        session.model = resolvedModel;
      } else if (options.strict) {
        throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      }
    }

    if (resolvedEffort) {
      const effortConfigId =
        this.findEffortConfigOptionId(session.configOptions) ??
        (session.providerId === 'agy' ? 'thought_level' : undefined);
      if (effortConfigId) {
        try {
          const res = await session.client.setConfigOption({
            sessionId: session.acpSessionId,
            configId: effortConfigId,
            value: resolvedEffort,
          });
          if (Array.isArray(res.configOptions)) {
            session.configOptions = res.configOptions;
          }
          session.effort = resolvedEffort;
        } catch (err) {
          if (options.strict) {
            throw err instanceof Error ? err : new Error(String(err));
          }
        }
      } else {
        session.effort = resolvedEffort;
      }
    }
  }

  getBridgeRuntime(): ClientBridgeRuntimeAdapter {
    return this.bridgeRuntime;
  }

  listBridgeTasks(filter: { projectId?: string; runId?: string; taskId?: string } = {}): ExternalBridgeTask[] {
    return this.bridgeRuntime.listTasks(filter);
  }

  getBridgeTask(taskId: string): ExternalBridgeTask | undefined {
    return this.bridgeRuntime.getTask(taskId);
  }

  verifyBridgeTaskToken(taskId: string, token: string | undefined): boolean {
    return this.bridgeRuntime.verifyTaskToken(taskId, token);
  }

  claimBridgeTask(taskId: string): ExternalBridgeTask {
    return this.bridgeRuntime.claim(taskId);
  }

  reportBridgeProgress(taskId: string, input: { message: string; progress?: number }): void {
    this.bridgeRuntime.reportProgress(taskId, input);
  }

  async submitBridgeHandoff(
    taskId: string,
    input: { summary: string; content?: string },
  ): Promise<{ task: ExternalBridgeTask; handoffPath: string }> {
    return this.bridgeRuntime.submitHandoff(taskId, input);
  }

  notifyBridgeTaskSubmitted(taskId: string): void {
    this.bridgeRuntime.notifyTaskSubmitted(taskId);
  }

  private attachClientListeners(session: ManagedAgentSession): void {
    session.client.onUpdate((update) => {
      if (this.disposed) return;
      session.lastEventAtMs = Date.now();

      if (session.role === 'COORDINATOR') {
        if (update.kind === 'commands_updated') {
          this.commandsByRun.set(session.runId, update.commands);
          const project = this.getEffectiveProject(
            this.options.sink.getSnapshot(),
            session.projectId,
          );
          const scopeKey = `${session.providerId}::${normalizeRepoScope(project?.repoPath ?? session.cwd)}`;
          this.commandsByProviderRepo.set(scopeKey, update.commands);
        } else if (update.kind === 'usage_updated') {
          this.usageByRun.set(session.runId, {
            used: update.used,
            size: update.size,
            updatedAt: update.timestamp,
          });
        } else if (update.kind === 'config_updated') {
          session.configOptions = update.configOptions;
        }

        const activeTurn = session.activeTurnId
          ? this.activeTurnByRun.get(session.runId)
          : undefined;
        if (activeTurn && activeTurn.turnId === session.activeTurnId) {
          if (update.kind === 'assistant_delta') {
            activeTurn.assistantText += update.text;
          } else if (update.kind === 'usage_updated') {
            activeTurn.usageUsed = update.used;
            activeTurn.usageSize = update.size;
          } else {
            activeTurn.traceItems = reduceTraceUpdate(activeTurn.traceItems, update);
          }
        }
      }

      this.options.onStreamUpdate?.(update);
      const frame: ServerEvent = {
        seq: Math.max(1, this.options.sink.getSnapshot().latestSeq),
        id: crypto.randomUUID(),
        timestamp: update.timestamp,
        projectId: session.projectId,
        runId: session.runId,
        ...(session.taskId ? { taskId: session.taskId } : {}),
        type: 'agent.streamUpdate',
        payload: {
          update,
          ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
        },
      };
      this.options.broadcastEvent(frame);
    });

    session.client.onPermissionRequest((req) => {
      void this.handlePermissionRequest(session.id, req).catch(() => undefined);
    });
  }

  private async disposeSession(session: ManagedAgentSession): Promise<void> {
    session.intentionalClose = true;
    this.sessions.delete(session.id);
    if (session.acpSessionId) {
      this.sessionByAcpSession.delete(session.acpSessionId);
    }
    if (session.taskId && this.workerSessionByTask.get(session.taskId) === session.id) {
      this.workerSessionByTask.delete(session.taskId);
    }
    if (this.coordinatorByRun.get(session.runId) === session.id) {
      this.coordinatorByRun.delete(session.runId);
    }
    for (const [approvalId, pending] of this.pendingPermissions) {
      if (pending.sessionId === session.id) {
        this.pendingPermissions.delete(approvalId);
      }
    }
    this.options.tokenRegistry.revoke(session.token);
    await session.client.dispose().catch(() => undefined);
  }

  async stopTaskSession(taskId: string): Promise<void> {
    const toDispose: ManagedAgentSession[] = [];
    const trackedId = this.workerSessionByTask.get(taskId);
    if (trackedId) {
      const s = this.sessions.get(trackedId);
      if (s) toDispose.push(s);
    }
    for (const s of this.sessions.values()) {
      if (s.taskId === taskId && !toDispose.includes(s)) {
        toDispose.push(s);
      }
    }
    const headlessToDispose: ManagedHeadlessSession[] = [];
    const trackedHeadlessId = this.headlessSessionByTask.get(taskId);
    if (trackedHeadlessId) {
      const h = this.headlessSessions.get(trackedHeadlessId);
      if (h) headlessToDispose.push(h);
    }
    for (const h of this.headlessSessions.values()) {
      if (h.taskId === taskId && !headlessToDispose.includes(h)) {
        headlessToDispose.push(h);
      }
    }
    const apiToDispose: ManagedApiSession[] = [];
    const trackedApiId = this.apiWorkerByTask.get(taskId);
    if (trackedApiId) {
      const a = this.apiSessions.get(trackedApiId);
      if (a) apiToDispose.push(a);
    }
    for (const a of this.apiSessions.values()) {
      if (a.taskId === taskId && !apiToDispose.includes(a)) {
        apiToDispose.push(a);
      }
    }
    this.bridgeRuntime.closeTask(taskId);
    await Promise.all([
      ...toDispose.map((s) => this.disposeSession(s)),
      ...headlessToDispose.map((h) => this.disposeHeadlessSession(h)),
      ...apiToDispose.map((a) => this.disposeApiSession(a)),
    ]);
  }

  async cleanupRunResources(runId: string, projectId: string): Promise<void> {
    await this.handleCleanupRunWorktrees(runId, projectId);
    for (const [approvalId, pending] of this.pendingPermissions) {
      if (!this.sessions.has(pending.sessionId)) {
        this.pendingPermissions.delete(approvalId);
      }
    }
  }

  private async handleCleanupRunWorktrees(runId: string, projectId: string): Promise<void> {
    const snapshot = this.options.sink.getSnapshot();
    const run = snapshot.runs[runId];
    const project = snapshot.projects[projectId] ?? (run ? snapshot.projects[run.projectId] : undefined);
    const runTasks = Object.values(snapshot.tasks).filter((t) => t.runId === runId);
    const runSessions = this.listSessions().filter((s) => s.runId === runId);
    const runApiSessions = [...this.apiSessions.values()].filter((s) => s.runId === runId);

    const candidatePaths = new Set<string>();
    for (const task of runTasks) {
      if (task.worktreePath) candidatePaths.add(task.worktreePath);
    }
    for (const session of runSessions) {
      if (session.worktreePath) candidatePaths.add(session.worktreePath);
    }
    for (const session of runApiSessions) {
      if (session.worktreePath) candidatePaths.add(session.worktreePath);
    }
    if (project?.repoPath) {
      const defaultCoordSlot = `coord-${sanitizeAsciiSegment(runId, 18)}-${shortHash(runId, 4)}`;
      candidatePaths.add(this.options.worktreeManager.getWorktreePath(project.repoPath, defaultCoordSlot));
    }

    await Promise.all(
      runTasks.map((task) => this.stopTaskSession(task.id).catch(() => undefined)),
    );
    await Promise.all([
      ...runSessions.map((session) => this.disposeSession(session).catch(() => undefined)),
      ...runApiSessions.map((session) => this.disposeApiSession(session).catch(() => undefined)),
    ]);

    if (this.options.onCleanupRunTerminals) {
      try {
        await this.options.onCleanupRunTerminals(runId);
      } catch (err) {
        console.warn(
          `[switchboard] CLEANUP_WORKTREES terminal cleanup failed for run ${runId}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    if (!project?.repoPath) return;
    const repoResolved = path.resolve(project.repoPath);
    const wtRootResolved = path.resolve(this.options.worktreeManager.worktreeRoot);

    for (const wtPath of candidatePaths) {
      const wtResolved = path.resolve(wtPath);
      const insideRoot =
        wtResolved.startsWith(`${wtRootResolved}${path.sep}`) && wtResolved !== repoResolved;
      if (!insideRoot) continue;
      try {
        await this.options.worktreeManager.removeWorktree({
          repoPath: project.repoPath,
          worktreePath: wtResolved,
          force: true,
        });
      } catch (err) {
        console.warn(
          `[switchboard] CLEANUP_WORKTREES failed to remove ${wtResolved}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  async refreshCoordinatorWorktree(runId: string, ref: string): Promise<void> {
    const coord = this.getCoordinatorSession(runId);
    const apiCoord = this.getApiCoordinatorSession(runId);
    const projectId = coord?.projectId ?? apiCoord?.projectId;
    const worktreePath = coord?.worktreePath ?? apiCoord?.worktreePath;
    if (!projectId || !worktreePath) return;
    const project = this.options.sink.getSnapshot().projects[projectId];
    if (!project) return;
    await this.options.worktreeManager.refreshReadOnlyDetachedWorktree({
      repoPath: project.repoPath,
      worktreePath,
      ref,
    });
  }

  private runSilentWatchdogSweep(): void {
    if (this.disposed) return;
    const now = Date.now();
    const snap = this.options.sink.getSnapshot();
    for (const session of this.sessions.values()) {
      if (session.intentionalClose || this.timedOutSessions.has(session.id)) continue;
      if (session.role !== 'WORKER' && session.role !== 'CONFLICT_RESOLVER') continue;
      if (!session.taskId) continue;
      const task = snap.tasks[session.taskId];
      if (!task || task.providerId === 'trae' || this.bridgeRuntime.supports(task.providerId)) continue;
      // Strictly exclude AWAITING_APPROVAL, AWAITING_CLARIFICATION, and non-executing states
      if (task.status !== 'RUNNING' && task.status !== 'CONFLICT_RESOLVING') continue;
      const project = this.getEffectiveProject(snap, session.projectId);
      if (!project) continue;
      const timeoutMs =
        this.options.silentTimeoutOverrideMs ?? project.silentTimeoutMinutes * 60_000;
      if (timeoutMs <= 0) continue;
      if (now - session.lastEventAtMs >= timeoutMs) {
        this.timedOutSessions.add(session.id);
        session.intentionalClose = true;
        const taskId = task.id;
        const detail = `Agent session silent timeout after ${Math.round(timeoutMs)}ms without ACP updates`;
        void this.disposeSession(session)
          .then(() => {
            if (this.disposed) return;
            const latestTask = this.options.sink.getSnapshot().tasks[taskId];
            if (
              latestTask &&
              (latestTask.status === 'RUNNING' || latestTask.status === 'CONFLICT_RESOLVING')
            ) {
              try {
                this.commitAndBroadcast({
                  type: 'task.reportError',
                  payload: {
                    taskId,
                    kind: 'SILENT_TIMEOUT',
                    message: detail,
                  },
                });
              } catch {
                // ignore concurrent status transition
              }
            }
          })
          .catch(() => undefined);
      }
    }
    for (const headless of this.headlessSessions.values()) {
      if (headless.intentionalClose || this.timedOutSessions.has(headless.id)) continue;
      const task = snap.tasks[headless.taskId];
      if (!task || (task.status !== 'RUNNING' && task.status !== 'CONFLICT_RESOLVING')) continue;
      const project = this.getEffectiveProject(snap, headless.projectId);
      if (!project) continue;
      const timeoutMs =
        this.options.silentTimeoutOverrideMs ?? project.silentTimeoutMinutes * 60_000;
      if (timeoutMs <= 0) continue;
      if (now - headless.lastEventAtMs >= timeoutMs) {
        this.timedOutSessions.add(headless.id);
        headless.intentionalClose = true;
        const taskId = task.id;
        const detail = `Headless worker session silent timeout after ${Math.round(timeoutMs)}ms without updates`;
        void this.disposeHeadlessSession(headless)
          .then(() => {
            if (this.disposed) return;
            const latestTask = this.options.sink.getSnapshot().tasks[taskId];
            if (
              latestTask &&
              (latestTask.status === 'RUNNING' || latestTask.status === 'CONFLICT_RESOLVING')
            ) {
              try {
                this.commitAndBroadcast({
                  type: 'task.reportError',
                  payload: {
                    taskId,
                    kind: 'SILENT_TIMEOUT',
                    message: detail,
                  },
                });
              } catch {
                // ignore concurrent status transition
              }
            }
          })
          .catch(() => undefined);
      }
    }
    for (const apiSession of this.apiSessions.values()) {
      if (apiSession.intentionalClose || this.timedOutSessions.has(apiSession.id)) continue;
      if (apiSession.role !== 'WORKER' && apiSession.role !== 'CONFLICT_RESOLVER') continue;
      if (!apiSession.taskId) continue;
      const task = snap.tasks[apiSession.taskId];
      if (!task || (task.status !== 'RUNNING' && task.status !== 'CONFLICT_RESOLVING')) continue;
      const project = this.getEffectiveProject(snap, apiSession.projectId);
      if (!project) continue;
      const timeoutMs =
        this.options.silentTimeoutOverrideMs ?? project.silentTimeoutMinutes * 60_000;
      if (timeoutMs <= 0) continue;
      if (now - apiSession.lastEventAtMs >= timeoutMs) {
        this.timedOutSessions.add(apiSession.id);
        apiSession.intentionalClose = true;
        const taskId = task.id;
        const detail = `Built-in API worker session silent timeout after ${Math.round(timeoutMs)}ms without updates`;
        void this.disposeApiSession(apiSession)
          .then(() => {
            if (this.disposed) return;
            const latestTask = this.options.sink.getSnapshot().tasks[taskId];
            if (
              latestTask &&
              (latestTask.status === 'RUNNING' || latestTask.status === 'CONFLICT_RESOLVING')
            ) {
              try {
                this.commitAndBroadcast({
                  type: 'task.reportError',
                  payload: {
                    taskId,
                    kind: 'SILENT_TIMEOUT',
                    message: detail,
                  },
                });
              } catch {
                // ignore concurrent status transition
              }
            }
          })
          .catch(() => undefined);
      }
    }
  }

  private async spawnAcpSession(params: {
    role: AgentRole;
    project: Project;
    runId: string;
    task?: TaskCard;
    providerId: CliProviderId;
    model?: string;
    effort?: ReasoningEffort;
    cwd: string;
    mcpToken: string;
  }): Promise<ManagedAgentSession> {
    const { project, role, providerId, model, effort, cwd, mcpToken } = params;
    const spawnSpec = this.options.resolveSpawn
      ? this.options.resolveSpawn({
          role,
          providerId,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        })
      : this.defaultSpawn(providerId, model, effort);

    const internalId = crypto.randomUUID();
    const unwrapped = unwrapWindowsCmdShim(spawnSpec.command, spawnSpec.args ?? []);
    const client = this.clientFactory({
      command: unwrapped.command,
      args: unwrapped.args,
      cwd,
      env: spawnSpec.env as NodeJS.ProcessEnv | undefined,
      requestTimeoutMs: this.options.requestTimeoutMs ?? 30_000,
      clientInfo: { name: `switchboard-${role.toLowerCase()}`, version: '0.1.0' },
    });

    const session: ManagedAgentSession = {
      id: internalId,
      role,
      providerId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      projectId: project.id,
      runId: params.runId,
      ...(params.task ? { taskId: params.task.id } : {}),
      cwd,
      worktreePath: cwd,
      acpSessionId: '',
      client,
      token: mcpToken,
      systemPromptInjected: false,
      lastEventAtMs: Date.now(),
    };
    this.attachClientListeners(session);
    this.inFlightClients.add(client);

    try {
      await client.start();
      if (this.disposed) {
        throw new Error('AcpSessionRuntime disposed during session startup');
      }
      const initResult = await client.initialize();
      const mcpServers = AcpCliRuntimeAdapter.buildMcpServers(
        providerId,
        initResult,
        `${this.options.getBaseUrl()}/mcp`,
        mcpToken,
      );
      const created = await client.newSession({
        cwd,
        mcpServers,
        ...(model ? { model } : {}),
      });
      if (this.disposed) {
        throw new Error('AcpSessionRuntime disposed during session startup');
      }
      session.acpSessionId = created.sessionId;
      session.configOptions = created.configOptions;

      if (model || effort) {
        await this.applySessionConfigOptions(
          session,
          { ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
          { strict: false },
        );
      }

      if (this.disposed) {
        throw new Error('AcpSessionRuntime disposed during session startup');
      }
      this.sessions.set(internalId, session);
      this.sessionByAcpSession.set(created.sessionId, internalId);
      return session;
    } catch (err) {
      this.options.tokenRegistry.revoke(mcpToken);
      await client.dispose().catch(() => undefined);
      throw err;
    } finally {
      this.inFlightClients.delete(client);
    }
  }

  private async buildCoordinatorSystemPrompt(rawProject: Project, runId: string): Promise<string> {
    const snap = this.options.sink.getSnapshot();
    const project = resolveEffectiveProject(rawProject, snap.strategies);
    const run = snap.runs[runId];
    const availableProviders =
      project.availableProviders && project.availableProviders.length > 0
        ? project.availableProviders
        : [...CLI_PROVIDER_IDS];

    const coordProvider =
      project.coordinatorProvider ?? project.roleBindings.COORDINATOR?.providerId ?? 'agy';
    const coordModel =
      run?.coordinatorModel ??
      project.coordinatorModel ??
      project.roleBindings.COORDINATOR?.model;
    const coordEffort =
      run?.coordinatorEffort ??
      project.coordinatorEffort ??
      project.roleBindings.COORDINATOR?.effort;

    let catalogList: ProviderCatalogEntry[] = [];
    if (this.options.getProviderCatalog) {
      try {
        catalogList = await this.options.getProviderCatalog();
      } catch {
        catalogList = [];
      }
    }

    let healthList: ProviderHealth[] = [];
    if (catalogList.length === 0 && this.options.getProviderHealth) {
      try {
        healthList = await this.options.getProviderHealth();
      } catch {
        healthList = [];
      }
    }

    const providerLines: string[] = [];
    for (const pid of availableProviders) {
      const cat = catalogList.find((c) => c.providerId === pid);
      const allowedWhitelist = project.allowedModelsByProvider?.[pid];

      if (cat) {
        const statusStr = cat.available
          ? `可用 (${cat.version ?? 'unknown'})`
          : `不可用 (${cat.error ?? 'not found'})`;
        const effortsStr =
          cat.supportedEfforts.length > 0
            ? ` | 支持思考强度: ${cat.supportedEfforts.join('/')}`
            : '';
        providerLines.push(`- ${pid}: ${statusStr}${effortsStr}`);

        const candidateModels =
          allowedWhitelist && allowedWhitelist.length > 0
            ? allowedWhitelist.map(
                (mid) =>
                  cat.models.find((m) => m.id === mid) ?? {
                    id: mid,
                    name: mid,
                    locked: false,
                    recommendedDefaultAllowed: true,
                  },
              )
            : cat.models;

        if (candidateModels.length > 0) {
          const whitelistLabel =
            allowedWhitelist && allowedWhitelist.length > 0
              ? '允许白名单模型'
              : '探测可用模型';
          providerLines.push(`  ${whitelistLabel}:`);
          for (const m of candidateModels) {
            const parts = [`${m.id} (${m.name})`];
            if (m.aihotRank !== undefined && m.aihotScore !== undefined) {
              parts.push(`AIHOT 编程榜 #${m.aihotRank} (${m.aihotScore}分)`);
            }
            if (m.creditLabel) {
              parts.push(`倍率: ${m.creditLabel}`);
            } else if (m.creditMultiplier !== undefined) {
              parts.push(`倍率: ${m.creditMultiplier}x Credit`);
            }
            providerLines.push(`  * ${parts.join(' | ')}`);
          }
        }
      } else {
        const h = healthList.find((item) => item.providerId === pid);
        const statusStr = h
          ? h.available
            ? `可用 (${h.version ?? 'unknown'})`
            : `不可用 (${h.error ?? 'not found'})`
          : '未探测';
        const whitelistSuffix =
          allowedWhitelist && allowedWhitelist.length > 0
            ? ` | 允许模型白名单: [${allowedWhitelist.join(', ')}]`
            : '';
        providerLines.push(`- ${pid}: ${statusStr}${whitelistSuffix}`);
      }
    }

    return [
      '[Switchboard 总控系统指令]',
      `项目：${project.name} (projectId=${project.id}, runId=${runId})`,
      `当前总控配置：CLI=${coordProvider}${coordModel ? ` | 模型=${coordModel}` : ''}${coordEffort ? ` | 思考强度=${coordEffort}` : ''}`,
      `项目可用 CLI 集合、允许模型白名单及 AIHOT 编程榜性价比参考：\n${providerLines.join('\n')}`,
      `自动批准计划 (autoApprovePlan)：${project.autoApprovePlan ? '开启（建卡后立即自动派发）' : '关闭（建卡后停留在 DRAFT 等待人类确认）'}`,
      '你必须严格遵守以下工作流规则：',
      '1. 你处于只读独立 detached Worktree 中，严禁越权直接修改业务代码或执行 git push。',
      '2. 拆解任务时必须调用 MCP 工具 `board_create_tasks`，每张卡的 `providerId` 必须在可用 CLI 集合内；若该项目配置了模型白名单，所选 `model` 必须严格落在白名单内（越界会被系统硬拦截）。请综合任务难度、AIHOT 编程榜评分与 Credit 倍率为每张卡选择性价比最优的 `providerId`、`model`、`effort`（low/medium/high/xhigh），并在 `routingReason` 中说明理由。调用 `board_create_tasks` 时无需传入 `runId`，系统自动绑定当前 Run；若选派 `trae`（桌面端合规桥接），只需设置 `providerId: "trae"`（可省略 `model` 或使用 `trae-desktop-default`），派发后由人类在 TRAE 桌面端认领并提交交接单。',
      '3. 收到 Worker 澄清请求时，调用 MCP 工具 `task_answer_clarification` 回答或升级给人类。',
      '4. Worker 完成实现并通过验证命令后，系统会向你投递审查包，你必须亲自审查并调用 MCP 工具 `review_submit_verdict` 裁决 `PASS` 或 `REQUEST_CHANGES`（可附 comments，必要时可在白名单内指定 `reassignProviderId` / `reassignModel` / `reassignEffort` 换引擎或升级模型/思考强度返工）。',
      '5. 全部任务合入集成分支后，向人类清晰汇报最终检查点验收摘要。',
    ].join('\n');
  }

  private enqueueCoordinatorWork<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.coordinatorQueues.get(runId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed) {
          throw new Error('AcpSessionRuntime has been disposed');
        }
        return fn();
      });
    const tracked = next
      .catch(() => undefined)
      .finally(() => {
        if (this.coordinatorQueues.get(runId) === tracked) {
          this.coordinatorQueues.delete(runId);
        }
      });
    this.coordinatorQueues.set(runId, tracked);
    return next;
  }

  private enqueueCoordinatorTurn<T>(
    runId: string,
    fn: (session: ManagedAgentSession) => Promise<T>,
  ): Promise<T> {
    return this.enqueueCoordinatorWork(runId, async () => {
      const session = await this.ensureCoordinatorSession(runId);
      return fn(session);
    });
  }

  private enqueueWorkerPrompt(session: ManagedAgentSession, content: string): Promise<void> {
    const prev = this.workerQueues.get(session.id) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed || session.intentionalClose || !session.client.isRunning) return;
        session.lastEventAtMs = Date.now();
        try {
          await session.client.prompt({ sessionId: session.acpSessionId, content });
        } catch (err) {
          if (this.disposed || session.intentionalClose) return;
          await this.handleWorkerUnexpectedExit(session, err);
        }
      });
    const tracked = next
      .catch(() => undefined)
      .finally(() => {
        if (this.workerQueues.get(session.id) === tracked) {
          this.workerQueues.delete(session.id);
        }
      });
    this.workerQueues.set(session.id, tracked);
    return next;
  }

  private async handleWorkerUnexpectedExit(
    session: ManagedAgentSession,
    err: unknown,
  ): Promise<void> {
    if (this.disposed || session.intentionalClose || !session.taskId) return;
    const taskId = session.taskId;
    const currentTask = this.options.sink.getSnapshot().tasks[taskId];
    if (
      !currentTask ||
      (currentTask.status !== 'RUNNING' && currentTask.status !== 'CONFLICT_RESOLVING')
    ) {
      return;
    }
    session.intentionalClose = true;
    const message = err instanceof Error ? err.message : String(err);
    await this.disposeSession(session);
    if (this.disposed) return;
    const latestTask = this.options.sink.getSnapshot().tasks[taskId];
    if (
      latestTask &&
      (latestTask.status === 'RUNNING' || latestTask.status === 'CONFLICT_RESOLVING')
    ) {
      try {
        this.commitAndBroadcast({
          type: 'task.reportError',
          payload: {
            taskId,
            kind: 'CRASH',
            message: `Worker ACP session exited unexpectedly: ${message}`,
          },
        });
      } catch {
        // ignore concurrent transition
      }
    }
  }

  private async promptCoordinatorSession(
    session: ManagedAgentSession,
    content: string,
  ): Promise<{ sessionId: string; acpSessionId: string; stopReason: string }> {
    let fullContent = content;
    if (!session.systemPromptInjected) {
      const snap = this.options.sink.getSnapshot();
      const project = this.getEffectiveProject(snap, session.projectId);
      if (project) {
        const sysPrompt = await this.buildCoordinatorSystemPrompt(project, session.runId);
        fullContent = `${sysPrompt}\n\n---\n\n${content}`;
      }
      session.systemPromptInjected = true;
    }
    const res = await session.client.prompt({
      sessionId: session.acpSessionId,
      content: fullContent,
    });
    return {
      sessionId: session.id,
      acpSessionId: session.acpSessionId,
      stopReason: res.stopReason,
    };
  }

  async ensureCoordinatorSession(runId: string): Promise<ManagedAgentSession> {
    const existingId = this.coordinatorByRun.get(runId);
    if (existingId) {
      const existing = this.sessions.get(existingId);
      if (existing && existing.client.isRunning) return existing;
    }

    const snapshot = this.options.sink.getSnapshot();
    const run = snapshot.runs[runId];
    if (!run) throw new Error(`Run not found: ${runId}`);
    const project = this.getEffectiveProject(snapshot, run.projectId);
    if (!project) throw new Error(`Project not found for run: ${run.projectId}`);

    const baseRef = run.integrationBranch ?? run.baseBranch;
    if (run.integrationBranch) {
      await this.options.worktreeManager.ensureIntegrationBranch({
        repoPath: project.repoPath,
        branchName: run.integrationBranch,
        baseBranch: run.baseBranch,
      });
    }
    const wt = await this.options.worktreeManager.createReadOnlyDetachedWorktree({
      repoPath: project.repoPath,
      runId: run.id,
      ref: baseRef,
    });

    const token = this.options.tokenRegistry.issue({
      projectId: project.id,
      runId: run.id,
      role: 'COORDINATOR',
    });
    const binding = project.roleBindings.COORDINATOR;
    const providerId = project.coordinatorProvider ?? binding?.providerId ?? 'agy';
    const model = run.coordinatorModel ?? project.coordinatorModel ?? binding?.model;
    const effort = run.coordinatorEffort ?? project.coordinatorEffort ?? binding?.effort;
    const session = await this.spawnAcpSession({
      role: 'COORDINATOR',
      project,
      runId: run.id,
      providerId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      cwd: wt.worktreePath,
      mcpToken: token,
    });
    this.coordinatorByRun.set(run.id, session.id);
    return session;
  }

  async updateCoordinatorConfig(
    runId: string,
    config: { coordinatorModel?: string; coordinatorEffort?: ReasoningEffort },
  ): Promise<UpdateCoordinatorConfigResult> {
    this.commitAndBroadcast({
      type: 'run.updateCoordinatorConfig',
      payload: {
        runId,
        ...(config.coordinatorModel ? { coordinatorModel: config.coordinatorModel } : {}),
        ...(config.coordinatorEffort ? { coordinatorEffort: config.coordinatorEffort } : {}),
      },
    });

    const updatedRun = this.options.sink.getSnapshot().runs[runId];
    const existingApi = this.getApiCoordinatorSession(runId);
    if (existingApi && !existingApi.intentionalClose) {
      if (config.coordinatorModel !== undefined) existingApi.model = config.coordinatorModel;
      if (config.coordinatorEffort !== undefined) existingApi.effort = config.coordinatorEffort;
      this.apiAgentRuntime.updateSessionConfig(existingApi.id, {
        ...(config.coordinatorModel ? { model: config.coordinatorModel } : {}),
        ...(config.coordinatorEffort ? { effort: config.coordinatorEffort } : {}),
      });
      return {
        runId,
        ...(updatedRun?.coordinatorModel ? { coordinatorModel: updatedRun.coordinatorModel } : {}),
        ...(updatedRun?.coordinatorEffort ? { coordinatorEffort: updatedRun.coordinatorEffort } : {}),
        appliedLive: true,
        restartedSession: false,
        sessionId: existingApi.id,
      };
    }
    const existing = this.getCoordinatorSession(runId);
    if (!existing || !existing.client.isRunning) {
      return {
        runId,
        ...(updatedRun?.coordinatorModel ? { coordinatorModel: updatedRun.coordinatorModel } : {}),
        ...(updatedRun?.coordinatorEffort ? { coordinatorEffort: updatedRun.coordinatorEffort } : {}),
        appliedLive: false,
      };
    }

    const liveResult = await this.enqueueCoordinatorTurn(runId, async (session) => {
      const needsRestartForEffort =
        Boolean(config.coordinatorEffort) &&
        config.coordinatorEffort !== session.effort &&
        session.providerId !== 'agy' &&
        !this.findEffortConfigOptionId(session.configOptions);

      if (needsRestartForEffort) {
        await this.disposeSession(session);
        const fresh = await this.ensureCoordinatorSession(runId);
        return { restartedSession: true, sessionId: fresh.id };
      }

      await this.applySessionConfigOptions(
        session,
        {
          ...(config.coordinatorModel ? { model: config.coordinatorModel } : {}),
          ...(config.coordinatorEffort ? { effort: config.coordinatorEffort } : {}),
        },
        { strict: false },
      );
      return { restartedSession: false, sessionId: session.id };
    });

    return {
      runId,
      ...(updatedRun?.coordinatorModel ? { coordinatorModel: updatedRun.coordinatorModel } : {}),
      ...(updatedRun?.coordinatorEffort ? { coordinatorEffort: updatedRun.coordinatorEffort } : {}),
      appliedLive: true,
      restartedSession: liveResult.restartedSession,
      sessionId: liveResult.sessionId,
    };
  }

  private async runCoordinatorTurn(params: {
    runId: string;
    origin: CoordinatorTurnOrigin;
    userPrompt: string;
    promptContent: string;
  }): Promise<CoordinatorPromptTurnResult> {
    const snap = this.options.sink.getSnapshot();
    const run = snap.runs[params.runId];
    if (!run) throw new Error(`Run not found: ${params.runId}`);
    const project = this.getEffectiveProject(snap, run.projectId);
    if (!project) throw new Error(`Project not found for run: ${run.projectId}`);

    const liveSession = this.getCoordinatorSession(run.id);
    const liveApiSession = this.getApiCoordinatorSession(run.id);
    const binding = project.roleBindings.COORDINATOR;
    const providerId: CliProviderId =
      liveSession?.providerId ??
      liveApiSession?.providerId ??
      project.coordinatorProvider ??
      binding?.providerId ??
      'agy';
    const model =
      run.coordinatorModel ??
      liveSession?.model ??
      liveApiSession?.model ??
      project.coordinatorModel ??
      binding?.model;
    const effort =
      run.coordinatorEffort ??
      liveSession?.effort ??
      liveApiSession?.effort ??
      project.coordinatorEffort ??
      binding?.effort;

    const turnId = crypto.randomUUID();
    this.commitAndBroadcast({
      type: 'coordinator.startTurn',
      payload: {
        turnId,
        runId: run.id,
        origin: params.origin,
        userPrompt: params.userPrompt,
        providerId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      },
    });

    const activeTurn: ActiveCoordinatorTurn = {
      turnId,
      runId: run.id,
      assistantText: '',
      traceItems: [],
      cancelled: false,
    };
    if (!this.activeTurnByRun.has(run.id)) {
      this.activeTurnByRun.set(run.id, activeTurn);
    }

    return this.enqueueCoordinatorWork(run.id, async () => {
      this.activeTurnByRun.set(run.id, activeTurn);
      let session: ManagedAgentSession | undefined;
      let apiSession: ManagedApiSession | undefined;
      try {
        if (activeTurn.cancelled) {
          this.commitAndBroadcast({
            type: 'coordinator.finishTurn',
            payload: {
              turnId,
              runId: run.id,
              status: 'CANCELLED',
              assistantText: activeTurn.assistantText,
              traceItems: activeTurn.traceItems,
              stopReason: 'cancelled',
              ...(activeTurn.usageUsed !== undefined ? { usageUsed: activeTurn.usageUsed } : {}),
              ...(activeTurn.usageSize !== undefined ? { usageSize: activeTurn.usageSize } : {}),
            },
          });
          const turn = this.options.sink.getSnapshot().coordinatorTurns?.[turnId]!;
          return {
            turnId,
            sessionId: '',
            acpSessionId: '',
            stopReason: 'cancelled',
            turn,
          };
        }

        if (isApiProviderId(providerId)) {
          apiSession = await this.ensureApiCoordinatorSession(run.id);
          if (activeTurn.cancelled) {
            this.commitAndBroadcast({
              type: 'coordinator.finishTurn',
              payload: {
                turnId,
                runId: run.id,
                status: 'CANCELLED',
                assistantText: activeTurn.assistantText,
                traceItems: activeTurn.traceItems,
                stopReason: 'cancelled',
                ...(activeTurn.usageUsed !== undefined ? { usageUsed: activeTurn.usageUsed } : {}),
                ...(activeTurn.usageSize !== undefined ? { usageSize: activeTurn.usageSize } : {}),
              },
            });
            const turn = this.options.sink.getSnapshot().coordinatorTurns?.[turnId]!;
            return {
              turnId,
              sessionId: apiSession.id,
              acpSessionId: apiSession.id,
              stopReason: 'cancelled',
              turn,
            };
          }

          apiSession.activeTurnId = turnId;
          let systemPrompt: string | undefined;
          if (!apiSession.systemPromptInjected) {
            const latestSnap = this.options.sink.getSnapshot();
            const latestProj = this.getEffectiveProject(latestSnap, apiSession.projectId);
            if (latestProj) {
              systemPrompt = await this.buildCoordinatorSystemPrompt(latestProj, apiSession.runId);
            }
            apiSession.systemPromptInjected = true;
          }

          const apiRes = await this.apiAgentRuntime.runTurn(apiSession.id, params.promptContent, {
            ...(systemPrompt !== undefined ? { systemPrompt } : {}),
            permissionMode: project.permissionMode,
            commandWhitelist: project.commandWhitelist,
            defaultBaseBranch: project.defaultBaseBranch,
          });
          const stopReasonLower = (apiRes.stopReason ?? '').toLowerCase();
          const isCancelled =
            activeTurn.cancelled ||
            stopReasonLower === 'cancelled' ||
            stopReasonLower === 'canceled';
          const finalText = activeTurn.assistantText || apiRes.assistantText;

          this.commitAndBroadcast({
            type: 'coordinator.finishTurn',
            payload: {
              turnId,
              runId: run.id,
              status: isCancelled ? 'CANCELLED' : 'COMPLETED',
              assistantText: finalText,
              traceItems: activeTurn.traceItems,
              stopReason: apiRes.stopReason,
              ...(activeTurn.usageUsed !== undefined
                ? { usageUsed: activeTurn.usageUsed }
                : apiRes.usageUsed !== undefined
                  ? { usageUsed: apiRes.usageUsed }
                  : {}),
              ...(activeTurn.usageSize !== undefined
                ? { usageSize: activeTurn.usageSize }
                : apiRes.usageSize !== undefined
                  ? { usageSize: apiRes.usageSize }
                  : {}),
            },
          });
          const turn = this.options.sink.getSnapshot().coordinatorTurns?.[turnId]!;
          return {
            turnId,
            sessionId: apiSession.id,
            acpSessionId: apiSession.id,
            stopReason: apiRes.stopReason,
            turn,
          };
        }

        session = await this.ensureCoordinatorSession(run.id);
        if (activeTurn.cancelled) {
          this.commitAndBroadcast({
            type: 'coordinator.finishTurn',
            payload: {
              turnId,
              runId: run.id,
              status: 'CANCELLED',
              assistantText: activeTurn.assistantText,
              traceItems: activeTurn.traceItems,
              stopReason: 'cancelled',
              ...(activeTurn.usageUsed !== undefined ? { usageUsed: activeTurn.usageUsed } : {}),
              ...(activeTurn.usageSize !== undefined ? { usageSize: activeTurn.usageSize } : {}),
            },
          });
          const turn = this.options.sink.getSnapshot().coordinatorTurns?.[turnId]!;
          return {
            turnId,
            sessionId: session.id,
            acpSessionId: session.acpSessionId,
            stopReason: 'cancelled',
            turn,
          };
        }

        session.activeTurnId = turnId;
        const res = await this.promptCoordinatorSession(session, params.promptContent);
        const stopReasonLower = (res.stopReason ?? '').toLowerCase();
        const isCancelled =
          activeTurn.cancelled ||
          stopReasonLower === 'cancelled' ||
          stopReasonLower === 'canceled';

        this.commitAndBroadcast({
          type: 'coordinator.finishTurn',
          payload: {
            turnId,
            runId: run.id,
            status: isCancelled ? 'CANCELLED' : 'COMPLETED',
            assistantText: activeTurn.assistantText,
            traceItems: activeTurn.traceItems,
            stopReason: res.stopReason,
            ...(activeTurn.usageUsed !== undefined ? { usageUsed: activeTurn.usageUsed } : {}),
            ...(activeTurn.usageSize !== undefined ? { usageSize: activeTurn.usageSize } : {}),
          },
        });
        const turn = this.options.sink.getSnapshot().coordinatorTurns?.[turnId]!;
        return {
          turnId,
          sessionId: res.sessionId,
          acpSessionId: res.acpSessionId,
          stopReason: res.stopReason,
          turn,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (!this.disposed) {
          if (activeTurn.cancelled) {
            this.commitAndBroadcast({
              type: 'coordinator.finishTurn',
              payload: {
                turnId,
                runId: run.id,
                status: 'CANCELLED',
                assistantText: activeTurn.assistantText,
                traceItems: activeTurn.traceItems,
                stopReason: 'cancelled',
                ...(activeTurn.usageUsed !== undefined
                  ? { usageUsed: activeTurn.usageUsed }
                  : {}),
                ...(activeTurn.usageSize !== undefined
                  ? { usageSize: activeTurn.usageSize }
                  : {}),
              },
            });
          } else {
            this.commitAndBroadcast({
              type: 'coordinator.finishTurn',
              payload: {
                turnId,
                runId: run.id,
                status: 'ERROR',
                assistantText: activeTurn.assistantText,
                traceItems: activeTurn.traceItems,
                errorMessage: errMsg,
                ...(activeTurn.usageUsed !== undefined
                  ? { usageUsed: activeTurn.usageUsed }
                  : {}),
                ...(activeTurn.usageSize !== undefined
                  ? { usageSize: activeTurn.usageSize }
                  : {}),
              },
            });
          }
        }
        throw err;
      } finally {
        if (session && session.activeTurnId === turnId) {
          session.activeTurnId = undefined;
        }
        if (apiSession && apiSession.activeTurnId === turnId) {
          apiSession.activeTurnId = undefined;
        }
        if (this.activeTurnByRun.get(run.id) === activeTurn) {
          this.activeTurnByRun.delete(run.id);
        }
      }
    });
  }

  async sendCoordinatorPrompt(
    runId: string,
    text: string,
  ): Promise<CoordinatorPromptTurnResult> {
    const prompt = text.trim();
    if (!prompt) throw new Error('Coordinator prompt must not be empty');
    return this.runCoordinatorTurn({
      runId,
      origin: 'USER',
      userPrompt: prompt,
      promptContent: prompt,
    });
  }

  async cancelCoordinatorTurn(runId: string): Promise<CoordinatorCancelResult> {
    const activeTurn = this.activeTurnByRun.get(runId);
    const session = this.getCoordinatorSession(runId);
    const apiSession = this.getApiCoordinatorSession(runId);
    const hasActiveAcp = Boolean(session && session.client.isRunning);
    const hasActiveApi = Boolean(apiSession && !apiSession.intentionalClose);
    if (!activeTurn && !hasActiveAcp && !hasActiveApi) {
      return { cancelled: false };
    }
    if (activeTurn) {
      activeTurn.cancelled = true;
    }
    if (session && session.client.isRunning && session.acpSessionId) {
      await session.client.cancel({ sessionId: session.acpSessionId }).catch(() => undefined);
    }
    const apiCancelled = apiSession ? this.apiAgentRuntime.cancelSession(apiSession.id) : false;
    return {
      cancelled: Boolean(activeTurn || hasActiveAcp || apiCancelled),
      ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
    };
  }

  async resetCoordinatorSession(
    runId: string,
    reason?: string,
  ): Promise<CoordinatorResetResult> {
    const snap = this.options.sink.getSnapshot();
    if (!snap.runs[runId]) {
      throw new Error(`Run not found: ${runId}`);
    }

    const activeTurn = this.activeTurnByRun.get(runId);
    if (activeTurn) {
      activeTurn.cancelled = true;
    }

    const session = this.getCoordinatorSession(runId);
    if (session) {
      if (activeTurn && session.client.isRunning && session.acpSessionId) {
        await session.client.cancel({ sessionId: session.acpSessionId }).catch(() => undefined);
      }
      await this.disposeSession(session);
    }
    const apiSession = this.getApiCoordinatorSession(runId);
    if (apiSession) {
      this.apiAgentRuntime.cancelSession(apiSession.id);
      await this.disposeApiSession(apiSession);
    }

    const prevQueue = this.coordinatorQueues.get(runId);
    if (prevQueue) {
      await prevQueue.catch(() => undefined);
    }

    this.usageByRun.delete(runId);
    this.commandsByRun.delete(runId);

    const events = this.commitAndBroadcast({
      type: 'coordinator.resetSession',
      payload: {
        runId,
        ...(reason?.trim() ? { reason: reason.trim() } : {}),
      },
    });
    const resetEvent = events.find((e) => e.type === 'coordinator.turnFinished');
    const turn =
      resetEvent && resetEvent.type === 'coordinator.turnFinished'
        ? resetEvent.payload.turn
        : undefined;
    return {
      reset: true,
      runId,
      ...(turn ? { turn } : {}),
    };
  }

  getCoordinatorMeta(runId: string): CoordinatorMetaResult {
    const session = this.getCoordinatorSession(runId);
    const apiSession = this.getApiCoordinatorSession(runId);
    const sessionActive = Boolean(
      (session && session.client.isRunning) ||
        (apiSession && !apiSession.intentionalClose && this.apiAgentRuntime.getSession(apiSession.id)),
    );
    const activeTurn = this.activeTurnByRun.get(runId);
    const usage = this.usageByRun.get(runId);

    const seenNames = new Set<string>();
    const commands: AcpSlashCommand[] = [];
    for (const cmd of BUILTIN_COORDINATOR_COMMANDS) {
      const key = cmd.name.replace(/^\/+/, '').toLowerCase();
      seenNames.add(key);
      commands.push({ ...cmd });
    }
    for (const cmd of this.resolveCoordinatorAcpCommands(runId) ?? []) {
      const key = cmd.name.replace(/^\/+/, '').toLowerCase();
      if (!key || seenNames.has(key)) continue;
      seenNames.add(key);
      commands.push({ ...cmd, source: 'acp' });
    }

    return {
      runId,
      sessionActive,
      ...(activeTurn ? { activeTurnId: activeTurn.turnId } : {}),
      commands,
      ...(usage ? { usage } : {}),
    };
  }

  private resolveCoordinatorAcpCommands(runId: string): AcpSlashCommand[] | undefined {
    const byRun = this.commandsByRun.get(runId);
    if (byRun !== undefined) return byRun;
    const snapshot = this.options.sink.getSnapshot();
    const run = snapshot.runs[runId];
    if (!run) return undefined;
    const project = this.getEffectiveProject(snapshot, run.projectId);
    if (!project) return undefined;
    const providerId =
      project.coordinatorProvider ?? project.roleBindings.COORDINATOR?.providerId ?? 'agy';
    const scopeKey = `${providerId}::${normalizeRepoScope(project.repoPath)}`;
    const byRepo = this.commandsByProviderRepo.get(scopeKey);
    if (byRepo !== undefined) return byRepo;
    const catalog = this.options.getCachedProviderCatalog?.();
    return catalog?.find((entry) => entry.providerId === providerId)?.commands;
  }

  async ensureCoordinatorCommandsLoaded(runId: string): Promise<void> {
    if (this.disposed || this.commandsByRun.has(runId)) return;
    const snapshot = this.options.sink.getSnapshot();
    const run = snapshot.runs[runId];
    if (!run) return;
    const project = this.getEffectiveProject(snapshot, run.projectId);
    if (!project) return;

    const binding = project.roleBindings.COORDINATOR;
    const providerId = project.coordinatorProvider ?? binding?.providerId ?? 'agy';
    const scopeKey = `${providerId}::${normalizeRepoScope(project.repoPath)}`;
    if (this.commandsByProviderRepo.has(scopeKey)) return;
    if (isApiProviderId(providerId) || providerId === 'trae') return;
    const cachedEntry = this.options
      .getCachedProviderCatalog?.()
      ?.find((entry) => entry.providerId === providerId);
    if (
      cachedEntry?.runtimeKind === 'headless-cli' ||
      cachedEntry?.runtimeKind === 'client-bridge' ||
      cachedEntry?.runtimeKind === 'api-agent'
    ) {
      return;
    }

    const existingProbe = this.inFlightCommandProbes.get(scopeKey);
    if (existingProbe) return existingProbe;

    const model = run.coordinatorModel ?? project.coordinatorModel ?? binding?.model;
    const effort = run.coordinatorEffort ?? project.coordinatorEffort ?? binding?.effort;
    const probePromise = Promise.resolve().then(async () => {
      let client: AcpClient | undefined;
      let timer: NodeJS.Timeout | undefined;
      let unsubscribe: (() => void) | undefined;
      try {
        const spawnSpec = this.options.resolveSpawn
          ? this.options.resolveSpawn({
              role: 'COORDINATOR',
              providerId,
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            })
          : this.defaultSpawn(providerId, model, effort);
        const unwrapped = unwrapWindowsCmdShim(spawnSpec.command, spawnSpec.args ?? []);
        client = this.clientFactory({
          command: unwrapped.command,
          args: unwrapped.args,
          cwd: project.repoPath,
          env: spawnSpec.env as NodeJS.ProcessEnv | undefined,
          requestTimeoutMs: this.options.requestTimeoutMs ?? 30_000,
          clientInfo: { name: 'switchboard-command-probe', version: '0.1.0' },
        });
        const probeClient = client;
        this.inFlightClients.add(probeClient);

        let commands: AcpSlashCommand[] | undefined;
        let resolveReceived!: () => void;
        const received = new Promise<void>((resolve) => {
          resolveReceived = resolve;
        });
        unsubscribe = probeClient.onUpdate((update) => {
          if (update.kind === 'commands_updated' && commands === undefined) {
            commands = update.commands;
            resolveReceived();
          }
        });

        await probeClient.start();
        if (this.disposed) return;
        await probeClient.initialize();
        await probeClient.newSession({ cwd: project.repoPath, mcpServers: [] });
        if (commands === undefined) {
          await Promise.race([
            received,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 600);
            }),
          ]);
        }
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (commands !== undefined && !this.disposed) {
          this.commandsByProviderRepo.set(scopeKey, commands);
          this.broadcastProbeCommands(providerId, project.repoPath, commands);
        }
      } catch {
        // Best-effort read-only command probe; never affects coordinator sessions.
      } finally {
        if (timer) clearTimeout(timer);
        unsubscribe?.();
        if (client) {
          await client.dispose().catch(() => undefined);
          this.inFlightClients.delete(client);
        }
      }
    }).catch(() => undefined);

    this.inFlightCommandProbes.set(scopeKey, probePromise);
    try {
      await probePromise;
    } finally {
      if (this.inFlightCommandProbes.get(scopeKey) === probePromise) {
        this.inFlightCommandProbes.delete(scopeKey);
      }
    }
  }

  private broadcastProbeCommands(
    providerId: CliProviderId,
    repoPath: string,
    commands: AcpSlashCommand[],
  ): void {
    const snapshot = this.options.sink.getSnapshot();
    const targetScope = normalizeRepoScope(repoPath);
    const update: AcpNormalizedUpdate = {
      sessionId: `command-probe-${crypto.randomUUID()}`,
      kind: 'commands_updated',
      commands,
      timestamp: new Date().toISOString(),
    };
    for (const target of Object.values(snapshot.runs)) {
      if (target.status === 'MERGED' || target.status === 'DONE') continue;
      if (this.commandsByRun.has(target.id)) continue;
      const targetProject = this.getEffectiveProject(snapshot, target.projectId);
      if (!targetProject) continue;
      const targetProvider =
        targetProject.coordinatorProvider ??
        targetProject.roleBindings.COORDINATOR?.providerId ??
        'agy';
      if (targetProvider !== providerId) continue;
      if (normalizeRepoScope(targetProject.repoPath) !== targetScope) continue;
      this.options.broadcastEvent({
        seq: Math.max(1, snapshot.latestSeq),
        id: crypto.randomUUID(),
        timestamp: update.timestamp,
        projectId: target.projectId,
        runId: target.id,
        type: 'agent.streamUpdate',
        payload: { update },
      });
    }
  }

  private getLatestReviewCycle(taskId: string): ReviewCycle | undefined {
    const cycles = Object.values(this.options.sink.getSnapshot().reviewCycles).filter(
      (c) => c.taskId === taskId,
    );
    cycles.sort((a, b) => b.cycleNumber - a.cycleNumber);
    return cycles[0];
  }

  private formatReviewFeedback(cycle: ReviewCycle | undefined): string {
    if (!cycle) return '';
    const lines = [
      `总控第 ${cycle.cycleNumber} 轮审查意见：${cycle.summary ?? '请根据审查意见修改'}`,
    ];
    if (cycle.comments.length > 0) {
      lines.push('逐行审查评论：');
      for (const c of cycle.comments) {
        const loc = c.line ? `${c.filePath}:${c.line}` : c.filePath;
        lines.push(`- [${c.severity}] ${loc}: ${c.body}`);
      }
    }
    return lines.join('\n');
  }

  private async handleDispatchWorker(effect: {
    projectId: string;
    runId: string;
    taskId: string;
    reason: 'PLAN_APPROVED' | 'UPSTREAM_INTEGRATED' | 'CHANGES_REQUESTED' | 'RESUMED' | 'CRASH_RECOVERY';
    reassignProviderId?: CliProviderId;
    reassignModel?: string;
    reassignEffort?: ReasoningEffort;
  }): Promise<void> {
    if (this.disposed) return;
    const snapshot = this.options.sink.getSnapshot();
    const task = snapshot.tasks[effect.taskId];
    const project = this.getEffectiveProject(snapshot, effect.projectId);
    const run = snapshot.runs[effect.runId];
    if (!task || !project || !run) {
      throw new Error(`DISPATCH_WORKER missing project/run/task for ${effect.taskId}`);
    }

    const isRework = effect.reason === 'CHANGES_REQUESTED';
    const isResumed = effect.reason === 'RESUMED';
    const isCrashRecovery = effect.reason === 'CRASH_RECOVERY';
    if (
      task.status !== 'READY' &&
      task.status !== 'CHANGES_REQUESTED' &&
      !((isResumed || isCrashRecovery) && (task.status === 'RUNNING' || task.status === 'CONFLICT_RESOLVING'))
    ) {
      return;
    }

    const targetProviderId: CliProviderId =
      effect.reassignProviderId ??
      task.providerId ??
      project.roleBindings.WORKER?.providerId ??
      project.availableProviders?.[0] ??
      'agy';
    const workerBindingMatches = project.roleBindings.WORKER?.providerId === targetProviderId;
    const model =
      effect.reassignModel ??
      task.model ??
      (workerBindingMatches ? project.roleBindings.WORKER?.model : undefined);
    const effort: ReasoningEffort | undefined =
      effect.reassignEffort ??
      task.effort ??
      (workerBindingMatches ? project.roleBindings.WORKER?.effort : undefined);

    if (this.bridgeRuntime.supports(targetProviderId)) {
      await this.bridgeRuntime.dispatchWorker({
        task,
        project,
        run,
        reason: effect.reason,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
      return;
    }

    let promptContent: string;
    if (isCrashRecovery) {
      promptContent = [
        `[进程崩溃自动恢复] 任务卡：${task.title} (taskId=${task.id}, 第 ${task.crashCount}/${project.maxProcessCrashes} 次崩溃恢复)`,
        '先前执行进程意外退出，系统已在同一 Worktree 内为你拉起全新会话，请检查当前工作区已有改动并继续完成任务。',
        task.spec ? `任务规格：\n${task.spec}` : '',
        '完成后请调用 MCP 工具 task_submit_handoff 提交交接单。',
      ]
        .filter(Boolean)
        .join('\n\n');
    } else if (isRework) {
      const latestCycle = this.getLatestReviewCycle(task.id);
      const feedback = this.formatReviewFeedback(latestCycle);
      promptContent = [
        `[返工指令] 任务卡：${task.title} (taskId=${task.id})`,
        effect.reassignProviderId
          ? `总控已将本任务切换由 ${effect.reassignProviderId} 接手返工，请基于当前 Worktree 已有改动继续修复。`
          : '总控审查要求修改，请在当前 Worktree 内根据以下意见修复。',
        task.spec ? `原始任务规格：\n${task.spec}` : '',
        feedback,
        '修复并验证通过后，请再次调用 MCP 工具 task_submit_handoff 提交更新后的交接单。',
      ]
        .filter(Boolean)
        .join('\n\n');
    } else if (isResumed) {
      promptContent = [
        `[人工恢复执行] 任务卡：${task.title} (taskId=${task.id}) 已从熔断状态恢复。`,
        task.spec ? `任务规格：\n${task.spec}` : '',
        '请在当前 Worktree 继续推进，完成后调用 MCP 工具 task_submit_handoff 提交交接单。',
      ]
        .filter(Boolean)
        .join('\n\n');
    } else {
      promptContent = [
        `你是 Switchboard Worker (${targetProviderId})，负责执行任务卡：${task.title} (taskId=${task.id})`,
        task.routingReason ? `选派理由：${task.routingReason}` : '',
        task.spec ? `任务规格：\n${task.spec}` : '',
        '请在当前 Worktree 内完成实现与测试；完成后必须调用 MCP 工具 task_submit_handoff 提交交接单，遇到歧义调用 task_request_clarification。',
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const runtimeKind = await this.resolveTargetRuntimeKind(targetProviderId);
    if (runtimeKind === 'api-agent') {
      let worktreePath: string;
      let branchName: string;
      const existingApi = this.getApiWorkerSession(task.id);
      const canReuse =
        !isCrashRecovery &&
        (isRework || isResumed) &&
        existingApi !== undefined &&
        !existingApi.intentionalClose &&
        existingApi.providerId === targetProviderId;
      if (canReuse) {
        worktreePath = existingApi.worktreePath;
        branchName = task.branchName ?? `task/${task.id}`;
      } else if (isCrashRecovery && task.worktreePath && task.branchName) {
        worktreePath = task.worktreePath;
        branchName = task.branchName;
      } else {
        const baseRef = run.integrationBranch ?? run.baseBranch;
        if (run.integrationBranch) {
          await this.options.worktreeManager.ensureIntegrationBranch({
            repoPath: project.repoPath,
            branchName: run.integrationBranch,
            baseBranch: run.baseBranch,
          });
        }
        const wt = await this.options.worktreeManager.createTaskWorktree({
          repoPath: project.repoPath,
          taskId: task.id,
          runId: run.id,
          baseBranch: run.baseBranch,
          startPoint: baseRef,
          ...(task.branchName ? { branchName: task.branchName } : {}),
          ...(this.options.worktreeInitHook ? { initHook: this.options.worktreeInitHook } : {}),
        });
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
      }

      const sessionRole: AgentRole =
        task.status === 'CONFLICT_RESOLVING' ? 'CONFLICT_RESOLVER' : task.role;
      await this.launchApiWorkerSession({
        task,
        project,
        run,
        role: sessionRole,
        providerId: targetProviderId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        worktreePath,
        branchName,
        promptContent,
        reuseExisting: canReuse,
      });
      return;
    }
    if (runtimeKind === 'headless-cli') {
      const existingAcp = this.getWorkerSession(task.id);
      if (existingAcp) {
        await this.disposeSession(existingAcp);
      }

      let worktreePath: string;
      let branchName: string;
      if (isCrashRecovery && task.worktreePath && task.branchName) {
        worktreePath = task.worktreePath;
        branchName = task.branchName;
      } else {
        const baseRef = run.integrationBranch ?? run.baseBranch;
        if (run.integrationBranch) {
          await this.options.worktreeManager.ensureIntegrationBranch({
            repoPath: project.repoPath,
            branchName: run.integrationBranch,
            baseBranch: run.baseBranch,
          });
        }
        const wt = await this.options.worktreeManager.createTaskWorktree({
          repoPath: project.repoPath,
          taskId: task.id,
          runId: run.id,
          baseBranch: run.baseBranch,
          startPoint: baseRef,
          ...(task.branchName ? { branchName: task.branchName } : {}),
          ...(this.options.worktreeInitHook ? { initHook: this.options.worktreeInitHook } : {}),
        });
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
      }

      const sessionRole: AgentRole =
        task.status === 'CONFLICT_RESOLVING' ? 'CONFLICT_RESOLVER' : task.role;
      await this.launchHeadlessWorkerSession({
        task,
        project,
        run,
        role: sessionRole,
        providerId: targetProviderId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        worktreePath,
        branchName,
        promptContent,
      });
      return;
    }

    const existingSession = this.getWorkerSession(task.id);
    const effortRequiresRestart =
      Boolean(effort) &&
      existingSession !== undefined &&
      effort !== existingSession.effort &&
      targetProviderId !== 'agy' &&
      !this.findEffortConfigOptionId(existingSession.configOptions);
    const canReuseSession =
      !isCrashRecovery &&
      (isRework || isResumed) &&
      existingSession !== undefined &&
      existingSession.client.isRunning &&
      existingSession.providerId === targetProviderId &&
      !effortRequiresRestart;

    let session: ManagedAgentSession;
    let worktreePath: string;
    let branchName: string;

    if (canReuseSession) {
      session = existingSession;
      worktreePath = existingSession.worktreePath;
      branchName = task.branchName ?? `task/${task.id}`;
      if (
        (model && model !== existingSession.model) ||
        (effort && effort !== existingSession.effort)
      ) {
        await this.applySessionConfigOptions(
          existingSession,
          { ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
          { strict: false },
        );
      }
    } else {
      if (existingSession) {
        await this.disposeSession(existingSession);
      }

      if (isCrashRecovery && task.worktreePath && task.branchName) {
        worktreePath = task.worktreePath;
        branchName = task.branchName;
      } else {
        const baseRef = run.integrationBranch ?? run.baseBranch;
        if (run.integrationBranch) {
          await this.options.worktreeManager.ensureIntegrationBranch({
            repoPath: project.repoPath,
            branchName: run.integrationBranch,
            baseBranch: run.baseBranch,
          });
        }

        const wt = await this.options.worktreeManager.createTaskWorktree({
          repoPath: project.repoPath,
          taskId: task.id,
          runId: run.id,
          baseBranch: run.baseBranch,
          startPoint: baseRef,
          ...(task.branchName ? { branchName: task.branchName } : {}),
          ...(this.options.worktreeInitHook ? { initHook: this.options.worktreeInitHook } : {}),
        });
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
      }

      const sessionRole: AgentRole =
        task.status === 'CONFLICT_RESOLVING' ? 'CONFLICT_RESOLVER' : task.role;
      const token = this.options.tokenRegistry.issue({
        projectId: project.id,
        runId: run.id,
        taskId: task.id,
        role: sessionRole,
      });
      session = await this.spawnAcpSession({
        role: sessionRole,
        project,
        runId: run.id,
        task,
        providerId: targetProviderId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        cwd: worktreePath,
        mcpToken: token,
      });
      this.workerSessionByTask.set(task.id, session.id);
    }

    if (task.status === 'READY' || task.status === 'CHANGES_REQUESTED') {
      this.commitAndBroadcast({
        type: 'task.dispatch',
        payload: {
          taskId: task.id,
          sessionId: session.id,
          worktreePath,
          branchName,
        },
      });
      this.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId: session.id },
      });
    }

    void this.enqueueWorkerPrompt(session, promptContent).catch(() => undefined);
  }

  private async handleDispatchDiffComments(effect: {
    projectId: string;
    runId: string;
    taskId: string;
    commentIds: string[];
  }): Promise<void> {
    if (this.disposed) return;
    const snapshot = this.options.sink.getSnapshot();
    const task = snapshot.tasks[effect.taskId];
    const project = this.getEffectiveProject(snapshot, effect.projectId);
    const run = snapshot.runs[effect.runId];
    if (!task || !project || !run) {
      throw new Error(`DISPATCH_DIFF_COMMENTS missing project/run/task for ${effect.taskId}`);
    }

    const comments: DiffLineComment[] = effect.commentIds
      .map((id) => snapshot.diffComments[id])
      .filter((c): c is DiffLineComment => Boolean(c));
    comments.sort(
      (a, b) =>
        a.filePath.localeCompare(b.filePath) ||
        a.startLine - b.startLine ||
        a.endLine - b.endLine ||
        a.side.localeCompare(b.side),
    );

    const blocks = comments.map((c, idx) => {
      const range = c.startLine === c.endLine ? `行 ${c.startLine}` : `行 ${c.startLine}-${c.endLine}`;
      const snippet = c.codeSnippet
        ? `\n   代码片段：\n\`\`\`\n${c.codeSnippet}\n\`\`\``
        : '';
      return `${idx + 1}. 文件：${c.filePath}（${range}，${c.side} 侧）${snippet}\n   人工修改要求：${c.body}`;
    });
    const formattedInstruction = [
      `[人工 Diff 逐行批注打回] 任务卡：${task.title} (taskId=${task.id})`,
      `人类审阅者在 Diff 中留下了 ${comments.length} 条逐行修改批注，请逐条认真处理：`,
      blocks.join('\n'),
      task.spec ? `原始任务规格（参考）：\n${task.spec}` : '',
      '请在当前 Worktree 内完成上述全部批注修改并本地 git commit（不要丢失未被批注的已完成改动），跑完项目验证后调用 MCP 工具 task_submit_handoff 提交交接单。',
    ]
      .filter(Boolean)
      .join('\n\n');

    if (this.bridgeRuntime.supports(task.providerId)) {
      await this.bridgeRuntime.notifyDiffCommentsDispatched({
        task,
        project,
        run,
        comments,
        formattedInstruction,
      });
      return;
    }

    const targetProviderId: CliProviderId =
      task.providerId ??
      project.roleBindings.WORKER?.providerId ??
      project.availableProviders?.[0] ??
      'agy';
    const workerBindingMatches = project.roleBindings.WORKER?.providerId === targetProviderId;
    const model = task.model ?? (workerBindingMatches ? project.roleBindings.WORKER?.model : undefined);
    const effort: ReasoningEffort | undefined =
      task.effort ?? (workerBindingMatches ? project.roleBindings.WORKER?.effort : undefined);

    if (isApiProviderId(targetProviderId)) {
      const existingApi = this.getApiWorkerSession(task.id);
      const canReuseApi =
        existingApi !== undefined &&
        !existingApi.intentionalClose &&
        existingApi.providerId === targetProviderId;
      if (canReuseApi && task.status === 'RUNNING') {
        void this.enqueueApiWorkerTurn(existingApi, formattedInstruction).catch(() => undefined);
        return;
      }

      const baseRef = run.integrationBranch ?? run.baseBranch;
      if (run.integrationBranch) {
        await this.options.worktreeManager.ensureIntegrationBranch({
          repoPath: project.repoPath,
          branchName: run.integrationBranch,
          baseBranch: run.baseBranch,
        });
      }
      let worktreePath = canReuseApi ? existingApi.worktreePath : (task.worktreePath ?? '');
      let branchName = task.branchName ?? '';
      const worktreeExists = worktreePath
        ? await fs
            .stat(worktreePath)
            .then((s) => s.isDirectory())
            .catch(() => false)
        : false;
      if (!worktreeExists) {
        const wt = await this.options.worktreeManager.createTaskWorktree({
          repoPath: project.repoPath,
          taskId: task.id,
          runId: run.id,
          baseBranch: run.baseBranch,
          startPoint: baseRef,
          ...(task.branchName ? { branchName: task.branchName } : {}),
          ...(this.options.worktreeInitHook ? { initHook: this.options.worktreeInitHook } : {}),
        });
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
      }
      await runGit(
        [
          '-c',
          'user.name=Switchboard',
          '-c',
          'user.email=switchboard@local',
          'merge',
          '--no-ff',
          '--no-edit',
          baseRef,
        ],
        { cwd: worktreePath, allowFailure: true },
      ).then(async (res) => {
        if (res.exitCode !== 0) {
          await runGit(['merge', '--abort'], { cwd: worktreePath, allowFailure: true });
        }
      });

      await this.launchApiWorkerSession({
        task,
        project,
        run,
        role: task.role === 'CONFLICT_RESOLVER' ? 'CONFLICT_RESOLVER' : 'WORKER',
        providerId: targetProviderId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        worktreePath,
        branchName,
        promptContent: formattedInstruction,
        reuseExisting: canReuseApi,
      });
      return;
    }

    const existingSession = this.getWorkerSession(task.id);
    const canReuseSession =
      existingSession !== undefined &&
      !existingSession.intentionalClose &&
      existingSession.client.isRunning &&
      existingSession.providerId === targetProviderId;

    if (canReuseSession && task.status === 'RUNNING') {
      void this.enqueueWorkerPrompt(existingSession, formattedInstruction).catch(() => undefined);
      return;
    }

    const baseRef = run.integrationBranch ?? run.baseBranch;
    if (run.integrationBranch) {
      await this.options.worktreeManager.ensureIntegrationBranch({
        repoPath: project.repoPath,
        branchName: run.integrationBranch,
        baseBranch: run.baseBranch,
      });
    }

    let worktreePath = canReuseSession
      ? existingSession.worktreePath
      : (task.worktreePath ?? '');
    let branchName = task.branchName ?? '';
    const worktreeExists = worktreePath
      ? await fs
          .stat(worktreePath)
          .then((s) => s.isDirectory())
          .catch(() => false)
      : false;

    if (!worktreeExists) {
      const wt = await this.options.worktreeManager.createTaskWorktree({
        repoPath: project.repoPath,
        taskId: task.id,
        runId: run.id,
        baseBranch: run.baseBranch,
        startPoint: baseRef,
        ...(task.branchName ? { branchName: task.branchName } : {}),
        ...(this.options.worktreeInitHook ? { initHook: this.options.worktreeInitHook } : {}),
      });
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
    }

    await runGit(
      [
        '-c',
        'user.name=Switchboard',
        '-c',
        'user.email=switchboard@local',
        'merge',
        '--no-ff',
        '--no-edit',
        baseRef,
      ],
      { cwd: worktreePath, allowFailure: true },
    ).then(async (res) => {
      if (res.exitCode !== 0) {
        await runGit(['merge', '--abort'], { cwd: worktreePath, allowFailure: true });
      }
    });

    let session: ManagedAgentSession;
    if (canReuseSession) {
      session = existingSession;
      if (
        (model && model !== session.model) ||
        (effort && effort !== session.effort)
      ) {
        await this.applySessionConfigOptions(
          session,
          { ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
          { strict: false },
        );
      }
    } else {
      if (existingSession) {
        await this.disposeSession(existingSession);
      }
      const token = this.options.tokenRegistry.issue({
        projectId: project.id,
        runId: run.id,
        taskId: task.id,
        role: task.role === 'CONFLICT_RESOLVER' ? 'CONFLICT_RESOLVER' : 'WORKER',
      });
      session = await this.spawnAcpSession({
        role: task.role === 'CONFLICT_RESOLVER' ? 'CONFLICT_RESOLVER' : 'WORKER',
        project,
        runId: run.id,
        task,
        providerId: targetProviderId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        cwd: worktreePath,
        mcpToken: token,
      });
      this.workerSessionByTask.set(task.id, session.id);
    }

    const latestTask = this.options.sink.getSnapshot().tasks[task.id];
    if (latestTask?.status === 'CHANGES_REQUESTED' || latestTask?.status === 'READY') {
      this.commitAndBroadcast({
        type: 'task.dispatch',
        payload: {
          taskId: task.id,
          sessionId: session.id,
          worktreePath,
          branchName,
        },
      });
      this.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId: session.id },
      });
    } else if (latestTask?.status === 'DISPATCHED') {
      this.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId: session.id },
      });
    }

    void this.enqueueWorkerPrompt(session, formattedInstruction).catch(() => undefined);
  }

  private async handleRunVerification(effect: {
    projectId: string;
    runId: string;
    taskId: string;
    handoffPath: string;
  }): Promise<void> {
    if (this.disposed) return;
    const snapshot = this.options.sink.getSnapshot();
    const task = snapshot.tasks[effect.taskId];
    const project = this.getEffectiveProject(snapshot, effect.projectId);
    if (!task || !project) {
      throw new Error(`RUN_VERIFICATION missing project/task for ${effect.taskId}`);
    }
    if (task.status !== 'VERIFYING') {
      return;
    }

    const commands = project.verifyCommands ?? [];
    if (commands.length === 0) {
      const record: VerificationResultRecord = {
        passed: true,
        exitCode: 0,
        summary: '未配置验证命令，自动通过',
        output: '',
        completedAt: new Date().toISOString(),
      };
      this.lastVerifyResultByTask.set(task.id, record);
      this.commitAndBroadcast({
        type: 'task.verificationCompleted',
        payload: {
          taskId: task.id,
          passed: true,
          exitCode: 0,
          summary: record.summary,
        },
      });
      return;
    }

    const cwd = task.worktreePath ?? project.repoPath;
    const timeoutMs = this.options.verifyCommandTimeoutMs ?? 300_000;
    const outputs: string[] = [];

    for (const cmd of commands) {
      if (this.disposed) return;
      const res = await runShellCommand(cmd, cwd, timeoutMs);
      const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      outputs.push(`$ ${cmd} (exit ${res.exitCode})\n${truncateTail(combined, 2_000)}`);

      if (res.exitCode !== 0) {
        const conciseLog = truncateTail(combined || `Command exited with code ${res.exitCode}`, 4_000);
        const summary = `验证命令失败: ${cmd} (exit=${res.exitCode})`;
        const record: VerificationResultRecord = {
          passed: false,
          command: cmd,
          exitCode: res.exitCode,
          summary,
          output: outputs.join('\n\n'),
          completedAt: new Date().toISOString(),
        };
        this.lastVerifyResultByTask.set(task.id, record);

        this.commitAndBroadcast({
          type: 'task.verificationCompleted',
          payload: {
            taskId: task.id,
            passed: false,
            exitCode: res.exitCode,
            command: cmd,
            summary: `${summary}\n${conciseLog}`,
          },
        });

        // If not escalated (returned to RUNNING), automatically send concise failure log back to Worker
        const updatedTask = this.options.sink.getSnapshot().tasks[task.id];
        if (updatedTask?.status === 'RUNNING') {
          if (this.bridgeRuntime.supports(task.providerId)) {
            this.bridgeRuntime.notifyVerificationFailed(task.id, {
              command: cmd,
              exitCode: res.exitCode,
              log: conciseLog,
            });
          }
          const workerSession = this.getWorkerSession(task.id);
          const apiWorkerSession = this.getApiWorkerSession(task.id);
          if (
            (workerSession && workerSession.client.isRunning) ||
            (apiWorkerSession && !apiWorkerSession.intentionalClose)
          ) {
            const retryPrompt = [
              `[验证失败自动打回] 任务卡：${task.title} (taskId=${task.id})`,
              `失败命令：${cmd} (exitCode=${res.exitCode})`,
              `精简失败日志：\n${conciseLog}`,
              '请修复上述验证失败并重新调用 MCP 工具 task_submit_handoff 提交交接单。',
            ].join('\n\n');
            if (workerSession && workerSession.client.isRunning) {
              void this.enqueueWorkerPrompt(workerSession, retryPrompt).catch(() => undefined);
            } else if (apiWorkerSession && !apiWorkerSession.intentionalClose) {
              void this.enqueueApiWorkerTurn(apiWorkerSession, retryPrompt).catch(() => undefined);
            }
          }
        }
        return;
      }
    }

    const record: VerificationResultRecord = {
      passed: true,
      command: commands.join(' && '),
      exitCode: 0,
      summary: `全部 ${commands.length} 条验证命令通过`,
      output: outputs.join('\n\n'),
      completedAt: new Date().toISOString(),
    };
    this.lastVerifyResultByTask.set(task.id, record);
    this.commitAndBroadcast({
      type: 'task.verificationCompleted',
      payload: {
        taskId: task.id,
        passed: true,
        exitCode: 0,
        command: record.command,
        summary: record.summary,
      },
    });
  }

  private async handleDispatchReviewer(effect: {
    projectId: string;
    runId: string;
    taskId: string;
  }): Promise<void> {
    if (this.disposed) return;
    const snapshot = this.options.sink.getSnapshot();
    const task = snapshot.tasks[effect.taskId];
    const project = this.getEffectiveProject(snapshot, effect.projectId);
    const run = snapshot.runs[effect.runId];
    if (!task || !project || !run) {
      throw new Error(`DISPATCH_REVIEWER missing project/run/task for ${effect.taskId}`);
    }
    if (task.status !== 'IN_REVIEW') {
      return;
    }

    // Refresh coordinator detached worktree view to latest integration branch if already spawned
    const existingCoord = this.getCoordinatorSession(run.id);
    const existingApiCoord = this.getApiCoordinatorSession(run.id);
    const coordWorktreePath = existingCoord?.worktreePath ?? existingApiCoord?.worktreePath;
    if (coordWorktreePath && run.integrationBranch) {
      await this.options.worktreeManager
        .refreshReadOnlyDetachedWorktree({
          repoPath: project.repoPath,
          worktreePath: coordWorktreePath,
          ref: run.integrationBranch,
        })
        .catch(() => undefined);
    }

    const baseRef = run.integrationBranch ?? run.baseBranch;
    const diff = task.worktreePath
      ? await this.options.worktreeManager
          .getWorktreeDiff({ worktreePath: task.worktreePath, baseRef })
          .catch(() => '')
      : '';
    const handoff = await this.options.memoryStore
      .read({
        projectId: project.id,
        slug: task.id,
        kind: 'handoff',
        runId: run.id,
      })
      .catch(() => null);
    const verify = this.lastVerifyResultByTask.get(task.id);
    const availableProviders =
      project.availableProviders && project.availableProviders.length > 0
        ? project.availableProviders
        : [...CLI_PROVIDER_IDS];

    const reviewPrompt = [
      `[自动唤醒总控审查验收] 任务卡：${task.title} (taskId=${task.id})`,
      `当前执行配置：CLI=${task.providerId}${task.model ? ` | 模型=${task.model}` : ''}${task.effort ? ` | 思考强度=${task.effort}` : ''}${task.routingReason ? `（选派理由：${task.routingReason}）` : ''}`,
      `已打回次数：${task.reviewRejectCount}/${project.maxReviewRejects}`,
      `项目可用 CLI 集合：${availableProviders.join(', ')}`,
      `## 任务规格\n${task.spec || '(无附加规格)'}`,
      `## 验证命令结果\n${verify ? `${verify.summary}\n${truncateTail(verify.output, 4_000)}` : '验证已通过'}`,
      `## Worker 交接单\n${handoff ? truncateTail(handoff.content, 6_000) : '(未读取到交接单正文)'}`,
      `## 真实 Worktree Diff（基准 ${baseRef}）\n\`\`\`diff\n${truncateTail(diff || '(无文本 Diff)', 20_000)}\n\`\`\``,
      '请你作为总控亲自严格审查上述变更，并立即调用 MCP 工具 `review_submit_verdict` 提交裁决：',
      `- 若验收通过：传 { taskId: "${task.id}", verdict: "PASS", summary: "..." }`,
      `- 若需打回返工：传 { taskId: "${task.id}", verdict: "REQUEST_CHANGES", summary: "...", comments: [...], reassignProviderId?: "<可选：从 ${availableProviders.join('/')} 换 CLI 重派>", reassignModel?: "<可选：白名单内模型 ID>", reassignEffort?: "<可选：low|medium|high|xhigh>" }`,
    ].join('\n\n');

    void this.runCoordinatorTurn({
      runId: run.id,
      origin: 'SYSTEM_REVIEW',
      userPrompt: `自动验收任务：${task.title}`,
      promptContent: reviewPrompt,
    }).catch(() => undefined);
  }

  private async handleMergeToIntegration(effect: {
    projectId: string;
    runId: string;
    taskId: string;
  }): Promise<void> {
    if (this.disposed) return;
    const snapshot = this.options.sink.getSnapshot();
    const task = snapshot.tasks[effect.taskId];
    const project = this.getEffectiveProject(snapshot, effect.projectId);
    const run = snapshot.runs[effect.runId];
    if (!task || !project || !run) {
      throw new Error(`MERGE_TO_INTEGRATION missing project/run/task for ${effect.taskId}`);
    }
    if (task.status !== 'MERGING') {
      return;
    }

    if (!run.integrationBranch || !task.branchName) {
      this.commitAndBroadcast({
        type: 'task.mergeCompleted',
        payload: {
          taskId: task.id,
          outcome: 'INTEGRATED',
          conflictFiles: [],
        },
      });
      return;
    }

    const taskStatuses: Record<string, TaskStatus> = {};
    for (const t of Object.values(snapshot.tasks)) {
      if (t.runId === run.id) {
        taskStatuses[t.id] = t.status;
      }
    }

    const mergeRes = await this.options.worktreeManager.mergeTaskBranchIntoIntegration({
      repoPath: project.repoPath,
      projectId: project.id,
      runId: run.id,
      taskId: task.id,
      taskTitle: task.title,
      baseBranch: run.baseBranch,
      integrationBranch: run.integrationBranch,
      taskBranch: task.branchName,
      ...(task.worktreePath ? { taskWorktreePath: task.worktreePath } : {}),
      checkpointStore: this.checkpointStore,
      eventSeq: snapshot.latestSeq,
      taskStatuses,
    });

    if (mergeRes.outcome === 'CONFLICT') {
      this.commitAndBroadcast({
        type: 'task.mergeCompleted',
        payload: {
          taskId: task.id,
          outcome: 'CONFLICT',
          conflictFiles: mergeRes.conflictFiles,
        },
      });
      return;
    }

    // Refresh coordinator detached worktree to latest integration branch after merge
    const existingCoord = this.getCoordinatorSession(run.id);
    const existingApiCoord = this.getApiCoordinatorSession(run.id);
    const coordWorktreePath = existingCoord?.worktreePath ?? existingApiCoord?.worktreePath;
    if (coordWorktreePath && mergeRes.commitSha) {
      await this.options.worktreeManager
        .refreshReadOnlyDetachedWorktree({
          repoPath: project.repoPath,
          worktreePath: coordWorktreePath,
          ref: mergeRes.commitSha,
        })
        .catch(() => undefined);
    }

    this.commitAndBroadcast({
      type: 'task.mergeCompleted',
      payload: {
        taskId: task.id,
        outcome: 'INTEGRATED',
        conflictFiles: [],
        ...(mergeRes.commitSha ? { commitSha: mergeRes.commitSha } : {}),
        ...(mergeRes.postMergeCheckpoint?.gitRef
          ? { checkpointRef: mergeRes.postMergeCheckpoint.gitRef }
          : {}),
      },
    });
  }

  private async handleDispatchConflictResolver(effect: {
    projectId: string;
    runId: string;
    taskId: string;
    conflictFiles: string[];
  }): Promise<void> {
    if (this.disposed) return;
    const snapshot = this.options.sink.getSnapshot();
    const task = snapshot.tasks[effect.taskId];
    const project = this.getEffectiveProject(snapshot, effect.projectId);
    const run = snapshot.runs[effect.runId];
    if (!task || !project || !run) {
      throw new Error(`DISPATCH_CONFLICT_RESOLVER missing project/run/task for ${effect.taskId}`);
    }
    if (task.status !== 'CONFLICT_RESOLVING') {
      return;
    }
    if (!run.integrationBranch || !task.branchName) {
      throw new Error(
        `DISPATCH_CONFLICT_RESOLVER requires integrationBranch and task.branchName for ${task.id}`,
      );
    }

    // Stop any previous worker session for this task before binding the conflict-resolver session
    await this.stopTaskSession(task.id);

    const conflictWt = await this.options.worktreeManager.createConflictResolutionWorktree({
      repoPath: project.repoPath,
      runId: run.id,
      taskId: task.id,
      baseBranch: run.baseBranch,
      integrationBranch: run.integrationBranch,
      taskBranch: task.branchName,
    });

    const resolverBinding = project.roleBindings.CONFLICT_RESOLVER;
    const providerId: CliProviderId =
      resolverBinding?.providerId ??
      task.providerId ??
      project.availableProviders?.[0] ??
      'agy';
    const inheritTaskConfig = !resolverBinding || resolverBinding.providerId === task.providerId;
    const model = resolverBinding?.model ?? (inheritTaskConfig ? task.model : undefined);
    const effort: ReasoningEffort | undefined =
      resolverBinding?.effort ?? (inheritTaskConfig ? task.effort : undefined);

    const currentHandoff = await this.options.memoryStore
      .read({ projectId: project.id, slug: task.id, kind: 'handoff', runId: run.id })
      .catch(() => null);

    const integratedTasks = Object.values(snapshot.tasks)
      .filter((t) => t.runId === run.id && t.id !== task.id && t.status === 'INTEGRATED')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 5);
    const integratedSummaries: string[] = [];
    for (const prevTask of integratedTasks) {
      const prevHandoff = await this.options.memoryStore
        .read({ projectId: project.id, slug: prevTask.id, kind: 'handoff', runId: run.id })
        .catch(() => null);
      integratedSummaries.push(
        `### ${prevTask.title} (${prevTask.id})\n${prevHandoff ? truncateTail(prevHandoff.content, 1_500) : '(无交接单)'}`,
      );
    }

    const conflictFiles =
      conflictWt.conflictFiles.length > 0 ? conflictWt.conflictFiles : effect.conflictFiles;

    const promptContent = [
      `[自动隔离解冲任务] 任务卡：${task.title} (taskId=${task.id})`,
      `你正在专用隔离解冲 Worktree（分支：${conflictWt.branchName}，基于最新集成分支 ${run.integrationBranch} 合并 ${task.branchName}）中工作。`,
      `## 冲突文件清单\n${conflictFiles.map((f) => `- ${f}`).join('\n')}`,
      `## 当前任务规格\n${task.spec || '(无附加规格)'}`,
      `## 当前任务交接单\n${currentHandoff ? truncateTail(currentHandoff.content, 3_000) : '(无交接单)'}`,
      integratedSummaries.length > 0
        ? `## 同 Run 最近已集成任务交接摘要\n${integratedSummaries.join('\n\n')}`
        : '',
      '请严格按以下步骤完成解冲：',
      '1. 检查并解决全部冲突文件中的冲突标记（<<<<<<< / ======= / >>>>>>>），兼顾双方业务意图；',
      '2. 在当前隔离 Worktree 中执行本地 `git add` 与 `git commit`（严禁留下未解决冲突或执行 `git push`）；',
      '3. 调用 MCP 工具 `task_submit_handoff` 提交解冲交接说明，系统将自动重跑验证命令并唤醒总控复审与合并。',
    ]
      .filter(Boolean)
      .join('\n\n');

    if (isApiProviderId(providerId)) {
      await this.launchApiWorkerSession({
        task,
        project,
        run,
        role: 'CONFLICT_RESOLVER',
        providerId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        worktreePath: conflictWt.worktreePath,
        branchName: conflictWt.branchName,
        promptContent,
        forceDispatchRebind: true,
      });
      return;
    }

    const token = this.options.tokenRegistry.issue({
      projectId: project.id,
      runId: run.id,
      taskId: task.id,
      role: 'CONFLICT_RESOLVER',
    });

    const session = await this.spawnAcpSession({
      role: 'CONFLICT_RESOLVER',
      project,
      runId: run.id,
      task,
      providerId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      cwd: conflictWt.worktreePath,
      mcpToken: token,
    });
    this.workerSessionByTask.set(task.id, session.id);

    // Rebind task worktreePath & branchName to the isolated conflict-resolution worktree/branch
    // so subsequent RUN_VERIFICATION, DISPATCH_REVIEWER, and MERGE_TO_INTEGRATION operate on it.
    this.commitAndBroadcast({
      type: 'task.dispatch',
      payload: {
        taskId: task.id,
        sessionId: session.id,
        worktreePath: conflictWt.worktreePath,
        branchName: conflictWt.branchName,
      },
    });

    void this.enqueueWorkerPrompt(session, promptContent).catch(() => undefined);
  }

  private async handleDeliverClarificationToCoordinator(effect: {
    projectId: string;
    runId: string;
    taskId: string;
    clarificationId: string;
    question: string;
    round: number;
  }): Promise<void> {
    if (this.disposed) return;
    const task = this.options.sink.getSnapshot().tasks[effect.taskId];
    const prompt = [
      `[Worker 澄清请求] 任务卡：${task?.title ?? effect.taskId} (taskId=${effect.taskId}, 第 ${effect.round} 轮)`,
      `问题：${effect.question}`,
      `请调用 MCP 工具 \`task_answer_clarification\` 回复（taskId="${effect.taskId}"），或设置 escalateToHuman=true 升级给人类决策。`,
    ].join('\n\n');

    void this.runCoordinatorTurn({
      runId: effect.runId,
      origin: 'SYSTEM_CLARIFICATION',
      userPrompt: `处理任务澄清：${task?.title ?? effect.taskId}`,
      promptContent: prompt,
    }).catch(() => undefined);
  }

  private async handleResumeWorkerAfterClarification(effect: {
    taskId: string;
    answer: string;
    answeredBy: 'COORDINATOR' | 'HUMAN';
  }): Promise<void> {
    if (this.disposed) return;
    const prompt = [
      `[澄清回复 - 来自 ${effect.answeredBy === 'HUMAN' ? '人类' : '总控'}]`,
      effect.answer,
      '请根据上述答复继续推进任务，完成后调用 task_submit_handoff 提交交接单。',
    ].join('\n\n');
    const apiWorker = this.getApiWorkerSession(effect.taskId);
    if (apiWorker && !apiWorker.intentionalClose) {
      apiWorker.lastEventAtMs = Date.now();
      void this.enqueueApiWorkerTurn(apiWorker, prompt).catch(() => undefined);
      return;
    }
    const workerSession = this.getWorkerSession(effect.taskId);
    if (!workerSession || !workerSession.client.isRunning) return;
    workerSession.lastEventAtMs = Date.now();
    void this.enqueueWorkerPrompt(workerSession, prompt).catch(() => undefined);
  }

  private handleNotifyEscalation(effect: {
    runId: string;
    taskId: string;
    reason: string;
    detail: string;
  }): void {
    if (this.disposed) return;
    const task = this.options.sink.getSnapshot().tasks[effect.taskId];
    const prompt = [
      `[熔断暂停通知] 任务卡：${task?.title ?? effect.taskId} (taskId=${effect.taskId}) 已触发熔断暂停。`,
      `原因：${effect.reason}`,
      `详情：${effect.detail}`,
      '请向人类汇总当前阻塞情况及建议处理方案，等待人类决策或恢复执行。',
    ].join('\n\n');
    void this.runCoordinatorTurn({
      runId: effect.runId,
      origin: 'SYSTEM_REVIEW',
      userPrompt: `熔断暂停通知：${task?.title ?? effect.taskId}`,
      promptContent: prompt,
    }).catch(() => undefined);
  }

  private handleNotifyRunReadyForFinalReview(effect: {
    projectId: string;
    runId: string;
  }): void {
    if (this.disposed) return;
    const snap = this.options.sink.getSnapshot();
    const run = snap.runs[effect.runId];
    if (!run) return;
    const tasks = Object.values(snap.tasks).filter((t) => t.runId === run.id);
    const taskLines = tasks.map(
      (t) => `- [${t.status}] ${t.title} (${t.id}, provider=${t.providerId})`,
    );
    const prompt = [
      `[最终检查点汇报提示] Run "${run.title}" (runId=${run.id}) 已全部完成验收并转入 READY_FOR_FINAL_REVIEW！`,
      run.integrationBranch ? `集成分支：${run.integrationBranch}（基准分支：${run.baseBranch}）` : `模式：单卡快速模式（基准分支：${run.baseBranch}）`,
      `任务清单：\n${taskLines.join('\n')}`,
      '请向人类输出简洁清晰的最终交付总结、验证结论与合并/开 PR 建议。',
    ].join('\n\n');

    const project = this.getEffectiveProject(snap, run.projectId);
    const coordProvider =
      project?.coordinatorProvider ?? project?.roleBindings.COORDINATOR?.providerId ?? 'agy';
    if (isApiProviderId(coordProvider)) {
      void this.runCoordinatorTurn({
        runId: effect.runId,
        origin: 'SYSTEM_REVIEW',
        userPrompt: `最终检查点汇报：${run.title}`,
        promptContent: prompt,
      }).catch(() => undefined);
      return;
    }

    void this.enqueueCoordinatorTurn(effect.runId, (coordSession) =>
      this.promptCoordinatorSession(coordSession, prompt),
    ).catch(() => undefined);
  }

  private pickFirstNonEmptyString(
    raw: Record<string, unknown>,
    keys: readonly string[],
  ): string | undefined {
    for (const key of keys) {
      const val = raw[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val;
      }
    }
    return undefined;
  }

  private async handlePermissionRequest(
    internalSessionId: string,
    req: AcpPermissionRequest,
  ): Promise<void> {
    if (this.disposed) return;
    const session = this.sessions.get(internalSessionId);
    if (!session) {
      return;
    }

    try {
      const snapshot = this.options.sink.getSnapshot();
      const project = this.getEffectiveProject(snapshot, session.projectId);
      const task = session.taskId ? snapshot.tasks[session.taskId] : undefined;
      if (!project) {
        session.client.respondPermission({ requestId: req.requestId, decision: 'DENY' });
        return;
      }

      const raw = (req.rawInput && typeof req.rawInput === 'object'
        ? req.rawInput
        : {}) as Record<string, unknown>;
      const command = this.pickFirstNonEmptyString(raw, [
        'command',
        'cmd',
        'CommandLine',
        'commandLine',
      ]);
      const targetPath = this.pickFirstNonEmptyString(raw, [
        'path',
        'Path',
        'filePath',
        'file_path',
        'TargetFile',
        'targetFile',
        'DirectoryPath',
        'directoryPath',
      ]);
      const mcpServerName = this.pickFirstNonEmptyString(raw, ['ServerName', 'serverName']);
      let mcpToolName = this.pickFirstNonEmptyString(raw, ['ToolName', 'toolName']);
      if (
        !mcpToolName &&
        mcpServerName?.trim().toLowerCase() === 'switchboard' &&
        typeof req.title === 'string'
      ) {
        const titleMatch = /MCP\s+Tool\s+([A-Za-z0-9_.-]+)/iu.exec(req.title);
        if (titleMatch?.[1]) {
          mcpToolName = titleMatch[1];
        }
      }

      const decision = this.policyEngine.evaluate({
        role: session.role,
        permissionMode: task?.permissionModeOverride ?? project.permissionMode,
        worktreeRoot: session.worktreePath,
        commandWhitelist: project.commandWhitelist,
        defaultBaseBranch: project.defaultBaseBranch,
        action: req.title || req.toolKind || 'unknown',
        ...(req.toolKind ? { toolKind: req.toolKind } : {}),
        ...(mcpServerName ? { mcpServerName } : {}),
        ...(mcpToolName ? { mcpToolName } : {}),
        ...(command ? { command } : {}),
        ...(targetPath ? { targetPath } : {}),
      });

      if (decision.outcome === 'AUTO_ALLOW') {
        session.client.respondPermission({ requestId: req.requestId, decision: 'APPROVE_ONCE' });
        return;
      }
      if (decision.outcome === 'AUTO_DENY') {
        session.client.respondPermission({ requestId: req.requestId, decision: 'DENY' });
        return;
      }

      if (!session.taskId || !task || task.status !== 'RUNNING') {
        // Cannot create task approval card without a RUNNING task; fail closed.
        session.client.respondPermission({ requestId: req.requestId, decision: 'DENY' });
        return;
      }

      const approvalId = crypto.randomUUID();
      try {
        this.commitAndBroadcast({
          type: 'task.requestApproval',
          payload: {
            taskId: session.taskId,
            approvalId,
            sessionId: session.id,
            acpRequestId: req.requestId,
            kind: 'TOOL_PERMISSION',
            action: req.title,
            ...(targetPath ? { targetPath } : {}),
            ...(command ? { command } : {}),
            riskLevel: decision.riskLevel,
            riskTags: decision.riskTags,
            description: `${req.title}: ${decision.reason}`,
          },
        });
        this.pendingPermissions.set(approvalId, {
          sessionId: session.id,
          acpRequestId: req.requestId,
        });
      } catch {
        session.client.respondPermission({ requestId: req.requestId, decision: 'DENY' });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      try {
        session.client.respondPermission({ requestId: req.requestId, decision: 'DENY' });
      } catch {
        // Ignore secondary failure if client has already closed.
      }
      try {
        const timestamp = new Date().toISOString();
        const errorUpdate: AcpNormalizedUpdate = {
          sessionId: session.acpSessionId || session.id,
          kind: 'error',
          message: `Permission evaluation failed for "${req.title || req.toolKind || 'unknown'}": ${errMsg}`,
          timestamp,
        };
        if (session.role === 'COORDINATOR' && session.activeTurnId) {
          const activeTurn = this.activeTurnByRun.get(session.runId);
          if (activeTurn && activeTurn.turnId === session.activeTurnId) {
            activeTurn.traceItems = reduceTraceUpdate(activeTurn.traceItems, errorUpdate);
          }
        }
        this.options.onStreamUpdate?.(errorUpdate);
        const frame: ServerEvent = {
          seq: Math.max(1, this.options.sink.getSnapshot().latestSeq),
          id: crypto.randomUUID(),
          timestamp,
          projectId: session.projectId,
          runId: session.runId,
          ...(session.taskId ? { taskId: session.taskId } : {}),
          type: 'agent.streamUpdate',
          payload: {
            update: errorUpdate,
            ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
          },
        };
        this.options.broadcastEvent(frame);
      } catch {
        // Never allow error broadcasting to turn into an unhandled rejection.
      }
    }
  }

  handleApprovalDecision(approvalId: string, decision: 'APPROVE_ONCE' | 'ALLOW_PROJECT_WHITELIST' | 'DENY'): void {
    const pendingApi = this.pendingApiApprovals.get(approvalId);
    if (pendingApi) {
      this.pendingApiApprovals.delete(approvalId);
      const apiSession = this.apiSessions.get(pendingApi.sessionId);
      if (apiSession) apiSession.lastEventAtMs = Date.now();
      pendingApi.resolve(decision);
      return;
    }
    const approval = this.options.sink.getSnapshot().approvals[approvalId];
    const pending = this.pendingPermissions.get(approvalId);
    const sessionId = pending?.sessionId ?? approval?.sessionId;
    if (!sessionId) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const acpRequestId = pending?.acpRequestId ?? approval?.acpRequestId;
    if (acpRequestId === undefined) return;

    session.lastEventAtMs = Date.now();
    session.client.respondPermission({ requestId: acpRequestId, decision });
    this.pendingPermissions.delete(approvalId);
  }

  getMcpClaimsForSession(sessionId: string): McpTokenClaims | undefined {
    const s = this.sessions.get(sessionId);
    return s ? this.options.tokenRegistry.verify(s.token) ?? undefined : undefined;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.bridgeRuntime.dispose();
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.timedOutSessions.clear();
    const allSessions = [...this.sessions.values()];
    for (const s of allSessions) {
      s.intentionalClose = true;
      this.options.tokenRegistry.revoke(s.token);
    }
    const allHeadless = [...this.headlessSessions.values()];
    const allApiSessions = [...this.apiSessions.values()];
    for (const [approvalId, pending] of this.pendingApiApprovals) {
      this.pendingApiApprovals.delete(approvalId);
      pending.resolve('DENY');
    }
    const clients = [
      ...allSessions.map((s) => s.client.dispose().catch(() => undefined)),
      ...[...this.inFlightClients].map((c) => c.dispose().catch(() => undefined)),
      ...allHeadless.map((h) => this.disposeHeadlessSession(h).catch(() => undefined)),
      ...allApiSessions.map((a) => this.disposeApiSession(a).catch(() => undefined)),
      this.apiAgentRuntime.dispose().catch(() => undefined),
    ];
    await Promise.all(clients);
    this.inFlightClients.clear();
    this.sessions.clear();
    this.headlessSessions.clear();
    this.headlessSessionByTask.clear();
    this.apiSessions.clear();
    this.apiCoordinatorByRun.clear();
    this.apiWorkerByTask.clear();
    this.pendingApiApprovals.clear();
    this.sessionByAcpSession.clear();
    this.coordinatorByRun.clear();
    this.workerSessionByTask.clear();
    this.coordinatorQueues.clear();
    this.workerQueues.clear();
    this.activeTurnByRun.clear();
    this.commandsByRun.clear();
    this.commandsByProviderRepo.clear();
    this.inFlightCommandProbes.clear();
    this.usageByRun.clear();
    this.pendingPermissions.clear();
    this.lastVerifyResultByTask.clear();
  }
}
