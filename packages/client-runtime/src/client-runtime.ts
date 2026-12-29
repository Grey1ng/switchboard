import {
  WsEnvelopeSchema,
  reduceTraceUpdate,
  type AcpNormalizedUpdate,
  type AcpSlashCommand,
  type ApiProviderModel,
  type ApiProviderPublicSummary,
  type ApiProviderVendor,
  type ApiProviderVendorPreset,
  type Checkpoint,
  type CliProviderId,
  type ClientCommand,
  type CoordinatorTraceItem,
  type CoordinatorTurn,
  type CoordinatorUsage,
  type ExternalBridgeTask,
  type ExternalIssue,
  type IntegrationStatus,
  type LeaderboardSnapshot,
  type LinearTeamInfo,
  type MergeLocalStrategy,
  type Project,
  type ProviderCatalogEntry,
  type ProviderHealth,
  type ProviderInstallJob,
  type ProviderInstallSpec,
  type ProviderInstallVariant,
  type ReasoningEffort,
  type Run,
  type RunBranchDrift,
  type RunPrSnapshot,
  type TaskCard,
  type RunSyncBaseResult,
  type ServerEvent,
  type SnapshotResponse,
  type TerminalCreateRequest,
  type TerminalSessionInfo,
  type WsEnvelope,
} from '@switchboard/contracts';
import { createEmptySnapshot, projectEvent } from './projection.js';

export interface IntegrationStatusResponse {
  ok: boolean;
  status: IntegrationStatus;
}

export interface LinearConfigResponse {
  ok: boolean;
  status: IntegrationStatus;
}

export interface LinearTestResponse {
  ok: boolean;
  viewer?: { id?: string; name: string; email?: string };
  teams?: LinearTeamInfo[];
}

export interface ProjectIntegrationsUpdateInput {
  githubRepo?: string | null;
  linearTeamId?: string | null;
  autoWritebackLinear?: boolean;
}

export interface GitHubIssuesListResponse {
  ok: boolean;
  repo: string;
  issues: ExternalIssue[];
}

export interface LinearIssuesListResponse {
  ok: boolean;
  issues: ExternalIssue[];
}

export interface ImportIssueInput {
  source: 'github' | 'linear';
  issue?: ExternalIssue;
  issueNumber?: number;
  identifier?: string;
  mode: 'new_run' | 'add_task';
  runId?: string;
  providerId?: CliProviderId;
  model?: string;
  effort?: ReasoningEffort;
  dependsOn?: string[];
  runMode?: 'single' | 'multi';
}

export interface MergeLocalRunInput {
  strategy?: MergeLocalStrategy;
  completeRun?: boolean;
  commitMessage?: string;
}

export interface MergeLocalRunResponse {
  ok: boolean;
  strategy: MergeLocalStrategy;
  commitSha: string;
  backupRef?: string;
  run: Run;
  linearWriteback?: { ok: boolean; results: unknown[] };
}

export interface OpenRunPrInput {
  title?: string;
  body?: string;
  draft?: boolean;
  push?: boolean;
  writebackLinear?: boolean;
}

export interface OpenRunPrResponse {
  ok: boolean;
  action: 'created' | 'updated';
  prNumber: number;
  prUrl: string;
  snapshot: RunPrSnapshot | null;
  run?: Run;
  linearWriteback?: { ok: boolean; results: unknown[] };
}

export interface RunPrStatusResponse {
  ok: boolean;
  pr: RunPrSnapshot | null;
}

export interface ConnectionConfig {
  serverUrl: string;
  token: string;
}

export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => SocketLike;

export type RuntimeStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'stopped';

export type LiveTurnPhase = 'starting' | 'thinking' | 'tool' | 'answering' | 'idle';

export interface LiveTurnBuffer {
  turnId: string;
  runId: string;
  assistantText: string;
  traceItems: CoordinatorTraceItem[];
  livePhase: LiveTurnPhase;
  activeToolTitle?: string;
  updatedAt: string;
}

export interface RuntimeState {
  status: RuntimeStatus;
  lastError: string | null;
  /** 断线补拉游标：仅由真实持久化事件（或全量快照）推进，绝不被 agent.streamUpdate 推进。 */
  lastSeq: number;
  snapshot: SnapshotResponse;
  /** 按 ACP 会话聚合的瞬态实时流帧（不写入快照，不推进游标）。 */
  streams: Record<string, AcpNormalizedUpdate[]>;
  /** 按 event.runId 聚合的总控瞬态实时流帧（无 taskId 的流；绝不推进游标）。 */
  coordinatorStreams: Record<string, AcpNormalizedUpdate[]>;
  /** 按 event.taskId 聚合的 Worker 瞬态实时流帧（绝不推进游标）。 */
  taskStreams: Record<string, AcpNormalizedUpdate[]>;
  /** 按 turnId 聚合的活跃轮次瞬态缓冲（无 600 帧正文截断，轨迹实时聚合，turnFinished 后清理）。 */
  activeTurnStreams?: Record<string, LiveTurnBuffer>;
  /** 按 runId 缓存的总控可用斜杠命令（内置 + 实时 ACP 命令）。 */
  coordinatorCommands?: Record<string, AcpSlashCommand[]>;
  /** 按 runId 缓存的总控上下文 Token 用量读数。 */
  coordinatorUsage?: Record<string, CoordinatorUsage>;
  reconnectAttempt: number;
}

export interface CommandResult {
  ok: boolean;
  events?: ServerEvent[];
  error?: string;
}

export interface HealthResponse {
  ok: boolean;
  status: string;
  version: string;
  bindHost: string;
  uptimeMs: number;
  latestSeq: number;
}

export interface ProviderHealthResponse {
  ok: boolean;
  providers: ProviderHealth[];
}

export interface ProviderCatalogLeaderboardSummary {
  source: string;
  updatedAtSource?: string;
  fetchedAt: string;
  stale: boolean;
  entryCount: number;
}

export interface ProviderCatalogResponse {
  ok: boolean;
  providers: ProviderCatalogEntry[];
  leaderboard?: ProviderCatalogLeaderboardSummary;
}

export interface CustomAcpTestInput {
  providerId?: string;
  command?: string;
  args?: string[];
}

export interface CustomAcpTestResponse {
  ok: boolean;
  available: boolean;
  executablePath?: string;
  version?: string;
  acpSupported: boolean;
  error?: string;
}

export interface ApiProvidersListResponse {
  ok: boolean;
  presets: ApiProviderVendorPreset[];
  providers: ApiProviderPublicSummary[];
}

export interface ApiProviderCreateInput {
  id?: string;
  slug?: string;
  name: string;
  vendor: ApiProviderVendor;
  baseUrl?: string | null;
  enabled?: boolean;
  models?: ApiProviderModel[];
  defaultModel?: string | null;
  defaultEffort?: ReasoningEffort | null;
  apiKey?: string;
}

export interface ApiProviderUpdateInput {
  name?: string;
  vendor?: ApiProviderVendor;
  baseUrl?: string | null;
  enabled?: boolean;
  models?: ApiProviderModel[];
  defaultModel?: string | null;
  defaultEffort?: ReasoningEffort | null;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface ApiProviderMutationResponse {
  ok: boolean;
  provider: ApiProviderPublicSummary;
}

export interface ApiProviderDeleteResponse {
  ok: boolean;
  providerId: string;
}

export interface ApiProviderTestInput {
  vendor?: ApiProviderVendor;
  baseUrl?: string;
  apiKey?: string;
}

export interface ApiProviderTestResponse {
  ok: boolean;
  models: Array<
    ApiProviderModel & {
      aihotRank?: number;
      aihotScore?: number;
      aihotMatchedModel?: string;
      aihotVendor?: string;
    }
  >;
  matchedCount: number;
  error?: string;
}

export interface BridgeTasksResponse {
  ok: boolean;
  tasks: ExternalBridgeTask[];
}

export interface BridgeTaskResponse {
  ok: boolean;
  task: ExternalBridgeTask;
}

export interface BridgeOkResponse {
  ok: boolean;
}

export interface BridgeHandoffResponse {
  ok: boolean;
  task: ExternalBridgeTask;
  handoffPath: string;
}

export interface LeaderboardResponse {
  ok: boolean;
  leaderboard: LeaderboardSnapshot;
}

export interface LeaderboardSyncResponse {
  ok: boolean;
  synced: boolean;
  leaderboard: LeaderboardSnapshot;
  error?: string;
  rateLimitedUntil?: string;
}

export interface CoordinatorConfigInput {
  coordinatorModel?: string;
  coordinatorEffort?: ReasoningEffort;
}

export interface CoordinatorConfigResponse {
  ok: boolean;
  runId: string;
  coordinatorModel?: string;
  coordinatorEffort?: ReasoningEffort;
  appliedLive: boolean;
  restartedSession?: boolean;
}

export interface RunDiffTaskEntry {
  taskId: string;
  worktreePath: string;
  diff: string;
}

export interface RunDiffResponse {
  ok: boolean;
  runId: string;
  baseBranch: string;
  integrationBranch?: string;
  diff: string;
  taskDiffs: RunDiffTaskEntry[];
}

export interface CheckpointDiffResponse {
  ok: boolean;
  checkpointId: string;
  fromRef: string;
  toRef: string;
  diff: string;
}

export interface CheckpointRollbackOptions {
  quiesceActive?: boolean;
  reason?: string;
}

export interface CheckpointRollbackResponse {
  ok: boolean;
  runId: string;
  targetCheckpointId: string;
  backupCheckpoint: Checkpoint;
  revertedTaskIds: string[];
  targetCommitSha: string;
}

export interface MemoryDocumentMeta {
  id: string;
  slug: string;
  topic: string;
  kind: 'memory' | 'handoff';
  projectId: string;
  runId?: string;
  taskId?: string;
  filePath: string;
  version: number;
  contentHash: string;
  updatedByRole?: string;
  updatedBySessionId?: string;
  mirroredToRepo: boolean;
  updatedAt: string;
}

export interface MemoryDocument extends MemoryDocumentMeta {
  content: string;
}

export interface ProjectMemoryResponse {
  ok: boolean;
  projectId: string;
  memories: MemoryDocument[];
  handoffs: MemoryDocument[];
}

export interface CoordinatorPromptResponse {
  ok: boolean;
  turnId?: string;
  sessionId: string;
  acpSessionId: string;
  stopReason: string;
  turn?: CoordinatorTurn;
}

export interface CoordinatorCancelResponse {
  ok: boolean;
  runId: string;
  cancelled: boolean;
  turnId?: string;
}

export interface CoordinatorResetResponse {
  ok: boolean;
  reset: boolean;
  runId: string;
  turn?: CoordinatorTurn;
}

export interface CoordinatorMetaResponse {
  ok: boolean;
  runId: string;
  sessionActive: boolean;
  activeTurnId?: string;
  commands: AcpSlashCommand[];
  usage?: CoordinatorUsage;
}

export interface CoordinatorTurnsResponse {
  ok: boolean;
  runId: string;
  turns: CoordinatorTurn[];
}

export interface ProjectFileEntry {
  path: string;
  name: string;
  dir: string;
}

export interface ProjectFilesResponse {
  ok: boolean;
  projectId: string;
  files: ProjectFileEntry[];
}

export interface FolderPickOptions {
  initialPath?: string;
  title?: string;
}

export interface FolderInspectResult {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  name: string;
  isGitRepo: boolean;
  gitRoot?: string;
  defaultBranch?: string;
  currentBranch?: string;
  hasUncommittedChanges: boolean;
  hasCommits: boolean;
}

export interface FolderPickResponse {
  ok: boolean;
  cancelled: boolean;
  path?: string;
  inspection?: FolderInspectResult;
}

export interface FolderInspectResponse extends FolderInspectResult {
  ok: boolean;
}

export interface InitGitResponse extends FolderInspectResult {
  ok: boolean;
  initialized: boolean;
  alreadyGitRepo: boolean;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ClientRuntimeOptions extends ConnectionConfig {
  fetchImpl?: FetchLike;
  webSocketFactory?: WebSocketFactory;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  commandTimeoutMs?: number;
  maxStreamEntriesPerSession?: number;
  requestTimeoutMs?: number;
}

interface PendingCommand {
  resolve: (result: CommandResult) => void;
}

const OPEN_READY_STATE = 1;

export function normalizeServerUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/u, '');
  if (!trimmed) return 'http://127.0.0.1:4310';
  if (/^https?:\/\//iu.test(trimmed)) return trimmed;
  if (/^wss?:\/\//iu.test(trimmed)) return trimmed.replace(/^ws/iu, 'http');
  return `http://${trimmed}`;
}

export function buildWsUrl(serverUrl: string, token: string): string {
  const url = new URL(normalizeServerUrl(serverUrl));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  url.search = '';
  url.searchParams.set('token', token);
  return url.toString();
}

function defaultWebSocketFactory(url: string): SocketLike {
  const Ctor = (globalThis as unknown as { WebSocket?: new (target: string) => unknown }).WebSocket;
  if (!Ctor) {
    throw new Error('当前运行环境不支持 WebSocket');
  }
  return new Ctor(url) as SocketLike;
}

function defaultFetch(input: string, init?: RequestInit): Promise<Response> {
  const fn = (globalThis as unknown as { fetch?: FetchLike }).fetch;
  if (!fn) {
    return Promise.reject(new Error('当前运行环境不支持 fetch'));
  }
  return fn(input, init);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SwitchboardClientRuntime {
  private readonly serverUrl: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly commandTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxStreamEntriesPerSession: number;

  private state: RuntimeState;
  private readonly listeners = new Set<() => void>();
  private socket: SocketLike | null = null;
  private started = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private requestCounter = 0;
  private readonly pendingCommands = new Map<string, PendingCommand>();

  constructor(options: ClientRuntimeOptions) {
    this.serverUrl = normalizeServerUrl(options.serverUrl);
    this.token = options.token.trim();
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 600;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 10_000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 15_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    this.maxStreamEntriesPerSession = options.maxStreamEntriesPerSession ?? 600;
    this.state = {
      status: 'idle',
      lastError: null,
      lastSeq: 0,
      snapshot: createEmptySnapshot(),
      streams: {},
      coordinatorStreams: {},
      taskStreams: {},
      activeTurnStreams: {},
      coordinatorCommands: {},
      coordinatorUsage: {},
      reconnectAttempt: 0,
    };
  }

  getState = (): RuntimeState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get wsUrl(): string {
    return buildWsUrl(this.serverUrl, this.token);
  }

  get baseUrl(): string {
    return this.serverUrl;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (!this.token) {
      this.setState({ ...this.state, status: 'idle', lastError: '缺少访问令牌' });
      return;
    }
    this.openSocket();
  }

  stop(): void {
    this.started = false;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      this.detachSocket(socket);
      try {
        socket.close();
      } catch {
        // ignore close errors
      }
    }
    this.failPendingCommands('连接已关闭');
    this.setState({ ...this.state, status: 'stopped', reconnectAttempt: 0 });
  }

  dispose(): void {
    this.stop();
    this.listeners.clear();
  }

  private setState(next: RuntimeState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private openSocket(): void {
    this.clearReconnectTimer();
    const previousStatus = this.state.status;
    this.setState({
      ...this.state,
      status: previousStatus === 'reconnecting' ? 'reconnecting' : 'connecting',
      lastError: null,
    });

    let socket: SocketLike;
    try {
      socket = this.webSocketFactory(this.wsUrl);
    } catch (err) {
      this.handleDisconnect(errorMessage(err));
      return;
    }
    this.socket = socket;

    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.handleRawMessage(event.data);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.detachSocket(socket);
      this.socket = null;
      this.handleDisconnect('与本地服务的连接已断开，正在重连');
    };
    socket.onerror = () => {
      if (this.socket !== socket) return;
      this.setState({ ...this.state, lastError: 'WebSocket 连接异常' });
    };
  }

  private detachSocket(socket: SocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
  }

  private handleDisconnect(reason: string): void {
    this.failPendingCommands('连接已断开，命令未确认');
    if (!this.started || !this.autoReconnect) {
      this.setState({ ...this.state, status: 'stopped', lastError: reason });
      return;
    }
    const attempt = this.state.reconnectAttempt + 1;
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** Math.max(0, attempt - 1),
    );
    this.setState({
      ...this.state,
      status: 'reconnecting',
      reconnectAttempt: attempt,
      lastError: reason,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.started) return;
      this.openSocket();
    }, delay);
  }

  private sendRaw(frame: WsEnvelope): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN_READY_STATE) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      this.setState({ ...this.state, lastError: `发送失败：${errorMessage(err)}` });
      return false;
    }
  }

  private handleRawMessage(raw: unknown): void {
    let parsed: unknown;
    try {
      const text = typeof raw === 'string' ? raw : String(raw);
      parsed = JSON.parse(text);
    } catch {
      this.setState({ ...this.state, lastError: '收到无法解析的服务端消息' });
      return;
    }
    const result = WsEnvelopeSchema.safeParse(parsed);
    if (!result.success) {
      this.setState({ ...this.state, lastError: '收到不符合协议的服务端消息' });
      return;
    }
    this.handleEnvelope(result.data);
  }

  private handleEnvelope(envelope: WsEnvelope): void {
    switch (envelope.kind) {
      case 'hello': {
        this.setState({ ...this.state, status: 'connected', reconnectAttempt: 0, lastError: null });
        if (this.state.lastSeq > 0 && this.state.lastSeq <= envelope.latestSeq) {
          // 断线重连：带真实持久化游标增量补拉，绝不跳过任何持久化事件
          this.sendRaw({ kind: 'subscribe', lastSeq: this.state.lastSeq });
        } else if (this.state.lastSeq > envelope.latestSeq) {
          // 服务端数据库已重置或切换：游标失效，重新拉取全量快照
          this.setState({ ...this.state, lastSeq: 0, snapshot: createEmptySnapshot() });
          this.sendRaw({ kind: 'subscribe' });
        } else {
          this.sendRaw({ kind: 'subscribe' });
        }
        return;
      }
      case 'snapshot': {
        this.applySnapshot(envelope.snapshot);
        return;
      }
      case 'event': {
        this.handleServerEvent(envelope.event);
        return;
      }
      case 'command_ack': {
        this.handleCommandAck(envelope);
        return;
      }
      case 'ping': {
        this.sendRaw({ kind: 'pong', ts: envelope.ts });
        return;
      }
      case 'error': {
        this.setState({ ...this.state, lastError: `${envelope.code}：${envelope.message}` });
        return;
      }
      default:
        return;
    }
  }

  private applySnapshot(snapshot: SnapshotResponse): void {
    const nextLastSeq = Math.max(this.state.lastSeq, snapshot.latestSeq);
    this.setState({
      ...this.state,
      lastSeq: nextLastSeq,
      snapshot: {
        ...snapshot,
        strategies: snapshot.strategies ?? {},
        customAcpProviders: snapshot.customAcpProviders ?? {},
        apiProviders: snapshot.apiProviders ?? {},
        latestSeq: nextLastSeq,
      },
    });
  }

  private handleServerEvent(event: ServerEvent): void {
    if (event.type === 'agent.streamUpdate') {
      // 瞬态实时流帧：只进入流式缓冲，绝不推进 lastSeq / snapshot.latestSeq
      this.pushStreamUpdate(
        event.payload.update,
        event.runId,
        event.taskId,
        event.payload.turnId,
      );
      return;
    }
    if (event.seq <= this.state.lastSeq) {
      // 已应用过的持久化事件（例如订阅补拉与实时广播、command_ack 重复到达）
      return;
    }
    const projected = projectEvent(this.state.snapshot, event);
    let activeTurnStreams: Record<string, LiveTurnBuffer> = this.state.activeTurnStreams ?? {};
    let coordinatorUsage: Record<string, CoordinatorUsage> = this.state.coordinatorUsage ?? {};

    if (event.type === 'coordinator.turnStarted') {
      const turn = event.payload.turn;
      if (!activeTurnStreams[turn.id]) {
        activeTurnStreams = {
          ...activeTurnStreams,
          [turn.id]: {
            turnId: turn.id,
            runId: turn.runId,
            assistantText: turn.assistantText,
            traceItems: [...turn.traceItems],
            livePhase: 'starting',
            updatedAt: turn.startedAt,
          },
        };
      }
    } else if (event.type === 'coordinator.turnFinished') {
      const turn = event.payload.turn;
      if (activeTurnStreams[turn.id]) {
        const nextActive = { ...activeTurnStreams };
        delete nextActive[turn.id];
        activeTurnStreams = nextActive;
      }
      if (turn.origin === 'SYSTEM_RESET' && coordinatorUsage[turn.runId]) {
        const nextUsage = { ...coordinatorUsage };
        delete nextUsage[turn.runId];
        coordinatorUsage = nextUsage;
      }
    }

    this.setState({
      ...this.state,
      lastSeq: event.seq,
      snapshot: { ...projected, latestSeq: event.seq },
      activeTurnStreams,
      coordinatorUsage,
    });
  }

  private appendStream(
    bucket: Record<string, AcpNormalizedUpdate[]>,
    key: string,
    update: AcpNormalizedUpdate,
  ): Record<string, AcpNormalizedUpdate[]> {
    const appended = [...(bucket[key] ?? []), update];
    const trimmed =
      appended.length > this.maxStreamEntriesPerSession
        ? appended.slice(appended.length - this.maxStreamEntriesPerSession)
        : appended;
    return { ...bucket, [key]: trimmed };
  }

  private mergeSlashCommands(
    existing: AcpSlashCommand[] | undefined,
    incomingAcp: AcpSlashCommand[],
  ): AcpSlashCommand[] {
    const builtins = (existing ?? []).filter((c) => c.source === 'builtin');
    const seen = new Set<string>();
    const merged: AcpSlashCommand[] = [];
    for (const cmd of builtins) {
      const key = cmd.name.replace(/^\/+/, '').toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(cmd);
    }
    for (const cmd of incomingAcp) {
      const key = cmd.name.replace(/^\/+/, '').toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...cmd, source: cmd.source ?? 'acp' });
    }
    return merged;
  }

  private updateLiveTurnBuffer(
    existing: LiveTurnBuffer | undefined,
    turnId: string,
    runId: string,
    update: AcpNormalizedUpdate,
  ): LiveTurnBuffer {
    const base: LiveTurnBuffer = existing ?? {
      turnId,
      runId,
      assistantText: '',
      traceItems: [],
      livePhase: 'starting',
      updatedAt: update.timestamp,
    };

    if (update.kind === 'assistant_delta') {
      return {
        turnId: base.turnId,
        runId: base.runId || runId,
        assistantText: base.assistantText + update.text,
        traceItems: base.traceItems,
        livePhase: 'answering',
        updatedAt: update.timestamp,
      };
    }

    const nextTrace = reduceTraceUpdate(base.traceItems, update);
    if (update.kind === 'thinking') {
      return {
        turnId: base.turnId,
        runId: base.runId || runId,
        assistantText: base.assistantText,
        traceItems: nextTrace,
        livePhase: update.text ? 'thinking' : base.livePhase,
        updatedAt: update.timestamp,
      };
    }
    if (update.kind === 'tool_started') {
      return {
        turnId: base.turnId,
        runId: base.runId || runId,
        assistantText: base.assistantText,
        traceItems: nextTrace,
        livePhase: 'tool',
        activeToolTitle: update.title,
        updatedAt: update.timestamp,
      };
    }
    if (update.kind === 'tool_completed') {
      const stillRunning = nextTrace.find(
        (item): item is Extract<CoordinatorTraceItem, { kind: 'tool' }> =>
          item.kind === 'tool' && item.status === 'running',
      );
      return {
        turnId: base.turnId,
        runId: base.runId || runId,
        assistantText: base.assistantText,
        traceItems: nextTrace,
        livePhase: stillRunning ? 'tool' : 'thinking',
        ...(stillRunning ? { activeToolTitle: stillRunning.title } : {}),
        updatedAt: update.timestamp,
      };
    }
    if (update.kind === 'turn_completed') {
      return {
        turnId: base.turnId,
        runId: base.runId || runId,
        assistantText: base.assistantText,
        traceItems: nextTrace,
        livePhase: 'idle',
        updatedAt: update.timestamp,
      };
    }
    return {
      turnId: base.turnId,
      runId: base.runId || runId,
      assistantText: base.assistantText,
      traceItems: nextTrace,
      livePhase: base.livePhase,
      ...(base.activeToolTitle ? { activeToolTitle: base.activeToolTitle } : {}),
      updatedAt: update.timestamp,
    };
  }

  private pushStreamUpdate(
    update: AcpNormalizedUpdate,
    runId?: string,
    taskId?: string,
    turnId?: string,
  ): void {
    const streams = this.appendStream(this.state.streams, update.sessionId, update);
    let coordinatorStreams = this.state.coordinatorStreams;
    let taskStreams = this.state.taskStreams;
    let activeTurnStreams: Record<string, LiveTurnBuffer> = this.state.activeTurnStreams ?? {};
    let coordinatorCommands: Record<string, AcpSlashCommand[]> = this.state.coordinatorCommands ?? {};
    let coordinatorUsage: Record<string, CoordinatorUsage> = this.state.coordinatorUsage ?? {};

    if (taskId) {
      // Worker 流：按任务聚合，供任务执行流面板直接读取
      taskStreams = this.appendStream(taskStreams, taskId, update);
    } else if (runId) {
      // 总控流（无 taskId）：按 Run 聚合，供总控对话面板直接读取
      coordinatorStreams = this.appendStream(coordinatorStreams, runId, update);
    }

    if (runId && !taskId) {
      if (update.kind === 'commands_updated') {
        coordinatorCommands = {
          ...coordinatorCommands,
          [runId]: this.mergeSlashCommands(coordinatorCommands[runId], update.commands),
        };
      } else if (update.kind === 'usage_updated') {
        coordinatorUsage = {
          ...coordinatorUsage,
          [runId]: {
            used: update.used,
            size: update.size,
            updatedAt: update.timestamp,
          },
        };
      }
    }

    if (turnId) {
      activeTurnStreams = {
        ...activeTurnStreams,
        [turnId]: this.updateLiveTurnBuffer(
          activeTurnStreams[turnId],
          turnId,
          runId ?? '',
          update,
        ),
      };
    }

    this.setState({
      ...this.state,
      streams,
      coordinatorStreams,
      taskStreams,
      activeTurnStreams,
      coordinatorCommands,
      coordinatorUsage,
    });
  }

  private handleCommandAck(ack: Extract<WsEnvelope, { kind: 'command_ack' }>): void {
    const pending = this.pendingCommands.get(ack.requestId);
    if (!pending) return;
    this.pendingCommands.delete(ack.requestId);
    if (ack.ok) {
      const events = ack.events ?? [];
      for (const event of events) {
        this.handleServerEvent(event);
      }
      pending.resolve({ ok: true, events });
    } else {
      pending.resolve({ ok: false, error: ack.error ?? '命令被服务端拒绝' });
    }
  }

  private failPendingCommands(reason: string): void {
    if (this.pendingCommands.size === 0) return;
    const pending = [...this.pendingCommands.values()];
    this.pendingCommands.clear();
    for (const item of pending) {
      item.resolve({ ok: false, error: reason });
    }
  }

  async sendCommand(command: ClientCommand): Promise<CommandResult> {
    const socket = this.socket;
    if (socket && socket.readyState === OPEN_READY_STATE) {
      return new Promise<CommandResult>((resolve) => {
        const requestId = `cmd-${++this.requestCounter}`;
        const timer = setTimeout(() => {
          this.pendingCommands.delete(requestId);
          resolve({ ok: false, error: '命令确认超时' });
        }, this.commandTimeoutMs);
        this.pendingCommands.set(requestId, {
          resolve: (result) => {
            clearTimeout(timer);
            resolve(result);
          },
        });
        const sent = this.sendRaw({ kind: 'command', requestId, command });
        if (!sent) {
          const pending = this.pendingCommands.get(requestId);
          this.pendingCommands.delete(requestId);
          clearTimeout(timer);
          pending?.resolve({ ok: false, error: '连接不可用，命令未发送' });
        }
      });
    }

    try {
      const body = (await this.fetchJson('/api/commands', {
        method: 'POST',
        body: JSON.stringify(command),
      })) as { ok?: boolean; events?: ServerEvent[]; error?: string };
      if (body.ok === false) {
        return { ok: false, error: body.error ?? '命令被服务端拒绝' };
      }
      const events = body.events ?? [];
      for (const event of events) {
        this.handleServerEvent(event);
      }
      return { ok: true, events };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  async archiveProject(projectId: string, archived: boolean): Promise<CommandResult> {
    return this.sendManagementRequest(
      `/api/projects/${encodeURIComponent(projectId)}/archive`,
      'POST',
      { archived },
    );
  }

  async deleteProject(
    projectId: string,
    options?: { deleteSharedMemory?: boolean },
  ): Promise<CommandResult> {
    const deleteSharedMemory = options?.deleteSharedMemory === true;
    const query = deleteSharedMemory ? '?deleteSharedMemory=true' : '';
    return this.sendManagementRequest(
      `/api/projects/${encodeURIComponent(projectId)}${query}`,
      'DELETE',
      { deleteSharedMemory },
    );
  }

  async archiveRun(runId: string, archived: boolean): Promise<CommandResult> {
    return this.sendManagementRequest(
      `/api/runs/${encodeURIComponent(runId)}/archive`,
      'POST',
      { archived },
    );
  }

  async deleteRun(runId: string): Promise<CommandResult> {
    return this.sendManagementRequest(
      `/api/runs/${encodeURIComponent(runId)}`,
      'DELETE',
    );
  }

  async createStrategy(
    payload: Extract<ClientCommand, { type: 'strategy.create' }>['payload'],
  ): Promise<CommandResult> {
    return this.sendCommand({
      type: 'strategy.create',
      payload,
    });
  }

  async updateStrategy(
    payload: Extract<ClientCommand, { type: 'strategy.update' }>['payload'],
  ): Promise<CommandResult> {
    return this.sendCommand({
      type: 'strategy.update',
      payload,
    });
  }

  async deleteStrategy(strategyId: string): Promise<CommandResult> {
    return this.sendCommand({
      type: 'strategy.delete',
      payload: { strategyId },
    });
  }

  async setDefaultStrategy(strategyId: string): Promise<CommandResult> {
    return this.sendCommand({
      type: 'strategy.setDefault',
      payload: { strategyId },
    });
  }

  async updateProjectConfig(
    payload: Extract<ClientCommand, { type: 'project.updateConfig' }>['payload'],
  ): Promise<CommandResult> {
    return this.sendCommand({
      type: 'project.updateConfig',
      payload,
    });
  }

  async upsertCustomAcpProvider(
    payload: Extract<ClientCommand, { type: 'provider.customAcp.upsert' }>['payload'],
  ): Promise<CommandResult> {
    return this.sendCommand({
      type: 'provider.customAcp.upsert',
      payload,
    });
  }

  async deleteCustomAcpProvider(providerId: string): Promise<CommandResult> {
    return this.sendCommand({
      type: 'provider.customAcp.delete',
      payload: { providerId },
    });
  }

  async testCustomAcpProvider(input: CustomAcpTestInput): Promise<CustomAcpTestResponse> {
    return (await this.fetchJson(
      '/api/providers/custom-acp/test',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
      20_000,
    )) as CustomAcpTestResponse;
  }

  private async sendManagementRequest(
    path: string,
    method: 'POST' | 'DELETE',
    body?: Record<string, unknown>,
  ): Promise<CommandResult> {
    try {
      const response = (await this.fetchJson(path, {
        method,
        ...(body ? { body: JSON.stringify(body) } : {}),
      })) as { ok?: boolean; events?: ServerEvent[]; error?: string };
      if (response.ok === false) {
        return { ok: false, error: response.error ?? '命令被服务端拒绝' };
      }
      const events = response.events ?? [];
      for (const event of events) {
        this.handleServerEvent(event);
      }
      return { ok: true, events };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  private async fetchJson(
    path: string,
    init?: RequestInit,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.serverUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          ...(init?.headers ?? {}),
        },
      });
      const text = await response.text();
      let body: unknown = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = { ok: false, error: text };
      }
      if (!response.ok) {
        const message =
          typeof body === 'object' && body !== null && 'error' in body
            ? String((body as { error?: unknown }).error ?? response.statusText)
            : response.statusText || `HTTP ${response.status}`;
        throw new Error(message);
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  async getHealth(): Promise<HealthResponse> {
    return (await this.fetchJson('/api/health')) as HealthResponse;
  }

  async getProvidersHealth(): Promise<ProviderHealthResponse> {
    return (await this.fetchJson('/api/providers/health')) as ProviderHealthResponse;
  }

  async getProviderCatalog(
    options: { refresh?: boolean } = {},
  ): Promise<ProviderCatalogResponse> {
    const suffix = options.refresh ? '?refresh=true' : '';
    return (await this.fetchJson(
      `/api/providers/catalog${suffix}`,
      undefined,
      45_000,
    )) as ProviderCatalogResponse;
  }

  async getProviderInstallSpecs(): Promise<{ ok: boolean; specs: ProviderInstallSpec[] }> {
    return (await this.fetchJson(
      '/api/providers/install-specs',
    )) as { ok: boolean; specs: ProviderInstallSpec[] };
  }

  async startProviderInstall(
    providerId: CliProviderId,
    variant?: ProviderInstallVariant,
  ): Promise<{ ok: boolean; job: ProviderInstallJob }> {
    return (await this.fetchJson('/api/providers/install', {
      method: 'POST',
      body: JSON.stringify(variant ? { providerId, variant } : { providerId }),
    })) as { ok: boolean; job: ProviderInstallJob };
  }

  async getProviderInstallJob(
    jobId: string,
  ): Promise<{ ok: boolean; job: ProviderInstallJob }> {
    return (await this.fetchJson(
      `/api/providers/install/${encodeURIComponent(jobId)}`,
    )) as { ok: boolean; job: ProviderInstallJob };
  }

  async cancelProviderInstall(
    jobId: string,
  ): Promise<{ ok: boolean; job: ProviderInstallJob }> {
    return (await this.fetchJson(
      `/api/providers/install/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' },
    )) as { ok: boolean; job: ProviderInstallJob };
  }

  async getCodingLeaderboard(): Promise<LeaderboardResponse> {
    return (await this.fetchJson('/api/leaderboard/coding')) as LeaderboardResponse;
  }

  async listBridgeTasks(
    filter: { projectId?: string; runId?: string; taskId?: string } = {},
  ): Promise<BridgeTasksResponse> {
    const params = new URLSearchParams();
    if (filter.projectId) params.set('projectId', filter.projectId);
    if (filter.runId) params.set('runId', filter.runId);
    if (filter.taskId) params.set('taskId', filter.taskId);
    const qs = params.toString();
    return (await this.fetchJson(`/api/bridge/tasks${qs ? `?${qs}` : ''}`)) as BridgeTasksResponse;
  }

  async claimBridgeTask(taskId: string): Promise<BridgeTaskResponse> {
    return (await this.fetchJson(
      `/api/bridge/tasks/${encodeURIComponent(taskId)}/claim`,
      { method: 'POST', body: '{}' },
    )) as BridgeTaskResponse;
  }

  async reportBridgeProgress(
    taskId: string,
    input: { message: string; progress?: number },
  ): Promise<BridgeOkResponse> {
    return (await this.fetchJson(
      `/api/bridge/tasks/${encodeURIComponent(taskId)}/progress`,
      { method: 'POST', body: JSON.stringify(input) },
    )) as BridgeOkResponse;
  }

  async submitBridgeHandoff(
    taskId: string,
    input: { summary: string; content?: string },
  ): Promise<BridgeHandoffResponse> {
    return (await this.fetchJson(
      `/api/bridge/tasks/${encodeURIComponent(taskId)}/handoff`,
      { method: 'POST', body: JSON.stringify(input) },
    )) as BridgeHandoffResponse;
  }

  async syncCodingLeaderboard(): Promise<LeaderboardSyncResponse> {
    return (await this.fetchJson(
      '/api/leaderboard/coding/sync',
      { method: 'POST' },
      30_000,
    )) as LeaderboardSyncResponse;
  }

  async updateCoordinatorConfig(
    runId: string,
    config: CoordinatorConfigInput,
  ): Promise<CoordinatorConfigResponse> {
    const body: CoordinatorConfigInput = {};
    if (config.coordinatorModel !== undefined) body.coordinatorModel = config.coordinatorModel;
    if (config.coordinatorEffort !== undefined) body.coordinatorEffort = config.coordinatorEffort;
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/coordinator/config`,
      { method: 'POST', body: JSON.stringify(body) },
      60_000,
    )) as CoordinatorConfigResponse;
  }

  async getRunDiff(runId: string): Promise<RunDiffResponse> {
    return (await this.fetchJson(`/api/runs/${encodeURIComponent(runId)}/diff`)) as RunDiffResponse;
  }

  async previewCheckpointDiff(
    runId: string,
    checkpointId: string,
  ): Promise<CheckpointDiffResponse> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/checkpoints/${encodeURIComponent(checkpointId)}/diff`,
    )) as CheckpointDiffResponse;
  }

  async rollbackCheckpoint(
    runId: string,
    checkpointId: string,
    options: CheckpointRollbackOptions = {},
  ): Promise<CheckpointRollbackResponse> {
    const body: Record<string, unknown> = {};
    if (options.quiesceActive !== undefined) body.quiesceActive = options.quiesceActive;
    if (options.reason?.trim()) body.reason = options.reason.trim();
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/checkpoints/${encodeURIComponent(checkpointId)}/rollback`,
      { method: 'POST', body: JSON.stringify(body) },
      60_000,
    )) as CheckpointRollbackResponse;
  }

  async getProjectMemory(
    projectId: string,
    options: { includeHandoffs?: boolean; runId?: string } = {},
  ): Promise<ProjectMemoryResponse> {
    const params = new URLSearchParams();
    if (options.includeHandoffs) params.set('includeHandoffs', 'true');
    if (options.runId) params.set('runId', options.runId);
    const query = params.toString();
    const suffix = query ? `?${query}` : '';
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/memory${suffix}`,
    )) as ProjectMemoryResponse;
  }

  async getMemoryDocument(
    projectId: string,
    slug: string,
  ): Promise<{ ok: boolean; memory: MemoryDocument }> {
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/memory?slug=${encodeURIComponent(slug)}`,
    )) as { ok: boolean; memory: MemoryDocument };
  }

  async getRunDrift(runId: string): Promise<{ ok: boolean; drift: RunBranchDrift }> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/drift`,
    )) as { ok: boolean; drift: RunBranchDrift };
  }

  async syncRunBaseBranch(
    runId: string,
  ): Promise<{ ok: boolean; result: RunSyncBaseResult }> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/sync-base`,
      { method: 'POST', body: '{}' },
      60_000,
    )) as { ok: boolean; result: RunSyncBaseResult };
  }

  async saveProjectMemory(
    projectId: string,
    slug: string,
    input: {
      topic?: string;
      content: string;
      expectedVersion?: number;
      expectedHash?: string;
    },
  ): Promise<{ ok: boolean; memory: MemoryDocument }> {
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(slug)}`,
      { method: 'PUT', body: JSON.stringify(input) },
    )) as { ok: boolean; memory: MemoryDocument };
  }

  async deleteProjectMemory(
    projectId: string,
    slug: string,
  ): Promise<{ ok: boolean; deleted: boolean; slug: string }> {
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(slug)}`,
      { method: 'DELETE' },
    )) as { ok: boolean; deleted: boolean; slug: string };
  }

  async setProjectMemorySync(
    projectId: string,
    syncMemoryToRepo: boolean,
  ): Promise<{
    ok: boolean;
    projectId: string;
    syncMemoryToRepo: boolean;
    mirroredCount: number;
    files: string[];
  }> {
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/memory-sync`,
      { method: 'POST', body: JSON.stringify({ syncMemoryToRepo }) },
      60_000,
    )) as {
      ok: boolean;
      projectId: string;
      syncMemoryToRepo: boolean;
      mirroredCount: number;
      files: string[];
    };
  }

  async sendCoordinatorPrompt(
    runId: string,
    prompt: string,
  ): Promise<CoordinatorPromptResponse> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/coordinator/prompt`,
      {
        method: 'POST',
        body: JSON.stringify({ prompt }),
      },
      300_000,
    )) as CoordinatorPromptResponse;
  }

  async cancelCoordinatorTurn(runId: string): Promise<CoordinatorCancelResponse> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/coordinator/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
      15_000,
    )) as CoordinatorCancelResponse;
  }

  async resetCoordinatorSession(
    runId: string,
    reason?: string,
  ): Promise<CoordinatorResetResponse> {
    const body = reason?.trim() ? { reason: reason.trim() } : {};
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/coordinator/reset`,
      { method: 'POST', body: JSON.stringify(body) },
      30_000,
    )) as CoordinatorResetResponse;
  }

  async getCoordinatorMeta(runId: string): Promise<CoordinatorMetaResponse> {
    const res = (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/coordinator/meta`,
    )) as CoordinatorMetaResponse;
    const nextCommands = {
      ...(this.state.coordinatorCommands ?? {}),
      [runId]: res.commands ?? [],
    };
    let nextUsage: Record<string, CoordinatorUsage> = this.state.coordinatorUsage ?? {};
    if (res.usage) {
      nextUsage = { ...nextUsage, [runId]: res.usage };
    } else if (nextUsage[runId]) {
      const cloned = { ...nextUsage };
      delete cloned[runId];
      nextUsage = cloned;
    }
    this.setState({
      ...this.state,
      coordinatorCommands: nextCommands,
      coordinatorUsage: nextUsage,
    });
    return res;
  }

  async getCoordinatorTurns(runId: string): Promise<CoordinatorTurnsResponse> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/coordinator/turns`,
    )) as CoordinatorTurnsResponse;
  }

  async searchProjectFiles(
    projectId: string,
    query?: string,
    limit?: number,
  ): Promise<ProjectFilesResponse> {
    const params = new URLSearchParams();
    if (query !== undefined && query !== '') params.set('q', query);
    if (limit !== undefined) params.set('limit', String(limit));
    const qs = params.toString();
    const suffix = qs ? `?${qs}` : '';
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/files${suffix}`,
    )) as ProjectFilesResponse;
  }

  async pickFolder(options: FolderPickOptions = {}): Promise<FolderPickResponse> {
    const body: Record<string, string> = {};
    if (options.initialPath?.trim()) body.initialPath = options.initialPath.trim();
    if (options.title?.trim()) body.title = options.title.trim();
    return (await this.fetchJson(
      '/api/system/pick-folder',
      { method: 'POST', body: JSON.stringify(body) },
      300_000,
    )) as FolderPickResponse;
  }

  async inspectFolder(folderPath: string): Promise<FolderInspectResponse> {
    return (await this.fetchJson('/api/system/inspect-folder', {
      method: 'POST',
      body: JSON.stringify({ path: folderPath }),
    })) as FolderInspectResponse;
  }

  async listTerminals(filter?: {
    projectId?: string;
    taskId?: string;
  }): Promise<{ ok: boolean; terminals: TerminalSessionInfo[] }> {
    const params = new URLSearchParams();
    if (filter?.projectId) params.set('projectId', filter.projectId);
    if (filter?.taskId) params.set('taskId', filter.taskId);
    const qs = params.toString();
    return (await this.fetchJson(`/api/terminals${qs ? `?${qs}` : ''}`)) as {
      ok: boolean;
      terminals: TerminalSessionInfo[];
    };
  }

  async createTerminal(
    input: TerminalCreateRequest,
  ): Promise<{ ok: boolean; terminal: TerminalSessionInfo }> {
    return (await this.fetchJson('/api/terminals', {
      method: 'POST',
      body: JSON.stringify(input),
    })) as { ok: boolean; terminal: TerminalSessionInfo };
  }

  async resizeTerminal(
    terminalId: string,
    cols: number,
    rows: number,
  ): Promise<{ ok: boolean; terminal: TerminalSessionInfo }> {
    return (await this.fetchJson(
      `/api/terminals/${encodeURIComponent(terminalId)}/resize`,
      { method: 'POST', body: JSON.stringify({ cols, rows }) },
    )) as { ok: boolean; terminal: TerminalSessionInfo };
  }

  async deleteTerminal(terminalId: string): Promise<{ ok: boolean; id: string }> {
    return (await this.fetchJson(
      `/api/terminals/${encodeURIComponent(terminalId)}`,
      { method: 'DELETE' },
    )) as { ok: boolean; id: string };
  }

  buildTerminalWsUrl(terminalId: string): string {
    const url = new URL(normalizeServerUrl(this.serverUrl));
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = `/ws/terminals/${encodeURIComponent(terminalId)}`;
    url.search = '';
    url.searchParams.set('token', this.token);
    return url.toString();
  }

  async initGit(folderPath: string, defaultBranch?: string): Promise<InitGitResponse> {
    const body: { path: string; defaultBranch?: string } = { path: folderPath };
    if (defaultBranch?.trim()) body.defaultBranch = defaultBranch.trim();
    return (await this.fetchJson('/api/system/init-git', {
      method: 'POST',
      body: JSON.stringify(body),
    })) as InitGitResponse;
  }

  async getIntegrationStatus(): Promise<IntegrationStatusResponse> {
    return (await this.fetchJson('/api/integrations/status')) as IntegrationStatusResponse;
  }

  async configureLinear(input: {
    apiKey?: string;
    clear?: boolean;
    test?: boolean;
  }): Promise<LinearConfigResponse> {
    return (await this.fetchJson('/api/integrations/linear/config', {
      method: 'POST',
      body: JSON.stringify(input),
    })) as LinearConfigResponse;
  }

  async testLinearConnection(input?: { apiKey?: string }): Promise<LinearTestResponse> {
    return (await this.fetchJson('/api/integrations/linear/test', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    })) as LinearTestResponse;
  }

  async updateProjectIntegrations(
    projectId: string,
    input: ProjectIntegrationsUpdateInput,
  ): Promise<{ ok: boolean; project: Project | undefined }> {
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/integrations`,
      { method: 'POST', body: JSON.stringify(input) },
    )) as { ok: boolean; project: Project | undefined };
  }

  async listGitHubIssues(
    projectId: string,
    filter?: { state?: string; q?: string; limit?: number },
  ): Promise<GitHubIssuesListResponse> {
    const params = new URLSearchParams();
    if (filter?.state) params.set('state', filter.state);
    if (filter?.q) params.set('q', filter.q);
    if (filter?.limit !== undefined) params.set('limit', String(filter.limit));
    const qs = params.toString();
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/issues/github${qs ? `?${qs}` : ''}`,
    )) as GitHubIssuesListResponse;
  }

  async listLinearIssues(
    projectId: string,
    filter?: {
      q?: string;
      teamId?: string;
      assignee?: string;
      identifier?: string;
      limit?: number;
    },
  ): Promise<LinearIssuesListResponse> {
    const params = new URLSearchParams();
    if (filter?.q) params.set('q', filter.q);
    if (filter?.teamId) params.set('teamId', filter.teamId);
    if (filter?.assignee) params.set('assignee', filter.assignee);
    if (filter?.identifier) params.set('identifier', filter.identifier);
    if (filter?.limit !== undefined) params.set('limit', String(filter.limit));
    const qs = params.toString();
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/issues/linear${qs ? `?${qs}` : ''}`,
    )) as LinearIssuesListResponse;
  }

  async importIssue(
    projectId: string,
    input: ImportIssueInput,
  ): Promise<
    | { ok: boolean; mode: 'new_run'; run: Run }
    | { ok: boolean; mode: 'add_task'; task: TaskCard }
  > {
    return (await this.fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/issues/import`,
      { method: 'POST', body: JSON.stringify(input) },
    )) as
      | { ok: boolean; mode: 'new_run'; run: Run }
      | { ok: boolean; mode: 'add_task'; task: TaskCard };
  }

  async mergeRunLocal(runId: string, input?: MergeLocalRunInput): Promise<MergeLocalRunResponse> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/merge-local`,
      { method: 'POST', body: JSON.stringify(input ?? {}) },
      300_000,
    )) as MergeLocalRunResponse;
  }

  async openRunPr(runId: string, input?: OpenRunPrInput): Promise<OpenRunPrResponse> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/pr`,
      { method: 'POST', body: JSON.stringify(input ?? {}) },
      180_000,
    )) as OpenRunPrResponse;
  }

  async getRunPrStatus(
    runId: string,
    refreshOrOptions?: boolean | { refresh?: boolean },
  ): Promise<RunPrStatusResponse> {
    const refresh =
      typeof refreshOrOptions === 'boolean'
        ? refreshOrOptions
        : refreshOrOptions?.refresh === true;
    const suffix = refresh ? '?refresh=1' : '';
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/pr-status${suffix}`,
    )) as RunPrStatusResponse;
  }

  async writebackRunLinear(
    runId: string,
    input?: { summary?: string },
  ): Promise<{ ok: boolean; results: unknown[] }> {
    return (await this.fetchJson(
      `/api/runs/${encodeURIComponent(runId)}/linear-writeback`,
      { method: 'POST', body: JSON.stringify(input ?? {}) },
      120_000,
    )) as { ok: boolean; results: unknown[] };
  }

  async listApiProviders(): Promise<ApiProvidersListResponse> {
    return (await this.fetchJson('/api/providers/api')) as ApiProvidersListResponse;
  }

  async createApiProvider(input: ApiProviderCreateInput): Promise<ApiProviderMutationResponse> {
    return (await this.fetchJson('/api/providers/api', {
      method: 'POST',
      body: JSON.stringify(input),
    })) as ApiProviderMutationResponse;
  }

  async updateApiProvider(
    id: string,
    input: ApiProviderUpdateInput,
  ): Promise<ApiProviderMutationResponse> {
    return (await this.fetchJson(`/api/providers/api/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    })) as ApiProviderMutationResponse;
  }

  async deleteApiProvider(id: string): Promise<ApiProviderDeleteResponse> {
    return (await this.fetchJson(`/api/providers/api/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })) as ApiProviderDeleteResponse;
  }

  async testApiProvider(
    id: string,
    input?: ApiProviderTestInput,
  ): Promise<ApiProviderTestResponse> {
    return (await this.fetchJson(
      `/api/providers/api/${encodeURIComponent(id)}/test`,
      {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
      },
      30_000,
    )) as ApiProviderTestResponse;
  }
}
