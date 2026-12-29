import type {
  AgentRole,
  CliProviderId,
  ClientCommand,
  ReasoningEffort,
  ServerEvent,
  TaskDraftInput,
} from '@switchboard/contracts';
import {
  CliProviderIdSchema,
  REASONING_EFFORTS,
  ReasoningEffortSchema,
  TaskDraftInputSchema,
} from '@switchboard/contracts';
import { CasConflictError, MarkdownMemoryStore, sanitizeSlug } from './memory-store.js';
import type { McpTokenClaims, McpTokenRegistry } from './token-registry.js';

export const COORDINATOR_TOOLS = [
  'board_create_tasks',
  'board_update_dependencies',
  'board_pause_task',
  'task_answer_clarification',
  'review_get_context',
  'review_submit_verdict',
  'memory_list',
  'memory_read',
  'memory_write',
  'ask_human',
] as const;

export const WORKER_TOOLS = [
  'task_report_progress',
  'task_submit_handoff',
  'task_request_clarification',
  'memory_list',
  'memory_read',
  'memory_write',
] as const;

export const REVIEWER_TOOLS = [
  'review_get_context',
  'review_submit_verdict',
  'memory_list',
  'memory_read',
] as const;

export const CONFLICT_RESOLVER_TOOLS = [
  'task_submit_handoff',
  'memory_list',
  'memory_read',
] as const;

export const ROLE_TOOL_SETS: Record<AgentRole, readonly string[]> = {
  COORDINATOR: COORDINATOR_TOOLS,
  WORKER: WORKER_TOOLS,
  REVIEWER: REVIEWER_TOOLS,
  CONFLICT_RESOLVER: CONFLICT_RESOLVER_TOOLS,
};

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpToolErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_TOOL'
  | 'UNKNOWN_TOOL'
  | 'INVALID_ARGS'
  | 'CAS_CONFLICT'
  | 'COMMAND_REJECTED'
  | 'TOOL_ERROR';

export class McpToolError extends Error {
  constructor(
    public readonly code: McpToolErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}

export interface CommandCommitSummary {
  events?: ServerEvent[];
  latestSeq?: number;
  [key: string]: unknown;
}

export interface McpCollabBusOptions {
  tokenRegistry: McpTokenRegistry;
  memoryStore: MarkdownMemoryStore;
  submitCommand?: (
    command: ClientCommand,
    session: McpTokenClaims,
  ) => Promise<CommandCommitSummary | unknown> | CommandCommitSummary | unknown;
  broadcastEvent?: (event: ServerEvent) => void;
  getProjectMemorySync?: (
    projectId: string,
  ) => { syncMemoryToRepo: boolean; repoPath?: string } | undefined;
  getProjectAvailableProviders?: (projectId: string) => CliProviderId[] | undefined;
  getProjectAllowedModels?: (projectId: string) => Record<string, string[]> | undefined;
  getTaskProviderId?: (taskId: string) => CliProviderId | undefined;
  getReviewContext?: (session: McpTokenClaims, taskId: string) => Promise<unknown> | unknown;
  onReportProgress?: (
    session: McpTokenClaims,
    payload: { taskId?: string; message: string; progress?: number },
  ) => Promise<void> | void;
  onAskHuman?: (
    session: McpTokenClaims,
    payload: { question: string; context?: string },
  ) => Promise<void> | void;
  onBoardUpdateDependencies?: (
    session: McpTokenClaims,
    payload: { taskId: string; dependsOn: string[] },
  ) => Promise<unknown> | unknown;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const objSchema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  required,
});

const TOOL_CATALOG: McpToolDefinition[] = [
  {
    name: 'board_create_tasks',
    description: '创建任务卡（默认停留在 DRAFT，等待人类批准计划后派发；系统自动绑定当前总控会话所属 Run，无需传 runId）',
    inputSchema: objSchema(
      {
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              spec: { type: 'string' },
              role: { type: 'string', enum: ['WORKER', 'CONFLICT_RESOLVER'] },
              dependsOn: { type: 'array', items: { type: 'string' } },
              providerId: {
                type: 'string',
                description: '项目可用引擎池中的引擎 ID（可填任意内置 CLI、custom-acp:<slug> 或 api:<slug>）',
              },
              routingReason: {
                type: 'string',
                description: '总控从项目可用 CLI 集合选择该 CLI 的理由',
              },
              model: { type: 'string', description: '在项目允许的模型白名单内指定执行模型 ID' },
              effort: {
                type: 'string',
                enum: [...REASONING_EFFORTS],
                description: '思考强度档位（low | medium | high | xhigh）',
              },
              permissionModeOverride: {
                type: 'string',
                enum: ['GRADED', 'SUPERVISED', 'FULL_ACCESS'],
              },
            },
            required: ['title'],
          },
        },
      },
      ['tasks'],
    ),
  },
  {
    name: 'board_update_dependencies',
    description: '更新任务卡的依赖关系',
    inputSchema: objSchema(
      { taskId: { type: 'string' }, dependsOn: { type: 'array', items: { type: 'string' } } },
      ['taskId', 'dependsOn'],
    ),
  },
  {
    name: 'board_pause_task',
    description: '暂停任务卡执行（进入 PAUSED_ESCALATED，后续可恢复）',
    inputSchema: objSchema(
      { taskId: { type: 'string' }, reason: { type: 'string' } },
      ['taskId'],
    ),
  },
  {
    name: 'task_answer_clarification',
    description: '回答 Worker 提出的澄清问题，或将澄清升级给人类',
    inputSchema: objSchema(
      {
        taskId: { type: 'string' },
        answer: { type: 'string' },
        escalateToHuman: { type: 'boolean' },
      },
      ['taskId'],
    ),
  },
  {
    name: 'memory_list',
    description: '列出项目共享记忆与可选交接单元数据',
    inputSchema: objSchema({
      includeHandoffs: { type: 'boolean' },
      includeContent: { type: 'boolean' },
    }),
  },
  {
    name: 'memory_read',
    description: '读取指定 slug 的共享记忆（或指定 taskId 的交接单）全文与版本哈希',
    inputSchema: objSchema({
      slug: { type: 'string' },
      taskId: { type: 'string' },
    }),
  },
  {
    name: 'memory_write',
    description: '基于 CAS 乐观锁（expectedVersion 或 expectedHash）写入项目共享记忆 Markdown',
    inputSchema: objSchema(
      {
        slug: { type: 'string' },
        content: { type: 'string' },
        topic: { type: 'string' },
        expectedVersion: { type: 'number' },
        expectedHash: { type: 'string' },
      },
      ['slug', 'content'],
    ),
  },
  {
    name: 'ask_human',
    description: '总控向人类发起提问并等待决策',
    inputSchema: objSchema(
      { question: { type: 'string' }, context: { type: 'string' } },
      ['question'],
    ),
  },
  {
    name: 'task_report_progress',
    description: 'Worker 汇报当前任务执行进度与说明',
    inputSchema: objSchema(
      {
        message: { type: 'string' },
        progress: { type: 'number' },
        taskId: { type: 'string' },
      },
      ['message'],
    ),
  },
  {
    name: 'task_submit_handoff',
    description: 'Worker/解冲 Agent 提交 Markdown 交接单并推进任务进入验证门禁',
    inputSchema: objSchema(
      {
        taskId: { type: 'string' },
        summary: { type: 'string' },
        content: { type: 'string' },
        expectedVersion: { type: 'number' },
        expectedHash: { type: 'string' },
      },
      ['summary'],
    ),
  },
  {
    name: 'task_request_clarification',
    description: 'Worker 请求总控澄清需求或接口歧义',
    inputSchema: objSchema(
      { question: { type: 'string' }, taskId: { type: 'string' } },
      ['question'],
    ),
  },
  {
    name: 'review_get_context',
    description: '总控或 Reviewer 获取任务规格、Git Diff、交接单、验证结果与可用 CLI 集合',
    inputSchema: objSchema({ taskId: { type: 'string' } }),
  },
  {
    name: 'review_submit_verdict',
    description: '总控或 Reviewer 提交审查结论（PASS 或 REQUEST_CHANGES、行号意见及可选换 CLI 重派）',
    inputSchema: objSchema(
      {
        taskId: { type: 'string' },
        verdict: { type: 'string', enum: ['PASS', 'REQUEST_CHANGES'] },
        summary: { type: 'string' },
        reassignProviderId: {
          type: 'string',
          description: '仅在 REQUEST_CHANGES 时可选指定换用项目可用引擎池中的另一引擎（内置 CLI、custom-acp:<slug> 或 api:<slug>）返工',
        },
        reassignModel: {
          type: 'string',
          description: '仅在 REQUEST_CHANGES 时可选指定换用白名单内的另一模型返工',
        },
        reassignEffort: {
          type: 'string',
          enum: [...REASONING_EFFORTS],
          description: '仅在 REQUEST_CHANGES 时可选调整返工思考强度（low | medium | high | xhigh）',
        },
        comments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              filePath: { type: 'string' },
              line: { type: 'number' },
              severity: { type: 'string', enum: ['INFO', 'MINOR', 'MAJOR', 'CRITICAL'] },
              body: { type: 'string' },
            },
            required: ['filePath', 'body'],
          },
        },
      },
      ['verdict', 'summary'],
    ),
  },
];

export class McpCollabBus {
  readonly tokenRegistry: McpTokenRegistry;
  readonly memoryStore: MarkdownMemoryStore;
  private readonly options: McpCollabBusOptions;
  private readonly progressLog = new Map<string, Array<{ message: string; progress?: number; at: string }>>();

  constructor(options: McpCollabBusOptions) {
    this.tokenRegistry = options.tokenRegistry;
    this.memoryStore = options.memoryStore;
    this.options = options;
  }

  listToolsForRole(role: AgentRole): McpToolDefinition[] {
    const allowed = new Set(ROLE_TOOL_SETS[role] ?? []);
    return TOOL_CATALOG.filter((t) => allowed.has(t.name));
  }

  getProgressLog(taskId: string): ReadonlyArray<{ message: string; progress?: number; at: string }> {
    return this.progressLog.get(taskId) ?? [];
  }

  private resolveTaskId(session: McpTokenClaims, rawTaskId: unknown, required = true): string {
    const argTaskId = typeof rawTaskId === 'string' && rawTaskId.trim() ? rawTaskId.trim() : undefined;
    if (
      session.taskId &&
      argTaskId &&
      argTaskId !== session.taskId &&
      session.role !== 'COORDINATOR' &&
      session.role !== 'REVIEWER'
    ) {
      throw new McpToolError(
        'FORBIDDEN_TOOL',
        `Session is scoped to task ${session.taskId} and cannot operate on task ${argTaskId}`,
      );
    }
    const resolved = argTaskId ?? session.taskId;
    if (!resolved && required) {
      throw new McpToolError('INVALID_ARGS', 'taskId is required for this session');
    }
    return resolved ?? '';
  }

  private async commitClientCommand(
    command: ClientCommand,
    session: McpTokenClaims,
  ): Promise<CommandCommitSummary> {
    if (!this.options.submitCommand) {
      throw new McpToolError('TOOL_ERROR', 'submitCommand callback is not configured on McpCollabBus');
    }
    try {
      const res = await this.options.submitCommand(command, session);
      if (res && typeof res === 'object' && 'events' in res) {
        return res as CommandCommitSummary;
      }
      return { result: res };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new McpToolError('COMMAND_REJECTED', msg);
    }
  }

  async callTool(
    token: string,
    name: string,
    rawArgs: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const session = this.tokenRegistry.verify(token);
    if (!session) {
      throw new McpToolError('UNAUTHORIZED', 'Invalid or revoked MCP session token');
    }
    return this.callToolForSession(session, name, rawArgs);
  }

  async callToolForSession(
    session: McpTokenClaims,
    name: string,
    rawArgs: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const args = rawArgs ?? {};
    const knownTool = TOOL_CATALOG.some((t) => t.name === name);
    if (!knownTool) {
      throw new McpToolError('UNKNOWN_TOOL', `Unknown MCP tool: ${name}`);
    }
    const allowed = new Set(ROLE_TOOL_SETS[session.role] ?? []);
    if (!allowed.has(name)) {
      throw new McpToolError(
        'FORBIDDEN_TOOL',
        `Role ${session.role} is not permitted to call ${name} (minimum-privilege policy)`,
      );
    }

    try {
      switch (name) {
        case 'memory_list': {
          const includeHandoffs = args.includeHandoffs === true;
          const includeContent = args.includeContent === true;
          const docs = await this.memoryStore.list({
            projectId: session.projectId,
            ...(includeHandoffs ? { runId: session.runId } : {}),
            includeContent,
          });
          return {
            ok: true,
            items: docs.map((doc) => ({
              slug: doc.slug,
              topic: doc.topic,
              kind: doc.kind,
              version: doc.version,
              contentHash: doc.contentHash,
              filePath: doc.filePath,
              updatedAt: doc.updatedAt,
              ...(includeContent ? { content: doc.content } : {}),
            })),
          };
        }

        case 'memory_read': {
          const taskIdArg = typeof args.taskId === 'string' ? args.taskId : undefined;
          const kind = taskIdArg ? 'handoff' : 'memory';
          const slug = taskIdArg ?? (typeof args.slug === 'string' ? args.slug : '');
          if (!slug) {
            throw new McpToolError('INVALID_ARGS', 'slug (or taskId for handoff) is required');
          }
          const doc = await this.memoryStore.read({
            projectId: session.projectId,
            slug,
            kind,
            runId:
              kind === 'handoff'
                ? session.runId ||
                  (typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : undefined)
                : undefined,
          });
          if (!doc) {
            throw new McpToolError('TOOL_ERROR', `Memory document not found: ${slug}`);
          }
          return { ok: true, ...doc };
        }

        case 'memory_write': {
          const slug = typeof args.slug === 'string' ? args.slug : '';
          const content = typeof args.content === 'string' ? args.content : undefined;
          if (!slug || content === undefined) {
            throw new McpToolError('INVALID_ARGS', 'slug and content are required for memory_write');
          }
          sanitizeSlug(slug);
          const syncCfg = this.options.getProjectMemorySync?.(session.projectId);
          const doc = await this.memoryStore.writeMemory({
            projectId: session.projectId,
            slug,
            content,
            ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
            ...(typeof args.expectedVersion === 'number' ? { expectedVersion: args.expectedVersion } : {}),
            ...(typeof args.expectedHash === 'string' ? { expectedHash: args.expectedHash } : {}),
            updatedByRole: session.role,
            syncMemoryToRepo: syncCfg?.syncMemoryToRepo === true,
            ...(syncCfg?.repoPath ? { repoPath: syncCfg.repoPath } : {}),
          });
          return { ok: true, ...doc };
        }

        case 'board_create_tasks': {
          const tasksRaw = args.tasks;
          if (!Array.isArray(tasksRaw) || tasksRaw.length === 0) {
            throw new McpToolError('INVALID_ARGS', 'tasks must be a non-empty array');
          }
          const tasks: TaskDraftInput[] = tasksRaw.map((t) => TaskDraftInputSchema.parse(t));
          const allowedProviders = this.options.getProjectAvailableProviders?.(session.projectId);
          const allowedModelsByProvider = this.options.getProjectAllowedModels?.(session.projectId);
          for (const task of tasks) {
            if (allowedProviders && allowedProviders.length > 0 && !allowedProviders.includes(task.providerId)) {
              throw new McpToolError(
                'COMMAND_REJECTED',
                `Provider "${task.providerId}" is not in project availableProviders [${allowedProviders.join(', ')}]`,
                { providerId: task.providerId, availableProviders: allowedProviders },
              );
            }
            const allowedModels = allowedModelsByProvider?.[task.providerId];
            if (task.model && allowedModels && allowedModels.length > 0 && !allowedModels.includes(task.model)) {
              throw new McpToolError(
                'COMMAND_REJECTED',
                `MODEL_NOT_ALLOWED: Model "${task.model}" is not in allowedModelsByProvider["${task.providerId}"] [${allowedModels.join(', ')}]`,
                {
                  reason: 'MODEL_NOT_ALLOWED',
                  providerId: task.providerId,
                  model: task.model,
                  allowedModels,
                },
              );
            }
          }
          const runId =
            session.runId ||
            (typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : '');
          const committed = await this.commitClientCommand(
            { type: 'task.createDraft', payload: { runId, tasks } },
            session,
          );
          return { ok: true, runId, ...committed };
        }

        case 'board_update_dependencies': {
          const taskId = typeof args.taskId === 'string' ? args.taskId : '';
          const dependsOn = Array.isArray(args.dependsOn)
            ? args.dependsOn.filter((d): d is string => typeof d === 'string')
            : [];
          if (!taskId || !Array.isArray(args.dependsOn)) {
            throw new McpToolError('INVALID_ARGS', 'taskId and dependsOn array are required');
          }
          if (this.options.submitCommand) {
            const committed = await this.commitClientCommand(
              { type: 'task.updateDependencies', payload: { taskId, dependsOn } },
              session,
            );
            return { ok: true, taskId, dependsOn, ...committed };
          }
          if (this.options.onBoardUpdateDependencies) {
            const res = await this.options.onBoardUpdateDependencies(session, { taskId, dependsOn });
            return { ok: true, result: res ?? null };
          }
          throw new McpToolError(
            'TOOL_ERROR',
            'Neither submitCommand nor onBoardUpdateDependencies is configured on McpCollabBus',
          );
        }

        case 'board_pause_task': {
          const taskId = typeof args.taskId === 'string' ? args.taskId : '';
          if (!taskId) {
            throw new McpToolError('INVALID_ARGS', 'taskId is required for board_pause_task');
          }
          const reason =
            typeof args.reason === 'string' ? args.reason : 'Paused by coordinator via board_pause_task';
          const committed = await this.commitClientCommand(
            { type: 'task.pause', payload: { taskId, reason, pausedBy: 'COORDINATOR' } },
            session,
          );
          return { ok: true, taskId, action: 'task.pause', ...committed };
        }

        case 'task_answer_clarification': {
          const taskId = typeof args.taskId === 'string' ? args.taskId : '';
          if (!taskId) {
            throw new McpToolError('INVALID_ARGS', 'taskId is required');
          }
          const escalateToHuman = args.escalateToHuman === true;
          const answer = typeof args.answer === 'string' ? args.answer : undefined;
          if (!answer && !escalateToHuman) {
            throw new McpToolError('INVALID_ARGS', 'answer is required unless escalateToHuman is true');
          }
          const committed = await this.commitClientCommand(
            {
              type: 'task.answerClarification',
              payload: {
                taskId,
                ...(answer ? { answer } : {}),
                answeredBy: 'COORDINATOR',
                escalateToHuman,
              },
            },
            session,
          );
          return { ok: true, ...committed };
        }

        case 'ask_human': {
          const question = typeof args.question === 'string' ? args.question : '';
          if (!question) {
            throw new McpToolError('INVALID_ARGS', 'question is required');
          }
          const context = typeof args.context === 'string' ? args.context : undefined;
          if (this.options.onAskHuman) {
            await this.options.onAskHuman(session, { question, ...(context ? { context } : {}) });
          }
          return { ok: true, question, delivered: Boolean(this.options.onAskHuman) };
        }

        case 'task_report_progress': {
          const message = typeof args.message === 'string' ? args.message : '';
          if (!message) {
            throw new McpToolError('INVALID_ARGS', 'message is required');
          }
          const taskId = this.resolveTaskId(session, args.taskId, false);
          const progress = typeof args.progress === 'number' ? args.progress : undefined;
          const entry = { message, ...(progress !== undefined ? { progress } : {}), at: new Date().toISOString() };
          const key = taskId || `${session.runId}:general`;
          const list = this.progressLog.get(key) ?? [];
          list.push(entry);
          this.progressLog.set(key, list);
          if (this.options.onReportProgress) {
            await this.options.onReportProgress(session, {
              ...(taskId ? { taskId } : {}),
              message,
              ...(progress !== undefined ? { progress } : {}),
            });
          }
          return { ok: true, ...entry };
        }

        case 'task_submit_handoff': {
          const taskId = this.resolveTaskId(session, args.taskId, true);
          const summary = typeof args.summary === 'string' ? args.summary : '';
          if (!summary && typeof args.content !== 'string') {
            throw new McpToolError('INVALID_ARGS', 'summary or content is required for task_submit_handoff');
          }
          const body =
            typeof args.content === 'string' && args.content.trim()
              ? args.content
              : `## 交接摘要\n\n${summary}\n`;
          const handoff = await this.memoryStore.writeHandoff({
            projectId: session.projectId,
            runId: session.runId,
            taskId,
            slug: taskId,
            content: body,
            topic: summary || `Handoff ${taskId}`,
            ...(typeof args.expectedVersion === 'number' ? { expectedVersion: args.expectedVersion } : {}),
            ...(typeof args.expectedHash === 'string' ? { expectedHash: args.expectedHash } : {}),
            updatedByRole: session.role,
          });
          const committed =
            session.role === 'CONFLICT_RESOLVER'
              ? await this.commitClientCommand(
                  {
                    type: 'task.conflictResolved',
                    payload: {
                      taskId,
                      handoffPath: handoff.filePath,
                    },
                  },
                  session,
                )
              : await this.commitClientCommand(
                  {
                    type: 'task.submitHandoff',
                    payload: {
                      taskId,
                      handoffPath: handoff.filePath,
                      summary: summary || `Handoff submitted for ${taskId}`,
                    },
                  },
                  session,
                );
          return {
            ok: true,
            handoffPath: handoff.filePath,
            handoffVersion: handoff.version,
            handoffHash: handoff.contentHash,
            ...committed,
          };
        }

        case 'task_request_clarification': {
          const taskId = this.resolveTaskId(session, args.taskId, true);
          const question = typeof args.question === 'string' ? args.question : '';
          if (!question) {
            throw new McpToolError('INVALID_ARGS', 'question is required');
          }
          const committed = await this.commitClientCommand(
            { type: 'task.requestClarification', payload: { taskId, question } },
            session,
          );
          return { ok: true, ...committed };
        }

        case 'review_get_context': {
          const taskId = this.resolveTaskId(session, args.taskId, true);
          if (this.options.getReviewContext) {
            const ctx = await this.options.getReviewContext(session, taskId);
            return { ok: true, context: ctx ?? null };
          }
          return { ok: true, context: { taskId } };
        }

        case 'review_submit_verdict': {
          const taskId = this.resolveTaskId(session, args.taskId, true);
          const verdict = args.verdict === 'PASS' || args.verdict === 'REQUEST_CHANGES' ? args.verdict : null;
          const summary = typeof args.summary === 'string' ? args.summary : '';
          if (!verdict || !summary) {
            throw new McpToolError('INVALID_ARGS', 'verdict (PASS|REQUEST_CHANGES) and summary are required');
          }
          let reassignProviderId: CliProviderId | undefined;
          let reassignModel: string | undefined;
          let reassignEffort: ReasoningEffort | undefined;
          if (args.reassignProviderId !== undefined) {
            if (verdict !== 'REQUEST_CHANGES') {
              throw new McpToolError(
                'INVALID_ARGS',
                'reassignProviderId is only allowed when verdict is REQUEST_CHANGES',
              );
            }
            reassignProviderId = CliProviderIdSchema.parse(args.reassignProviderId);
            const allowedProviders = this.options.getProjectAvailableProviders?.(session.projectId);
            if (allowedProviders && allowedProviders.length > 0 && !allowedProviders.includes(reassignProviderId)) {
              throw new McpToolError(
                'COMMAND_REJECTED',
                `reassignProviderId "${reassignProviderId}" is not in project availableProviders [${allowedProviders.join(', ')}]`,
                { reassignProviderId, availableProviders: allowedProviders },
              );
            }
          }
          if (args.reassignModel !== undefined) {
            if (verdict !== 'REQUEST_CHANGES') {
              throw new McpToolError(
                'INVALID_ARGS',
                'reassignModel is only allowed when verdict is REQUEST_CHANGES',
              );
            }
            if (typeof args.reassignModel !== 'string' || !args.reassignModel.trim()) {
              throw new McpToolError('INVALID_ARGS', 'reassignModel must be a non-empty string');
            }
            reassignModel = args.reassignModel.trim();
            const targetProvider = reassignProviderId ?? this.options.getTaskProviderId?.(taskId);
            const allowedModels = targetProvider
              ? this.options.getProjectAllowedModels?.(session.projectId)?.[targetProvider]
              : undefined;
            if (allowedModels && allowedModels.length > 0 && !allowedModels.includes(reassignModel)) {
              throw new McpToolError(
                'COMMAND_REJECTED',
                `MODEL_NOT_ALLOWED: reassignModel "${reassignModel}" is not in allowedModelsByProvider["${targetProvider}"] [${allowedModels.join(', ')}]`,
                {
                  reason: 'MODEL_NOT_ALLOWED',
                  providerId: targetProvider,
                  reassignModel,
                  allowedModels,
                },
              );
            }
          }
          if (args.reassignEffort !== undefined) {
            if (verdict !== 'REQUEST_CHANGES') {
              throw new McpToolError(
                'INVALID_ARGS',
                'reassignEffort is only allowed when verdict is REQUEST_CHANGES',
              );
            }
            reassignEffort = ReasoningEffortSchema.parse(args.reassignEffort);
          }
          const comments = Array.isArray(args.comments) ? args.comments : [];
          const committed = await this.commitClientCommand(
            {
              type: 'task.reviewVerdict',
              payload: {
                taskId,
                verdict,
                summary,
                comments,
                ...(reassignProviderId ? { reassignProviderId } : {}),
                ...(reassignModel ? { reassignModel } : {}),
                ...(reassignEffort ? { reassignEffort } : {}),
              },
            },
            session,
          );
          return {
            ok: true,
            verdict,
            ...(reassignProviderId ? { reassignProviderId } : {}),
            ...(reassignModel ? { reassignModel } : {}),
            ...(reassignEffort ? { reassignEffort } : {}),
            ...committed,
          };
        }

        default:
          throw new McpToolError('UNKNOWN_TOOL', `Unhandled tool: ${name}`);
      }
    } catch (err) {
      if (err instanceof McpToolError) throw err;
      if (err instanceof CasConflictError) {
        throw new McpToolError('CAS_CONFLICT', err.message, err.details);
      }
      if (err && typeof err === 'object' && 'name' in err && err.name === 'ZodError') {
        throw new McpToolError('INVALID_ARGS', `Invalid tool arguments: ${(err as Error).message}`);
      }
      throw new McpToolError('TOOL_ERROR', err instanceof Error ? err.message : String(err));
    }
  }

  async handleJsonRpc(token: string | undefined, payload: unknown): Promise<unknown> {
    if (Array.isArray(payload)) {
      const results = await Promise.all(payload.map((item) => this.handleJsonRpcSingle(token, item)));
      return results.filter((r) => r !== null);
    }
    return this.handleJsonRpcSingle(token, payload);
  }

  private async handleJsonRpcSingle(token: string | undefined, raw: unknown): Promise<Record<string, unknown> | null> {
    const msg = (raw && typeof raw === 'object' ? raw : {}) as JsonRpcRequest;
    const id = msg.id ?? null;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const isNotification = msg.id === undefined;

    const session = token ? this.tokenRegistry.verify(token) : null;
    if (!session) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: 'Unauthorized: invalid or missing MCP session token' },
      };
    }

    if (method.startsWith('notifications/')) {
      return null;
    }

    switch (method) {
      case 'initialize': {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const clientProtocol =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProtocol,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'switchboard-mcp-bus', version: '0.1.0' },
          },
        };
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.listToolsForRole(session.role) },
        };

      case 'tools/call': {
        if (isNotification) return null;
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const toolName = typeof params.name === 'string' ? params.name : '';
        const toolArgs =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
        try {
          const data = await this.callToolForSession(session, toolName, toolArgs);
          const structured = { ok: true, ...data };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(structured) }],
              structuredContent: structured,
              isError: false,
            },
          };
        } catch (err) {
          const code = err instanceof McpToolError ? err.code : 'TOOL_ERROR';
          const message = err instanceof Error ? err.message : String(err);
          const details = err instanceof McpToolError ? err.details : undefined;
          const structured = {
            ok: false,
            code,
            error: message,
            ...(details !== undefined ? { details } : {}),
          };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `${code}: ${message}` }],
              structuredContent: structured,
              isError: true,
            },
          };
        }
      }

      default:
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  }

  /**
   * Streamable HTTP transport entry. Authenticates ONLY via the session-scoped MCP Bearer token.
   */
  async processHttp(input: {
    method: string;
    authorization?: string;
    body?: unknown;
  }): Promise<{ status: number; body?: unknown }> {
    const bearer =
      input.authorization && input.authorization.startsWith('Bearer ')
        ? input.authorization.slice('Bearer '.length).trim()
        : undefined;
    const session = this.tokenRegistry.verify(bearer);
    if (!session) {
      return {
        status: 401,
        body: {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized: valid MCP session Bearer token required' },
        },
      };
    }

    if (input.method === 'DELETE') {
      if (bearer) this.tokenRegistry.revoke(bearer);
      return { status: 200, body: { ok: true } };
    }
    if (input.method !== 'POST') {
      return { status: 405, body: { ok: false, error: 'Method Not Allowed; use POST for MCP JSON-RPC' } };
    }

    const rpcRes = await this.handleJsonRpc(bearer, input.body);
    if (rpcRes === null || (Array.isArray(rpcRes) && rpcRes.length === 0)) {
      return { status: 202 };
    }
    return { status: 200, body: rpcRes };
  }
}
