import crypto from 'node:crypto';
import {
  stepCountIs,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import {
  isApiProviderId,
  type AcpNormalizedUpdate,
  type AgentRole,
  type ApiProviderChannel,
  type ApprovalDecision,
  type CliProviderId,
  type PermissionMode,
  type ReasoningEffort,
} from '@switchboard/contracts';
import type { McpCollabBus } from '@switchboard/mcp-bus';
import { PermissionPolicyEngine } from '../../policy/permission-policy.js';
import { pruneMessagesToBudget } from './context-budget.js';
import {
  buildReasoningProviderOptions,
  createLanguageModel,
  type LanguageModelFactory,
} from './model-factory.js';
import { getVendorPreset, redactSecretText } from './vendor-presets.js';
import {
  createMcpBridgeTools,
  createWorktreeTools,
  type ToolAuthorizationRequest,
} from './worktree-tools.js';

export interface ApiAgentSessionState {
  id: string;
  role: AgentRole;
  providerId: CliProviderId;
  projectId: string;
  runId: string;
  taskId?: string;
  cwd: string;
  model?: string;
  effort?: ReasoningEffort;
  mcpToken: string;
  systemPrompt?: string;
  messages: ModelMessage[];
  activeAbortController?: AbortController;
  disposed: boolean;
  lastEventAtMs: number;
}

export interface ApiAgentApprovalRequest extends ToolAuthorizationRequest {
  session: ApiAgentSessionState;
}

export interface ApiAgentCreateSessionInput {
  id?: string;
  role: AgentRole;
  providerId: CliProviderId;
  projectId: string;
  runId: string;
  taskId?: string;
  cwd: string;
  model?: string;
  effort?: ReasoningEffort;
  mcpToken: string;
  systemPrompt?: string;
}

export interface ApiAgentRunTurnOptions {
  systemPrompt?: string;
  permissionMode?: PermissionMode;
  commandWhitelist?: string[];
  defaultBaseBranch?: string;
  maxSteps?: number;
  maxContextChars?: number;
}

export interface ApiAgentTurnResult {
  sessionId: string;
  stopReason: string;
  assistantText: string;
  usageUsed?: number;
  usageSize?: number;
}

export interface ApiAgentRuntimeAdapterOptions {
  getChannel: (providerId: CliProviderId) => ApiProviderChannel | undefined;
  getApiKey: (providerId: CliProviderId) => Promise<string | undefined> | string | undefined;
  modelFactory?: LanguageModelFactory;
  mcpBus?: McpCollabBus;
  policyEngine?: PermissionPolicyEngine;
  requestApproval?: (req: ApiAgentApprovalRequest) => Promise<ApprovalDecision>;
  onStreamUpdate?: (update: AcpNormalizedUpdate, session: ApiAgentSessionState) => void;
  maxSteps?: number;
  maxContextChars?: number;
  defaultCommandTimeoutMs?: number;
}

function resolveModelId(channel: ApiProviderChannel, requested?: string): string {
  const trimmed = requested?.trim();
  if (trimmed) return trimmed;
  if (channel.defaultModel?.trim()) return channel.defaultModel.trim();
  const firstEnabled = channel.models.find((m) => m.enabled)?.id;
  if (firstEnabled) return firstEnabled;
  const presetFirst = getVendorPreset(channel.vendor).defaultModels[0]?.id;
  if (presetFirst) return presetFirst;
  throw new Error(`直连 API 渠道「${channel.name}」(${channel.id}) 尚未配置可用模型`);
}

function resolveContextWindow(channel: ApiProviderChannel, modelId: string): number {
  const fromChannel = channel.models.find((m) => m.id === modelId)?.contextWindow;
  if (fromChannel && fromChannel > 0) return fromChannel;
  const fromPreset = getVendorPreset(channel.vendor).defaultModels.find(
    (m) => m.id === modelId,
  )?.contextWindow;
  return fromPreset && fromPreset > 0 ? fromPreset : 128_000;
}

function extractUsageTokens(usage: {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
} | undefined): number | undefined {
  if (!usage) return undefined;
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    return Math.max(0, Math.floor(usage.totalTokens));
  }
  const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
  const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
  const sum = input + output;
  return sum > 0 ? Math.floor(sum) : undefined;
}

export class ApiAgentRuntimeAdapter {
  readonly kind = 'api-agent' as const;
  private readonly options: ApiAgentRuntimeAdapterOptions;
  private readonly policyEngine: PermissionPolicyEngine;
  private readonly modelFactory: LanguageModelFactory;
  private readonly sessions = new Map<string, ApiAgentSessionState>();

  constructor(options: ApiAgentRuntimeAdapterOptions) {
    this.options = options;
    this.policyEngine = options.policyEngine ?? new PermissionPolicyEngine();
    this.modelFactory = options.modelFactory ?? createLanguageModel;
  }

  supports(providerId: CliProviderId): boolean {
    return isApiProviderId(providerId);
  }

  createSession(input: ApiAgentCreateSessionInput): ApiAgentSessionState {
    const id = input.id ?? crypto.randomUUID();
    const session: ApiAgentSessionState = {
      id,
      role: input.role,
      providerId: input.providerId,
      projectId: input.projectId,
      runId: input.runId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      cwd: input.cwd,
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      mcpToken: input.mcpToken,
      ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      messages: [],
      disposed: false,
      lastEventAtMs: Date.now(),
    };
    this.sessions.set(id, session);
    return session;
  }

  getSession(sessionId: string): ApiAgentSessionState | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(): ApiAgentSessionState[] {
    return [...this.sessions.values()];
  }

  updateSessionConfig(
    sessionId: string,
    config: { model?: string; effort?: ReasoningEffort },
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (config.model !== undefined) session.model = config.model;
    if (config.effort !== undefined) session.effort = config.effort;
  }

  cancelSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session?.activeAbortController) return false;
    session.activeAbortController.abort();
    return true;
  }

  resetSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.activeAbortController?.abort();
    session.activeAbortController = undefined;
    session.messages = [];
    session.systemPrompt = undefined;
  }

  async disposeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.disposed = true;
    session.activeAbortController?.abort();
    session.activeAbortController = undefined;
    this.sessions.delete(sessionId);
  }

  async dispose(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.disposeSession(id)));
  }

  private emit(session: ApiAgentSessionState, update: AcpNormalizedUpdate): void {
    session.lastEventAtMs = Date.now();
    this.options.onStreamUpdate?.(update, session);
  }

  async runTurn(
    sessionId: string,
    prompt: string,
    turnOptions: ApiAgentRunTurnOptions = {},
  ): Promise<ApiAgentTurnResult> {
    const session = this.sessions.get(sessionId);
    if (!session || session.disposed) {
      throw new Error(`API Agent 会话不存在或已释放：${sessionId}`);
    }

    const channel = this.options.getChannel(session.providerId);
    if (!channel) {
      throw new Error(`未找到直连 API 渠道：${session.providerId}`);
    }
    if (!channel.enabled) {
      throw new Error(`直连 API 渠道「${channel.name}」(${channel.id}) 已停用`);
    }

    const modelId = resolveModelId(channel, session.model);
    const effort = session.effort ?? channel.defaultEffort;
    const apiKey = await this.options.getApiKey(session.providerId);
    const secrets = [apiKey];

    let languageModel: LanguageModel;
    try {
      languageModel = this.modelFactory(channel, modelId, apiKey);
    } catch (err) {
      const msg = redactSecretText(err instanceof Error ? err.message : String(err), secrets);
      throw new Error(msg);
    }

    if (turnOptions.systemPrompt !== undefined) {
      session.systemPrompt = turnOptions.systemPrompt;
    }

    const contextWindow = resolveContextWindow(channel, modelId);
    const maxContextChars =
      turnOptions.maxContextChars ??
      this.options.maxContextChars ??
      Math.min(480_000, Math.floor(contextWindow * 3.5));

    const userMessage: ModelMessage = { role: 'user', content: prompt };
    const prunedMessages = pruneMessagesToBudget(
      [...session.messages, userMessage],
      maxContextChars,
    );

    const worktreeTools = createWorktreeTools({
      cwd: session.cwd,
      role: session.role,
      permissionMode: turnOptions.permissionMode ?? 'GRADED',
      commandWhitelist: turnOptions.commandWhitelist,
      defaultBaseBranch: turnOptions.defaultBaseBranch,
      policyEngine: this.policyEngine,
      requestApproval: this.options.requestApproval
        ? (req) => this.options.requestApproval!({ ...req, session })
        : undefined,
      defaultCommandTimeoutMs: this.options.defaultCommandTimeoutMs,
    });
    const mcpTools: ToolSet = this.options.mcpBus
      ? createMcpBridgeTools(this.options.mcpBus, session.mcpToken, session.role)
      : {};
    const tools: ToolSet = { ...worktreeTools, ...mcpTools };

    const abortController = new AbortController();
    session.activeAbortController = abortController;

    const maxSteps = Math.max(1, turnOptions.maxSteps ?? this.options.maxSteps ?? 40);
    const providerOptions = buildReasoningProviderOptions(channel.vendor, effort);

    let assistantText = '';
    let stopReason = 'end_turn';
    let aborted = false;
    let usageUsed: number | undefined;
    let streamError: string | undefined;

    try {
      const result = streamText({
        model: languageModel,
        ...(session.systemPrompt ? { system: session.systemPrompt } : {}),
        messages: prunedMessages,
        tools,
        stopWhen: stepCountIs(maxSteps),
        abortSignal: abortController.signal,
        ...(providerOptions
          ? {
              providerOptions: providerOptions as Parameters<typeof streamText>[0]['providerOptions'],
            }
          : {}),
      });

      for await (const part of result.fullStream) {
        const timestamp = new Date().toISOString();
        switch (part.type) {
          case 'reasoning-delta':
            if (part.text) {
              this.emit(session, {
                sessionId: session.id,
                kind: 'thinking',
                text: part.text,
                timestamp,
              });
            }
            break;
          case 'text-delta':
            if (part.text) {
              assistantText += part.text;
              this.emit(session, {
                sessionId: session.id,
                kind: 'assistant_delta',
                text: part.text,
                timestamp,
              });
            }
            break;
          case 'tool-call':
            this.emit(session, {
              sessionId: session.id,
              kind: 'tool_started',
              toolCallId: part.toolCallId,
              title: part.toolName,
              toolKind:
                part.toolName === 'run_command'
                  ? 'execute'
                  : part.toolName === 'write_file' || part.toolName === 'edit_file'
                    ? 'write'
                    : 'read',
              input: part.input,
              timestamp,
            });
            break;
          case 'tool-result':
            this.emit(session, {
              sessionId: session.id,
              kind: 'tool_completed',
              toolCallId: part.toolCallId,
              status: 'completed',
              output: part.output,
              timestamp,
            });
            break;
          case 'tool-error':
            this.emit(session, {
              sessionId: session.id,
              kind: 'tool_completed',
              toolCallId: part.toolCallId,
              status: 'failed',
              output: redactSecretText(
                part.error instanceof Error ? part.error.message : String(part.error),
                secrets,
              ),
              timestamp,
            });
            break;
          case 'finish-step': {
            const stepTokens = extractUsageTokens(part.usage);
            if (stepTokens !== undefined) {
              usageUsed = stepTokens;
              this.emit(session, {
                sessionId: session.id,
                kind: 'usage_updated',
                used: stepTokens,
                size: contextWindow,
                timestamp,
              });
            }
            break;
          }
          case 'finish': {
            stopReason = part.finishReason === 'stop' ? 'end_turn' : part.finishReason;
            const totalTokens = extractUsageTokens(part.totalUsage);
            if (totalTokens !== undefined) {
              usageUsed = totalTokens;
              this.emit(session, {
                sessionId: session.id,
                kind: 'usage_updated',
                used: totalTokens,
                size: contextWindow,
                timestamp,
              });
            }
            break;
          }
          case 'abort':
            aborted = true;
            stopReason = 'cancelled';
            break;
          case 'error':
            streamError = redactSecretText(
              part.error instanceof Error ? part.error.message : String(part.error),
              secrets,
            );
            break;
          default:
            break;
        }
      }

      if (aborted || abortController.signal.aborted) {
        const nextHistory: ModelMessage[] = [...prunedMessages];
        if (assistantText) {
          nextHistory.push({ role: 'assistant', content: assistantText });
        }
        session.messages = pruneMessagesToBudget(nextHistory, maxContextChars);
        this.emit(session, {
          sessionId: session.id,
          kind: 'turn_completed',
          stopReason: 'cancelled',
          timestamp: new Date().toISOString(),
        });
        return {
          sessionId: session.id,
          stopReason: 'cancelled',
          assistantText,
          ...(usageUsed !== undefined ? { usageUsed, usageSize: contextWindow } : {}),
        };
      }

      if (streamError) {
        this.emit(session, {
          sessionId: session.id,
          kind: 'error',
          message: streamError,
          timestamp: new Date().toISOString(),
        });
        throw new Error(streamError);
      }

      let responseMessages: ModelMessage[] = [];
      try {
        const response = await result.response;
        if (Array.isArray(response?.messages)) {
          responseMessages = response.messages as ModelMessage[];
        }
      } catch {
        // Fallback to plain assistant message when response metadata is unavailable
      }
      if (responseMessages.length === 0 && assistantText) {
        responseMessages = [{ role: 'assistant', content: assistantText }];
      }
      session.messages = pruneMessagesToBudget(
        [...prunedMessages, ...responseMessages],
        maxContextChars,
      );

      this.emit(session, {
        sessionId: session.id,
        kind: 'turn_completed',
        stopReason,
        timestamp: new Date().toISOString(),
      });

      return {
        sessionId: session.id,
        stopReason,
        assistantText,
        ...(usageUsed !== undefined ? { usageUsed, usageSize: contextWindow } : {}),
      };
    } catch (err) {
      if (abortController.signal.aborted || session.disposed) {
        const nextHistory: ModelMessage[] = [...prunedMessages];
        if (assistantText) {
          nextHistory.push({ role: 'assistant', content: assistantText });
        }
        session.messages = pruneMessagesToBudget(nextHistory, maxContextChars);
        this.emit(session, {
          sessionId: session.id,
          kind: 'turn_completed',
          stopReason: 'cancelled',
          timestamp: new Date().toISOString(),
        });
        return {
          sessionId: session.id,
          stopReason: 'cancelled',
          assistantText,
          ...(usageUsed !== undefined ? { usageUsed, usageSize: contextWindow } : {}),
        };
      }

      const safeMsg = redactSecretText(
        err instanceof Error ? err.message : String(err),
        secrets,
      );
      if (safeMsg !== streamError) {
        this.emit(session, {
          sessionId: session.id,
          kind: 'error',
          message: safeMsg,
          timestamp: new Date().toISOString(),
        });
      }
      throw new Error(safeMsg);
    } finally {
      if (session.activeAbortController === abortController) {
        session.activeAbortController = undefined;
      }
    }
  }
}
