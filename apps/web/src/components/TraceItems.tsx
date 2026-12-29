import * as React from 'react';
import type { ReactNode } from 'react';
import {
  isProtocolNoiseUpdate,
  type AcpNormalizedUpdate,
  type CoordinatorTraceItem,
} from '@switchboard/contracts';
import {
  Ban,
  Brain,
  Braces,
  CheckCircle2,
  ChevronRight,
  FileDiff,
  Flag,
  LoaderCircle,
  ShieldAlert,
  TriangleAlert,
  Wrench,
  XCircle,
} from 'lucide-react';
import { TraceLine, type TraceLineProps } from '@/components/ui/trace';
import { formatClockTime, formatDurationMs } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface UpdateDescription {
  icon: ReactNode;
  title: string;
  detail?: string;
  tone: NonNullable<TraceLineProps['tone']>;
}

function stringifyDetail(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function describeUpdate(update: AcpNormalizedUpdate): UpdateDescription {
  switch (update.kind) {
    case 'thinking':
      return {
        icon: <Brain />,
        title: '思考',
        detail: update.text || undefined,
        tone: 'default',
      };
    case 'assistant_delta':
      return {
        icon: <Braces />,
        title: '回复片段',
        detail: update.text,
        tone: 'default',
      };
    case 'tool_started':
      return {
        icon: <Wrench />,
        title: `调用工具：${update.title}`,
        detail: [update.toolKind, update.toolCallId].filter(Boolean).join(' · ') || undefined,
        tone: 'accent',
      };
    case 'tool_completed': {
      const failed = update.status === 'failed';
      return {
        icon: failed ? <XCircle /> : <CheckCircle2 />,
        title:
          update.status === 'completed'
            ? '工具调用完成'
            : update.status === 'cancelled'
              ? '工具调用已取消'
              : '工具调用失败',
        detail: stringifyDetail(update.output),
        tone: failed ? 'danger' : update.status === 'completed' ? 'success' : 'default',
      };
    }
    case 'file_diff':
      return {
        icon: <FileDiff />,
        title: `文件变更：${update.filePath}`,
        tone: 'accent',
      };
    case 'permission_requested':
      return {
        icon: <ShieldAlert />,
        title: `请求权限：${update.title}`,
        detail: `请求编号 ${String(update.requestId)}`,
        tone: 'accent',
      };
    case 'turn_completed':
      return {
        icon: <Flag />,
        title: `本轮结束${update.stopReason ? `（${update.stopReason}）` : ''}`,
        tone: 'success',
      };
    case 'error':
      return {
        icon: <TriangleAlert />,
        title: `错误：${update.message}`,
        detail: update.code !== undefined ? `错误码 ${update.code}` : undefined,
        tone: 'danger',
      };
    case 'commands_updated':
      return {
        icon: <Braces />,
        title: `可用命令已更新（${update.commands.length} 项）`,
        tone: 'default',
      };
    case 'usage_updated':
      return {
        icon: <Braces />,
        title: `上下文用量：${update.used} / ${update.size}`,
        tone: 'default',
      };
    case 'config_updated':
      return {
        icon: <Braces />,
        title: '会话配置已更新',
        tone: 'default',
      };
    case 'raw':
      return {
        icon: <Braces />,
        title: `原始更新：${update.updateType}`,
        detail: stringifyDetail(update.data),
        tone: 'default',
      };
  }
}

export function UpdateTraceLine({ update }: { update: AcpNormalizedUpdate }) {
  if (update.kind === 'assistant_delta' || isProtocolNoiseUpdate(update)) {
    return null;
  }
  const description = describeUpdate(update);
  return (
    <TraceLine
      icon={description.icon}
      title={description.title}
      detail={description.detail}
      tone={description.tone}
      timestamp={formatClockTime(update.timestamp)}
    />
  );
}

/**
 * 将流式帧拆分为「助手正文」与「可折叠轨迹行」，供对话与执行流复用。
 */
export function splitStream(updates: AcpNormalizedUpdate[]): {
  assistantText: string;
  traceUpdates: AcpNormalizedUpdate[];
} {
  const textParts: string[] = [];
  const traceUpdates: AcpNormalizedUpdate[] = [];
  for (const update of updates) {
    if (update.kind === 'assistant_delta') {
      textParts.push(update.text);
    } else if (!isProtocolNoiseUpdate(update)) {
      traceUpdates.push(update);
    }
  }
  return { assistantText: textParts.join(''), traceUpdates };
}

const TRACE_KINDS = new Set(['thinking', 'tool', 'file_diff', 'permission', 'error']);

function isDisplayableTraceItem(item: unknown): item is CoordinatorTraceItem {
  if (!item || typeof item !== 'object') return false;
  const kind = (item as { kind?: unknown }).kind;
  return typeof kind === 'string' && TRACE_KINDS.has(kind);
}

function mergeAdjacentThinking(items: CoordinatorTraceItem[]): CoordinatorTraceItem[] {
  const result: CoordinatorTraceItem[] = [];
  for (const item of items) {
    if (!isDisplayableTraceItem(item)) continue;
    const last = result[result.length - 1];
    if (item.kind === 'thinking' && last && last.kind === 'thinking') {
      result[result.length - 1] = {
        ...last,
        text: last.text + item.text,
        updatedAt: item.updatedAt,
      };
      continue;
    }
    result.push(item);
  }
  return result;
}

/** 生成简练的聚合执行轨迹摘要（数字由外层使用 tabular-nums 渲染）。 */
export function summarizeTraceItems(items: CoordinatorTraceItem[]): string {
  let hasThinking = false;
  let tools = 0;
  let fileDiffs = 0;
  let permissions = 0;
  let errors = 0;
  for (const item of items) {
    if (!isDisplayableTraceItem(item)) continue;
    switch (item.kind) {
      case 'thinking':
        if (item.text.trim().length > 0) hasThinking = true;
        break;
      case 'tool':
        tools += 1;
        break;
      case 'file_diff':
        fileDiffs += 1;
        break;
      case 'permission':
        permissions += 1;
        break;
      case 'error':
        errors += 1;
        break;
    }
  }
  const parts: string[] = [];
  if (hasThinking) parts.push('思考');
  if (tools > 0) parts.push(`${tools} 次工具调用`);
  if (fileDiffs > 0) parts.push(`${fileDiffs} 次文件变更`);
  if (permissions > 0) parts.push(`${permissions} 次权限申请`);
  if (errors > 0) parts.push(`${errors} 条错误`);
  return parts.length > 0 ? parts.join(' · ') : '暂无轨迹';
}

function formatIoValue(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    const serialized = JSON.stringify(value, null, 2);
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

function TraceThinkingBlock({ item }: { item: Extract<CoordinatorTraceItem, { kind: 'thinking' }> }) {
  return (
    <div className="flex items-start gap-2 px-2.5 py-2 text-[11px]" data-testid="trace-thinking">
      <Brain className="mt-0.5 size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center gap-2 text-[10px] font-medium text-muted-foreground">
          <span>思考</span>
          <span className="font-mono tabular-nums">{formatClockTime(item.updatedAt)}</span>
        </div>
        <div className="max-h-48 overflow-y-auto sb-scroll pr-1 text-[11px] leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
          {item.text}
        </div>
      </div>
    </div>
  );
}

const TOOL_STATUS_META = {
  running: {
    label: '执行中',
    toneClass: 'text-accent-text',
    icon: <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />,
  },
  completed: {
    label: '已完成',
    toneClass: 'text-success',
    icon: <CheckCircle2 className="size-3.5" aria-hidden="true" />,
  },
  failed: {
    label: '失败',
    toneClass: 'text-destructive',
    icon: <XCircle className="size-3.5" aria-hidden="true" />,
  },
  cancelled: {
    label: '已取消',
    toneClass: 'text-muted-foreground',
    icon: <Ban className="size-3.5" aria-hidden="true" />,
  },
} as const;

function TraceToolRow({ item }: { item: Extract<CoordinatorTraceItem, { kind: 'tool' }> }) {
  const [expanded, setExpanded] = React.useState(false);
  const meta = TOOL_STATUS_META[item.status] ?? TOOL_STATUS_META.cancelled;
  const durationMs =
    item.completedAt !== undefined
      ? Date.parse(item.completedAt) - Date.parse(item.startedAt)
      : Number.NaN;
  const durationLabel = Number.isFinite(durationMs) && durationMs >= 0 ? formatDurationMs(durationMs) : undefined;
  const hasIo = item.input !== undefined || item.output !== undefined;

  return (
    <div className="px-2.5 py-2 text-[11px]" data-testid={`trace-tool-${item.toolCallId}`}>
      <div className="flex items-start gap-2">
        <span className={cn('mt-0.5 shrink-0 [&_svg]:size-3.5', meta.toneClass)}>{meta.icon}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-foreground">调用工具：{item.title || item.toolCallId}</span>
            {item.toolKind && (
              <span className="rounded-sm border border-border bg-muted/60 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                {item.toolKind}
              </span>
            )}
            <span className={cn('text-[10px] font-medium', meta.toneClass)}>{meta.label}</span>
            {durationLabel && (
              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                耗时 {durationLabel}
              </span>
            )}
          </div>
          {hasIo && (
            <>
              <button
                type="button"
                onClick={() => setExpanded((previous) => !previous)}
                aria-expanded={expanded}
                data-testid={`trace-tool-toggle-${item.toolCallId}`}
                className="mt-1 inline-flex items-center gap-1 rounded-sm text-[10px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronRight
                  className={cn(
                    'size-3 transition-transform duration-200 motion-reduce:transition-none',
                    expanded ? 'rotate-90' : 'rotate-0',
                  )}
                  aria-hidden="true"
                />
                {expanded ? '收起入参与出参' : '查看入参与出参'}
              </button>
              {expanded && (
                <div
                  className="mt-1.5 flex flex-col gap-1.5"
                  data-testid={`trace-tool-io-${item.toolCallId}`}
                >
                  {item.input !== undefined && (
                    <div>
                      <div className="mb-0.5 text-[10px] font-medium text-muted-foreground">入参</div>
                      <pre className="max-h-40 overflow-auto sb-scroll rounded-sm border border-border bg-muted/40 p-1.5 font-mono text-[10px] leading-relaxed break-all whitespace-pre-wrap text-foreground">
                        {formatIoValue(item.input)}
                      </pre>
                    </div>
                  )}
                  {item.output !== undefined && (
                    <div>
                      <div className="mb-0.5 text-[10px] font-medium text-muted-foreground">出参</div>
                      <pre className="max-h-40 overflow-auto sb-scroll rounded-sm border border-border bg-muted/40 p-1.5 font-mono text-[10px] leading-relaxed break-all whitespace-pre-wrap text-foreground">
                        {formatIoValue(item.output)}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export interface CoalescedTraceListProps {
  items: CoordinatorTraceItem[];
  className?: string;
  emptyText?: string;
}

/**
 * 聚合后的结构化轨迹列表：连续思考合并为单段、工具调用按 callId 配对并折叠入参出参。
 * 天然只消费 CoordinatorTraceItem，不会渲染任何协议噪音原始 JSON。
 */
export function CoalescedTraceList({
  items,
  className,
  emptyText = '暂无执行轨迹',
}: CoalescedTraceListProps) {
  const displayItems = React.useMemo(() => mergeAdjacentThinking(items), [items]);

  if (displayItems.length === 0) {
    return (
      <div
        className={cn('px-3 py-4 text-center text-[11px] text-muted-foreground', className)}
        data-testid="coalesced-trace-list"
      >
        {emptyText}
      </div>
    );
  }

  return (
    <div className={cn('divide-y divide-border', className)} data-testid="coalesced-trace-list">
      {displayItems.map((item) => {
        switch (item.kind) {
          case 'thinking':
            return <TraceThinkingBlock key={item.id} item={item} />;
          case 'tool':
            return <TraceToolRow key={item.id} item={item} />;
          case 'file_diff':
            return (
              <TraceLine
                key={item.id}
                icon={<FileDiff />}
                title={`文件变更：${item.filePath}`}
                tone="accent"
                timestamp={formatClockTime(item.timestamp)}
              />
            );
          case 'permission':
            return (
              <TraceLine
                key={item.id}
                icon={<ShieldAlert />}
                title={`请求权限：${item.title}`}
                detail={`请求编号 ${String(item.requestId)}`}
                tone="accent"
                timestamp={formatClockTime(item.timestamp)}
              />
            );
          case 'error':
            return (
              <TraceLine
                key={item.id}
                icon={<TriangleAlert />}
                title={`错误：${item.message}`}
                detail={item.code !== undefined ? `错误码 ${item.code}` : undefined}
                tone="danger"
                timestamp={formatClockTime(item.timestamp)}
              />
            );
        }
      })}
    </div>
  );
}
