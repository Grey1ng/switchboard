import * as React from 'react';
import * as CollapsiblePrimitive from '@radix-ui/react-collapsible';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

export function Trace({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="trace"
      className={cn('rounded-xl border border-border bg-card', className)}
      {...props}
    />
  );
}

export interface TraceCollapsibleProps extends React.HTMLAttributes<HTMLDivElement> {
  title: string;
  icon?: React.ReactNode;
  meta?: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function TraceCollapsible({
  title,
  icon,
  meta,
  defaultOpen = false,
  open,
  onOpenChange,
  className,
  children,
  ...props
}: TraceCollapsibleProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isControlled = open !== undefined;
  const expanded = isControlled ? open : uncontrolledOpen;

  const handleOpenChange = React.useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  return (
    <CollapsiblePrimitive.Root
      open={expanded}
      onOpenChange={handleOpenChange}
      className={cn('min-w-0', className)}
      {...props}
    >
      <CollapsiblePrimitive.Trigger
        data-slot="trace-trigger"
        className="group/trace-trigger inline-flex w-full items-center gap-1.5 rounded-md py-1 text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="shrink-0 [&_svg]:size-3.5" aria-hidden="true">
          {icon ?? <ChevronRight className="size-3.5" />}
        </span>
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {meta && (
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
            {meta}
          </span>
        )}
        <ChevronDown
          className="size-3.5 shrink-0 -rotate-90 text-muted-foreground transition-transform duration-200 group-data-[state=open]/trace-trigger:rotate-0 motion-reduce:transition-none"
          aria-hidden="true"
        />
      </CollapsiblePrimitive.Trigger>
      <CollapsiblePrimitive.Content
        forceMount
        hidden={!expanded}
        data-slot="trace-content"
        className="mt-1.5 ml-1.5 border-l border-border pl-3"
      >
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}

export interface TraceLineProps extends React.HTMLAttributes<HTMLDivElement> {
  icon?: React.ReactNode;
  title: string;
  detail?: React.ReactNode;
  timestamp?: string;
  tone?: 'default' | 'success' | 'danger' | 'accent';
}

const toneClass: Record<NonNullable<TraceLineProps['tone']>, string> = {
  default: 'text-muted-foreground',
  success: 'text-success',
  danger: 'text-destructive',
  accent: 'text-accent-text',
};

export function TraceLine({
  icon,
  title,
  detail,
  timestamp,
  tone = 'default',
  className,
  ...props
}: TraceLineProps) {
  return (
    <div
      data-slot="trace-line"
      className={cn('flex items-start gap-2 py-1.5 text-[11px]', className)}
      {...props}
    >
      <span className={cn('mt-0.5 shrink-0 [&_svg]:size-3.5', toneClass[tone])} aria-hidden="true">
        {icon ?? <ChevronRight className="size-3.5" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-foreground">{title}</div>
        {detail && (
          <div className="mt-0.5 break-all whitespace-pre-wrap font-mono text-[10px] leading-relaxed text-muted-foreground">
            {detail}
          </div>
        )}
      </div>
      {timestamp && (
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">{timestamp}</span>
      )}
    </div>
  );
}

export function TraceStatus({
  tone = 'default',
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & { tone?: TraceLineProps['tone'] }) {
  return (
    <span
      className={cn('inline-flex items-center gap-1 text-[10px] font-medium', toneClass[tone ?? 'default'], className)}
      {...props}
    />
  );
}
