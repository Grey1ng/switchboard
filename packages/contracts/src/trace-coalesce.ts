import type { CoordinatorTraceItem } from './entities.js';
import type { AcpNormalizedUpdate } from './protocol.js';

const PROTOCOL_NOISE_RAW_TYPES = new Set([
  'config_option_update',
  'available_commands_update',
  'usage_update',
]);

/**
 * 判断一条 ACP 规范化帧是否属于内部协议噪音帧（不应渲染在用户可见的执行轨迹中）。
 */
export function isProtocolNoiseUpdate(update: AcpNormalizedUpdate): boolean {
  if (
    update.kind === 'commands_updated' ||
    update.kind === 'usage_updated' ||
    update.kind === 'config_updated'
  ) {
    return true;
  }
  if (update.kind === 'raw' && PROTOCOL_NOISE_RAW_TYPES.has(update.updateType)) {
    return true;
  }
  return false;
}

/**
 * 纯函数：将单条 ACP 流帧合并到按轮次的结构化轨迹列表中。
 * - 连续 thinking 帧合并为同一条 thinking 项（跳过空字符串）
 * - tool_started / tool_completed 按 toolCallId 幂等配对合并
 * - file_diff / permission_requested / error 分别追加结构化项
 * - assistant_delta / turn_completed / commands_updated / usage_updated / config_updated / raw 均不写入轨迹
 */
export function reduceTraceUpdate(
  items: CoordinatorTraceItem[],
  update: AcpNormalizedUpdate,
): CoordinatorTraceItem[] {
  switch (update.kind) {
    case 'thinking': {
      if (update.text === '') {
        return items;
      }
      const last = items[items.length - 1];
      if (last && last.kind === 'thinking') {
        return [
          ...items.slice(0, -1),
          {
            ...last,
            text: last.text + update.text,
            updatedAt: update.timestamp,
          },
        ];
      }
      return [
        ...items,
        {
          id: `thinking-${items.length + 1}`,
          kind: 'thinking',
          text: update.text,
          startedAt: update.timestamp,
          updatedAt: update.timestamp,
        },
      ];
    }

    case 'tool_started': {
      const existingIdx = items.findIndex(
        (item) => item.kind === 'tool' && item.toolCallId === update.toolCallId,
      );
      if (existingIdx !== -1) {
        const existing = items[existingIdx];
        if (existing && existing.kind === 'tool') {
          const updated: CoordinatorTraceItem = {
            ...existing,
            title: update.title || existing.title,
            ...(update.toolKind !== undefined ? { toolKind: update.toolKind } : {}),
            ...(update.input !== undefined ? { input: update.input } : {}),
            status: 'running',
          };
          const next = [...items];
          next[existingIdx] = updated;
          return next;
        }
      }
      return [
        ...items,
        {
          id: `tool-${update.toolCallId}`,
          kind: 'tool',
          toolCallId: update.toolCallId,
          title: update.title,
          ...(update.toolKind !== undefined ? { toolKind: update.toolKind } : {}),
          status: 'running',
          ...(update.input !== undefined ? { input: update.input } : {}),
          startedAt: update.timestamp,
        },
      ];
    }

    case 'tool_completed': {
      const existingIdx = items.findIndex(
        (item) => item.kind === 'tool' && item.toolCallId === update.toolCallId,
      );
      if (existingIdx !== -1) {
        const existing = items[existingIdx];
        if (existing && existing.kind === 'tool') {
          const updated: CoordinatorTraceItem = {
            ...existing,
            status: update.status,
            ...(update.output !== undefined ? { output: update.output } : {}),
            completedAt: update.timestamp,
          };
          const next = [...items];
          next[existingIdx] = updated;
          return next;
        }
      }
      return [
        ...items,
        {
          id: `tool-${update.toolCallId}`,
          kind: 'tool',
          toolCallId: update.toolCallId,
          title: update.toolCallId,
          status: update.status,
          ...(update.output !== undefined ? { output: update.output } : {}),
          startedAt: update.timestamp,
          completedAt: update.timestamp,
        },
      ];
    }

    case 'file_diff':
      return [
        ...items,
        {
          id: `diff-${items.length + 1}`,
          kind: 'file_diff',
          filePath: update.filePath,
          ...(update.oldText !== undefined ? { oldText: update.oldText } : {}),
          ...(update.newText !== undefined ? { newText: update.newText } : {}),
          timestamp: update.timestamp,
        },
      ];

    case 'permission_requested':
      return [
        ...items,
        {
          id: `perm-${String(update.requestId)}-${items.length + 1}`,
          kind: 'permission',
          requestId: update.requestId,
          title: update.title,
          timestamp: update.timestamp,
        },
      ];

    case 'error':
      return [
        ...items,
        {
          id: `err-${items.length + 1}`,
          kind: 'error',
          message: update.message,
          ...(update.code !== undefined ? { code: update.code } : {}),
          timestamp: update.timestamp,
        },
      ];

    case 'assistant_delta':
    case 'turn_completed':
    case 'commands_updated':
    case 'usage_updated':
    case 'config_updated':
    case 'raw':
      return items;
  }
}
