import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AcpNormalizedUpdate, ApprovalDecision } from '@switchboard/contracts';
import { NdjsonStreamParser } from './ndjson.js';
import {
  normalizeSessionUpdate,
  parsePermissionRequest,
  type AcpPermissionRequest,
} from './normalize.js';
import { killProcessTree } from './process-tree.js';

export interface AcpMcpServerConfig {
  name: string;
  type?: 'http' | 'sse' | 'stdio';
  url?: string;
  headers?: Array<{ name: string; value: string }>;
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AcpClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  /** 仅作用于 session/prompt 的长轮次超时（默认 600_000ms = 10 分钟），initialize/session/new 仍走 requestTimeoutMs。 */
  promptTimeoutMs?: number;
  clientInfo?: { name: string; version: string };
  onDiagnosticLine?: (line: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: Record<string, unknown>;
  agentInfo?: { name?: string; version?: string };
  authMethods?: unknown[];
  [key: string]: unknown;
}

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers: AcpMcpServerConfig[];
  model?: string;
  mode?: string;
}

export interface AcpNewSessionResult {
  sessionId: string;
  models?: Record<string, unknown>;
  modes?: Record<string, unknown>;
  configOptions?: unknown[];
  [key: string]: unknown;
}

export interface AcpPromptContentBlock {
  type: 'text';
  text: string;
}

export interface AcpPromptParams {
  sessionId: string;
  content: string | AcpPromptContentBlock[];
}

export interface AcpPromptResult {
  stopReason: string;
  [key: string]: unknown;
}

export interface AcpSetConfigOptionParams {
  sessionId: string;
  configId: string;
  value: string;
}

export interface AcpSetConfigOptionResult {
  configOptions?: unknown[];
  [key: string]: unknown;
}

export interface AcpSetModelParams {
  sessionId: string;
  modelId: string;
}

export interface AcpSetModelResult {
  [key: string]: unknown;
}

export interface AcpRespondPermissionParams {
  requestId: string | number;
  decision: ApprovalDecision | 'selected' | 'cancelled';
  optionId?: string;
  note?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export class AcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private parser: NdjsonStreamParser | null = null;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly updateListeners = new Set<(update: AcpNormalizedUpdate) => void>();
  private readonly permissionListeners = new Set<(request: AcpPermissionRequest) => void>();
  private readonly pendingPermissions = new Map<string | number, AcpPermissionRequest>();
  private disposed = false;

  constructor(private readonly options: AcpClientOptions) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get isRunning(): boolean {
    return this.child !== null && !this.disposed && this.child.exitCode === null;
  }

  onUpdate(cb: (update: AcpNormalizedUpdate) => void): () => void {
    this.updateListeners.add(cb);
    return () => {
      this.updateListeners.delete(cb);
    };
  }

  onPermissionRequest(cb: (request: AcpPermissionRequest) => void): () => void {
    this.permissionListeners.add(cb);
    return () => {
      this.permissionListeners.delete(cb);
    };
  }

  async start(): Promise<void> {
    if (this.child) {
      return;
    }
    this.disposed = false;

    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd ?? process.cwd(),
      env: { ...process.env, ...this.options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    this.parser = new NdjsonStreamParser(
      (msg) => this.handleIncomingMessage(msg),
      (line) => this.options.onDiagnosticLine?.(line),
    );

    child.stdout.on('data', (chunk: Buffer) => {
      this.parser?.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.options.onStderr?.(chunk.toString('utf8'));
    });

    child.on('exit', (code, signal) => {
      this.parser?.flush();
      const err = new Error(
        `ACP process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
      );
      this.rejectAllPending(err);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        cleanup();
        this.child = null;
        reject(err);
      };
      const onSpawn = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        child.off('error', onError);
        child.off('spawn', onSpawn);
      };
      child.once('error', onError);
      child.once('spawn', onSpawn);
    });
  }

  async initialize(params?: {
    protocolVersion?: number;
    clientCapabilities?: Record<string, unknown>;
  }): Promise<AcpInitializeResult> {
    const result = await this.sendRequest('initialize', {
      protocolVersion: params?.protocolVersion ?? 1,
      clientCapabilities: params?.clientCapabilities ?? {},
      clientInfo: this.options.clientInfo ?? {
        name: 'switchboard',
        version: '0.1.0',
      },
    });
    return result as AcpInitializeResult;
  }

  async newSession(params: AcpNewSessionParams): Promise<AcpNewSessionResult> {
    const mcpServers = params.mcpServers.map((srv) => {
      if (srv.type === 'stdio' || srv.command) {
        return {
          name: srv.name,
          command: srv.command,
          args: srv.args ?? [],
          env: srv.env ?? [],
        };
      }
      return {
        type: srv.type ?? 'http',
        name: srv.name,
        url: srv.url,
        headers: srv.headers ?? [],
      };
    });

    const rpcParams: Record<string, unknown> = {
      cwd: params.cwd,
      mcpServers,
    };
    if (params.model) {
      rpcParams.model = params.model;
    }
    if (params.mode) {
      rpcParams.mode = params.mode;
    }

    const result = await this.sendRequest('session/new', rpcParams);
    return result as AcpNewSessionResult;
  }

  async prompt(params: AcpPromptParams): Promise<AcpPromptResult> {
    const promptBlocks: AcpPromptContentBlock[] =
      typeof params.content === 'string'
        ? [{ type: 'text', text: params.content }]
        : params.content;

    const result = await this.sendRequest(
      'session/prompt',
      {
        sessionId: params.sessionId,
        prompt: promptBlocks,
      },
      this.options.promptTimeoutMs ?? 600_000,
    );
    const parsed = result as AcpPromptResult;
    this.emitUpdate({
      sessionId: params.sessionId,
      kind: 'turn_completed',
      stopReason: parsed.stopReason,
      timestamp: new Date().toISOString(),
    });
    return parsed;
  }

  async cancel(params: { sessionId: string }): Promise<void> {
    this.sendNotification('session/cancel', {
      sessionId: params.sessionId,
    });
  }

  async setConfigOption(params: AcpSetConfigOptionParams): Promise<AcpSetConfigOptionResult> {
    const result = await this.sendRequest('session/set_config_option', {
      sessionId: params.sessionId,
      configId: params.configId,
      value: params.value,
    });
    return (result && typeof result === 'object' ? result : {}) as AcpSetConfigOptionResult;
  }

  async setModel(params: AcpSetModelParams): Promise<AcpSetModelResult> {
    const result = await this.sendRequest('session/set_model', {
      sessionId: params.sessionId,
      modelId: params.modelId,
    });
    return (result && typeof result === 'object' ? result : {}) as AcpSetModelResult;
  }

  respondPermission(params: AcpRespondPermissionParams): void {
    const pendingReq = this.pendingPermissions.get(params.requestId);
    this.pendingPermissions.delete(params.requestId);

    const isCancelled = params.decision === 'DENY' || params.decision === 'cancelled';
    const selectedOptionId =
      params.optionId ??
      pendingReq?.options.find((opt) =>
        params.decision === 'ALLOW_PROJECT_WHITELIST'
          ? opt.kind === 'allow_always'
          : opt.kind === 'allow_once',
      )?.optionId ??
      pendingReq?.options[0]?.optionId ??
      'allow_once';

    const outcome = isCancelled
      ? { outcome: 'cancelled' }
      : { outcome: 'selected', optionId: selectedOptionId };

    this.writeJsonLine({
      jsonrpc: '2.0',
      id: params.requestId,
      result: { outcome },
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.rejectAllPending(new Error('AcpClient disposed'));

    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }

    try {
      child.stdin.end();
    } catch {
      // ignore broken pipe
    }

    const pid = child.pid;
    if (child.exitCode === null) {
      const exitPromise = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.once('close', () => resolve());
      });
      await killProcessTree(pid);
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
    }
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutOverrideMs?: number,
  ): Promise<unknown> {
    if (!this.child || this.disposed) {
      return Promise.reject(new Error(`Cannot send ${method}: AcpClient is not started`));
    }

    const id = this.nextRequestId++;
    const timeoutMs = timeoutOverrideMs ?? this.options.requestTimeoutMs ?? 30_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request ${method} (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.writeJsonLine({
          jsonrpc: '2.0',
          id,
          method,
          params,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.disposed) {
      throw new Error(`Cannot send notification ${method}: AcpClient is not started`);
    }
    this.writeJsonLine({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  private writeJsonLine(payload: Record<string, unknown>): void {
    if (!this.child || this.disposed) {
      throw new Error('ACP child stdin is unavailable');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  private handleIncomingMessage(msg: Record<string, unknown>): void {
    const hasMethod = typeof msg.method === 'string';
    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';

    // 1. Response to our outgoing JSON-RPC request
    if (!hasMethod && typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) {
        return;
      }
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);

      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        const message =
          typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj);
        entry.reject(new Error(`ACP error on ${entry.method}: ${message}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming server-to-client JSON-RPC request (e.g., session/request_permission)
    if (hasMethod && hasId) {
      const method = msg.method as string;
      const params =
        msg.params && typeof msg.params === 'object'
          ? (msg.params as Record<string, unknown>)
          : {};

      if (method === 'session/request_permission' || method === 'requestPermission') {
        const req = parsePermissionRequest(msg.id as string | number, params);
        this.pendingPermissions.set(req.requestId, req);

        this.emitUpdate({
          sessionId: req.sessionId,
          kind: 'permission_requested',
          requestId: req.requestId,
          title: req.title,
          toolKind: req.toolKind,
          options: req.options,
          rawInput: req.rawInput,
          timestamp: new Date().toISOString(),
        });

        for (const listener of this.permissionListeners) {
          listener(req);
        }
        return;
      }

      // Unhandled server request -> respond with JSON-RPC method not found
      this.writeJsonLine({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not implemented by client: ${method}` },
      });
      return;
    }

    // 3. Incoming server notification (e.g., session/update)
    if (hasMethod) {
      const method = msg.method as string;
      const params =
        msg.params && typeof msg.params === 'object'
          ? (msg.params as Record<string, unknown>)
          : {};
      if (method === 'session/update') {
        const normalized = normalizeSessionUpdate(params);
        for (const update of normalized) {
          this.emitUpdate(update);
        }
      }
    }
  }

  private emitUpdate(update: AcpNormalizedUpdate): void {
    for (const listener of this.updateListeners) {
      listener(update);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}
