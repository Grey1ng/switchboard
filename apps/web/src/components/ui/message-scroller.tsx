import * as React from 'react';
import { ArrowDown } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface MessageScrollerProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 内容变化标识（如消息数量或最后一条内容长度），用于触发自动吸底 */
  contentKey?: string | number;
}

/**
 * 消息滚筒：默认自动吸底，用户向上翻阅时不抢滚动，出现「回到底部」按钮。
 */
export function MessageScroller({
  className,
  children,
  contentKey,
  ...props
}: MessageScrollerProps) {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const stickRef = React.useRef(true);
  const [atBottom, setAtBottom] = React.useState(true);

  const scrollToBottom = React.useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickRef.current = true;
    setAtBottom(true);
  }, []);

  const handleScroll = React.useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const bottom = distance < 32;
    stickRef.current = bottom;
    setAtBottom(bottom);
  }, []);

  React.useEffect(() => {
    if (stickRef.current) {
      const el = containerRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [contentKey]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        data-slot="message-scroller"
        className={cn('min-h-0 flex-1 overflow-y-auto sb-scroll', className)}
        {...props}
      >
        {children}
      </div>
      {!atBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute right-3 bottom-3 inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground shadow-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="回到底部"
        >
          <ArrowDown className="size-3" aria-hidden="true" />
          回到底部
        </button>
      )}
    </div>
  );
}
