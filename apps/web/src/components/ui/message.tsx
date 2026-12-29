import * as React from 'react';
import { cn } from '@/lib/utils';

export function Message({
  className,
  align = 'start',
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { align?: 'start' | 'end' }) {
  return (
    <div
      data-slot="message"
      data-align={align}
      className={cn(
        'group/message flex w-full gap-2',
        align === 'end' ? 'flex-row-reverse' : 'flex-row',
        className,
      )}
      {...props}
    />
  );
}

export function MessageAvatar({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="message-avatar"
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-3.5',
        className,
      )}
      {...props}
    />
  );
}

export function MessageContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="message-content"
      className={cn('flex min-w-0 flex-1 flex-col gap-1.5', className)}
      {...props}
    />
  );
}

export function MessageHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="message-header"
      className={cn('flex items-center gap-2 text-[11px] text-muted-foreground', className)}
      {...props}
    />
  );
}
