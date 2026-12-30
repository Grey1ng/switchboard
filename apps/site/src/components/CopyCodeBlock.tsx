import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@site/components/ui/button';
import { copies } from '@site/data/content';
import { useSite } from '@site/lib/site-state';
import { cn } from '@site/lib/utils';

function fallbackCopy(text: string) {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand?.('copy');
    document.body.removeChild(textarea);
  } catch {
    // best-effort fallback
  }
}

export function CopyCodeBlock({
  code,
  label,
  wrap = false,
  className,
}: {
  code: string;
  label?: string;
  wrap?: boolean;
  className?: string;
}) {
  const { lang } = useSite();
  const common = copies[lang].common;
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        fallbackCopy(code);
      }
    } catch {
      fallbackCopy(code);
    }
    setCopied(true);
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div
      className={cn('min-w-0 overflow-hidden rounded-lg border border-code-border bg-code-bg', className)}
    >
      <div className="flex items-center justify-between gap-2 border-b border-code-border px-3 py-1.5 sm:px-4">
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
          {label ?? 'shell'}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-11 min-w-11 shrink-0"
          aria-label={copied ? common.copied : common.copy}
          onClick={handleCopy}
        >
          {copied ? <Check className="text-success" /> : <Copy />}
          <span className={copied ? 'text-success' : undefined}>
            {copied ? common.copied : common.copy}
          </span>
        </Button>
      </div>
      <pre
        className={cn(
          'min-w-0 max-w-full p-3 text-xs leading-relaxed text-foreground sm:p-4 sm:text-sm',
          wrap ? 'whitespace-pre-wrap break-all' : 'overflow-x-auto',
        )}
      >
        <code>{code}</code>
      </pre>
      <span className="sr-only" role="status" aria-live="polite">
        {copied ? common.copied : ''}
      </span>
    </div>
  );
}
