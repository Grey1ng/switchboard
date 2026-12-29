import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const bubbleVariants = cva('break-words whitespace-pre-wrap', {
  variants: {
    variant: {
      user: 'max-w-[82%] rounded-2xl bg-secondary px-4 py-2.5 text-sm leading-relaxed text-secondary-foreground',
      assistant:
        'w-full max-w-none rounded-none border-0 bg-transparent px-0 py-0 text-sm leading-[1.7] text-foreground',
      system: 'rounded-xl border border-destructive/25 bg-destructive/8 px-3.5 py-2.5 text-xs text-destructive',
    },
  },
  defaultVariants: {
    variant: 'assistant',
  },
});

export interface BubbleProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof bubbleVariants> {}

export function Bubble({ className, variant, ...props }: BubbleProps) {
  return (
    <div
      data-slot="bubble"
      data-variant={variant ?? 'assistant'}
      className={cn(bubbleVariants({ variant }), className)}
      {...props}
    />
  );
}
