import type {
  AgentRuntimeKind,
  CliProviderId,
  ExternalBridgeTaskStatus,
  RunStatus,
  TaskStatus,
} from '@switchboard/contracts';
import { Badge } from '@/components/ui/badge';
import {
  BRIDGE_TASK_STATUS_LABELS,
  RUN_STATUS_LABELS,
  RUNTIME_KIND_LABELS,
  TASK_STATUS_LABELS,
  TONE_DOT_CLASS,
  getProviderLabel,
  getProviderShort,
  runStatusTone,
  taskStatusTone,
  type StatusTone,
} from '@/lib/labels';
import { cn } from '@/lib/utils';

export function StatusDot({
  tone = 'muted',
  pulse = false,
  className,
}: {
  tone?: StatusTone;
  pulse?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-block size-1.5 shrink-0 rounded-full',
        TONE_DOT_CLASS[tone],
        pulse && 'animate-pulse',
        className,
      )}
    />
  );
}

const taskBadgeVariant: Record<StatusTone, 'secondary' | 'accent' | 'success' | 'destructive'> = {
  muted: 'secondary',
  accent: 'accent',
  success: 'success',
  danger: 'destructive',
};

export function TaskStatusBadge({ status }: { status: TaskStatus }) {
  const tone = taskStatusTone(status);
  return (
    <Badge variant={taskBadgeVariant[tone]} data-status={status}>
      <StatusDot tone={tone} pulse={status === 'RUNNING'} />
      {TASK_STATUS_LABELS[status]}
    </Badge>
  );
}

export function RunStatusBadge({ status }: { status: RunStatus }) {
  const tone = runStatusTone(status);
  return (
    <Badge variant={taskBadgeVariant[tone]} data-run-status={status}>
      <StatusDot tone={tone} pulse={status === 'ACTIVE'} />
      {RUN_STATUS_LABELS[status]}
    </Badge>
  );
}

export function ProviderTag({
  providerId,
  displayName,
  className,
}: {
  providerId: CliProviderId;
  displayName?: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex max-w-28 shrink-0 items-center overflow-hidden rounded-sm border border-border bg-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground',
        className,
      )}
      title={
        displayName?.trim()
          ? displayName
          : providerId.startsWith('api:')
            ? `直连 API 渠道 ${getProviderShort(providerId)}`
            : getProviderLabel(providerId)
      }
    >
      <span className="truncate">
        {displayName?.trim() ? displayName : getProviderShort(providerId)}
      </span>
    </span>
  );
}

const runtimeKindBadgeVariant: Record<
  AgentRuntimeKind,
  'accent' | 'secondary' | 'outline' | 'success'
> = {
  'acp-cli': 'accent',
  'headless-cli': 'secondary',
  'client-bridge': 'outline',
  'api-agent': 'success',
};

export function RuntimeKindBadge({
  runtimeKind,
  className,
}: {
  runtimeKind: AgentRuntimeKind;
  className?: string;
}) {
  return (
    <Badge
      variant={runtimeKindBadgeVariant[runtimeKind] ?? 'outline'}
      className={className}
      data-testid="runtime-kind-badge"
      data-runtime-kind={runtimeKind}
    >
      {RUNTIME_KIND_LABELS[runtimeKind] ?? runtimeKind}
    </Badge>
  );
}

const bridgeStatusTone: Record<ExternalBridgeTaskStatus, StatusTone> = {
  AWAITING_CLAIM: 'accent',
  CLAIMED: 'success',
  SUBMITTED: 'success',
  CLOSED: 'muted',
};

export function BridgeStatusBadge({ status }: { status: ExternalBridgeTaskStatus }) {
  const tone = bridgeStatusTone[status];
  return (
    <Badge
      variant={taskBadgeVariant[tone]}
      data-bridge-status={status}
      data-testid="bridge-status-badge"
    >
      <StatusDot tone={tone} pulse={status === 'CLAIMED'} />
      {BRIDGE_TASK_STATUS_LABELS[status]}
    </Badge>
  );
}
