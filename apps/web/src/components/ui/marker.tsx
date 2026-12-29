import * as React from 'react';
import { cn } from '@/lib/utils';

export interface MarkerProps extends React.HTMLAttributes<HTMLDivElement> {
  label: string;
  timestamp?: string;
  icon?: React.ReactNode;
}

export function Marker({ label, timestamp, icon, className, ...props }: MarkerProps) {
  return (
    <div
      data-slot="marker"
      role="separator"
      className={cn('flex items-center gap-2 py-1 text-[10px] text-muted-foreground', className)}
      {...props}
    >
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
      <span className="inline-flex items-center gap-1 font-medium whitespace-nowrap">
        {icon && <span className="[&_svg]:size-3" aria-hidden="true">{icon}</span>}
        {label}
        {timestamp && <span className="font-mono text-muted-foreground/80">{timestamp}</span>}
      </span>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  );
}
