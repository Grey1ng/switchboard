import * as React from 'react';
import { cn } from '@/lib/utils';

export function Item({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="item"
      className={cn(
        'flex items-start gap-2.5 rounded-md border border-border bg-card p-2.5 text-card-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function ItemMedia({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="item-media"
      className={cn(
        'flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground [&_svg]:size-4',
        className,
      )}
      {...props}
    />
  );
}

export function ItemContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="item-content"
      className={cn('flex min-w-0 flex-1 flex-col gap-1', className)}
      {...props}
    />
  );
}

export function ItemTitle({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="item-title"
      className={cn('text-xs font-medium text-foreground', className)}
      {...props}
    />
  );
}

export function ItemDescription({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="item-description"
      className={cn('text-[11px] leading-relaxed text-muted-foreground', className)}
      {...props}
    />
  );
}

export function ItemActions({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="item-actions"
      className={cn('flex shrink-0 flex-wrap items-center justify-end gap-1.5', className)}
      {...props}
    />
  );
}
