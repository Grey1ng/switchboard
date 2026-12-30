import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ApiProviderModelSchema,
  ApiProviderVendorSchema,
  CLI_PROVIDER_IDS,
  ClientCommandSchema,
  ExternalIssueSchema,
  MergeLocalStrategySchema,
  ProviderCatalogEntrySchema,
  ProviderInstallVariantSchema,
  ReasoningEffortSchema,
  TerminalCreateRequestSchema,
  TerminalResizeRequestSchema,
  TerminalWsClientFrameSchema,
  WsEnvelopeSchema,
  isCoordinatorCapableProvider,
  resolveEffectiveProject,
  type ApiProviderChannel,
  type ApiProviderModel,
  type ApiProviderPublicSummary,
  type ApiProviderVendor,
  type CliProviderId,
  type ClientCommand,
  type CollaborationStrategy,
  type ExternalIssue,
  type IssueRef,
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
  type ServerEvent,
  type TaskStatus,
  type WsEnvelope,
} from '@switchboard/contracts';
import {
  CasConflictError,
  McpCollabBus,
  MarkdownMemoryStore,
  McpTokenRegistry,
  sanitizeSlug,
} from '@switchboard/mcp-bus';
import { AcpClient } from '@switchboard/acp-client';
import { CommandRejectedError } from '../orchestrator/index.js';
import {
  BaseSyncConflictError,
  CheckpointStore,
  MainWorktreeDirtyError,
  WorktreeManager,
} from '../git/index.js';
import {
  GitHubCliAdapter,
  LINEAR_API_KEY_SECRET,
  LinearGraphqlAdapter,
  LocalSecretStore,
  PrMonitorService,
  buildRunPrBody,
  redactGitHubTokens,
} from '../integrations/index.js';
import { PermissionPolicyEngine } from '../policy/index.js';
import {
  AcpSessionRuntime,
  BUILTIN_COORDINATOR_COMMANDS,
  BridgeOperationError,
  unwrapWindowsCmdShim,
  type AcpSessionRuntimeOptions,
} from '../runtime/index.js';
import {
  API_PROVIDER_VENDOR_PRESETS,
  apiProviderSecretName,
  fetchRemoteModels,
  redactSecretText,
  type FetchLike,
} from '../runtime/api-agent/index.js';
import { EventSink, OutboxRunner, type OutboxHandlerMap } from '../storage/index.js';
import { AihotLeaderboardService } from './aihot-leaderboard.js';
import { LocalAuthGuard } from './auth-guard.js';
import {
  ProviderCatalogService,
  resolveDefaultProviderCatalogCachePath,
} from './provider-catalog.js';
import {
  probeCustomAcpProvider,
  probeProvidersHealth,
  type ProviderProbeConfig,
} from './provider-health.js';
import {
  ProviderInstallerService,
} from './provider-installer.js';
import {
  initGitRepo,
  inspectFolder,
  pickFolderNativeWindows,
  type FolderPickerFn,
} from './system-folder.js';
import { listProjectFiles } from './workspace-files.js';
import { TerminalManager } from '../terminal/index.js';

export interface ProviderInstallerLike {
  getInstallSpecs(): ProviderInstallSpec[];
  startInstall(providerId: CliProviderId, variant?: ProviderInstallVariant): ProviderInstallJob;
  getJob(jobId: string): ProviderInstallJob | undefined;
  cancel(jobId: string): ProviderInstallJob | undefined;
  dispose(): Promise<void>;
}

export interface SwitchboardServerOptions {
  port?: number;
  portAutoIncrement?: boolean;
  maxPortAttempts?: number;
  dbPath?: string;
  token?: string;
  extraAllowedOrigins?: string[];
  outboxHandlers?: OutboxHandlerMap;
  providerConfig?: ProviderProbeConfig;
  providerProber?: () => Promise<ProviderHealth[]>;
  leaderboardService?: AihotLeaderboardService;
  providerCatalogService?: ProviderCatalogService;
  providerInstaller?: ProviderInstallerLike;
  enableLeaderboardAutoSync?: boolean;
  cacheDir?: string;
  folderPicker?: FolderPickerFn;
  memoryRootDir?: string;
  worktreeRoot?: string;
  mcpBus?: McpCollabBus;
  tokenRegistry?: McpTokenRegistry;
  policyEngine?: PermissionPolicyEngine;
  runtime?: false | Partial<AcpSessionRuntimeOptions>;
  terminalManager?: TerminalManager;
  secretStore?: LocalSecretStore;
  apiProviderFetch?: FetchLike;
  githubAdapter?: GitHubCliAdapter;
  linearAdapter?: LinearGraphqlAdapter;
  enablePrPolling?: boolean;
  prPollIntervalMs?: number;
  webDistDir?: string;
  skipDefaultStrategySeed?: boolean;
}

export interface SwitchboardServerInstance {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly sink: EventSink;
  readonly outboxRunner: OutboxRunner;
  readonly authGuard: LocalAuthGuard;
  readonly mcpBus: McpCollabBus;
  readonly tokenRegistry: McpTokenRegistry;
  readonly memoryStore: MarkdownMemoryStore;
  readonly policyEngine: PermissionPolicyEngine;
  readonly worktreeManager: WorktreeManager;
  readonly checkpointStore: CheckpointStore;
  readonly leaderboardService: AihotLeaderboardService;
  readonly providerCatalogService: ProviderCatalogService;
  readonly runtime: AcpSessionRuntime | null;
  readonly terminalManager: TerminalManager;
  readonly secretStore: LocalSecretStore;
  readonly githubAdapter: GitHubCliAdapter;
  readonly linearAdapter: LinearGraphqlAdapter;
  readonly prMonitor: PrMonitorService;
  ensureDefaultStrategy(): Promise<CollaborationStrategy | null>;
  broadcastEvent(event: ServerEvent): void;
  close(): Promise<void>;
}

const SERVER_VERSION = '0.1.0';
const BIND_HOST = '127.0.0.1' as const;

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function isReservedServerRoute(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/mcp' ||
    pathname.startsWith('/mcp/') ||
    pathname === '/ws' ||
    pathname.startsWith('/ws/')
  );
}

function isPathWithinRoot(rootDir: string, candidatePath: string): boolean {
  const normalizedRoot = path.resolve(rootDir);
  const normalizedCandidate = path.resolve(candidatePath);
  const rel = path.relative(normalizedRoot, normalizedCandidate);
  if (!rel) return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (process.platform === 'win32') {
    const rootLower = normalizedRoot.toLowerCase();
    const candLower = normalizedCandidate.toLowerCase();
    const rootPrefix = rootLower.endsWith(path.sep) ? rootLower : `${rootLower}${path.sep}`;
    return candLower === rootLower || candLower.startsWith(rootPrefix);
  }
  return true;
}

function isStrictChildPath(rootDir: string, candidatePath: string): boolean {
  const normalizedRoot = path.resolve(rootDir);
  const normalizedCandidate = path.resolve(candidatePath);
  if (process.platform === 'win32') {
    if (normalizedRoot.toLowerCase() === normalizedCandidate.toLowerCase()) return false;
  } else if (normalizedRoot === normalizedCandidate) {
    return false;
  }
  return isPathWithinRoot(normalizedRoot, normalizedCandidate);
}

function isSameResolvedPath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

async function serveStaticWebAsset(
  req: IncomingMessage,
  res: ServerResponse,
  webDistRoot: string,
  url: URL,
): Promise<void> {
  const rawPath = (req.url ?? '/').split(/[?#]/u, 1)[0] ?? '/';
  let decodedRawPath: string;
  try {
    decodedRawPath = decodeURIComponent(rawPath);
  } catch {
    sendJson(res, 400, { ok: false, error: 'Invalid URL encoding' });
    return;
  }

  if (decodedRawPath.includes('\0') || decodedRawPath.includes('\\')) {
    sendJson(res, 403, { ok: false, error: 'Forbidden path' });
    return;
  }

  const rawSegments = rawPath.split('/');
  const decodedSegments = decodedRawPath.split('/');
  if (
    rawSegments.some((seg) => seg === '..' || seg.toLowerCase() === '%2e%2e') ||
    decodedSegments.some((seg) => seg === '..')
  ) {
    sendJson(res, 403, { ok: false, error: 'Path traversal is forbidden' });
    return;
  }

  const stripped = decodedRawPath.replace(/^\/+/u, '');
  const requestedRel = stripped.length === 0 ? 'index.html' : stripped;
  const candidatePath = path.resolve(webDistRoot, requestedRel);
  if (!isPathWithinRoot(webDistRoot, candidatePath)) {
    sendJson(res, 403, { ok: false, error: 'Path traversal is forbidden' });
    return;
  }

  let realRoot: string;
  try {
    realRoot = await fs.realpath(webDistRoot);
  } catch {
    sendJson(res, 404, { ok: false, error: 'Static web directory not found' });
    return;
  }

  let targetPath: string | null = null;
  let isIndexFallback = false;

  try {
    const stat = await fs.stat(candidatePath);
    if (stat.isFile()) {
      const realCandidate = await fs.realpath(candidatePath);
      if (!isPathWithinRoot(realRoot, realCandidate)) {
        sendJson(res, 403, { ok: false, error: 'Path traversal is forbidden' });
        return;
      }
      targetPath = realCandidate;
    }
  } catch {
    // Missing file; handle SPA fallback below if path has no file extension.
  }

  if (!targetPath) {
    const ext = path.extname(decodedRawPath);
    if (ext === '') {
      const indexPath = path.resolve(webDistRoot, 'index.html');
      try {
        const indexStat = await fs.stat(indexPath);
        if (indexStat.isFile()) {
          const realIndex = await fs.realpath(indexPath);
          if (!isPathWithinRoot(realRoot, realIndex)) {
            sendJson(res, 403, { ok: false, error: 'Path traversal is forbidden' });
            return;
          }
          targetPath = realIndex;
          isIndexFallback = true;
        }
      } catch {
        targetPath = null;
      }
    }
  }

  if (!targetPath) {
    sendJson(res, 404, { ok: false, error: `Static asset not found: ${url.pathname}` });
    return;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const contentType = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
  const isIndexFile = isIndexFallback || path.basename(targetPath).toLowerCase() === 'index.html';
  const cacheControl = isIndexFile
    ? 'no-store'
    : url.pathname.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=3600';

  const content = await fs.readFile(targetPath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(content.byteLength),
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(content);
  }
}

const ACTIVE_PR_BLOCKING_TASK_STATUSES = new Set<TaskStatus>([
  'RUNNING',
  'DISPATCHED',
  'VERIFYING',
  'IN_REVIEW',
  'MERGING',
  'CONFLICT_RESOLVING',
  'AWAITING_APPROVAL',
  'AWAITING_CLARIFICATION',
]);

class RouteHttpError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code?: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RouteHttpError';
  }
}

function findActiveTasksForRun<T extends { runId: string; status: TaskStatus }>(
  tasks: Record<string, T>,
  runId: string,
): T[] {
  return Object.values(tasks).filter(
    (t) => t.runId === runId && ACTIVE_PR_BLOCKING_TASK_STATUSES.has(t.status),
  );
}

function resolveRunHeadBranch(run: Run, tasks: Record<string, { runId: string; status: TaskStatus; branchName?: string }>): string | undefined {
  if (run.mode !== 'single' && run.integrationBranch) {
    return run.integrationBranch;
  }
  const candidates = Object.values(tasks).filter(
    (t) => t.runId === run.id && t.status !== 'CANCELLED' && Boolean(t.branchName),
  );
  const integrated = candidates.find((t) => t.status === 'INTEGRATED');
  if (integrated?.branchName) return integrated.branchName;
  const finalReview = candidates.find((t) => t.status === 'READY_FOR_FINAL_REVIEW');
  if (finalReview?.branchName) return finalReview.branchName;
  return candidates[candidates.length - 1]?.branchName ?? run.integrationBranch;
}

function buildIssueImportContext(issue: ExternalIssue): string {
  const lines = [
    `## 外部来源\n- 平台：${issue.source === 'github' ? 'GitHub' : 'Linear'}\n- 编号：${issue.identifier}\n- 状态：${issue.state}${issue.url ? `\n- 链接：${issue.url}` : ''}`,
    `## 原始正文\n\n${issue.body.trim() || '（无正文）'}`,
  ];
  if (issue.labels.length > 0) {
    lines.push(`## 标签\n\n${issue.labels.join(', ')}`);
  }
  if (issue.assignee) {
    lines.push(`## 负责人\n\n${issue.assignee}`);
  }
  if (issue.subIssues && issue.subIssues.length > 0) {
    lines.push(
      `## 子问题\n\n${issue.subIssues.map((s) => `- ${s.identifier}：${s.title}（${s.state}）`).join('\n')}`,
    );
  }
  if (issue.comments && issue.comments.length > 0) {
    lines.push(
      `## 评论记录\n\n${issue.comments.map((c) => `- **${c.author}**（${c.createdAt}）：${c.body}`).join('\n')}`,
    );
  }
  return lines.join('\n\n');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

export async function createSwitchboardServer(
  options: SwitchboardServerOptions = {},
): Promise<SwitchboardServerInstance> {
  const startedAt = Date.now();
  const sink = new EventSink({ dbPath: options.dbPath });
  const mergedHandlers: OutboxHandlerMap = { ...(options.outboxHandlers ?? {}) };
  const outboxRunner = new OutboxRunner(sink, mergedHandlers);
  const authGuard = new LocalAuthGuard({
    token: options.token,
    allowedOrigins: [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      ...(options.extraAllowedOrigins ?? []),
    ],
  });

  const wsClients = new Set<WebSocket>();
  const wss = new WebSocketServer({ noServer: true });
  const terminalWss = new WebSocketServer({ noServer: true });
  const terminalManager = options.terminalManager ?? new TerminalManager();

  const broadcastEvent = (event: ServerEvent) => {
    const frame: WsEnvelope = { kind: 'event', event };
    const serialized = JSON.stringify(frame);
    for (const client of wsClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  };

  const scheduleOutboxDrain = () => {
    // 用宏任务调度，避开上一轮 drain 循环已退出但 draining 标志尚未复位的微任务窗口（防 PENDING 丢失唤醒）
    setTimeout(() => {
      void outboxRunner.drain().catch((err) => {
        console.warn(
          '[switchboard] 后台 Outbox 排空异常：',
          err instanceof Error ? err.message : String(err),
        );
      });
    }, 0);
  };
  let providerCatalogServiceRef: ProviderCatalogService | null = null;
  const commitAndBroadcast = (command: ClientCommand) => {
    const committed = sink.commitCommand(command);
    if (
      command.type === 'provider.customAcp.upsert' ||
      command.type === 'provider.customAcp.delete' ||
      command.type === 'provider.api.upsert' ||
      command.type === 'provider.api.delete'
    ) {
      providerCatalogServiceRef?.invalidateCache();
    }
    for (const event of committed.events) {
      broadcastEvent(event);
    }
    scheduleOutboxDrain();
    return committed;
  };

  const tokenRegistry = options.tokenRegistry ?? new McpTokenRegistry();
  const worktreeManager = new WorktreeManager({ worktreeRoot: options.worktreeRoot });
  const checkpointStore = new CheckpointStore();
  const secretStore = options.secretStore ?? new LocalSecretStore();
  const githubAdapter = options.githubAdapter ?? new GitHubCliAdapter();
  const linearAdapter =
    options.linearAdapter ??
    new LinearGraphqlAdapter({
      secretStore,
    });
  let linearViewerCache: { name?: string; email?: string; teams?: Array<{ id: string; key: string; name: string }> } = {};

  const buildIntegrationStatus = async (extraLinearError?: string) => {
    const github = await githubAdapter.getStatus();
    const configured = await secretStore.hasSecret(LINEAR_API_KEY_SECRET).catch(() => false);
    const maskedKeyHint = configured
      ? await secretStore.getMaskedHint(LINEAR_API_KEY_SECRET).catch(() => undefined)
      : undefined;
    const rawStatus = {
      github,
      linear: {
        configured,
        storageKind: secretStore.storageKind,
        ...(maskedKeyHint ? { maskedKeyHint } : {}),
        ...(linearViewerCache.name ? { viewerName: linearViewerCache.name } : {}),
        ...(linearViewerCache.email ? { viewerEmail: linearViewerCache.email } : {}),
        ...(linearViewerCache.teams ? { teams: linearViewerCache.teams } : {}),
        ...(extraLinearError ? { error: extraLinearError } : {}),
        ...(secretStore.updatedAt ? { updatedAt: secretStore.updatedAt } : {}),
      },
    };
    const safeText = JSON.stringify(rawStatus);
    const key = await secretStore.getSecret(LINEAR_API_KEY_SECRET).catch(() => undefined);
    return JSON.parse(redactGitHubTokens(safeText, [key])) as typeof rawStatus;
  };

  const performLinearWritebackForRun = async (run: Run, summary: string) => {
    const snap = sink.getSnapshot();
    const refs: IssueRef[] = [];
    const seen = new Set<string>();
    const pushRef = (ref?: IssueRef) => {
      if (!ref || ref.source !== 'linear') return;
      const key = ref.externalId || ref.identifier;
      if (seen.has(key)) return;
      seen.add(key);
      refs.push(ref);
    };
    pushRef(run.sourceIssueRef);
    for (const t of Object.values(snap.tasks)) {
      if (t.runId === run.id) pushRef(t.sourceIssueRef);
    }
    const results: Array<{
      issueId: string;
      identifier: string;
      ok: boolean;
      attachmentLinked?: boolean;
      commentCreated?: boolean;
      error?: string;
    }> = [];
    for (const ref of refs) {
      try {
        const res = await linearAdapter.writebackPrLink({
          issueId: ref.externalId,
          ...(run.prUrl ? { prUrl: run.prUrl } : {}),
          ...(run.prNumber !== undefined ? { prNumber: run.prNumber } : {}),
          runTitle: run.title,
          summary,
        });
        results.push({
          issueId: ref.externalId,
          identifier: ref.identifier,
          ok: res.ok,
          attachmentLinked: res.attachmentLinked,
          commentCreated: res.commentCreated,
          ...(res.error ? { error: redactGitHubTokens(res.error, [await secretStore.getSecret(LINEAR_API_KEY_SECRET).catch(() => undefined)]) } : {}),
        });
      } catch (err) {
        const key = await secretStore.getSecret(LINEAR_API_KEY_SECRET).catch(() => undefined);
        results.push({
          issueId: ref.externalId,
          identifier: ref.identifier,
          ok: false,
          error: redactGitHubTokens(err instanceof Error ? err.message : String(err), [key]),
        });
      }
    }
    return results;
  };
  const policyEngine = options.policyEngine ?? new PermissionPolicyEngine();
  const memoryStore =
    options.mcpBus?.memoryStore ??
    new MarkdownMemoryStore({
      rootDir: options.memoryRootDir,
      repoPathResolver: (projectId) => sink.getSnapshot().projects[projectId]?.repoPath,
    });

  let baseUrlRef = '';
  const getBaseUrl = () => baseUrlRef || `http://${BIND_HOST}:${options.port ?? 4310}`;

  const getCustomAcpProviders = () =>
    Object.values(sink.getSnapshot().customAcpProviders ?? {});

  const buildApiProviderPublicSummary = async (
    channel: ApiProviderChannel,
  ): Promise<ApiProviderPublicSummary> => {
    const secretName = apiProviderSecretName(channel.id);
    const hasApiKey = await secretStore.hasSecret(secretName).catch(() => false);
    const apiKeyHint = hasApiKey
      ? await secretStore.getMaskedHint(secretName).catch(() => undefined)
      : undefined;
    return {
      ...channel,
      hasApiKey,
      ...(apiKeyHint ? { apiKeyHint } : {}),
      storageKind: secretStore.storageKind,
    };
  };

  const getApiProviderSummaries = async (): Promise<ApiProviderPublicSummary[]> => {
    const channels = Object.values(sink.getSnapshot().apiProviders ?? {});
    return Promise.all(channels.map((ch) => buildApiProviderPublicSummary(ch)));
  };

  const getMergedCustomAcpProviders = () => {
    const merged = new Map(
      (options.providerConfig?.customAcpProviders ?? []).map((p) => [p.id, p]),
    );
    for (const p of getCustomAcpProviders()) {
      merged.set(p.id, p);
    }
    return [...merged.values()];
  };

  const getProvidersHealth = async () => {
    const customProviders = getMergedCustomAcpProviders();
    if (options.providerProber) {
      const base = await options.providerProber();
      const existingIds = new Set(base.map((h) => h.providerId));
      const extra = await Promise.all(
        customProviders
          .filter((p) => !existingIds.has(p.id))
          .map((p) => probeCustomAcpProvider(p)),
      );
      return [...base, ...extra];
    }
    return probeProvidersHealth({
      ...(options.providerConfig ?? {}),
      customAcpProviders: customProviders,
    });
  };
  const folderPicker = options.folderPicker ?? pickFolderNativeWindows;

  let effectiveCacheDir = options.cacheDir;
  let ephemeralCacheDir: string | null = null;
  if (!effectiveCacheDir && (options.dbPath === ':memory:' || Boolean(process.env.VITEST))) {
    ephemeralCacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-cache-'));
    effectiveCacheDir = ephemeralCacheDir;
  }

  const leaderboardService =
    options.leaderboardService ??
    new AihotLeaderboardService({
      ...(effectiveCacheDir
        ? { cachePath: path.join(effectiveCacheDir, 'aihot-coding-leaderboard.json') }
        : {}),
    });

  const providerCatalogService =
    options.providerCatalogService ??
    new ProviderCatalogService({
      providerConfig: options.providerConfig,
      getCustomAcpProviders,
      getApiProviders: getApiProviderSummaries,
      providerProber: options.providerProber,
      leaderboardService,
      ...(effectiveCacheDir
        ? { cachePath: path.join(effectiveCacheDir, 'provider-catalog.json') }
        : {}),
    });
  providerCatalogServiceRef = providerCatalogService;

  const providerInstaller =
    options.providerInstaller ??
    new ProviderInstallerService({
      onInstallSucceeded: () => providerCatalogService.invalidateCache(),
    });

  const shouldAutoSyncLeaderboard =
    options.enableLeaderboardAutoSync ?? !process.env.VITEST;
  if (shouldAutoSyncLeaderboard) {
    leaderboardService.startAutoSync();
  }

  const getEffectiveProject = (projectId: string): Project | undefined => {
    const snap = sink.getSnapshot();
    const project = snap.projects[projectId];
    return project ? resolveEffectiveProject(project, snap.strategies) : undefined;
  };

  const readCachedCatalogEntries = async (): Promise<ProviderCatalogEntry[] | null> => {
    const cacheFilePath = effectiveCacheDir
      ? path.join(effectiveCacheDir, 'provider-catalog.json')
      : resolveDefaultProviderCatalogCachePath();
    try {
      const raw = await fs.readFile(cacheFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { entries?: unknown };
      if (!Array.isArray(parsed?.entries) || parsed.entries.length === 0) return null;
      const entries: ProviderCatalogEntry[] = [];
      for (const item of parsed.entries) {
        const checked = ProviderCatalogEntrySchema.safeParse(item);
        if (checked.success) entries.push(checked.data);
      }
      return entries.length > 0 ? entries : null;
    } catch {
      return null;
    }
  };

  const ensureDefaultStrategy = async (): Promise<CollaborationStrategy | null> => {
    const existing = Object.values(sink.getSnapshot().strategies);
    if (existing.length > 0) {
      return existing.find((s) => s.isDefault) ?? existing[0] ?? null;
    }

    let coordinatorProvider: CliProviderId = 'agy';
    let coordinatorModel: string | undefined;
    let coordinatorEffort: ReasoningEffort | undefined;
    let availableProviders: CliProviderId[] = [...CLI_PROVIDER_IDS];
    let allowedModelsByProvider: Record<string, string[]> | undefined;

    const cachedEntries = await readCachedCatalogEntries();
    if (cachedEntries && cachedEntries.length > 0) {
      const availableEntries = cachedEntries.filter((entry) => entry.available);
      const coordEntry =
        availableEntries.find(
          (entry) =>
            entry.supportsCoordinator !== false && isCoordinatorCapableProvider(entry.providerId),
        ) ??
        cachedEntries.find(
          (entry) =>
            entry.supportsCoordinator !== false && isCoordinatorCapableProvider(entry.providerId),
        );
      if (coordEntry) {
        coordinatorProvider = coordEntry.providerId;
        const recommendedCoordModels = coordEntry.models.filter(
          (m) => m.recommendedDefaultAllowed && !m.locked,
        );
        const preferredDefault = coordEntry.defaultModel
          ? recommendedCoordModels.find((m) => m.id === coordEntry.defaultModel)
          : undefined;
        coordinatorModel = preferredDefault?.id ?? recommendedCoordModels[0]?.id ?? coordEntry.defaultModel;
        coordinatorEffort = coordEntry.defaultEffort;
      }
      if (availableEntries.length > 0) {
        availableProviders = availableEntries.map((entry) => entry.providerId);
      }
      if (!availableProviders.includes(coordinatorProvider)) {
        availableProviders = [coordinatorProvider, ...availableProviders];
      }
      const allowed: Record<string, string[]> = {};
      for (const entry of cachedEntries) {
        if (entry.providerId === 'trae' || !availableProviders.includes(entry.providerId)) continue;
        const recommended = entry.models
          .filter((m) => m.recommendedDefaultAllowed && !m.locked)
          .map((m) => m.id);
        if (recommended.length > 0) {
          allowed[entry.providerId] = recommended;
        }
      }
      if (Object.keys(allowed).length > 0) {
        allowedModelsByProvider = allowed;
      }
    } else if (options.providerProber || !process.env.VITEST) {
      try {
        const healthList = await getProvidersHealth();
        const availableHealth = healthList.filter((h) => h.available);
        const coordHealth = availableHealth.find(
          (h) => h.supportsCoordinator !== false && isCoordinatorCapableProvider(h.providerId),
        );
        if (coordHealth) {
          coordinatorProvider = coordHealth.providerId;
        }
        if (availableHealth.length > 0) {
          availableProviders = availableHealth.map((h) => h.providerId);
        }
        if (!availableProviders.includes(coordinatorProvider)) {
          availableProviders = [coordinatorProvider, ...availableProviders];
        }
      } catch {
        // Fallback safely to default providers when probing fails
      }
    }

    // Re-check right before committing to preserve strict idempotency
    const recheck = Object.values(sink.getSnapshot().strategies);
    if (recheck.length > 0) {
      return recheck.find((s) => s.isDefault) ?? recheck[0] ?? null;
    }

    const committed = commitAndBroadcast({
      type: 'strategy.create',
      payload: {
        name: '默认多引擎协作',
        coordinatorProvider,
        ...(coordinatorModel ? { coordinatorModel } : {}),
        ...(coordinatorEffort ? { coordinatorEffort } : {}),
        availableProviders,
        ...(allowedModelsByProvider ? { allowedModelsByProvider } : {}),
        permissionMode: 'GRADED',
        autoApprovePlan: false,
        isDefault: true,
      },
    });
    const createdEvt = committed.events.find((e) => e.type === 'strategy.created');
    return createdEvt && createdEvt.type === 'strategy.created'
      ? createdEvt.payload.strategy
      : (Object.values(sink.getSnapshot().strategies)[0] ?? null);
  };

  let runtime: AcpSessionRuntime | null = null;
  const mcpBus =
    options.mcpBus ??
    new McpCollabBus({
      tokenRegistry,
      memoryStore,
      submitCommand: (command) => {
        const committed = commitAndBroadcast(command);
        if (command.type === 'task.submitHandoff') {
          runtime?.notifyBridgeTaskSubmitted(command.payload.taskId);
        }
        return committed;
      },
      broadcastEvent,
      getProjectMemorySync: (projectId) => {
        const p = sink.getSnapshot().projects[projectId];
        return p ? { syncMemoryToRepo: p.syncMemoryToRepo, repoPath: p.repoPath } : undefined;
      },
      getProjectAvailableProviders: (projectId) => {
        return getEffectiveProject(projectId)?.availableProviders;
      },
      getProjectAllowedModels: (projectId) => {
        return getEffectiveProject(projectId)?.allowedModelsByProvider;
      },
      getTaskProviderId: (taskId) => {
        const t = sink.getSnapshot().tasks[taskId];
        return t?.providerId;
      },
      getReviewContext: async (_session, taskId) => {
        const snap = sink.getSnapshot();
        const task = snap.tasks[taskId];
        if (!task) return { error: `Task not found: ${taskId}` };
        const rawProject = snap.projects[task.projectId];
        const project = rawProject
          ? resolveEffectiveProject(rawProject, snap.strategies)
          : undefined;
        const run = snap.runs[task.runId];
        const handoff = await memoryStore.read({
          projectId: task.projectId,
          slug: taskId,
          kind: 'handoff',
          runId: task.runId,
        });
        const baseRef = run?.integrationBranch ?? run?.baseBranch;
        const diff = task.worktreePath
          ? await worktreeManager
              .getWorktreeDiff({ worktreePath: task.worktreePath, ...(baseRef ? { baseRef } : {}) })
              .catch(() => '')
          : '';
        const verification = runtime?.getLastVerificationResult(taskId) ?? null;
        return {
          task,
          handoff,
          diff,
          verification,
          availableProviders: project?.availableProviders ?? [],
          allowedModelsByProvider: project?.allowedModelsByProvider ?? {},
        };
      },
    });

  if (options.runtime !== false) {
    runtime = new AcpSessionRuntime({
      sink,
      tokenRegistry,
      memoryStore,
      worktreeManager,
      checkpointStore,
      policyEngine,
      mcpBus,
      secretStore,
      getBaseUrl,
      broadcastEvent,
      drainOutbox: () => void outboxRunner.drain(),
      getProviderHealth: getProvidersHealth,
      getProviderCatalog: () => providerCatalogService.getCatalog(),
      getCachedProviderCatalog: () => providerCatalogService.getCachedCatalogSync(),
      onCleanupRunTerminals: async (runId) => {
        const terminals = terminalManager.listSessions().filter((t) => t.runId === runId);
        await Promise.all(terminals.map((t) => terminalManager.closeSession(t.id).catch(() => false)));
      },
      ...(options.runtime ?? {}),
    });
    const runtimeHandlers = runtime.getOutboxHandlers();
    for (const [key, handler] of Object.entries(runtimeHandlers)) {
      const effectType = key as keyof OutboxHandlerMap;
      if (!mergedHandlers[effectType] && handler) {
        mergedHandlers[effectType] = handler;
      }
    }
    runtime.recoverInterruptedTurns();
  }

  const prMonitor = new PrMonitorService({
    sink: {
      getSnapshot: () => sink.getSnapshot(),
      executeCommand: (command) => {
        commitAndBroadcast(command);
      },
    },
    githubAdapter,
    linearAdapter,
    intervalMs: options.prPollIntervalMs ?? 45_000,
    autoStart: options.enablePrPolling ?? true,
  });

  const reclaimRunResourcesBeforeDelete = async (runId: string): Promise<void> => {
    const snap = sink.getSnapshot();
    const run = snap.runs[runId];
    const project = run ? snap.projects[run.projectId] : undefined;
    const runTasks = Object.values(snap.tasks).filter((t) => t.runId === runId);

    // 1. 关停关联活跃 ACP 会话（总控与 Worker）并清理挂起权限请求
    if (runtime) {
      await runtime.cleanupRunResources(runId, run?.projectId ?? '').catch((err) => {
        console.warn(
          '[switchboard] 删除前回收 ACP 会话异常：',
          err instanceof Error ? err.message : String(err),
        );
      });
    }

    // 2. 关闭关联 ConPTY 终端，释放 Windows 目录句柄避免 EBUSY
    await terminalManager.closeByRun(runId).catch(() => undefined);
    for (const task of runTasks) {
      await terminalManager.closeByTask(task.id).catch(() => undefined);
      if (task.worktreePath) {
        await terminalManager.closeByWorktree(task.worktreePath).catch(() => undefined);
      }
    }

    // 3. 仅清理位于 worktreeRoot 内且非业务仓库目录的隔离临时 Worktree
    const worktreeRoot = worktreeManager.worktreeRoot;
    if (project) {
      const candidatePaths = new Set<string>();
      for (const task of runTasks) {
        if (task.worktreePath) candidatePaths.add(task.worktreePath);
      }
      for (const wtPath of candidatePaths) {
        const allowed =
          isStrictChildPath(worktreeRoot, wtPath) &&
          !isSameResolvedPath(wtPath, project.repoPath) &&
          !isSameResolvedPath(wtPath, worktreeRoot);
        if (!allowed) continue;
        await worktreeManager
          .removeWorktree({ repoPath: project.repoPath, worktreePath: wtPath, force: true })
          .catch(() => undefined);
        if (
          isStrictChildPath(worktreeRoot, wtPath) &&
          !isSameResolvedPath(wtPath, project.repoPath)
        ) {
          await fs
            .rm(wtPath, { recursive: true, force: true, maxRetries: 3 })
            .catch(() => undefined);
        }
      }
    }
  };

  wss.on('connection', (ws) => {
    wsClients.add(ws);
    const hello: WsEnvelope = {
      kind: 'hello',
      serverVersion: SERVER_VERSION,
      latestSeq: sink.getSnapshot().latestSeq,
    };
    ws.send(JSON.stringify(hello));

    ws.on('message', (data) => {
      try {
        const parsed = WsEnvelopeSchema.parse(JSON.parse(data.toString('utf8')));
        if (parsed.kind === 'ping') {
          const pong: WsEnvelope = { kind: 'pong', ts: parsed.ts };
          ws.send(JSON.stringify(pong));
          return;
        }
        if (parsed.kind === 'subscribe') {
          if (parsed.lastSeq !== undefined) {
            const missed = sink.listEventsSince(parsed.lastSeq);
            for (const event of missed) {
              const frame: WsEnvelope = { kind: 'event', event };
              ws.send(JSON.stringify(frame));
            }
          } else {
            const snapFrame: WsEnvelope = { kind: 'snapshot', snapshot: sink.getSnapshot() };
            ws.send(JSON.stringify(snapFrame));
          }
          return;
        }
        if (parsed.kind === 'command') {
          try {
            const committed = commitAndBroadcast(parsed.command);
            const ack: WsEnvelope = {
              kind: 'command_ack',
              requestId: parsed.requestId,
              ok: true,
              events: committed.events,
            };
            ws.send(JSON.stringify(ack));
          } catch (err) {
            const ack: WsEnvelope = {
              kind: 'command_ack',
              requestId: parsed.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
            ws.send(JSON.stringify(ack));
          }
        }
      } catch (err) {
        const errFrame: WsEnvelope = {
          kind: 'error',
          code: 'INVALID_FRAME',
          message: err instanceof Error ? err.message : String(err),
        };
        ws.send(JSON.stringify(errFrame));
      }
    });

    ws.on('close', () => {
      wsClients.delete(ws);
    });
  });

  const resolvedWebDistDir = options.webDistDir ? path.resolve(options.webDistDir) : undefined;

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    // /mcp authenticates ONLY via session-scoped MCP Bearer token, never the server access token.
    if (url.pathname === '/mcp') {
      try {
        const method = req.method ?? 'GET';
        const body = method === 'POST' ? await readJsonBody(req) : undefined;
        const result = await mcpBus.processHttp({
          method,
          authorization: req.headers.authorization,
          body,
        });
        if (result.body === undefined) {
          res.writeHead(result.status);
          res.end();
        } else {
          sendJson(res, result.status, result.body);
        }
      } catch (err) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    const originHeader = req.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;

    if (req.method === 'OPTIONS') {
      if (origin && authGuard.isOriginAllowed(origin)) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers':
            'Authorization, Content-Type, X-Switchboard-Token, Mcp-Session-Id',
          Vary: 'Origin',
        });
        res.end();
        return;
      }
      sendJson(res, 403, { ok: false, error: 'Origin not allowed' });
      return;
    }

    // External client bridge routes accept master gateway token OR task-scoped Bridge Bearer token.
    if (url.pathname === '/api/bridge/tasks' || url.pathname.startsWith('/api/bridge/tasks/')) {
      try {
        if (origin && !authGuard.isOriginAllowed(origin)) {
          sendJson(res, 403, { ok: false, error: 'Origin not allowed' });
          return;
        }
        if (origin) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Vary', 'Origin');
        }
        const authHeader = req.headers.authorization;
        let token: string | undefined =
          typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
            ? authHeader.slice('Bearer '.length).trim()
            : undefined;
        if (!token) {
          const hdr = req.headers['x-switchboard-token'];
          token = typeof hdr === 'string' ? hdr.trim() : undefined;
        }
        const isMaster = authGuard.verifyToken(token);
        if (!runtime) {
          sendJson(res, 503, { ok: false, error: 'Session runtime is disabled' });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/bridge/tasks') {
          if (!isMaster) {
            sendJson(res, 401, { ok: false, error: 'Master gateway token required for task list' });
            return;
          }
          const filter: { projectId?: string; runId?: string; taskId?: string } = {};
          const projectId = url.searchParams.get('projectId');
          const runId = url.searchParams.get('runId');
          const taskIdFilter = url.searchParams.get('taskId');
          if (projectId) filter.projectId = projectId;
          if (runId) filter.runId = runId;
          if (taskIdFilter) filter.taskId = taskIdFilter;
          const tasks = runtime.listBridgeTasks(filter);
          sendJson(res, 200, { ok: true, tasks });
          return;
        }

        const match = /^\/api\/bridge\/tasks\/([^/]+)\/(claim|progress|handoff)$/u.exec(url.pathname);
        if (match && req.method === 'POST') {
          const taskId = decodeURIComponent(match[1]!);
          const action = match[2]!;
          const exists = Boolean(runtime.getBridgeTask(taskId));
          const allowed = isMaster || (exists && runtime.verifyBridgeTaskToken(taskId, token));
          if (!allowed) {
            sendJson(res, 401, { ok: false, error: 'Missing or invalid bridge token' });
            return;
          }
          if (!exists) {
            sendJson(res, 404, { ok: false, error: `Bridge task not found: ${taskId}` });
            return;
          }

          if (action === 'claim') {
            const task = runtime.claimBridgeTask(taskId);
            sendJson(res, 200, { ok: true, task });
            return;
          }

          const body = (await readJsonBody(req)) as Record<string, unknown> | null;
          if (action === 'progress') {
            const message = typeof body?.message === 'string' ? body.message : '';
            if (!message.trim()) {
              sendJson(res, 400, { ok: false, error: 'message must be a non-empty string' });
              return;
            }
            const progress =
              typeof body?.progress === 'number' && Number.isFinite(body.progress)
                ? body.progress
                : undefined;
            runtime.reportBridgeProgress(taskId, {
              message,
              ...(progress !== undefined ? { progress } : {}),
            });
            sendJson(res, 200, { ok: true });
            return;
          }

          const summary = typeof body?.summary === 'string' ? body.summary : '';
          if (!summary.trim()) {
            sendJson(res, 400, { ok: false, error: 'summary must be a non-empty string' });
            return;
          }
          const content = typeof body?.content === 'string' ? body.content : undefined;
          const result = await runtime.submitBridgeHandoff(taskId, {
            summary,
            ...(content !== undefined ? { content } : {}),
          });
          sendJson(res, 200, {
            ok: true,
            task: result.task,
            handoffPath: result.handoffPath,
          });
          return;
        }

        sendJson(res, 404, { ok: false, error: 'Bridge endpoint not found' });
        return;
      } catch (err) {
        if (err instanceof BridgeOperationError) {
          sendJson(res, err.statusCode, { ok: false, error: err.message });
        } else if (err instanceof CommandRejectedError) {
          sendJson(res, 409, { ok: false, error: err.message });
        } else {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }

    if (
      resolvedWebDistDir &&
      (req.method === 'GET' || req.method === 'HEAD') &&
      !isReservedServerRoute(url.pathname)
    ) {
      if (origin && !authGuard.isOriginAllowed(origin)) {
        sendJson(res, 403, { ok: false, error: `Origin not allowed: ${String(origin)}` });
        return;
      }
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      await serveStaticWebAsset(req, res, resolvedWebDistDir, url);
      return;
    }

    const authCheck = authGuard.checkRequest(req, false);
    if (!authCheck.allowed) {
      sendJson(res, authCheck.statusCode, { ok: false, error: authCheck.reason });
      return;
    }

    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }

    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          status: 'ok',
          version: SERVER_VERSION,
          bindHost: BIND_HOST,
          uptimeMs: Date.now() - startedAt,
          latestSeq: sink.getSnapshot().latestSeq,
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        const sinceSeqParam = url.searchParams.get('sinceSeq');
        if (sinceSeqParam !== null) {
          const sinceSeq = Number(sinceSeqParam);
          if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
            sendJson(res, 400, { ok: false, error: 'Invalid sinceSeq parameter' });
            return;
          }
          sendJson(res, 200, {
            latestSeq: sink.getSnapshot().latestSeq,
            events: sink.listEventsSince(sinceSeq),
          });
          return;
        }
        sendJson(res, 200, sink.getSnapshot());
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/commands') {
        const body = await readJsonBody(req);
        const parsed = ClientCommandSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, {
            ok: false,
            error: 'Invalid command payload',
            issues: parsed.error.issues,
          });
          return;
        }
        const committed = commitAndBroadcast(parsed.data);
        sendJson(res, 200, {
          ok: true,
          latestSeq: committed.latestSeq,
          events: committed.events,
        });
        return;
      }

      const projectArchiveMatch = /^\/api\/projects\/([^/]+)\/archive$/u.exec(url.pathname);
      if (projectArchiveMatch && req.method === 'POST') {
        const projectId = decodeURIComponent(projectArchiveMatch[1]!);
        const body = (await readJsonBody(req)) as { archived?: unknown };
        if (typeof body.archived !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'archived 必须为布尔值' });
          return;
        }
        const committed = commitAndBroadcast({
          type: 'project.archive',
          payload: { projectId, archived: body.archived },
        });
        sendJson(res, 200, {
          ok: true,
          latestSeq: committed.latestSeq,
          events: committed.events,
        });
        return;
      }

      const runArchiveMatch = /^\/api\/runs\/([^/]+)\/archive$/u.exec(url.pathname);
      if (runArchiveMatch && req.method === 'POST') {
        const runId = decodeURIComponent(runArchiveMatch[1]!);
        const body = (await readJsonBody(req)) as { archived?: unknown };
        if (typeof body.archived !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'archived 必须为布尔值' });
          return;
        }
        const committed = commitAndBroadcast({
          type: 'run.archive',
          payload: { runId, archived: body.archived },
        });
        sendJson(res, 200, {
          ok: true,
          latestSeq: committed.latestSeq,
          events: committed.events,
        });
        return;
      }

      const projectItemMatch = /^\/api\/projects\/([^/]+)$/u.exec(url.pathname);
      if (projectItemMatch && req.method === 'DELETE') {
        const projectId = decodeURIComponent(projectItemMatch[1]!);
        const project = sink.getSnapshot().projects[projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: '项目不存在或已被移除' });
          return;
        }
        const body = (await readJsonBody(req)) as { deleteSharedMemory?: unknown };
        const deleteSharedMemory =
          body.deleteSharedMemory === true ||
          url.searchParams.get('deleteSharedMemory') === 'true';

        const snap = sink.getSnapshot();
        const projectRunIds = Object.values(snap.runs)
          .filter((run) => run.projectId === projectId)
          .map((run) => run.id);
        for (const runId of projectRunIds) {
          await reclaimRunResourcesBeforeDelete(runId);
        }
        await terminalManager.closeByProject(projectId).catch(() => undefined);

        const committed = commitAndBroadcast({
          type: 'project.delete',
          payload: {
            projectId,
            ...(deleteSharedMemory ? { deleteSharedMemory: true } : {}),
          },
        });

        if (deleteSharedMemory) {
          const memoryRoot = memoryStore.rootDir;
          const targets = [
            path.join(memoryRoot, projectId),
            path.join(memoryRoot, 'projects', sanitizeSlug(projectId)),
          ];
          for (const target of targets) {
            if (
              !isStrictChildPath(memoryRoot, target) ||
              isSameResolvedPath(target, project.repoPath) ||
              isPathWithinRoot(project.repoPath, target)
            ) {
              continue;
            }
            await fs
              .rm(target, { recursive: true, force: true, maxRetries: 3 })
              .catch(() => undefined);
          }
        }

        sendJson(res, 200, {
          ok: true,
          latestSeq: committed.latestSeq,
          events: committed.events,
        });
        return;
      }

      const runItemMatch = /^\/api\/runs\/([^/]+)$/u.exec(url.pathname);
      if (runItemMatch && req.method === 'DELETE') {
        const runId = decodeURIComponent(runItemMatch[1]!);
        if (!sink.getSnapshot().runs[runId]) {
          sendJson(res, 404, { ok: false, error: '对话不存在或已被删除' });
          return;
        }
        await reclaimRunResourcesBeforeDelete(runId);
        const committed = commitAndBroadcast({
          type: 'run.delete',
          payload: { runId },
        });
        sendJson(res, 200, {
          ok: true,
          latestSeq: committed.latestSeq,
          events: committed.events,
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/providers/health') {
        const providers = await getProvidersHealth();
        sendJson(res, 200, { ok: true, providers });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/providers/catalog') {
        const refresh = url.searchParams.get('refresh') === 'true';
        const providers = await providerCatalogService.getCatalog({ refresh });
        const leaderboard = await leaderboardService.getSnapshot();
        sendJson(res, 200, {
          ok: true,
          providers,
          leaderboard: {
            source: leaderboard.source,
            updatedAtSource: leaderboard.updatedAtSource,
            fetchedAt: leaderboard.fetchedAt,
            stale: leaderboard.stale,
            entryCount: leaderboard.entries.length,
          },
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/providers/custom-acp/test') {
        const body = (await readJsonBody(req)) as {
          providerId?: unknown;
          command?: unknown;
          args?: unknown;
        };
        const providerId =
          typeof body?.providerId === 'string' && body.providerId.trim()
            ? body.providerId.trim()
            : undefined;
        const stored = providerId
          ? sink.getSnapshot().customAcpProviders?.[providerId]
          : undefined;
        if (providerId && !stored && typeof body?.command !== 'string') {
          sendJson(res, 404, {
            ok: false,
            available: false,
            acpSupported: false,
            error: `未找到自定义 ACP 引擎：${providerId}`,
          });
          return;
        }
        const command =
          typeof body?.command === 'string' && body.command.trim()
            ? body.command.trim()
            : stored?.command?.trim();
        if (!command) {
          sendJson(res, 400, {
            ok: false,
            available: false,
            acpSupported: false,
            error: 'providerId 或 command 必填',
          });
          return;
        }
        const args = Array.isArray(body?.args)
          ? body.args.filter((a): a is string => typeof a === 'string')
          : (stored?.args ?? []);

        const now = new Date().toISOString();
        const health = await probeCustomAcpProvider({
          id: (stored?.id ?? 'custom-acp:test-probe') as `custom-acp:${string}`,
          name: stored?.name ?? command,
          command,
          args,
          enabled: true,
          createdAt: now,
          updatedAt: now,
        });

        if (!health.available || !health.executablePath) {
          sendJson(res, 200, {
            ok: false,
            available: false,
            acpSupported: false,
            error: health.error ?? `无法访问命令：${command}`,
          });
          return;
        }

        const unwrapped = unwrapWindowsCmdShim(health.executablePath, args);
        const client = new AcpClient({
          command: unwrapped.command,
          args: unwrapped.args,
          cwd: os.tmpdir(),
          requestTimeoutMs: 10_000,
          clientInfo: { name: 'switchboard-custom-acp-test', version: SERVER_VERSION },
        });
        try {
          await client.start();
          await client.initialize();
          sendJson(res, 200, {
            ok: true,
            available: true,
            executablePath: health.executablePath,
            ...(health.version ? { version: health.version } : {}),
            acpSupported: true,
          });
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            available: true,
            executablePath: health.executablePath,
            ...(health.version ? { version: health.version } : {}),
            acpSupported: false,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          await client.dispose().catch(() => undefined);
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/providers/api') {
        const providers = await getApiProviderSummaries();
        sendJson(res, 200, {
          ok: true,
          presets: API_PROVIDER_VENDOR_PRESETS,
          providers,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/providers/api') {
        const body = (await readJsonBody(req)) as Record<string, unknown> | null;
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        const vendorParsed = ApiProviderVendorSchema.safeParse(body?.vendor);
        if (!name || !vendorParsed.success) {
          sendJson(res, 400, { ok: false, error: 'name 与合法的 vendor 为必填字段' });
          return;
        }
        let models: ApiProviderModel[] | undefined;
        if (body?.models !== undefined) {
          const parsedModels = ApiProviderModelSchema.array().safeParse(body.models);
          if (!parsedModels.success) {
            sendJson(res, 400, { ok: false, error: 'models 格式不合法', issues: parsedModels.error.issues });
            return;
          }
          models = parsedModels.data;
        }
        let defaultEffort: ReasoningEffort | null | undefined;
        if (body?.defaultEffort === null) {
          defaultEffort = null;
        } else if (body?.defaultEffort !== undefined) {
          const parsedEffort = ReasoningEffortSchema.safeParse(body.defaultEffort);
          if (!parsedEffort.success) {
            sendJson(res, 400, { ok: false, error: 'defaultEffort 格式不合法' });
            return;
          }
          defaultEffort = parsedEffort.data;
        }

        const committed = commitAndBroadcast({
          type: 'provider.api.upsert',
          payload: {
            ...(typeof body?.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
            ...(typeof body?.slug === 'string' && body.slug.trim() ? { slug: body.slug.trim() } : {}),
            name,
            vendor: vendorParsed.data,
            ...(body?.baseUrl === null
              ? { baseUrl: null }
              : typeof body?.baseUrl === 'string' && body.baseUrl.trim()
                ? { baseUrl: body.baseUrl.trim() }
                : {}),
            ...(typeof body?.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(models !== undefined ? { models } : {}),
            ...(body?.defaultModel === null
              ? { defaultModel: null }
              : typeof body?.defaultModel === 'string' && body.defaultModel.trim()
                ? { defaultModel: body.defaultModel.trim() }
                : {}),
            ...(defaultEffort !== undefined ? { defaultEffort } : {}),
          },
        });
        const upsertedEvt = committed.events.find((e) => e.type === 'provider.api.upserted');
        const created =
          upsertedEvt && upsertedEvt.type === 'provider.api.upserted'
            ? upsertedEvt.payload.provider
            : undefined;
        if (!created) {
          sendJson(res, 500, { ok: false, error: '创建 API 渠道失败' });
          return;
        }

        if (typeof body?.apiKey === 'string' && body.apiKey.trim()) {
          await secretStore.setSecret(apiProviderSecretName(created.id), body.apiKey.trim());
          providerCatalogService.invalidateCache();
        }
        const summary = await buildApiProviderPublicSummary(created);
        sendJson(res, 200, { ok: true, provider: summary });
        return;
      }

      const apiProviderTestMatch = /^\/api\/providers\/api\/([^/]+)\/test$/u.exec(url.pathname);
      if (apiProviderTestMatch && req.method === 'POST') {
        const providerId = decodeURIComponent(apiProviderTestMatch[1]!);
        const body = (await readJsonBody(req)) as Record<string, unknown> | null;
        const stored = sink.getSnapshot().apiProviders?.[providerId];

        let vendor: ApiProviderVendor | undefined = stored?.vendor;
        if (body?.vendor !== undefined) {
          const parsedVendor = ApiProviderVendorSchema.safeParse(body.vendor);
          if (!parsedVendor.success) {
            sendJson(res, 400, { ok: false, models: [], matchedCount: 0, error: 'vendor 不合法' });
            return;
          }
          vendor = parsedVendor.data;
        }
        if (!vendor) {
          sendJson(res, 404, {
            ok: false,
            models: [],
            matchedCount: 0,
            error: `未找到直连 API 渠道：${providerId}`,
          });
          return;
        }

        const baseUrl =
          typeof body?.baseUrl === 'string' && body.baseUrl.trim()
            ? body.baseUrl.trim()
            : stored?.baseUrl;
        const inlineApiKey =
          typeof body?.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined;
        const resolvedApiKey =
          inlineApiKey ??
          (stored
            ? await secretStore.getSecret(apiProviderSecretName(stored.id)).catch(() => undefined)
            : undefined);

        try {
          const leaderboard = await leaderboardService.getSnapshot();
          const result = await fetchRemoteModels(
            {
              vendor,
              ...(baseUrl ? { baseUrl } : {}),
              ...(stored?.models ? { models: stored.models } : {}),
            },
            resolvedApiKey,
            {
              fetchImpl: options.apiProviderFetch,
              leaderboardEntries: leaderboard.entries,
            },
          );
          sendJson(res, 200, {
            ok: true,
            models: result.models,
            matchedCount: result.matchedCount,
          });
        } catch (err) {
          const safeError = redactSecretText(
            err instanceof Error ? err.message : String(err),
            [resolvedApiKey],
          );
          sendJson(res, 200, {
            ok: false,
            models: [],
            matchedCount: 0,
            error: safeError,
          });
        }
        return;
      }

      const apiProviderItemMatch = /^\/api\/providers\/api\/([^/]+)$/u.exec(url.pathname);
      if (apiProviderItemMatch && req.method === 'PATCH') {
        const providerId = decodeURIComponent(apiProviderItemMatch[1]!);
        const existing = sink.getSnapshot().apiProviders?.[providerId];
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `未找到直连 API 渠道：${providerId}` });
          return;
        }
        const body = (await readJsonBody(req)) as Record<string, unknown> | null;
        let vendor: ApiProviderVendor = existing.vendor;
        if (body?.vendor !== undefined) {
          const parsedVendor = ApiProviderVendorSchema.safeParse(body.vendor);
          if (!parsedVendor.success) {
            sendJson(res, 400, { ok: false, error: 'vendor 不合法' });
            return;
          }
          vendor = parsedVendor.data;
        }
        const name =
          typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : existing.name;
        let models: ApiProviderModel[] | undefined;
        if (body?.models !== undefined) {
          const parsedModels = ApiProviderModelSchema.array().safeParse(body.models);
          if (!parsedModels.success) {
            sendJson(res, 400, { ok: false, error: 'models 格式不合法', issues: parsedModels.error.issues });
            return;
          }
          models = parsedModels.data;
        }
        let defaultEffort: ReasoningEffort | null | undefined;
        if (body?.defaultEffort === null) {
          defaultEffort = null;
        } else if (body?.defaultEffort !== undefined) {
          const parsedEffort = ReasoningEffortSchema.safeParse(body.defaultEffort);
          if (!parsedEffort.success) {
            sendJson(res, 400, { ok: false, error: 'defaultEffort 格式不合法' });
            return;
          }
          defaultEffort = parsedEffort.data;
        }

        const committed = commitAndBroadcast({
          type: 'provider.api.upsert',
          payload: {
            id: existing.id,
            name,
            vendor,
            ...(body?.baseUrl === null
              ? { baseUrl: null }
              : typeof body?.baseUrl === 'string'
                ? { baseUrl: body.baseUrl.trim() || null }
                : {}),
            ...(typeof body?.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(models !== undefined ? { models } : {}),
            ...(body?.defaultModel === null
              ? { defaultModel: null }
              : typeof body?.defaultModel === 'string'
                ? { defaultModel: body.defaultModel.trim() || null }
                : {}),
            ...(defaultEffort !== undefined ? { defaultEffort } : {}),
          },
        });
        const upsertedEvt = committed.events.find((e) => e.type === 'provider.api.upserted');
        const updated =
          upsertedEvt && upsertedEvt.type === 'provider.api.upserted'
            ? upsertedEvt.payload.provider
            : existing;

        if (body?.clearApiKey === true) {
          await secretStore.deleteSecret(apiProviderSecretName(updated.id)).catch(() => undefined);
          providerCatalogService.invalidateCache();
        } else if (typeof body?.apiKey === 'string' && body.apiKey.trim()) {
          await secretStore.setSecret(apiProviderSecretName(updated.id), body.apiKey.trim());
          providerCatalogService.invalidateCache();
        }

        const summary = await buildApiProviderPublicSummary(updated);
        sendJson(res, 200, { ok: true, provider: summary });
        return;
      }

      if (apiProviderItemMatch && req.method === 'DELETE') {
        const providerId = decodeURIComponent(apiProviderItemMatch[1]!);
        try {
          commitAndBroadcast({
            type: 'provider.api.delete',
            payload: { providerId },
          });
        } catch (err) {
          if (err instanceof CommandRejectedError) {
            const status = err.code === 'PROVIDER_NOT_FOUND' ? 404 : 409;
            sendJson(res, status, { ok: false, code: err.code, error: err.message });
            return;
          }
          throw err;
        }
        await secretStore.deleteSecret(apiProviderSecretName(providerId)).catch(() => undefined);
        providerCatalogService.invalidateCache();
        sendJson(res, 200, { ok: true, providerId });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/providers/install-specs') {
        sendJson(res, 200, { ok: true, specs: providerInstaller.getInstallSpecs() });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/providers/install') {
        const body = (await readJsonBody(req)) as {
          providerId?: unknown;
          variant?: unknown;
        };
        if (typeof body?.providerId !== 'string' || !body.providerId.trim()) {
          sendJson(res, 400, { ok: false, error: 'providerId 必填且必须为合法内置引擎 ID' });
          return;
        }
        let variant: ProviderInstallVariant | undefined;
        if (body.variant !== undefined) {
          const parsedVariant = ProviderInstallVariantSchema.safeParse(body.variant);
          if (!parsedVariant.success) {
            sendJson(res, 400, { ok: false, error: 'variant 必须为 default、cli_only 或 acp_only' });
            return;
          }
          variant = parsedVariant.data;
        }
        try {
          const job = providerInstaller.startInstall(
            body.providerId.trim() as CliProviderId,
            variant,
          );
          sendJson(res, 200, { ok: true, job });
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      const installJobMatch = /^\/api\/providers\/install\/([^/]+)$/u.exec(url.pathname);
      if (installJobMatch && req.method === 'GET') {
        const job = providerInstaller.getJob(decodeURIComponent(installJobMatch[1]!));
        if (!job) {
          sendJson(res, 404, { ok: false, error: '安装任务不存在或已过期' });
          return;
        }
        sendJson(res, 200, { ok: true, job });
        return;
      }

      const installCancelMatch = /^\/api\/providers\/install\/([^/]+)\/cancel$/u.exec(url.pathname);
      if (installCancelMatch && req.method === 'POST') {
        const job = providerInstaller.cancel(decodeURIComponent(installCancelMatch[1]!));
        if (!job) {
          sendJson(res, 404, { ok: false, error: '安装任务不存在或已过期' });
          return;
        }
        sendJson(res, 200, { ok: true, job });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/leaderboard/coding') {
        const leaderboard = await leaderboardService.getSnapshot();
        sendJson(res, 200, { ok: true, leaderboard });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/leaderboard/coding/sync') {
        const result = await leaderboardService.sync();
        sendJson(res, 200, {
          ok: true,
          synced: result.synced,
          leaderboard: result.snapshot,
          ...(result.error ? { error: result.error } : {}),
          ...(result.rateLimitedUntil ? { rateLimitedUntil: result.rateLimitedUntil } : {}),
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/system/pick-folder') {
        const body = (await readJsonBody(req)) as { initialPath?: unknown; title?: unknown };
        const picked = await folderPicker({
          ...(typeof body.initialPath === 'string' && body.initialPath.trim()
            ? { initialPath: body.initialPath.trim() }
            : {}),
          ...(typeof body.title === 'string' && body.title.trim()
            ? { title: body.title.trim() }
            : {}),
        });
        if (picked.cancelled || !picked.path) {
          sendJson(res, 200, { ok: true, cancelled: true });
          return;
        }
        const inspection = await inspectFolder(picked.path);
        sendJson(res, 200, {
          ok: true,
          cancelled: false,
          path: picked.path,
          inspection,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/system/inspect-folder') {
        const body = (await readJsonBody(req)) as { path?: unknown };
        const folderPath = typeof body.path === 'string' ? body.path.trim() : '';
        if (!folderPath) {
          sendJson(res, 400, { ok: false, error: 'path must be a non-empty string' });
          return;
        }
        const inspection = await inspectFolder(folderPath);
        sendJson(res, 200, { ok: true, ...inspection });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/system/init-git') {
        const body = (await readJsonBody(req)) as { path?: unknown; defaultBranch?: unknown };
        const folderPath = typeof body.path === 'string' ? body.path.trim() : '';
        if (!folderPath) {
          sendJson(res, 400, { ok: false, error: 'path must be a non-empty string' });
          return;
        }
        const defaultBranch =
          typeof body.defaultBranch === 'string' && body.defaultBranch.trim()
            ? body.defaultBranch.trim()
            : 'main';
        const result = await initGitRepo(folderPath, defaultBranch);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const cpDiffMatch = /^\/api\/runs\/([^/]+)\/checkpoints\/([^/]+)\/diff$/u.exec(url.pathname);
      if (req.method === 'GET' && cpDiffMatch) {
        const runId = decodeURIComponent(cpDiffMatch[1]!);
        const checkpointId = decodeURIComponent(cpDiffMatch[2]!);
        const snap = sink.getSnapshot();
        const run = snap.runs[runId];
        if (!run) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        const project = snap.projects[run.projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${run.projectId}` });
          return;
        }
        const checkpoint = snap.checkpoints[checkpointId];
        if (!checkpoint || checkpoint.runId !== run.id) {
          sendJson(res, 404, {
            ok: false,
            error: `Checkpoint not found in run ${runId}: ${checkpointId}`,
          });
          return;
        }
        const preview = await checkpointStore.previewDiff({
          repoPath: project.repoPath,
          fromRef: checkpoint.gitRef,
          toRef: run.integrationBranch ?? run.baseBranch,
        });
        sendJson(res, 200, {
          ok: true,
          checkpointId: checkpoint.id,
          fromRef: preview.fromRef,
          toRef: preview.toRef,
          diff: preview.diff,
        });
        return;
      }

      const cpRollbackMatch = /^\/api\/runs\/([^/]+)\/checkpoints\/([^/]+)\/rollback$/u.exec(
        url.pathname,
      );
      if (req.method === 'POST' && cpRollbackMatch) {
        const runId = decodeURIComponent(cpRollbackMatch[1]!);
        const checkpointId = decodeURIComponent(cpRollbackMatch[2]!);
        const snap = sink.getSnapshot();
        const run = snap.runs[runId];
        if (!run) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        const project = snap.projects[run.projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${run.projectId}` });
          return;
        }
        const checkpoint = snap.checkpoints[checkpointId];
        if (!checkpoint || checkpoint.runId !== run.id) {
          sendJson(res, 404, {
            ok: false,
            error: `Checkpoint not found in run ${runId}: ${checkpointId}`,
          });
          return;
        }

        const body = (await readJsonBody(req)) as { quiesceActive?: unknown; reason?: unknown };
        const quiesceActive = body.quiesceActive === true;
        const reason =
          typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;

        const activeExecStatuses: TaskStatus[] = [
          'DISPATCHED',
          'RUNNING',
          'AWAITING_APPROVAL',
          'AWAITING_CLARIFICATION',
          'VERIFYING',
          'IN_REVIEW',
          'MERGING',
          'CONFLICT_RESOLVING',
        ];
        const activeTasks = Object.values(snap.tasks).filter(
          (t) => t.runId === run.id && activeExecStatuses.includes(t.status),
        );

        if (activeTasks.length > 0 && !quiesceActive) {
          sendJson(res, 409, {
            ok: false,
            code: 'ACTIVE_TASKS_RUNNING',
            activeTaskIds: activeTasks.map((t) => t.id),
            error: `Run ${run.id} has ${activeTasks.length} active task(s) running; quiesce them first before rolling back`,
          });
          return;
        }

        if (activeTasks.length > 0 && quiesceActive) {
          const quiesceReason =
            reason ?? `Quiesced before rolling back to checkpoint #${checkpoint.seq}`;
          for (const task of activeTasks) {
            if (runtime) {
              await runtime.stopTaskSession(task.id);
            }
            await terminalManager.closeByTask(task.id);
            if (task.worktreePath) {
              await terminalManager.closeByWorktree(task.worktreePath);
            }
            commitAndBroadcast({
              type: 'task.pause',
              payload: {
                taskId: task.id,
                reason: quiesceReason,
                pausedBy: 'HUMAN',
              },
            });
          }
        }

        const latestSnap = sink.getSnapshot();
        const taskStatuses: Record<string, TaskStatus> = {};
        for (const t of Object.values(latestSnap.tasks)) {
          if (t.runId === run.id) {
            taskStatuses[t.id] = t.status;
          }
        }

        const resetRes = await checkpointStore.backupAndReset({
          repoPath: project.repoPath,
          projectId: project.id,
          runId: run.id,
          branchName: run.integrationBranch ?? run.baseBranch,
          targetRef: checkpoint.gitRef,
          eventSeq: latestSnap.latestSeq,
          taskStatuses,
        });

        const committed = commitAndBroadcast({
          type: 'checkpoint.rollback',
          payload: {
            runId: run.id,
            targetCheckpointId: checkpoint.id,
            backupCheckpoint: resetRes.backupCheckpoint,
            ...(reason ? { reason } : {}),
          },
        });

        const rolledBackEvent = committed.events.find((e) => e.type === 'checkpoint.rolledBack');
        const revertedTaskIds =
          rolledBackEvent && rolledBackEvent.type === 'checkpoint.rolledBack'
            ? rolledBackEvent.payload.revertedTaskIds
            : [];

        if (runtime) {
          await runtime
            .refreshCoordinatorWorktree(run.id, resetRes.targetCommitSha)
            .catch(() => undefined);
        }

        // Append non-destructive rollback Marker into shared memory
        try {
          const existingLog = await memoryStore.read({
            projectId: project.id,
            slug: 'checkpoint-rollback-log',
          });
          const markerLines = [
            `## Rollback Marker (${new Date().toISOString()})`,
            `- Run: \`${run.id}\` (${run.title})`,
            `- Target Checkpoint: \`${checkpoint.id}\` (#${checkpoint.seq}, \`${resetRes.targetCommitSha}\`)`,
            `- Backup Checkpoint: \`${resetRes.backupCheckpoint.id}\` (#${resetRes.backupCheckpoint.seq}, \`${resetRes.backupCheckpoint.gitRef}\`)`,
            `- Reverted Tasks: ${revertedTaskIds.length > 0 ? revertedTaskIds.map((id) => `\`${id}\``).join(', ') : 'none'}`,
            ...(reason ? [`- Reason: ${reason}`] : []),
          ].join('\n');
          const nextContent = existingLog
            ? `${existingLog.content.trimEnd()}\n\n${markerLines}\n`
            : `# Checkpoint 回滚记录\n\n${markerLines}\n`;
          await memoryStore.writeMemory({
            projectId: project.id,
            slug: 'checkpoint-rollback-log',
            topic: 'Checkpoint 回滚记录',
            content: nextContent,
            ...(existingLog ? { expectedVersion: existingLog.version } : {}),
            syncMemoryToRepo: project.syncMemoryToRepo,
            repoPath: project.repoPath,
          });
        } catch {
          // Never fail an already-committed Git + DAG rollback because of a log append error
        }

        sendJson(res, 200, {
          ok: true,
          runId: run.id,
          targetCheckpointId: checkpoint.id,
          backupCheckpoint: resetRes.backupCheckpoint,
          revertedTaskIds,
          targetCommitSha: resetRes.targetCommitSha,
        });
        return;
      }

      const runDiffMatch = /^\/api\/runs\/([^/]+)\/diff$/u.exec(url.pathname);
      if (req.method === 'GET' && runDiffMatch) {
        const runId = decodeURIComponent(runDiffMatch[1]!);
        const snap = sink.getSnapshot();
        const run = snap.runs[runId];
        if (!run) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        const project = snap.projects[run.projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${run.projectId}` });
          return;
        }
        let diff = '';
        if (run.integrationBranch) {
          diff = await worktreeManager.getBranchDiff({
            repoPath: project.repoPath,
            baseRef: run.baseBranch,
            targetRef: run.integrationBranch,
          });
        }
        const taskDiffs: Array<{ taskId: string; worktreePath: string; diff: string }> = [];
        for (const task of Object.values(snap.tasks)) {
          if (task.runId === run.id && task.worktreePath) {
            const td = await worktreeManager
              .getWorktreeDiff({ worktreePath: task.worktreePath, baseRef: run.baseBranch })
              .catch(() => '');
            taskDiffs.push({ taskId: task.id, worktreePath: task.worktreePath, diff: td });
            if (!diff) diff += td;
          }
        }
        sendJson(res, 200, {
          ok: true,
          runId: run.id,
          baseBranch: run.baseBranch,
          integrationBranch: run.integrationBranch,
          diff,
          taskDiffs,
        });
        return;
      }

      const runDriftMatch = /^\/api\/runs\/([^/]+)\/drift$/u.exec(url.pathname);
      if (req.method === 'GET' && runDriftMatch) {
        const runId = decodeURIComponent(runDriftMatch[1]!);
        const snap = sink.getSnapshot();
        const run = snap.runs[runId];
        if (!run) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        const project = snap.projects[run.projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${run.projectId}` });
          return;
        }
        const info = await worktreeManager.inspectBaseBranchDrift({
          repoPath: project.repoPath,
          baseBranch: run.baseBranch,
          ...(run.integrationBranch ? { integrationBranch: run.integrationBranch } : {}),
        });
        const drift: RunBranchDrift = {
          runId: run.id,
          baseBranch: run.baseBranch,
          ...(run.integrationBranch ? { integrationBranch: run.integrationBranch } : {}),
          ...(info.baseSha ? { baseSha: info.baseSha } : {}),
          ...(info.integrationSha ? { integrationSha: info.integrationSha } : {}),
          aheadCount: info.aheadCount,
          behindCount: info.behindCount,
          drifted: info.drifted,
          checkedAt: new Date().toISOString(),
        };
        sendJson(res, 200, { ok: true, drift });
        return;
      }

      const runSyncBaseMatch = /^\/api\/runs\/([^/]+)\/sync-base$/u.exec(url.pathname);
      if (req.method === 'POST' && runSyncBaseMatch) {
        const runId = decodeURIComponent(runSyncBaseMatch[1]!);
        const snap = sink.getSnapshot();
        const run = snap.runs[runId];
        if (!run) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        const project = snap.projects[run.projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${run.projectId}` });
          return;
        }
        const activeStatuses = new Set<TaskStatus>([
          'RUNNING',
          'MERGING',
          'CONFLICT_RESOLVING',
          'VERIFYING',
        ]);
        const busyTasks = Object.values(snap.tasks).filter(
          (t) => t.runId === run.id && activeStatuses.has(t.status),
        );
        if (busyTasks.length > 0) {
          sendJson(res, 409, {
            ok: false,
            code: 'ACTIVE_TASKS_RUNNING',
            error: `当前 Run 存在 ${busyTasks.length} 个活跃执行任务（${busyTasks.map((t) => `${t.id}:${t.status}`).join(', ')}），请等待任务空闲后再同步基准分支`,
          });
          return;
        }

        try {
          const result = await worktreeManager.syncBaseBranchIntoIntegration({
            repoPath: project.repoPath,
            projectId: project.id,
            runId: run.id,
            baseBranch: run.baseBranch,
            integrationBranch: run.integrationBranch ?? run.baseBranch,
            checkpointStore,
          });
          if (runtime && run.integrationBranch) {
            await runtime
              .refreshCoordinatorWorktree(run.id, result.integrationSha)
              .catch(() => undefined);
          }
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          if (
            err instanceof BaseSyncConflictError ||
            (err as { code?: string } | null)?.code === 'BASE_SYNC_CONFLICT'
          ) {
            sendJson(res, 409, {
              ok: false,
              code: 'BASE_SYNC_CONFLICT',
              error: err instanceof Error ? err.message : String(err),
              conflictFiles: (err as { conflictFiles?: string[] }).conflictFiles ?? [],
            });
            return;
          }
          throw err;
        }
        return;
      }

      const projectMemoryMatch = /^\/api\/projects\/([^/]+)\/memory$/u.exec(url.pathname);
      if (req.method === 'GET' && projectMemoryMatch) {
        const projectId = decodeURIComponent(projectMemoryMatch[1]!);
        const snap = sink.getSnapshot();
        if (!snap.projects[projectId]) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${projectId}` });
          return;
        }
        const slug = url.searchParams.get('slug');
        if (slug) {
          const doc = await memoryStore.read({ projectId, slug });
          if (!doc) {
            sendJson(res, 404, { ok: false, error: `Memory not found: ${slug}` });
            return;
          }
          sendJson(res, 200, { ok: true, memory: doc });
          return;
        }
        const includeContent = url.searchParams.get('includeContent') !== 'false';
        const includeHandoffs = url.searchParams.get('includeHandoffs') === 'true';
        const memories = await memoryStore.list({ projectId, includeContent });
        const handoffs = includeHandoffs
          ? await memoryStore.listHandoffs(
              projectId,
              url.searchParams.get('runId') ?? '',
              { includeContent },
            )
          : [];
        sendJson(res, 200, { ok: true, projectId, memories, handoffs });
        return;
      }

      const projectMemoryItemMatch = /^\/api\/projects\/([^/]+)\/memory\/([^/]+)$/u.exec(url.pathname);
      if ((req.method === 'PUT' || req.method === 'DELETE') && projectMemoryItemMatch) {
        let projectId = '';
        let rawSlug = '';
        try {
          projectId = decodeURIComponent(projectMemoryItemMatch[1]!);
          rawSlug = decodeURIComponent(projectMemoryItemMatch[2]!);
        } catch {
          sendJson(res, 400, { ok: false, error: '非法的路径参数编码' });
          return;
        }
        const snap = sink.getSnapshot();
        const project = snap.projects[projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${projectId}` });
          return;
        }
        let slug = '';
        try {
          slug = sanitizeSlug(rawSlug);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : '非法的 memory slug',
          });
          return;
        }

        if (req.method === 'DELETE') {
          const resBody = await memoryStore.deleteMemory({
            projectId,
            slug,
            syncMemoryToRepo: project.syncMemoryToRepo,
            repoPath: project.repoPath,
          });
          if (!resBody.deleted) {
            sendJson(res, 404, { ok: false, error: `Memory not found: ${slug}` });
            return;
          }
          sendJson(res, 200, { ok: true, deleted: true, slug });
          return;
        }

        const body = (await readJsonBody(req)) as {
          topic?: unknown;
          content?: unknown;
          expectedVersion?: unknown;
          expectedHash?: unknown;
        } | null;
        if (!body || typeof body.content !== 'string') {
          sendJson(res, 400, { ok: false, error: 'content 必须为字符串' });
          return;
        }
        if (
          body.expectedVersion !== undefined &&
          (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion))
        ) {
          sendJson(res, 400, { ok: false, error: 'expectedVersion 必须为整数' });
          return;
        }
        if (body.expectedHash !== undefined && typeof body.expectedHash !== 'string') {
          sendJson(res, 400, { ok: false, error: 'expectedHash 必须为字符串' });
          return;
        }

        try {
          const doc = await memoryStore.writeMemory({
            projectId,
            slug,
            content: body.content,
            ...(typeof body.topic === 'string' ? { topic: body.topic } : {}),
            ...(typeof body.expectedVersion === 'number'
              ? { expectedVersion: body.expectedVersion }
              : {}),
            ...(typeof body.expectedHash === 'string'
              ? { expectedHash: body.expectedHash }
              : {}),
            syncMemoryToRepo: project.syncMemoryToRepo,
            repoPath: project.repoPath,
          });
          sendJson(res, 200, { ok: true, memory: doc });
        } catch (err) {
          if (err instanceof CasConflictError) {
            const latest = await memoryStore
              .read({ projectId, slug })
              .catch(() => null);
            sendJson(res, 409, {
              ok: false,
              code: 'CAS_CONFLICT',
              error: err.message,
              details: err.details,
              latest,
            });
            return;
          }
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      const projectMemorySyncMatch = /^\/api\/projects\/([^/]+)\/memory-sync$/u.exec(url.pathname);
      if (req.method === 'POST' && projectMemorySyncMatch) {
        const projectId = decodeURIComponent(projectMemorySyncMatch[1]!);
        const snap = sink.getSnapshot();
        const project = snap.projects[projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${projectId}` });
          return;
        }
        const body = (await readJsonBody(req)) as { syncMemoryToRepo?: unknown } | null;
        if (!body || typeof body.syncMemoryToRepo !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'syncMemoryToRepo 必须为布尔值' });
          return;
        }
        const syncMemoryToRepo = body.syncMemoryToRepo;
        commitAndBroadcast({
          type: 'project.updateMemorySync',
          payload: { projectId, syncMemoryToRepo },
        });
        const mirror =
          syncMemoryToRepo === true
            ? await memoryStore.mirrorAllToRepo({ projectId, repoPath: project.repoPath })
            : { mirroredCount: 0, files: [] };
        sendJson(res, 200, {
          ok: true,
          projectId,
          syncMemoryToRepo,
          mirroredCount: mirror.mirroredCount,
          files: mirror.files,
        });
        return;
      }

      const projectFilesMatch = /^\/api\/projects\/([^/]+)\/files$/u.exec(url.pathname);
      if (req.method === 'GET' && projectFilesMatch) {
        const projectId = decodeURIComponent(projectFilesMatch[1]!);
        const snap = sink.getSnapshot();
        const project = snap.projects[projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `Project not found: ${projectId}` });
          return;
        }
        const q = url.searchParams.get('q') ?? undefined;
        const limitParam = url.searchParams.get('limit');
        let limit: number | undefined;
        if (limitParam !== null && limitParam.trim() !== '') {
          const parsedLimit = Number(limitParam);
          if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
            sendJson(res, 400, { ok: false, error: 'Invalid limit parameter' });
            return;
          }
          limit = parsedLimit;
        }
        const files = await listProjectFiles(project.repoPath, {
          ...(q !== undefined ? { query: q } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, { ok: true, projectId, files });
        return;
      }

      const coordConfigMatch = /^\/api\/runs\/([^/]+)\/coordinator\/config$/u.exec(url.pathname);
      if (req.method === 'POST' && coordConfigMatch) {
        const runId = decodeURIComponent(coordConfigMatch[1]!);
        const snap = sink.getSnapshot();
        if (!snap.runs[runId]) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        const body = (await readJsonBody(req)) as {
          coordinatorModel?: unknown;
          model?: unknown;
          coordinatorEffort?: unknown;
          effort?: unknown;
        };
        const rawModel =
          typeof body.coordinatorModel === 'string' && body.coordinatorModel.trim()
            ? body.coordinatorModel.trim()
            : typeof body.model === 'string' && body.model.trim()
              ? body.model.trim()
              : undefined;
        const rawEffort = body.coordinatorEffort ?? body.effort;
        let parsedEffort: ReasoningEffort | undefined;
        if (rawEffort !== undefined) {
          const check = ReasoningEffortSchema.safeParse(rawEffort);
          if (!check.success) {
            sendJson(res, 400, {
              ok: false,
              error: `Invalid coordinatorEffort: ${String(rawEffort)}`,
            });
            return;
          }
          parsedEffort = check.data;
        }
        if (!rawModel && !parsedEffort) {
          sendJson(res, 400, {
            ok: false,
            error:
              'At least one of coordinatorModel (or model) or coordinatorEffort (or effort) is required',
          });
          return;
        }
        if (runtime) {
          const result = await runtime.updateCoordinatorConfig(runId, {
            ...(rawModel ? { coordinatorModel: rawModel } : {}),
            ...(parsedEffort ? { coordinatorEffort: parsedEffort } : {}),
          });
          sendJson(res, 200, { ok: true, ...result });
        } else {
          commitAndBroadcast({
            type: 'run.updateCoordinatorConfig',
            payload: {
              runId,
              ...(rawModel ? { coordinatorModel: rawModel } : {}),
              ...(parsedEffort ? { coordinatorEffort: parsedEffort } : {}),
            },
          });
          const updatedRun = sink.getSnapshot().runs[runId];
          sendJson(res, 200, {
            ok: true,
            runId,
            ...(updatedRun?.coordinatorModel
              ? { coordinatorModel: updatedRun.coordinatorModel }
              : {}),
            ...(updatedRun?.coordinatorEffort
              ? { coordinatorEffort: updatedRun.coordinatorEffort }
              : {}),
            appliedLive: false,
          });
        }
        return;
      }

      const coordPromptMatch = /^\/api\/runs\/([^/]+)\/coordinator\/prompt$/u.exec(url.pathname);
      if (req.method === 'POST' && coordPromptMatch) {
        const runId = decodeURIComponent(coordPromptMatch[1]!);
        const snap = sink.getSnapshot();
        if (!snap.runs[runId]) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        if (!runtime) {
          sendJson(res, 503, { ok: false, error: 'AcpSessionRuntime is disabled' });
          return;
        }
        const body = (await readJsonBody(req)) as { prompt?: unknown; text?: unknown };
        const prompt =
          typeof body.prompt === 'string'
            ? body.prompt
            : typeof body.text === 'string'
              ? body.text
              : '';
        if (!prompt.trim()) {
          sendJson(res, 400, { ok: false, error: 'prompt must be a non-empty string' });
          return;
        }
        const result = await runtime.sendCoordinatorPrompt(runId, prompt);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const coordCancelMatch = /^\/api\/runs\/([^/]+)\/coordinator\/cancel$/u.exec(url.pathname);
      if (req.method === 'POST' && coordCancelMatch) {
        const runId = decodeURIComponent(coordCancelMatch[1]!);
        const snap = sink.getSnapshot();
        if (!snap.runs[runId]) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        if (!runtime) {
          sendJson(res, 503, { ok: false, error: 'AcpSessionRuntime is disabled' });
          return;
        }
        const result = await runtime.cancelCoordinatorTurn(runId);
        sendJson(res, 200, { ok: true, runId, ...result });
        return;
      }

      const coordResetMatch = /^\/api\/runs\/([^/]+)\/coordinator\/reset$/u.exec(url.pathname);
      if (req.method === 'POST' && coordResetMatch) {
        const runId = decodeURIComponent(coordResetMatch[1]!);
        const snap = sink.getSnapshot();
        if (!snap.runs[runId]) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        const body = (await readJsonBody(req)) as { reason?: unknown };
        const reason =
          typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
        if (runtime) {
          const result = await runtime.resetCoordinatorSession(runId, reason);
          sendJson(res, 200, { ok: true, ...result });
        } else {
          const committed = commitAndBroadcast({
            type: 'coordinator.resetSession',
            payload: {
              runId,
              ...(reason ? { reason } : {}),
            },
          });
          const resetEvt = committed.events.find((e) => e.type === 'coordinator.turnFinished');
          const turn =
            resetEvt && resetEvt.type === 'coordinator.turnFinished'
              ? resetEvt.payload.turn
              : undefined;
          sendJson(res, 200, { ok: true, reset: true, runId, ...(turn ? { turn } : {}) });
        }
        return;
      }

      const coordMetaMatch = /^\/api\/runs\/([^/]+)\/coordinator\/meta$/u.exec(url.pathname);
      if (req.method === 'GET' && coordMetaMatch) {
        const runId = decodeURIComponent(coordMetaMatch[1]!);
        const snap = sink.getSnapshot();
        if (!snap.runs[runId]) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        await providerCatalogService.warmDiskCache();
        const meta = runtime
          ? runtime.getCoordinatorMeta(runId)
          : {
              runId,
              sessionActive: false,
              commands: BUILTIN_COORDINATOR_COMMANDS.map((c) => ({ ...c })),
            };
        if (runtime) {
          void runtime.ensureCoordinatorCommandsLoaded(runId).catch(() => undefined);
        }
        sendJson(res, 200, { ok: true, ...meta });
        return;
      }

      const coordTurnsMatch = /^\/api\/runs\/([^/]+)\/coordinator\/turns$/u.exec(url.pathname);
      if (req.method === 'GET' && coordTurnsMatch) {
        const runId = decodeURIComponent(coordTurnsMatch[1]!);
        const snap = sink.getSnapshot();
        if (!snap.runs[runId]) {
          sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
          return;
        }
        const turns = Object.values(snap.coordinatorTurns ?? {})
          .filter((t) => t.runId === runId)
          .sort((a, b) => a.seqNumber - b.seqNumber);
        sendJson(res, 200, { ok: true, runId, turns });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/terminals') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        const taskId = url.searchParams.get('taskId') ?? undefined;
        const terminals = terminalManager.listSessions({
          ...(projectId ? { projectId } : {}),
          ...(taskId ? { taskId } : {}),
        });
        sendJson(res, 200, { ok: true, terminals });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/terminals') {
        const body = await readJsonBody(req);
        const parsed = TerminalCreateRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, {
            ok: false,
            error: `终端创建参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
          });
          return;
        }
        const input = parsed.data;
        const snap = sink.getSnapshot();
        const project = snap.projects[input.projectId];
        if (!project) {
          sendJson(res, 404, { ok: false, error: `项目不存在: ${input.projectId}` });
          return;
        }
        let task;
        if (input.taskId) {
          task = snap.tasks[input.taskId];
          if (!task || task.projectId !== project.id) {
            sendJson(res, 400, { ok: false, error: `任务不存在或不属于该项目: ${input.taskId}` });
            return;
          }
        }
        const wantWorktree =
          input.cwdScope === 'worktree' || (!input.cwdScope && Boolean(task?.worktreePath));
        const useWorktree = Boolean(wantWorktree && task?.worktreePath);
        const cwd = useWorktree && task?.worktreePath ? task.worktreePath : project.repoPath;
        const cwdScope = useWorktree ? ('worktree' as const) : ('project' as const);
        const stat = await fs.stat(cwd).catch(() => null);
        if (!stat?.isDirectory()) {
          sendJson(res, 400, { ok: false, error: `目标目录在磁盘上不存在: ${cwd}` });
          return;
        }
        const terminal = terminalManager.createSession({
          projectId: project.id,
          ...(input.runId ? { runId: input.runId } : task?.runId ? { runId: task.runId } : {}),
          ...(task ? { taskId: task.id } : {}),
          title: input.title ?? (task ? `${task.title} 终端` : cwdScope === 'worktree' ? 'Worktree 终端' : '主目录终端'),
          cwd,
          cwdScope,
          shell: input.shell,
          cols: input.cols,
          rows: input.rows,
        });
        sendJson(res, 201, { ok: true, terminal });
        return;
      }

      const terminalResizeMatch = /^\/api\/terminals\/([^/]+)\/resize$/u.exec(url.pathname);
      if (req.method === 'POST' && terminalResizeMatch) {
        const terminalId = decodeURIComponent(terminalResizeMatch[1]!);
        if (!terminalManager.getSession(terminalId)) {
          sendJson(res, 404, { ok: false, error: `终端不存在: ${terminalId}` });
          return;
        }
        const body = await readJsonBody(req);
        const parsed = TerminalResizeRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { ok: false, error: 'resize 参数无效，需为整数 cols/rows' });
          return;
        }
        const terminal = terminalManager.resize(terminalId, parsed.data.cols, parsed.data.rows);
        if (!terminal) {
          sendJson(res, 404, { ok: false, error: `终端不存在: ${terminalId}` });
          return;
        }
        sendJson(res, 200, { ok: true, terminal });
        return;
      }

      const terminalItemMatch = /^\/api\/terminals\/([^/]+)$/u.exec(url.pathname);
      if (req.method === 'DELETE' && terminalItemMatch) {
        const terminalId = decodeURIComponent(terminalItemMatch[1]!);
        if (!terminalManager.getSession(terminalId)) {
          sendJson(res, 404, { ok: false, error: `终端不存在: ${terminalId}` });
          return;
        }
        await terminalManager.closeSession(terminalId);
        sendJson(res, 200, { ok: true, id: terminalId });
        return;
      }

      const parsePositiveLimit = (raw: string | null, fallback = 30): number => {
        if (!raw) return fallback;
        const n = Number.parseInt(raw, 10);
        if (!Number.isFinite(n) || n <= 0) throw new RouteHttpError('limit 必须是正整数', 400);
        return Math.min(100, n);
      };

      const commitValidatedCommand = (command: ClientCommand) => {
        const parsed = ClientCommandSchema.safeParse(command);
        if (!parsed.success) {
          throw new RouteHttpError(
            `请求参数校验失败：${parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('；')}`,
            400,
          );
        }
        return commitAndBroadcast(parsed.data);
      };

      const readRawBody = async (): Promise<Record<string, unknown>> => {
        const raw = await readJsonBody(req);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new RouteHttpError('请求体必须是 JSON 对象', 400);
        }
        return raw as Record<string, unknown>;
      };

      if (req.method === 'GET' && url.pathname === '/api/integrations/status') {
        const status = await buildIntegrationStatus();
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/integrations/linear/config') {
        const body = await readRawBody();
        if (body.clear === true) {
          await secretStore.deleteSecret(LINEAR_API_KEY_SECRET);
          linearViewerCache = {};
        } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
          await secretStore.setSecret(LINEAR_API_KEY_SECRET, body.apiKey.trim());
        } else {
          throw new RouteHttpError('请提供非空 apiKey 或设置 clear=true', 400);
        }

        let linearError: string | undefined;
        if (body.test === true) {
          try {
            const tested = await linearAdapter.testConnection();
            linearViewerCache = {
              ...(tested.viewer.name ? { name: tested.viewer.name } : {}),
              ...(tested.viewer.email ? { email: tested.viewer.email } : {}),
              teams: tested.teams,
            };
          } catch (err) {
            const key = await secretStore.getSecret(LINEAR_API_KEY_SECRET).catch(() => undefined);
            linearError = redactGitHubTokens(err instanceof Error ? err.message : String(err), [key]);
          }
        }
        const status = await buildIntegrationStatus(linearError);
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/integrations/linear/test') {
        const body = await readRawBody();
        const override =
          typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined;
        try {
          const result = await linearAdapter.testConnection(override);
          if (!override) {
            linearViewerCache = {
              ...(result.viewer.name ? { name: result.viewer.name } : {}),
              ...(result.viewer.email ? { email: result.viewer.email } : {}),
              teams: result.teams,
            };
          }
          sendJson(res, 200, { ok: true, viewer: result.viewer, teams: result.teams });
        } catch (err) {
          const storedKey = await secretStore.getSecret(LINEAR_API_KEY_SECRET).catch(() => undefined);
          const rawMsg = err instanceof Error ? err.message : String(err);
          const msg = redactGitHubTokens(rawMsg, [override, storedKey]);
          sendJson(res, rawMsg.includes('尚未配置') ? 400 : 502, { ok: false, error: msg });
        }
        return;
      }

      const projectIntegrationsMatch = /^\/api\/projects\/([^/]+)\/integrations$/u.exec(url.pathname);
      if (req.method === 'POST' && projectIntegrationsMatch) {
        const projectId = decodeURIComponent(projectIntegrationsMatch[1]!);
        const project = sink.getSnapshot().projects[projectId];
        if (!project) throw new RouteHttpError(`项目不存在：${projectId}`, 404);
        const body = await readRawBody();
        for (const field of ['githubRepo', 'linearTeamId'] as const) {
          if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string') {
            throw new RouteHttpError(`${field} 必须是字符串或 null`, 400);
          }
        }
        if (
          body.autoWritebackLinear !== undefined &&
          typeof body.autoWritebackLinear !== 'boolean'
        ) {
          throw new RouteHttpError('autoWritebackLinear 必须是布尔值', 400);
        }
        commitValidatedCommand({
          type: 'project.updateIntegrations',
          payload: {
            projectId,
            ...(body.githubRepo !== undefined ? { githubRepo: body.githubRepo as string | null } : {}),
            ...(body.linearTeamId !== undefined ? { linearTeamId: body.linearTeamId as string | null } : {}),
            ...(body.autoWritebackLinear !== undefined
              ? { autoWritebackLinear: body.autoWritebackLinear as boolean }
              : {}),
          },
        });
        sendJson(res, 200, { ok: true, project: sink.getSnapshot().projects[projectId] });
        return;
      }

      const projectGithubIssuesMatch = /^\/api\/projects\/([^/]+)\/issues\/github$/u.exec(url.pathname);
      if (req.method === 'GET' && projectGithubIssuesMatch) {
        const projectId = decodeURIComponent(projectGithubIssuesMatch[1]!);
        const project = sink.getSnapshot().projects[projectId];
        if (!project) throw new RouteHttpError(`项目不存在：${projectId}`, 404);
        const repo =
          url.searchParams.get('repo')?.trim() ||
          project.githubRepo ||
          (await githubAdapter.detectRepoFromGit(project.repoPath));
        if (!repo) {
          throw new RouteHttpError('未识别 GitHub 仓库，请配置项目 githubRepo 或 origin 远端', 400);
        }
        try {
          const issues = await githubAdapter.listIssues({
            repoPath: project.repoPath,
            repo,
            state: url.searchParams.get('state') || 'open',
            ...(url.searchParams.get('q') ? { search: url.searchParams.get('q')! } : {}),
            limit: parsePositiveLimit(url.searchParams.get('limit')),
          });
          sendJson(res, 200, { ok: true, repo, issues });
        } catch (err) {
          if (err instanceof RouteHttpError) throw err;
          throw new RouteHttpError(err instanceof Error ? err.message : String(err), 502);
        }
        return;
      }

      const projectLinearIssuesMatch = /^\/api\/projects\/([^/]+)\/issues\/linear$/u.exec(url.pathname);
      if (req.method === 'GET' && projectLinearIssuesMatch) {
        const projectId = decodeURIComponent(projectLinearIssuesMatch[1]!);
        const project = sink.getSnapshot().projects[projectId];
        if (!project) throw new RouteHttpError(`项目不存在：${projectId}`, 404);
        try {
          const issues = await linearAdapter.searchIssues({
            ...(url.searchParams.get('q') ? { query: url.searchParams.get('q')! } : {}),
            ...((url.searchParams.get('teamId') || project.linearTeamId)
              ? { teamId: url.searchParams.get('teamId') || project.linearTeamId! }
              : {}),
            ...(url.searchParams.get('assignee')
              ? { assignee: url.searchParams.get('assignee')! }
              : {}),
            ...(url.searchParams.get('identifier')
              ? { identifier: url.searchParams.get('identifier')! }
              : {}),
            limit: parsePositiveLimit(url.searchParams.get('limit')),
          });
          sendJson(res, 200, { ok: true, issues });
        } catch (err) {
          if (err instanceof RouteHttpError) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          throw new RouteHttpError(msg, msg.includes('尚未配置') ? 400 : 502);
        }
        return;
      }

      const projectIssueImportMatch = /^\/api\/projects\/([^/]+)\/issues\/import$/u.exec(url.pathname);
      if (req.method === 'POST' && projectIssueImportMatch) {
        const projectId = decodeURIComponent(projectIssueImportMatch[1]!);
        const project = sink.getSnapshot().projects[projectId];
        if (!project) throw new RouteHttpError(`项目不存在：${projectId}`, 404);
        const body = await readRawBody();
        const source = body.source;
        if (source !== 'github' && source !== 'linear') {
          throw new RouteHttpError('source 必须是 github 或 linear', 400);
        }
        const mode = body.mode;
        if (mode !== 'new_run' && mode !== 'add_task') {
          throw new RouteHttpError('mode 必须是 new_run 或 add_task', 400);
        }

        let issue: ExternalIssue | null = null;
        if (body.issue && typeof body.issue === 'object') {
          const candidate = body.issue as Record<string, unknown>;
          const parsed = ExternalIssueSchema.safeParse(candidate);
          if (parsed.success) issue = parsed.data;
          else {
            issue = {
              source,
              externalId: String(candidate.externalId ?? candidate.id ?? ''),
              identifier: String(candidate.identifier ?? candidate.key ?? ''),
              title: String(candidate.title ?? ''),
              body: String(candidate.body ?? candidate.description ?? ''),
              state: String(candidate.state ?? 'OPEN'),
              ...(candidate.url ? { url: String(candidate.url) } : {}),
              labels: Array.isArray(candidate.labels) ? (candidate.labels as string[]) : [],
              ...(Array.isArray(candidate.subIssues) ? { subIssues: candidate.subIssues as ExternalIssue['subIssues'] } : {}),
              ...(Array.isArray(candidate.comments) ? { comments: candidate.comments as ExternalIssue['comments'] } : {}),
            };
          }
        }

        try {
          if (!issue || !issue.externalId || !issue.identifier) {
            if (source === 'github') {
              const numRaw =
                body.issueNumber ??
                (typeof body.identifier === 'string'
                  ? body.identifier.replace(/^#/, '')
                  : issue?.identifier.replace(/^#/, '') ?? '');
              const issueNumber =
                typeof numRaw === 'number' ? numRaw : Number.parseInt(String(numRaw), 10);
              if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
                throw new RouteHttpError('GitHub Issue 导入需要有效的 issueNumber 或 identifier', 400);
              }
              issue = await githubAdapter.getIssue({
                repoPath: project.repoPath,
                ...(project.githubRepo ? { repo: project.githubRepo } : {}),
                number: issueNumber,
              });
            } else {
              const identifier = String(
                body.identifier ?? issue?.identifier ?? '',
              ).trim();
              if (!identifier) {
                throw new RouteHttpError('Linear Issue 导入需要 identifier 或完整 issue 对象', 400);
              }
              const candidates = await linearAdapter.searchIssues({
                identifier,
                ...(project.linearTeamId ? { teamId: project.linearTeamId } : {}),
                limit: 10,
              });
              issue =
                candidates.find(
                  (c) => c.identifier.toUpperCase() === identifier.toUpperCase(),
                ) ?? candidates[0] ?? null;
              if (!issue) {
                throw new RouteHttpError(`未找到 Linear Issue：${identifier}`, 404);
              }
            }
          }
        } catch (err) {
          if (err instanceof RouteHttpError) throw err;
          throw new RouteHttpError(err instanceof Error ? err.message : String(err), 502);
        }

        if (!issue) throw new RouteHttpError('未能解析外部 Issue', 400);
        const sourceIssueRef: IssueRef = {
          source: issue.source,
          externalId: issue.externalId,
          identifier: issue.identifier,
          ...(issue.url ? { url: issue.url } : {}),
          title: issue.title || issue.identifier,
        };
        const specText = buildIssueImportContext(issue);
        const issueTitle = issue.title.trim() || issue.identifier;

        if (mode === 'new_run') {
          const committed = commitValidatedCommand({
            type: 'run.create',
            payload: {
              projectId: project.id,
              title: issueTitle,
              goal: specText,
              sourceIssueRef,
              mode: body.runMode === 'single' ? 'single' : 'multi',
            },
          });
          const runEvent = committed.events.find((e) => e.type === 'run.created');
          const createdRun =
            runEvent?.type === 'run.created'
              ? runEvent.payload.run
              : Object.values(sink.getSnapshot().runs).find(
                  (r) => r.projectId === project.id && r.title === issueTitle,
                );
          sendJson(res, 200, { ok: true, mode: 'new_run', run: createdRun });
          return;
        }

        const runId = typeof body.runId === 'string' ? body.runId : '';
        if (!runId || !sink.getSnapshot().runs[runId]) {
          throw new RouteHttpError(`追加任务模式要求已存在的 runId：${runId || '(空)'}`, 404);
        }
        const effectiveImportProject = getEffectiveProject(project.id) ?? project;
        const providerId =
          typeof body.providerId === 'string' && body.providerId
            ? body.providerId
            : (effectiveImportProject.availableProviders?.[0] ?? 'agy');
        const committed = commitValidatedCommand({
          type: 'task.createDraft',
          payload: {
            runId,
            tasks: [
              {
                title: issueTitle,
                spec: specText,
                role: 'WORKER',
                dependsOn: Array.isArray(body.dependsOn)
                  ? (body.dependsOn as string[])
                  : [],
                providerId: providerId as never,
                ...(typeof body.model === 'string' && body.model
                  ? { model: body.model }
                  : {}),
                ...(typeof body.effort === 'string' && body.effort
                  ? { effort: body.effort as ReasoningEffort }
                  : {}),
                sourceIssueRef,
              },
            ],
          },
        });
        const taskEvent = committed.events.find((e) => e.type === 'task.created');
        const task = taskEvent?.type === 'task.created' ? taskEvent.payload.task : undefined;
        sendJson(res, 200, { ok: true, mode: 'add_task', task });
        return;
      }

      const runMergeLocalMatch = /^\/api\/runs\/([^/]+)\/merge-local$/u.exec(url.pathname);
      if (req.method === 'POST' && runMergeLocalMatch) {
        const runId = decodeURIComponent(runMergeLocalMatch[1]!);
        const snap = sink.getSnapshot();
        const run = snap.runs[runId];
        if (!run) throw new RouteHttpError(`Run 不存在：${runId}`, 404);
        const project = snap.projects[run.projectId];
        if (!project) throw new RouteHttpError(`项目不存在：${run.projectId}`, 404);
        const body = await readRawBody();

        if (run.status !== 'READY_FOR_FINAL_REVIEW' && run.status !== 'PR_OPEN') {
          throw new RouteHttpError(
            `Run 当前状态 ${run.status} 不支持本地终审合并`,
            409,
            'INVALID_TRANSITION',
          );
        }
        const activeTasks = findActiveTasksForRun(snap.tasks, runId);
        if (activeTasks.length > 0) {
          throw new RouteHttpError(
            `存在 ${activeTasks.length} 个活跃执行任务，禁止本地终审合并`,
            409,
            'ACTIVE_TASKS_RUNNING',
            { activeTaskIds: activeTasks.map((t) => t.id) },
          );
        }
        const strategyParsed = MergeLocalStrategySchema.safeParse(body.strategy ?? 'merge');
        if (!strategyParsed.success) {
          throw new RouteHttpError('strategy 仅支持 merge / squash / rebase', 400);
        }
        const strategy: MergeLocalStrategy = strategyParsed.data;
        const sourceBranch = resolveRunHeadBranch(run, snap.tasks);
        if (!sourceBranch) {
          throw new RouteHttpError('未找到可用于终审合并的源分支', 409, 'NO_SOURCE_BRANCH');
        }

        const mergeResult = await worktreeManager.mergeIntegrationIntoBase({
          repoPath: project.repoPath,
          projectId: project.id,
          runId: run.id,
          baseBranch: run.baseBranch,
          sourceBranch,
          strategy,
          ...(typeof body.commitMessage === 'string' && body.commitMessage
            ? { commitMessage: body.commitMessage }
            : {}),
          checkpointStore,
        });

        commitValidatedCommand({ type: 'run.mergeLocal', payload: { runId: run.id } });
        if (body.completeRun !== false) {
          commitValidatedCommand({
            type: 'run.complete',
            payload: { runId: run.id, reason: `本地 ${strategy} 合并完成` },
          });
        }
        const freshRun = sink.getSnapshot().runs[run.id] ?? run;
        let linearWriteback:
          | { ok: boolean; results: Awaited<ReturnType<typeof performLinearWritebackForRun>> }
          | undefined;
        if (project.autoWritebackLinear === true) {
          const results = await performLinearWritebackForRun(
            freshRun,
            `已本地 ${strategy} 合并至 ${run.baseBranch}（commit ${mergeResult.commitSha.slice(0, 10)}）`,
          );
          linearWriteback = { ok: results.every((r) => r.ok), results };
        }

        sendJson(res, 200, {
          ok: true,
          strategy,
          commitSha: mergeResult.commitSha,
          ...(mergeResult.backupRef ? { backupRef: mergeResult.backupRef } : {}),
          run: sink.getSnapshot().runs[run.id] ?? freshRun,
          ...(linearWriteback ? { linearWriteback } : {}),
        });
        return;
      }

      const runPrMatch = /^\/api\/runs\/([^/]+)\/pr$/u.exec(url.pathname);
      if (req.method === 'POST' && runPrMatch) {
        const runId = decodeURIComponent(runPrMatch[1]!);
        const snap = sink.getSnapshot();
        const run = snap.runs[runId];
        if (!run) throw new RouteHttpError(`Run 不存在：${runId}`, 404);
        const project = snap.projects[run.projectId];
        if (!project) throw new RouteHttpError(`项目不存在：${run.projectId}`, 404);
        const body = await readRawBody();

        if (run.status !== 'READY_FOR_FINAL_REVIEW' && run.status !== 'PR_OPEN') {
          throw new RouteHttpError(
            `Run 当前状态 ${run.status} 不支持创建/更新 PR（仅 READY_FOR_FINAL_REVIEW 或 PR_OPEN）`,
            409,
            'INVALID_RUN_STATUS',
          );
        }
        const activeTasks = findActiveTasksForRun(snap.tasks, runId);
        if (activeTasks.length > 0) {
          throw new RouteHttpError(
            `存在 ${activeTasks.length} 个活跃执行任务，禁止提交终审 PR`,
            409,
            'ACTIVE_TASKS_RUNNING',
            { activeTaskIds: activeTasks.map((t) => t.id) },
          );
        }
        const headBranch = resolveRunHeadBranch(run, snap.tasks);
        if (!headBranch) {
          throw new RouteHttpError('未找到可用于推送 PR 的任务分支', 409, 'NO_SOURCE_BRANCH');
        }

        if (body.push !== false) {
          try {
            await worktreeManager.pushBranch({
              repoPath: project.repoPath,
              remote: 'origin',
              branch: headBranch,
              setUpstream: true,
            });
          } catch (err) {
            throw new RouteHttpError(
              err instanceof Error ? err.message : String(err),
              502,
              'PUSH_BRANCH_FAILED',
            );
          }
        }

        const repo =
          project.githubRepo ?? (await githubAdapter.detectRepoFromGit(project.repoPath));
        const title = typeof body.title === 'string' && body.title.trim() ? body.title : run.title;
        let prBody = typeof body.body === 'string' ? body.body : undefined;
        if (prBody === undefined) {
          const memories = await memoryStore
            .list({ projectId: project.id, includeContent: true })
            .catch(() => []);
          const reviewCycles = Object.values(snap.reviewCycles).filter(
            (c) => c.runId === run.id,
          );
          const runTasks = Object.values(snap.tasks).filter((t) => t.runId === run.id);
          prBody = buildRunPrBody({
            project,
            run,
            tasks: runTasks,
            reviewCycles,
            memories: memories.map((m) => ({ topic: m.topic, content: m.content, filePath: m.filePath })),
          });
        }

        let prNumber: number;
        let prUrl: string | undefined;
        let action: 'created' | 'updated';
        try {
          if (!run.prNumber) {
            const created = await githubAdapter.createPr({
              repoPath: project.repoPath,
              ...(repo ? { repo } : {}),
              baseBranch: run.baseBranch,
              headBranch,
              title,
              body: prBody,
              ...(typeof body.draft === 'boolean' ? { draft: body.draft } : {}),
            });
            prNumber = created.prNumber;
            prUrl = created.prUrl;
            action = 'created';
          } else {
            prNumber = run.prNumber;
            prUrl = run.prUrl;
            await githubAdapter.editPr({
              repoPath: project.repoPath,
              ...(repo ? { repo } : {}),
              prNumber,
              title,
              body: prBody,
            });
            action = 'updated';
          }
        } catch (err) {
          throw new RouteHttpError(
            err instanceof Error ? err.message : String(err),
            502,
            'GITHUB_PR_FAILED',
          );
        }

        if (!prUrl || !prUrl.startsWith('http')) {
          prUrl = repo
            ? `https://github.com/${repo}/pull/${prNumber}`
            : `https://github.com/unknown/repo/pull/${prNumber}`;
        }

        commitValidatedCommand({
          type: 'run.openPr',
          payload: { runId: run.id, prNumber, prUrl },
        });
        const snapshotPr = await prMonitor.pollRun(run.id);

        let linearWriteback:
          | { ok: boolean; results: Awaited<ReturnType<typeof performLinearWritebackForRun>> }
          | undefined;
        if (body.writebackLinear === true || project.autoWritebackLinear === true) {
          const freshRun = sink.getSnapshot().runs[run.id] ?? { ...run, prNumber, prUrl };
          const results = await performLinearWritebackForRun(
            freshRun,
            action === 'created'
              ? `已创建 GitHub PR #${prNumber}，进入终审 PR_OPEN 跟踪。`
              : `已推送修补并更新 GitHub PR #${prNumber} 描述。`,
          );
          linearWriteback = { ok: results.every((r) => r.ok), results };
        }

        sendJson(res, 200, {
          ok: true,
          action,
          prNumber,
          prUrl,
          snapshot: snapshotPr ?? null,
          run: sink.getSnapshot().runs[run.id],
          ...(linearWriteback ? { linearWriteback } : {}),
        });
        return;
      }

      const runPrStatusMatch = /^\/api\/runs\/([^/]+)\/pr-status$/u.exec(url.pathname);
      if (req.method === 'GET' && runPrStatusMatch) {
        const runId = decodeURIComponent(runPrStatusMatch[1]!);
        const run = sink.getSnapshot().runs[runId];
        if (!run) throw new RouteHttpError(`Run 不存在：${runId}`, 404);
        if (url.searchParams.get('refresh') === '1') {
          await prMonitor.pollRun(run.id);
        }
        sendJson(res, 200, { ok: true, pr: prMonitor.getSnapshot(run.id) ?? null });
        return;
      }

      const runLinearWritebackMatch = /^\/api\/runs\/([^/]+)\/linear-writeback$/u.exec(url.pathname);
      if (req.method === 'POST' && runLinearWritebackMatch) {
        const runId = decodeURIComponent(runLinearWritebackMatch[1]!);
        const run = sink.getSnapshot().runs[runId];
        if (!run) throw new RouteHttpError(`Run 不存在：${runId}`, 404);
        const body = await readRawBody();
        const results = await performLinearWritebackForRun(
          run,
          typeof body.summary === 'string' && body.summary.trim()
            ? body.summary
            : 'Switchboard 手动触发 Linear 进度回写。',
        );
        sendJson(res, 200, { ok: true, results });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Route not found: ${req.method} ${url.pathname}` });
    } catch (err) {
      if (err instanceof RouteHttpError) {
        const key = await secretStore.getSecret(LINEAR_API_KEY_SECRET).catch(() => undefined);
        sendJson(res, err.statusCode, {
          ok: false,
          ...(err.code ? { code: err.code } : {}),
          error: redactGitHubTokens(err.message, [key]),
          ...(err.extra ?? {}),
        });
        return;
      }
      if (err instanceof MainWorktreeDirtyError) {
        sendJson(res, 409, { ok: false, code: 'MAIN_WORKTREE_DIRTY', error: err.message });
        return;
      }
      if (err instanceof BaseSyncConflictError) {
        sendJson(res, 409, {
          ok: false,
          code: 'BASE_SYNC_CONFLICT',
          conflictFiles: err.conflictFiles,
          error: err.message,
        });
        return;
      }
      if (err instanceof CommandRejectedError) {
        sendJson(res, 409, { ok: false, code: err.code, error: err.message });
        return;
      }
      const key = await secretStore.getSecret(LINEAR_API_KEY_SECRET).catch(() => undefined);
      sendJson(res, 500, {
        ok: false,
        error: redactGitHubTokens(err instanceof Error ? err.message : String(err), [key]),
      });
    }
  });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const terminalWsMatch = /^\/ws\/terminals\/([^/]+)$/u.exec(url.pathname);
    if (url.pathname !== '/ws' && !terminalWsMatch) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const authCheck = authGuard.checkRequest(req, true);
    if (!authCheck.allowed) {
      const statusText = authCheck.statusCode === 403 ? 'Forbidden' : 'Unauthorized';
      socket.write(
        `HTTP/1.1 ${authCheck.statusCode} ${statusText}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
      return;
    }

    if (terminalWsMatch) {
      let terminalId = '';
      try {
        terminalId = decodeURIComponent(terminalWsMatch[1]!);
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!terminalManager.getSession(terminalId)) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        const detach = terminalManager.attach(terminalId, (frame) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(frame));
          }
        });
        if (!detach) {
          ws.close(1013, 'Terminal unavailable');
          return;
        }
        ws.on('message', (raw) => {
          try {
            const parsed = TerminalWsClientFrameSchema.safeParse(JSON.parse(String(raw)));
            if (!parsed.success) {
              ws.send(JSON.stringify({ type: 'error', message: '无效的终端控制帧' }));
              return;
            }
            const frame = parsed.data;
            if (frame.type === 'input') {
              terminalManager.write(terminalId, frame.data);
            } else if (frame.type === 'resize') {
              terminalManager.resize(terminalId, frame.cols, frame.rows);
            } else if (frame.type === 'ping') {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'pong' }));
              }
            }
          } catch {
            ws.send(JSON.stringify({ type: 'error', message: '终端帧 JSON 解析失败' }));
          }
        });
        ws.on('close', () => {
          detach();
        });
      });
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  const listenPort = options.port ?? 4310;
  const maxAttempts =
    options.portAutoIncrement && listenPort !== 0
      ? Math.max(1, options.maxPortAttempts ?? 20)
      : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidatePort = listenPort === 0 ? 0 : listenPort + attempt;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          httpServer.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off('error', onError);
          resolve();
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(candidatePort, BIND_HOST);
      });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EADDRINUSE' && attempt + 1 < maxAttempts) {
        continue;
      }
      prMonitor.stop();
      leaderboardService.stop();
      await outboxRunner.stop();
      sink.close();
      if (ephemeralCacheDir) {
        await fs.rm(ephemeralCacheDir, { recursive: true, force: true }).catch(() => undefined);
      }
      throw err;
    }
  }

  const addr = httpServer.address() as AddressInfo;
  const boundPort = addr.port;
  const baseUrl = `http://${BIND_HOST}:${boundPort}`;
  baseUrlRef = baseUrl;
  const wsUrl = `ws://${BIND_HOST}:${boundPort}/ws`;
  authGuard.addAllowedOrigin(baseUrl);
  authGuard.addAllowedOrigin(`http://localhost:${boundPort}`);

  if (!options.skipDefaultStrategySeed) {
    await ensureDefaultStrategy();
  }

  await outboxRunner.recoverAndDrain();

  return {
    host: BIND_HOST,
    port: boundPort,
    baseUrl,
    wsUrl,
    token: authGuard.token,
    sink,
    outboxRunner,
    authGuard,
    mcpBus,
    tokenRegistry,
    memoryStore,
    policyEngine,
    worktreeManager,
    checkpointStore,
    leaderboardService,
    providerCatalogService,
    runtime,
    terminalManager,
    secretStore,
    githubAdapter,
    linearAdapter,
    prMonitor,
    ensureDefaultStrategy,
    broadcastEvent,
    async close() {
      await providerInstaller.dispose().catch(() => undefined);
      prMonitor.stop();
      leaderboardService.stop();
      if (runtime) {
        await runtime.dispose();
      }
      await outboxRunner.stop();
      await terminalManager.disposeAll();
      for (const client of wsClients) {
        client.terminate();
      }
      wsClients.clear();
      for (const client of terminalWss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => terminalWss.close(() => resolve()));
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      httpServer.closeIdleConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      sink.close();
      if (ephemeralCacheDir) {
        await fs.rm(ephemeralCacheDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
