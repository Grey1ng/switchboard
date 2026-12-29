import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import {
  isApiProviderId,
  isCustomAcpProviderId,
  type AcpNormalizedUpdate,
  type AgentRole,
  type AgentRuntimeKind,
  type ClientCommand,
  type CliProviderId,
  type CustomAcpProvider,
  type DiffLineComment,
  type ExternalBridgeTask,
  type Project,
  type ReasoningEffort,
  type Run,
  type ServerEvent,
  type TaskCard,
} from '@switchboard/contracts';
import {
  killProcessTree,
  type AcpInitializeResult,
  type AcpMcpServerConfig,
} from '@switchboard/acp-client';
import {
  resolveStdioBridgeScriptPath,
  type MarkdownMemoryStore,
  type McpTokenRegistry,
} from '@switchboard/mcp-bus';
import type { WorktreeManager } from '../git/index.js';
import { runGit } from '../git/git-exec.js';
import type { EventSink } from '../storage/index.js';
import { unwrapWindowsCmdShim } from './cmd-unwrap.js';
import { resolveProviderCommandSync } from '../server/provider-health.js';

export interface RuntimeSessionInput {
  role: AgentRole;
  providerId: CliProviderId;
  project: Project;
  runId: string;
  task?: TaskCard;
  model?: string;
  effort?: ReasoningEffort;
  cwd: string;
  mcpToken: string;
  promptText?: string;
}

export interface RuntimeSessionHandle {
  id: string;
  kind: AgentRuntimeKind;
  providerId: CliProviderId;
  taskId?: string;
  acpSessionId?: string;
  pid?: number;
  mcpConfigPath?: string;
}

export interface AgentRuntimeAdapter {
  readonly kind: AgentRuntimeKind;
  supports(providerId: CliProviderId): boolean;
  startTaskSession(input: RuntimeSessionInput): Promise<RuntimeSessionHandle>;
  sendPrompt(handle: RuntimeSessionHandle, prompt: string): Promise<void>;
  disposeSession(handle: RuntimeSessionHandle): Promise<void>;
}

export class AcpCliRuntimeAdapter {
  static resolveAcpArgs(
    providerId: CliProviderId,
    effort?: ReasoningEffort,
    customProvider?: CustomAcpProvider,
  ): string[] {
    if (isCustomAcpProviderId(providerId)) {
      return [...(customProvider?.args ?? [])];
    }
    if (providerId === 'agy') return ['acp'];
    if (providerId === 'doubao') return ['acp', 'serve'];
    if (providerId === 'qoderclicn' || providerId === 'qodercli') {
      const args = ['--acp'];
      if (effort) {
        args.push('--reasoning-effort', effort === 'xhigh' ? 'high' : effort);
      }
      return args;
    }
    if (providerId === 'workbuddy') return ['--acp'];
    if (providerId === 'opencode') return ['acp'];
    if (providerId === 'gemini') return ['--experimental-acp'];
    if (providerId === 'dsh') return ['--profile', 'acp'];
    if (providerId === 'claude' || providerId === 'codex') return [];
    return ['--acp'];
  }

  static buildMcpServers(
    providerId: CliProviderId,
    initResult: AcpInitializeResult | Record<string, unknown>,
    mcpUrl: string,
    token: string,
  ): AcpMcpServerConfig[] {
    const agentCaps = (initResult.agentCapabilities ?? {}) as Record<string, unknown>;
    const mcpCaps = (agentCaps.mcpCapabilities ?? {}) as { http?: boolean };
    const isLegacyHttpProvider =
      providerId === 'agy' || providerId === 'qoderclicn' || providerId === 'qodercli';
    const preferHttp = isLegacyHttpProvider || mcpCaps.http === true;

    if (preferHttp) {
      return [
        {
          type: 'http',
          name: 'switchboard',
          url: mcpUrl,
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        },
      ];
    }

    return [
      {
        type: 'stdio',
        name: 'switchboard',
        command: process.execPath,
        args: [resolveStdioBridgeScriptPath()],
        env: [
          { name: 'SWITCHBOARD_MCP_URL', value: mcpUrl },
          { name: 'SWITCHBOARD_MCP_TOKEN', value: token },
        ],
      },
    ];
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join('');
}

export interface HeadlessStreamParserState {
  emittedItemText: Map<string, string>;
}

export function createHeadlessStreamParserState(): HeadlessStreamParserState {
  return { emittedItemText: new Map<string, string>() };
}

function computeDeduplicatedDelta(
  itemId: string | undefined,
  deltaText: string | undefined,
  fullText: string,
  state?: HeadlessStreamParserState,
): string {
  if (deltaText) {
    if (state && itemId) {
      const prev = state.emittedItemText.get(itemId) ?? '';
      state.emittedItemText.set(itemId, prev + deltaText);
    }
    return deltaText;
  }
  if (!fullText) return '';
  if (!state || !itemId) return fullText;
  const prev = state.emittedItemText.get(itemId) ?? '';
  if (fullText === prev) return '';
  if (prev && fullText.startsWith(prev)) {
    state.emittedItemText.set(itemId, fullText);
    return fullText.slice(prev.length);
  }
  state.emittedItemText.set(itemId, fullText);
  return fullText;
}

/**
 * Pure NDJSON parser for headless `stream-json` CLI output (Claude / Codex / CodeBuddy / Doubao shapes).
 */
export function parseHeadlessStreamLine(
  line: string,
  sessionId = 'headless-session',
  timestamp = new Date().toISOString(),
  state?: HeadlessStreamParserState,
): AcpNormalizedUpdate[] {
  const trimmed = line.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  if (Array.isArray(parsed)) {
    return parsed.flatMap((item) =>
      item && typeof item === 'object'
        ? parseHeadlessStreamLine(JSON.stringify(item), sessionId, timestamp, state)
        : [],
    );
  }

  const msg = parsed as Record<string, unknown>;
  const type = typeof msg.type === 'string' ? msg.type : '';
  const sid =
    (typeof msg.session_id === 'string' && msg.session_id) ||
    (typeof msg.thread_id === 'string' && msg.thread_id) ||
    sessionId;
  const out: AcpNormalizedUpdate[] = [];

  // Codex `codex exec --json` events
  if (type === 'thread.started' || type === 'turn.started') {
    return out;
  }
  if (type === 'turn.completed') {
    out.push({ sessionId: sid, kind: 'turn_completed', stopReason: 'end_turn', timestamp });
    return out;
  }
  if (type === 'turn.failed') {
    const errObj = msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : undefined;
    const message =
      (errObj && typeof errObj.message === 'string' && errObj.message) ||
      (typeof msg.error === 'string' && msg.error) ||
      (typeof msg.message === 'string' && msg.message) ||
      'Codex turn failed';
    out.push({ sessionId: sid, kind: 'error', message, timestamp });
    out.push({ sessionId: sid, kind: 'turn_completed', stopReason: 'error', timestamp });
    return out;
  }
  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = msg.item && typeof msg.item === 'object' ? (msg.item as Record<string, unknown>) : undefined;
    if (!item) return out;
    const itemType = typeof item.type === 'string' ? item.type : '';
    const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;

    if (
      itemType === 'command_execution' ||
      itemType === 'mcp_tool_call' ||
      itemType === 'file_change'
    ) {
      const toolCallId = itemId ?? crypto.randomUUID();
      if (type === 'item.started') {
        const title =
          itemType === 'command_execution'
            ? typeof item.command === 'string' && item.command
              ? item.command
              : 'command_execution'
            : itemType === 'mcp_tool_call'
              ? [item.server, item.tool]
                  .filter((v): v is string => typeof v === 'string' && v.length > 0)
                  .join('.') ||
                (typeof item.name === 'string' && item.name ? item.name : 'mcp_tool_call')
              : typeof item.path === 'string' && item.path
                ? item.path
                : 'file_change';
        const input =
          item.arguments ??
          item.input ??
          (typeof item.command === 'string'
            ? { command: item.command }
            : item.changes !== undefined
              ? { changes: item.changes }
              : undefined);
        out.push({
          sessionId: sid,
          kind: 'tool_started',
          toolCallId,
          title,
          toolKind: itemType,
          ...(input !== undefined ? { input } : {}),
          timestamp,
        });
      } else if (type === 'item.completed') {
        const failed =
          item.status === 'failed' ||
          item.status === 'error' ||
          (typeof item.exit_code === 'number' && item.exit_code !== 0) ||
          Boolean(item.error);
        const status: 'completed' | 'failed' | 'cancelled' =
          item.status === 'cancelled' ? 'cancelled' : failed ? 'failed' : 'completed';
        const output =
          item.aggregated_output ??
          item.output ??
          item.result ??
          item.error ??
          item.changes;
        out.push({
          sessionId: sid,
          kind: 'tool_completed',
          toolCallId,
          status,
          ...(output !== undefined ? { output } : {}),
          timestamp,
        });
      }
      return out;
    }

    if ((type === 'item.updated' || type === 'item.completed') && itemType === 'reasoning') {
      const deltaText = typeof item.delta === 'string' ? item.delta : undefined;
      const fullText =
        typeof item.text === 'string' ? item.text : extractContentText(item.content);
      const emit = computeDeduplicatedDelta(itemId, deltaText, fullText, state);
      if (emit) {
        out.push({ sessionId: sid, kind: 'thinking', text: emit, timestamp });
      }
      return out;
    }

    if ((type === 'item.updated' || type === 'item.completed') && itemType === 'agent_message') {
      const deltaText = typeof item.delta === 'string' ? item.delta : undefined;
      const fullText =
        typeof item.text === 'string' ? item.text : extractContentText(item.content);
      const emit = computeDeduplicatedDelta(itemId, deltaText, fullText, state);
      if (emit) {
        out.push({ sessionId: sid, kind: 'assistant_delta', text: emit, timestamp });
      }
      return out;
    }

    return out;
  }

  const pushBlockUpdates = (blocks: unknown[]) => {
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'thinking' || b.type === 'thought') {
        const text = typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : '';
        if (text) out.push({ sessionId: sid, kind: 'thinking', text, timestamp });
      } else if (b.type === 'text' || b.type === 'output_text') {
        const text = typeof b.text === 'string' ? b.text : '';
        if (text) out.push({ sessionId: sid, kind: 'assistant_delta', text, timestamp });
      } else if (b.type === 'tool_use' || b.type === 'tool_call') {
        const toolCallId =
          typeof b.id === 'string' && b.id ? b.id : crypto.randomUUID();
        out.push({
          sessionId: sid,
          kind: 'tool_started',
          toolCallId,
          title: typeof b.name === 'string' && b.name ? b.name : 'tool',
          ...(b.input !== undefined ? { input: b.input } : {}),
          timestamp,
        });
      } else if (b.type === 'tool_result') {
        const toolCallId =
          typeof b.tool_use_id === 'string'
            ? b.tool_use_id
            : typeof b.tool_call_id === 'string'
              ? b.tool_call_id
              : '';
        if (toolCallId) {
          out.push({
            sessionId: sid,
            kind: 'tool_completed',
            toolCallId,
            status: b.is_error === true ? 'failed' : 'completed',
            ...(b.content !== undefined ? { output: b.content } : {}),
            timestamp,
          });
        }
      }
    }
  };

  if (type === 'assistant' || type === 'user' || type === 'message') {
    const messageObj = msg.message && typeof msg.message === 'object' ? (msg.message as Record<string, unknown>) : msg;
    if (Array.isArray(messageObj.content)) pushBlockUpdates(messageObj.content);
    else {
      const text = extractContentText(messageObj.content);
      if (text && type !== 'user') out.push({ sessionId: sid, kind: 'assistant_delta', text, timestamp });
    }
    return out;
  }

  if (type === 'content_block_delta' || type === 'stream_event') {
    const ev = type === 'stream_event' && msg.event && typeof msg.event === 'object' ? (msg.event as Record<string, unknown>) : msg;
    const delta = ev.delta as Record<string, unknown> | undefined;
    if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      out.push({ sessionId: sid, kind: 'thinking', text: delta.thinking, timestamp });
    } else if (delta && typeof delta.text === 'string') {
      out.push({ sessionId: sid, kind: 'assistant_delta', text: delta.text, timestamp });
    }
    return out;
  }

  if (type === 'thinking' || type === 'thought') {
    const text = typeof msg.text === 'string' ? msg.text : typeof msg.thinking === 'string' ? msg.thinking : '';
    if (text) out.push({ sessionId: sid, kind: 'thinking', text, timestamp });
    return out;
  }
  if (type === 'text' || type === 'assistant_delta' || type === 'delta' || type === 'content_delta') {
    const text = typeof msg.text === 'string' ? msg.text : typeof msg.delta === 'string' ? msg.delta : '';
    if (text) out.push({ sessionId: sid, kind: 'assistant_delta', text, timestamp });
    return out;
  }
  if (type === 'tool_started' || type === 'tool_start' || type === 'tool_call' || type === 'tool_use') {
    const toolCallId =
      typeof msg.toolCallId === 'string' ? msg.toolCallId : typeof msg.tool_call_id === 'string' ? msg.tool_call_id : typeof msg.id === 'string' ? msg.id : crypto.randomUUID();
    const title =
      typeof msg.title === 'string' ? msg.title : typeof msg.name === 'string' ? msg.name : 'tool';
    out.push({
      sessionId: sid,
      kind: 'tool_started',
      toolCallId,
      title,
      ...(msg.input !== undefined || msg.arguments !== undefined
        ? { input: msg.input ?? msg.arguments }
        : {}),
      timestamp,
    });
    return out;
  }
  if (type === 'tool_completed' || type === 'tool_end' || type === 'tool_result' || type === 'tool_call_end') {
    const toolCallId =
      typeof msg.toolCallId === 'string' ? msg.toolCallId : typeof msg.tool_call_id === 'string' ? msg.tool_call_id : typeof msg.tool_use_id === 'string' ? msg.tool_use_id : typeof msg.id === 'string' ? msg.id : '';
    if (toolCallId) {
      out.push({
        sessionId: sid,
        kind: 'tool_completed',
        toolCallId,
        status: msg.is_error === true || msg.status === 'failed' ? 'failed' : msg.status === 'cancelled' ? 'cancelled' : 'completed',
        ...(msg.output !== undefined || msg.result !== undefined || msg.content !== undefined
          ? { output: msg.output ?? msg.result ?? msg.content }
          : {}),
        timestamp,
      });
    }
    return out;
  }
  if (type === 'result' || type === 'turn_completed' || type === 'done' || type === 'turn_end') {
    const isError = msg.is_error === true || msg.subtype === 'error';
    const stopReason =
      typeof msg.stop_reason === 'string' ? msg.stop_reason : typeof msg.stopReason === 'string' ? msg.stopReason : isError ? 'error' : 'end_turn';
    if (isError) {
      out.push({
        sessionId: sid,
        kind: 'error',
        message: typeof msg.result === 'string' ? msg.result : typeof msg.error === 'string' ? msg.error : 'Headless turn failed',
        timestamp,
      });
    }
    out.push({ sessionId: sid, kind: 'turn_completed', stopReason, timestamp });
    return out;
  }
  if (type === 'error') {
    out.push({
      sessionId: sid,
      kind: 'error',
      message:
        typeof msg.message === 'string'
          ? msg.message
          : typeof msg.error === 'string'
            ? msg.error
            : 'Headless CLI error',
      ...(typeof msg.code === 'number' ? { code: msg.code } : {}),
      timestamp,
    });
    return out;
  }

  return out;
}

export function resolveDefaultHeadlessTempDir(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Switchboard', 'tmp');
}

export interface HeadlessCliAdapterOptions {
  mcpUrl?: string;
  getMcpUrl?: () => string;
  tempDir?: string;
  commandForProvider?: (providerId: CliProviderId) => string;
  argsBuilder?: (input: RuntimeSessionInput, context?: { mcpConfigPath?: string }) => string[];
  extraEnv?: Record<string, string>;
  onUpdate?: (update: AcpNormalizedUpdate, handle: RuntimeSessionHandle, task?: TaskCard) => void;
  onExit?: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    handle: RuntimeSessionHandle;
    input: RuntimeSessionInput;
  }) => void;
}

export class HeadlessCliRuntimeAdapter implements AgentRuntimeAdapter {
  readonly kind = 'headless-cli' as const;
  private readonly running = new Map<
    string,
    {
      child: ChildProcess;
      handle: RuntimeSessionHandle;
      input: RuntimeSessionInput;
      mcpConfigPath?: string;
    }
  >();

  constructor(private readonly options: HeadlessCliAdapterOptions = {}) {}

  supports(providerId: CliProviderId): boolean {
    return providerId !== 'trae' && !isApiProviderId(providerId);
  }

  static buildClaudeMcpConfigContent(): Record<string, unknown> {
    // Strictly omit SWITCHBOARD_MCP_TOKEN from disk JSON; stdio-bridge reads it from child process env.
    return {
      mcpServers: {
        switchboard: {
          command: process.execPath,
          args: [resolveStdioBridgeScriptPath()],
        },
      },
    };
  }

  static defaultArgs(
    input: RuntimeSessionInput,
    context?: { mcpConfigPath?: string },
  ): string[] {
    const prompt = input.promptText ?? `执行 Switchboard 任务：${input.task?.title ?? ''}`;

    if (input.providerId === 'claude') {
      const args = [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--verbose',
      ];
      if (context?.mcpConfigPath) {
        args.push('--mcp-config', context.mcpConfigPath);
      }
      if (input.model) {
        args.push('--model', input.model);
      }
      if (input.effort) {
        args.push('--effort', input.effort === 'xhigh' ? 'max' : input.effort);
      }
      return args;
    }

    if (input.providerId === 'codex') {
      const args = ['exec', '--json'];
      if (input.model) {
        args.push('-m', input.model);
      }
      if (input.effort) {
        args.push('-c', `model_reasoning_effort=${input.effort}`);
      }
      // Strictly pass command & args via -c; token & URL travel ONLY via subprocess env.
      args.push(
        '-c',
        `mcp_servers.switchboard.command=${JSON.stringify(process.execPath)}`,
        '-c',
        `mcp_servers.switchboard.args=${JSON.stringify([resolveStdioBridgeScriptPath()])}`,
        prompt,
      );
      return args;
    }

    const args =
      input.providerId === 'doubao'
        ? ['-p', prompt, '--output-format', 'stream-json']
        : ['--print', prompt, '--output-format', 'stream-json'];
    if (input.model) args.push('--model', input.model);
    return args;
  }

  private async cleanupTempFile(filePath: string | undefined): Promise<void> {
    if (!filePath) return;
    await fs.rm(filePath, { force: true }).catch(() => undefined);
  }

  async startTaskSession(
    input: RuntimeSessionInput,
    overrides?: {
      sessionId?: string;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
    },
  ): Promise<RuntimeSessionHandle> {
    const id = overrides?.sessionId ?? crypto.randomUUID();
    let mcpConfigPath: string | undefined;

    if (input.providerId === 'claude') {
      const tempDir = this.options.tempDir ?? resolveDefaultHeadlessTempDir();
      await fs.mkdir(tempDir, { recursive: true });
      mcpConfigPath = path.join(tempDir, `mcp-${id}.json`);
      await fs.writeFile(
        mcpConfigPath,
        JSON.stringify(HeadlessCliRuntimeAdapter.buildClaudeMcpConfigContent(), null, 2),
        'utf8',
      );
    }

    const rawCommand =
      overrides?.command ??
      (this.options.commandForProvider
        ? this.options.commandForProvider(input.providerId)
        : resolveProviderCommandSync(input.providerId));
    const rawArgs =
      overrides?.args ??
      (this.options.argsBuilder
        ? this.options.argsBuilder(input, { ...(mcpConfigPath ? { mcpConfigPath } : {}) })
        : HeadlessCliRuntimeAdapter.defaultArgs(input, {
            ...(mcpConfigPath ? { mcpConfigPath } : {}),
          }));
    const unwrapped = unwrapWindowsCmdShim(rawCommand, rawArgs);
    const resolvedMcpUrl = this.options.getMcpUrl?.() ?? this.options.mcpUrl;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.options.extraEnv,
      ...(overrides?.env ?? {}),
      ...(resolvedMcpUrl ? { SWITCHBOARD_MCP_URL: resolvedMcpUrl } : {}),
      ...(input.mcpToken ? { SWITCHBOARD_MCP_TOKEN: input.mcpToken } : {}),
    };

    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(unwrapped.command, unwrapped.args, {
          cwd: input.cwd,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
        const handle: RuntimeSessionHandle = {
          id,
          kind: 'headless-cli',
          providerId: input.providerId,
          ...(input.task ? { taskId: input.task.id } : {}),
          ...(typeof child.pid === 'number' ? { pid: child.pid } : {}),
          ...(mcpConfigPath ? { mcpConfigPath } : {}),
        };

        let settled = false;
        const failBeforeStart = (err: Error) => {
          if (settled) return;
          settled = true;
          void this.cleanupTempFile(mcpConfigPath).finally(() => reject(err));
        };
        child.once('error', failBeforeStart);

        const parserState = createHeadlessStreamParserState();
        const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
        rl.on('line', (line) => {
          const updates = parseHeadlessStreamLine(line, id, undefined, parserState);
          for (const u of updates) {
            this.options.onUpdate?.(u, handle, input.task);
          }
        });
        child.stderr?.on('data', (buf: Buffer) => {
          const text = buf.toString('utf8').trim();
          if (text) {
            this.options.onUpdate?.(
              {
                sessionId: id,
                kind: 'error',
                message: text,
                timestamp: new Date().toISOString(),
              },
              handle,
              input.task,
            );
          }
        });

        child.once('spawn', () => {
          settled = true;
          child.removeListener('error', failBeforeStart);
          this.running.set(id, {
            child,
            handle,
            input,
            ...(mcpConfigPath ? { mcpConfigPath } : {}),
          });
          resolve(handle);
        });
        child.once('exit', (code, signal) => {
          rl.close();
          this.running.delete(id);
          void this.cleanupTempFile(mcpConfigPath).finally(() => {
            if (code !== 0 && code !== null) {
              this.options.onUpdate?.(
                {
                  sessionId: id,
                  kind: 'turn_completed',
                  stopReason: 'error',
                  timestamp: new Date().toISOString(),
                },
                handle,
                input.task,
              );
            }
            this.options.onExit?.({ code, signal, handle, input });
          });
        });
      });
    } catch (err) {
      await this.cleanupTempFile(mcpConfigPath);
      throw err;
    }
  }

  async sendPrompt(handle: RuntimeSessionHandle, prompt: string): Promise<void> {
    const entry = this.running.get(handle.id);
    if (!entry) throw new Error(`Headless session not running: ${handle.id}`);
    entry.child.stdin?.write(`${prompt}\n`);
  }

  async disposeSession(handle: RuntimeSessionHandle): Promise<void> {
    const entry = this.running.get(handle.id);
    const mcpConfigPath = entry?.mcpConfigPath ?? handle.mcpConfigPath;
    this.running.delete(handle.id);
    try {
      if (entry) {
        if (entry.child.pid) {
          await killProcessTree(entry.child.pid);
        } else {
          entry.child.kill('SIGKILL');
        }
      }
    } finally {
      await this.cleanupTempFile(mcpConfigPath);
    }
  }
}

export class BridgeOperationError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'BridgeOperationError';
  }
}

export interface ClientBridgeAdapterDeps {
  sink: EventSink;
  tokenRegistry: McpTokenRegistry;
  memoryStore: MarkdownMemoryStore;
  worktreeManager: WorktreeManager;
  getBaseUrl: () => string;
  commitAndBroadcast: (command: ClientCommand) => unknown;
  broadcastEvent: (event: ServerEvent) => void;
  worktreeInitHook?: string;
}

export interface ClientBridgeDispatchInput {
  task: TaskCard;
  project: Project;
  run: Run;
  reason: string;
  model?: string;
  effort?: ReasoningEffort;
}

export interface BridgeNotifyDiffCommentsInput {
  task: TaskCard;
  project: Project;
  run: Run;
  comments: DiffLineComment[];
  formattedInstruction: string;
}

export interface BridgeListFilter {
  projectId?: string;
  runId?: string;
  taskId?: string;
}

interface BridgeRegistryEntry {
  task: ExternalBridgeTask;
  token: string;
}

const SUBMITTED_SINK_STATUSES = new Set(['VERIFYING', 'IN_REVIEW', 'MERGING', 'INTEGRATED']);

export class ClientBridgeRuntimeAdapter implements AgentRuntimeAdapter {
  readonly kind = 'client-bridge' as const;
  private readonly entries = new Map<string, BridgeRegistryEntry>();

  constructor(private readonly deps: ClientBridgeAdapterDeps) {}

  supports(providerId: CliProviderId): boolean {
    return providerId === 'trae';
  }

  async startTaskSession(input: RuntimeSessionInput): Promise<RuntimeSessionHandle> {
    if (!input.task) throw new BridgeOperationError(400, 'Bridge session requires a task card');
    const run = this.deps.sink.getSnapshot().runs[input.runId];
    if (!run) throw new BridgeOperationError(404, `Run not found: ${input.runId}`);
    await this.dispatchWorker({ task: input.task, project: input.project, run, reason: 'ADAPTER_START' });
    const entry = this.requireEntry(input.task.id);
    return {
      id: this.sessionIdForTask(entry.task.taskId),
      kind: 'client-bridge',
      providerId: entry.task.providerId,
      taskId: entry.task.taskId,
    };
  }

  async sendPrompt(_handle: RuntimeSessionHandle, _prompt: string): Promise<void> {
    // External desktop bridge agents receive instructions via promptText / claim, not ACP prompts.
  }

  async disposeSession(handle: RuntimeSessionHandle): Promise<void> {
    if (handle.taskId) this.closeTask(handle.taskId);
  }

  private sessionIdForTask(taskId: string): string {
    return `bridge-session-${taskId}`;
  }

  private requireEntry(taskId: string): BridgeRegistryEntry {
    this.syncEntryStatus(taskId);
    const entry = this.entries.get(taskId);
    if (!entry) throw new BridgeOperationError(404, `Bridge task not found: ${taskId}`);
    return entry;
  }

  private syncEntryStatus(taskId: string): void {
    const entry = this.entries.get(taskId);
    if (!entry || entry.task.status === 'CLOSED') return;
    const sinkTask = this.deps.sink.getSnapshot().tasks[taskId];
    if (
      sinkTask &&
      SUBMITTED_SINK_STATUSES.has(sinkTask.status) &&
      (entry.task.status === 'AWAITING_CLAIM' || entry.task.status === 'CLAIMED')
    ) {
      const now = new Date().toISOString();
      entry.task = { ...entry.task, status: 'SUBMITTED', submittedAt: entry.task.submittedAt ?? now, updatedAt: now };
    }
  }

  private emitStreamText(task: TaskCard, text: string): void {
    const timestamp = new Date().toISOString();
    const update: AcpNormalizedUpdate = {
      sessionId: this.sessionIdForTask(task.id),
      kind: 'assistant_delta',
      text,
      timestamp,
    };
    this.deps.broadcastEvent({
      seq: Math.max(1, this.deps.sink.getSnapshot().latestSeq),
      id: crypto.randomUUID(),
      timestamp,
      projectId: task.projectId,
      runId: task.runId,
      taskId: task.id,
      type: 'agent.streamUpdate',
      payload: { update },
    });
  }

  async dispatchWorker(input: ClientBridgeDispatchInput): Promise<ExternalBridgeTask> {
    const { task, project, run } = input;
    const existing = this.entries.get(task.id);
    if (existing) {
      const latest = this.deps.sink.getSnapshot().tasks[task.id];
      const isRework =
        input.reason === 'CHANGES_REQUESTED' || latest?.status === 'CHANGES_REQUESTED';
      const isResumeOrRedispatch =
        input.reason === 'RESUMED' ||
        input.reason === 'CRASH_RECOVERY' ||
        (latest?.status === 'READY' &&
          (existing.task.status === 'CLOSED' || input.reason === 'ADAPTER_START'));

      if (isRework || isResumeOrRedispatch) {
        const tokenRevoked =
          existing.task.status === 'CLOSED' || !this.deps.tokenRegistry.verify(existing.token);
        let token = existing.token;
        if (tokenRevoked) {
          token = this.deps.tokenRegistry.issue({
            projectId: project.id,
            runId: run.id,
            taskId: task.id,
            role: task.role === 'CONFLICT_RESOLVER' ? 'CONFLICT_RESOLVER' : 'WORKER',
          });
          existing.token = token;
        }

        const mcpUrl = `${this.deps.getBaseUrl()}/mcp`;
        const bridgeCommand = process.execPath;
        const bridgeArgs = [resolveStdioBridgeScriptPath(), '--url', mcpUrl];
        const bridgeConfigJson = JSON.stringify(
          {
            mcpServers: {
              switchboard: {
                command: bridgeCommand,
                args: bridgeArgs,
                env: {
                  SWITCHBOARD_MCP_URL: mcpUrl,
                  SWITCHBOARD_MCP_TOKEN: token,
                },
              },
            },
          },
          null,
          2,
        );
        const mcpTokenHint = `${token.slice(0, 4)}...${token.slice(-4)}`;
        const now = new Date().toISOString();
        existing.task = {
          ...existing.task,
          status: 'AWAITING_CLAIM',
          mcpUrl,
          bridgeCommand,
          bridgeArgs,
          bridgeConfigJson,
          mcpTokenHint,
          updatedAt: now,
        };

        if (latest?.status === 'READY' || latest?.status === 'CHANGES_REQUESTED') {
          this.deps.commitAndBroadcast({
            type: 'task.dispatch',
            payload: {
              taskId: task.id,
              sessionId: this.sessionIdForTask(task.id),
              worktreePath: existing.task.worktreePath,
              branchName: existing.task.branchName,
            },
          });
        }
        const afterDispatch = this.deps.sink.getSnapshot().tasks[task.id];
        if (
          afterDispatch &&
          (afterDispatch.status === 'DISPATCHED' ||
            afterDispatch.status === 'READY' ||
            afterDispatch.status === 'CHANGES_REQUESTED')
        ) {
          this.deps.commitAndBroadcast({
            type: 'task.markRunning',
            payload: { taskId: task.id, sessionId: this.sessionIdForTask(task.id) },
          });
        }

        const reviewNote = isRework
          ? (this.deps.sink
              .listEventsSince(0)
              .filter(
                (e) =>
                  e.taskId === task.id &&
                  e.type === 'task.statusChanged' &&
                  (e.payload as { toStatus?: string }).toStatus === 'CHANGES_REQUESTED',
              )
              .map((e) => (e.payload as { reason?: string }).reason)
              .filter((v): v is string => typeof v === 'string' && v.length > 0)
              .pop() ?? '')
          : '';
        this.emitStreamText(
          task,
          [
            isRework
              ? `【审查打回返工】任务 ${task.id} 已复位为桥接待认领（AWAITING_CLAIM），请在 TRAE 桌面端按审查意见修改后重新提交交接单。${reviewNote ? `\n最新审查意见：${reviewNote}` : ''}`
              : `【桥接任务恢复派发】任务 ${task.id} 已恢复为桥接待认领（AWAITING_CLAIM）${tokenRevoked ? '，并已重新签发会话级 MCP Token（bridgeConfigJson 已同步刷新，请更新 TRAE MCP 配置）' : ''}。`,
          ].join('\n'),
        );
      }
      return { ...existing.task };
    }

    const baseRef = run.integrationBranch ?? run.baseBranch;
    if (run.integrationBranch) {
      await this.deps.worktreeManager.ensureIntegrationBranch({
        repoPath: project.repoPath,
        branchName: run.integrationBranch,
        baseBranch: run.baseBranch,
      });
    }
    const initHook = this.deps.worktreeInitHook;
    const wt = await this.deps.worktreeManager.createTaskWorktree({
      repoPath: project.repoPath,
      taskId: task.id,
      runId: run.id,
      baseBranch: run.baseBranch,
      startPoint: baseRef,
      ...(task.branchName ? { branchName: task.branchName } : {}),
      ...(initHook ? { initHook } : {}),
    });

    const token = this.deps.tokenRegistry.issue({
      projectId: project.id,
      runId: run.id,
      taskId: task.id,
      role: task.role === 'CONFLICT_RESOLVER' ? 'CONFLICT_RESOLVER' : 'WORKER',
    });

    const mcpUrl = `${this.deps.getBaseUrl()}/mcp`;
    const scriptPath = resolveStdioBridgeScriptPath();
    const bridgeCommand = process.execPath;
    const bridgeArgs = [scriptPath, '--url', mcpUrl];
    const bridgeConfigJson = JSON.stringify(
      {
        mcpServers: {
          switchboard: {
            command: bridgeCommand,
            args: bridgeArgs,
            env: {
              SWITCHBOARD_MCP_URL: mcpUrl,
              SWITCHBOARD_MCP_TOKEN: token,
            },
          },
        },
      },
      null,
      2,
    );
    const mcpTokenHint = `${token.slice(0, 4)}...${token.slice(-4)}`;

    const promptText = [
      `你是 Switchboard 外部桥接 Worker（${task.providerId} / TRAE 桌面端），负责执行任务卡：${task.title} (taskId=${task.id})。`,
      task.routingReason ? `选派理由：${task.routingReason}` : '',
      task.spec ? `任务规格：\n${task.spec}` : '',
      [
        '【隔离工作区（严禁越界修改或推送）】',
        `Worktree 路径：${wt.worktreePath}`,
        `分支名：${wt.branchName}`,
        '只允许在上述 Worktree 与分支内编辑代码并本地 git commit；严禁 git push、严禁切换或修改 main/master 分支。',
      ].join('\n'),
      [
        '【认领、进度与交接方式（二选一或结合使用）】',
        `方式 A：将 Switchboard 桥接 MCP 配置（见工作台 bridgeConfigJson，或自行以 command=${bridgeCommand} 启动参数 ${bridgeArgs.join(' ')} 配置官方 MCP）粘贴进 TRAE 官方 MCP 设置，环境变量 SWITCHBOARD_MCP_TOKEN 已预置。随后调用 MCP 工具 task_report_progress 汇报进度、task_submit_handoff 提交交接单（会自动携带 taskId=${task.id} 的权限）。`,
        `方式 B：直接调用本地桥接 HTTP 接口（Header Authorization: Bearer <环境变量 SWITCHBOARD_MCP_TOKEN 值>）：`,
        `1) POST ${this.deps.getBaseUrl()}/api/bridge/tasks/${task.id}/claim 认领任务`,
        `2) POST ${this.deps.getBaseUrl()}/api/bridge/tasks/${task.id}/progress 汇报进度（body: {"message":"...","progress":50}）`,
        `3) POST ${this.deps.getBaseUrl()}/api/bridge/tasks/${task.id}/handoff 提交交接单（body: {"summary":"...","content":"..."}）`,
      ].join('\n'),
      '提交交接后 Switchboard 将自动运行验证命令、唤醒总控验收并原子合入集成分支。桥接等待期间豁免静默超时看门狗，请放心与人类协作。',
    ]
      .filter(Boolean)
      .join('\n\n');

    const now = new Date().toISOString();
    const bridgeTask: ExternalBridgeTask = {
      taskId: task.id,
      runId: run.id,
      projectId: project.id,
      providerId: task.providerId,
      taskTitle: task.title,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      status: 'AWAITING_CLAIM',
      mcpUrl,
      bridgeCommand,
      bridgeArgs,
      mcpTokenHint,
      bridgeConfigJson,
      promptText,
      createdAt: now,
      updatedAt: now,
    };
    this.entries.set(task.id, { task: bridgeTask, token });

    const latestSinkTask = this.deps.sink.getSnapshot().tasks[task.id];
    if (latestSinkTask && (latestSinkTask.status === 'READY' || latestSinkTask.status === 'CHANGES_REQUESTED')) {
      this.deps.commitAndBroadcast({
        type: 'task.dispatch',
        payload: {
          taskId: task.id,
          sessionId: this.sessionIdForTask(task.id),
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
        },
      });
      this.deps.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId: this.sessionIdForTask(task.id) },
      });
    }

    this.emitStreamText(
      task,
      [
        `【客户端桥接已就绪】已为 ${task.providerId} 任务创建隔离 Worktree：${wt.worktreePath}（分支 ${wt.branchName}）。`,
        `桥接任务 ${task.id} 当前状态为 AWAITING_CLAIM，正在等待 TRAE 桌面端认领（CLAIMED）。`,
        '请在 TRAE 桌面端配置下方 MCP 桥接或参考 Prompt 中的本地 HTTP 接口完成认领与开发；桥接等待期间不会触发静默超时。',
      ].join('\n'),
    );

    return { ...bridgeTask };
  }

  listTasks(filter: BridgeListFilter = {}): ExternalBridgeTask[] {
    for (const taskId of this.entries.keys()) {
      this.syncEntryStatus(taskId);
    }
    return [...this.entries.values()]
      .map((e) => ({ ...e.task }))
      .filter((t) => (filter.projectId ? t.projectId === filter.projectId : true))
      .filter((t) => (filter.runId ? t.runId === filter.runId : true))
      .filter((t) => (filter.taskId ? t.taskId === filter.taskId : true))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getTask(taskId: string): ExternalBridgeTask | undefined {
    this.syncEntryStatus(taskId);
    const entry = this.entries.get(taskId);
    return entry ? { ...entry.task } : undefined;
  }

  verifyTaskToken(taskId: string, token: string | undefined): boolean {
    if (!token) return false;
    const entry = this.entries.get(taskId);
    if (!entry) return false;
    const claims = this.deps.tokenRegistry.verify(token);
    if (!claims || claims.taskId !== taskId) return false;
    return claims.role === 'WORKER' || claims.role === 'CONFLICT_RESOLVER';
  }

  claim(taskId: string): ExternalBridgeTask {
    const entry = this.requireEntry(taskId);
    if (entry.task.status === 'CLOSED') {
      throw new BridgeOperationError(409, 'Bridge task is closed');
    }
    if (entry.task.status === 'AWAITING_CLAIM') {
      const now = new Date().toISOString();
      entry.task = { ...entry.task, status: 'CLAIMED', claimedAt: now, updatedAt: now };
      const sinkTask = this.deps.sink.getSnapshot().tasks[taskId];
      if (sinkTask) {
        this.emitStreamText(sinkTask, `【桥接任务已认领】外部客户端已认领任务 ${taskId}，开始执行。`);
      }
    }
    return { ...entry.task };
  }

  reportProgress(taskId: string, input: { message: string; progress?: number }): void {
    const entry = this.requireEntry(taskId);
    if (entry.task.status === 'CLOSED') {
      throw new BridgeOperationError(409, 'Bridge task is closed');
    }
    const message = input.message.trim();
    if (!message) throw new BridgeOperationError(400, 'message must be a non-empty string');
    const sinkTask = this.deps.sink.getSnapshot().tasks[taskId];
    if (!sinkTask) throw new BridgeOperationError(404, `Task card not found: ${taskId}`);
    const progressLabel = input.progress !== undefined ? ` (${input.progress}%)` : '';
    this.emitStreamText(sinkTask, `[桥接进度${progressLabel}] ${message}`);
  }

  async submitHandoff(
    taskId: string,
    input: { summary: string; content?: string },
  ): Promise<{ task: ExternalBridgeTask; handoffPath: string }> {
    const entry = this.requireEntry(taskId);
    if (entry.task.status === 'CLOSED') {
      throw new BridgeOperationError(409, 'Bridge task is closed');
    }
    const summary = input.summary.trim();
    if (!summary) throw new BridgeOperationError(400, 'summary must be a non-empty string');

    const snapshot = this.deps.sink.getSnapshot();
    const sinkTask = snapshot.tasks[taskId];
    if (!sinkTask) throw new BridgeOperationError(404, `Task card not found: ${taskId}`);

    let handoffPath = sinkTask.handoffPath;
    if (!SUBMITTED_SINK_STATUSES.has(sinkTask.status)) {
      if (sinkTask.status !== 'RUNNING') {
        throw new BridgeOperationError(409, `Task card status ${sinkTask.status} cannot submit handoff`);
      }
      const body =
        input.content && input.content.trim()
          ? input.content
          : `## 交接摘要\n\n${summary}\n`;
      const handoff = await this.deps.memoryStore.writeHandoff({
        projectId: sinkTask.projectId,
        runId: sinkTask.runId,
        taskId,
        slug: taskId,
        content: body,
        topic: summary,
        updatedByRole: 'WORKER',
      });
      handoffPath = handoff.filePath;
      this.deps.commitAndBroadcast({
        type: 'task.submitHandoff',
        payload: { taskId, handoffPath, summary },
      });
    }

    const now = new Date().toISOString();
    entry.task = {
      ...entry.task,
      status: 'SUBMITTED',
      claimedAt: entry.task.claimedAt ?? now,
      submittedAt: entry.task.submittedAt ?? now,
      updatedAt: now,
    };
    return { task: { ...entry.task }, handoffPath: handoffPath ?? '' };
  }

  notifyVerificationFailed(
    taskId: string,
    detail: { command: string; exitCode: number; log: string },
  ): void {
    const entry = this.entries.get(taskId);
    if (!entry || entry.task.status === 'CLOSED') return;
    const now = new Date().toISOString();
    entry.task = {
      ...entry.task,
      status: 'CLAIMED',
      updatedAt: now,
    };
    const sinkTask = this.deps.sink.getSnapshot().tasks[taskId];
    if (sinkTask) {
      this.emitStreamText(
        sinkTask,
        [
          `【验证失败自动退回】桥接任务 ${taskId} 验证未通过，已退回 RUNNING，桥接状态已从 SUBMITTED 复位为 CLAIMED，可直接在工作台再次提交交接单。`,
          `失败命令：${detail.command}（退出码 ${detail.exitCode}）`,
          `精简失败日志：\n${detail.log}`,
          '请在 TRAE 桌面端修复并完成本地提交后，重新提交桥接交接单。',
        ].join('\n'),
      );
    }
  }

  notifyTaskSubmitted(taskId: string): void {
    const entry = this.entries.get(taskId);
    if (!entry || entry.task.status === 'CLOSED') return;
    const now = new Date().toISOString();
    entry.task = {
      ...entry.task,
      status: 'SUBMITTED',
      submittedAt: entry.task.submittedAt ?? now,
      updatedAt: now,
    };
  }

  async notifyDiffCommentsDispatched(
    input: BridgeNotifyDiffCommentsInput,
  ): Promise<ExternalBridgeTask> {
    const { task, project, run, comments, formattedInstruction } = input;
    const existing = this.entries.get(task.id);
    let worktreePath = existing?.task.worktreePath ?? '';
    let branchName = existing?.task.branchName ?? task.branchName ?? `task/${task.id}`;
    let worktreeReady = false;

    if (worktreePath) {
      worktreeReady = await fs
        .stat(worktreePath)
        .then((s) => s.isDirectory())
        .catch(() => false);
    }

    if (!worktreeReady) {
      const baseRef = run.integrationBranch ?? run.baseBranch;
      if (run.integrationBranch) {
        await this.deps.worktreeManager.ensureIntegrationBranch({
          repoPath: project.repoPath,
          branchName: run.integrationBranch,
          baseBranch: run.baseBranch,
        });
      }
      const wt = await this.deps.worktreeManager.createTaskWorktree({
        repoPath: project.repoPath,
        taskId: task.id,
        runId: run.id,
        baseBranch: run.baseBranch,
        startPoint: baseRef,
        ...(task.branchName ? { branchName: task.branchName } : {}),
        ...(this.deps.worktreeInitHook ? { initHook: this.deps.worktreeInitHook } : {}),
      });
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
    }

    if (run.integrationBranch) {
      await runGit(
        ['-c', 'user.name=Switchboard', '-c', 'user.email=switchboard@local', 'merge', '--no-ff', '--no-edit', run.integrationBranch],
        { cwd: worktreePath, allowFailure: true },
      ).then(async (res) => {
        if (res.exitCode !== 0) {
          await runGit(['merge', '--abort'], { cwd: worktreePath, allowFailure: true });
        }
      });
    }

    const tokenValid =
      existing &&
      existing.task.status !== 'CLOSED' &&
      Boolean(this.deps.tokenRegistry.verify(existing.token));
    let token = existing?.token ?? '';
    if (!tokenValid) {
      if (existing?.token) this.deps.tokenRegistry.revoke(existing.token);
      token = this.deps.tokenRegistry.issue({
        projectId: project.id,
        runId: run.id,
        taskId: task.id,
        role: task.role === 'CONFLICT_RESOLVER' ? 'CONFLICT_RESOLVER' : 'WORKER',
      });
    }

    const mcpUrl = `${this.deps.getBaseUrl()}/mcp`;
    const bridgeCommand = process.execPath;
    const bridgeArgs = [resolveStdioBridgeScriptPath(), '--url', mcpUrl];
    const bridgeConfigJson = JSON.stringify(
      {
        mcpServers: {
          switchboard: {
            command: bridgeCommand,
            args: bridgeArgs,
            env: {
              SWITCHBOARD_MCP_URL: mcpUrl,
              SWITCHBOARD_MCP_TOKEN: token,
            },
          },
        },
      },
      null,
      2,
    );
    const mcpTokenHint = `${token.slice(0, 4)}...${token.slice(-4)}`;

    const basePrompt =
      existing?.task.promptText && worktreeReady
        ? existing.task.promptText
        : [
            `你是 Switchboard 外部桥接 Worker（${task.providerId} / TRAE 桌面端），负责执行任务卡：${task.title} (taskId=${task.id})。`,
            task.spec ? `任务规格：\n${task.spec}` : '',
            `Worktree 路径：${worktreePath}\n分支名：${branchName}\n只允许在上述 Worktree 与分支内编辑代码并本地 git commit；严禁 git push。`,
            `方式 A：使用工作台 bridgeConfigJson 配置 Switchboard 桥接 MCP（环境变量 SWITCHBOARD_MCP_TOKEN 已预置），调用 task_report_progress / task_submit_handoff。`,
            `方式 B：直接调用本地桥接 HTTP 接口（Header Authorization: Bearer <SWITCHBOARD_MCP_TOKEN>）：POST ${mcpUrl.replace(/\/mcp$/u, '')}/api/bridge/tasks/${task.id}/claim 认领，POST .../handoff 提交交接。`,
          ]
            .filter(Boolean)
            .join('\n\n');

    const promptText = `${basePrompt}\n\n---\n\n${formattedInstruction}`;
    const now = new Date().toISOString();
    const wasRunningAndClaimed =
      task.status === 'RUNNING' &&
      (existing?.task.status === 'CLAIMED' || Boolean(existing?.task.claimedAt));
    const nextBridgeStatus = wasRunningAndClaimed ? 'CLAIMED' : 'AWAITING_CLAIM';

    const bridgeTask: ExternalBridgeTask = {
      taskId: task.id,
      runId: run.id,
      projectId: project.id,
      providerId: task.providerId,
      taskTitle: task.title,
      worktreePath,
      branchName,
      status: nextBridgeStatus,
      mcpUrl,
      bridgeCommand,
      bridgeArgs,
      mcpTokenHint,
      bridgeConfigJson,
      promptText,
      ...(wasRunningAndClaimed && existing?.task.claimedAt
        ? { claimedAt: existing.task.claimedAt }
        : {}),
      createdAt: existing?.task.createdAt ?? now,
      updatedAt: now,
    };
    this.entries.set(task.id, { task: bridgeTask, token });

    const latest = this.deps.sink.getSnapshot().tasks[task.id];
    const sessionId = this.sessionIdForTask(task.id);
    if (latest?.status === 'CHANGES_REQUESTED' || latest?.status === 'READY') {
      this.deps.commitAndBroadcast({
        type: 'task.dispatch',
        payload: {
          taskId: task.id,
          sessionId,
          worktreePath,
          branchName,
        },
      });
      this.deps.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId },
      });
    } else if (latest?.status === 'DISPATCHED') {
      this.deps.commitAndBroadcast({
        type: 'task.markRunning',
        payload: { taskId: task.id, sessionId },
      });
    }

    this.emitStreamText(
      task,
      [
        `【人工 Diff 逐行批注打回】桥接任务 ${task.id} 收到 ${comments.length} 条逐行批注，已追加进 promptText 并将桥接状态复位为 ${nextBridgeStatus}${!tokenValid ? '（已重签会话级 Token，bridgeConfigJson 已刷新）' : ''}。`,
        `隔离 Worktree：${worktreePath}`,
        '请在 TRAE 桌面端按批注修改、完成本地提交后重新提交交接单，平台将自动验证与验收合入。',
      ].join('\n'),
    );

    return { ...bridgeTask };
  }

  closeTask(taskId: string): void {
    const entry = this.entries.get(taskId);
    if (!entry) return;
    this.deps.tokenRegistry.revoke(entry.token);
    if (entry.task.status !== 'SUBMITTED') {
      const now = new Date().toISOString();
      entry.task = { ...entry.task, status: 'CLOSED', updatedAt: now };
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.deps.tokenRegistry.revoke(entry.token);
      if (entry.task.status !== 'SUBMITTED') {
        entry.task = { ...entry.task, status: 'CLOSED', updatedAt: new Date().toISOString() };
      }
    }
  }
}
