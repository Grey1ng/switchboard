import { useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ArrowLeft, ArrowRight, CheckCircle2, Terminal } from 'lucide-react';
import { Button } from '@site/components/ui/button';
import { Badge } from '@site/components/ui/badge';
import { copies } from '@site/data/content';
import { useSite } from '@site/lib/site-state';
import { cn } from '@site/lib/utils';

export function DispatchLoopDemo() {
  const { lang } = useSite();
  const copy = copies[lang].home;
  const [active, setActive] = useState(0);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const steps = copy.loopSteps;
  const current = steps[active] ?? steps[0];
  if (!current) return null;

  function selectStep(index: number, focus = false) {
    const next = (index + steps.length) % steps.length;
    setActive(next);
    if (focus) tabRefs.current[next]?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const focusedIdx = tabRefs.current.findIndex((el) => el !== null && el === document.activeElement);
    const base = focusedIdx >= 0 ? focusedIdx : active;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      selectStep(base + 1, true);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      selectStep(base - 1, true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectStep(0, true);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectStep(steps.length - 1, true);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div
        role="tablist"
        aria-label={copy.loopTitle}
        onKeyDown={onKeyDown}
        className="grid grid-cols-2 gap-2 sm:grid-cols-5 lg:grid-cols-1"
      >
        {steps.map((step, idx) => {
          const selected = idx === active;
          return (
            <button
              key={step.id}
              ref={(el) => {
                tabRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              id={`loop-tab-${step.id}`}
              aria-selected={selected}
              aria-controls="loop-panel"
              tabIndex={selected ? 0 : -1}
              data-testid={`loop-step-${step.id}`}
              onClick={() => selectStep(idx)}
              className={cn(
                'flex min-h-11 items-center gap-3 rounded-lg border px-3.5 py-3 text-left text-sm font-medium transition-colors cursor-pointer',
                selected
                  ? 'border-primary/30 bg-card text-foreground ring-1 ring-border'
                  : 'border-border bg-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground',
              )}
            >
              <span
                className={cn(
                  'flex size-7 shrink-0 items-center justify-center rounded-md font-mono text-xs font-semibold',
                  selected
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted text-muted-foreground',
                )}
              >
                {idx + 1}
              </span>
              <span>{step.label}</span>
            </button>
          );
        })}
      </div>

      <div
        id="loop-panel"
        role="tabpanel"
        aria-labelledby={`loop-tab-${current.id}`}
        data-testid="loop-detail-panel"
        className="grid gap-6 lg:grid-cols-2 lg:items-stretch"
      >
        <div className="flex flex-col justify-between rounded-lg border border-border bg-card p-6">
          <div className="flex flex-col gap-3">
            <Badge variant="accent" className="font-mono">
              {current.id}
            </Badge>
            <h3 className="text-xl font-semibold leading-snug">{current.title}</h3>
            <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">{current.body}</p>
          </div>
          <div className="mt-6 flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => selectStep(active - 1)}
              aria-label={copy.loopPrev}
            >
              <ArrowLeft />
              {copy.loopPrev}
            </Button>
            <Button
              type="button"
              variant="secondary"
              className="min-h-11"
              onClick={() => selectStep(active + 1)}
              aria-label={copy.loopNext}
            >
              {copy.loopNext}
              <ArrowRight />
            </Button>
          </div>
        </div>

        <div className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-code-bg">
          <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <Terminal className="size-4 text-muted-foreground" />
              <span>{current.artifactTitle}</span>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <CheckCircle2 className="size-3.5 text-success" />
              {copy.loopArtifactLabel}
            </span>
          </div>
          <ul className="flex flex-1 flex-col gap-3 p-5 font-mono text-xs leading-relaxed text-foreground sm:text-sm">
            {current.lines.map((line) => (
              <li key={line} className="break-words rounded-md bg-card/60 px-3.5 py-2.5">
                {line}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
