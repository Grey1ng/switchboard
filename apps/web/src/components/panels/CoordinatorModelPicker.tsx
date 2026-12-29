import * as React from 'react';
import type { ProviderModelOption, ReasoningEffort } from '@switchboard/contracts';
import { Check, ChevronDown, Cpu, Lock, RefreshCw, Sparkles } from 'lucide-react';
import { REASONING_EFFORT_LABELS } from '@/lib/labels';
import { creditShortLabel, formatScore } from '@/lib/model-catalog';
import { ReasoningEffortSlider } from '@/components/ui/reasoning-effort-slider';
import { cn } from '@/lib/utils';

export interface CoordinatorModelPickerProps {
  providerShort: string;
  activeModelId: string;
  activeModelName: string;
  selectedEffort: ReasoningEffort | undefined;
  supportedEfforts: ReasoningEffort[];
  catalogModels: ProviderModelOption[];
  catalogLoading: boolean;
  switching: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  focusTarget?: 'list' | 'effort';
  onSelectModel: (modelId: string) => void;
  onSelectEffort: (effort: ReasoningEffort) => void;
  onRefreshCatalog: () => void;
}

function modelRankScoreLabel(model: ProviderModelOption): string | undefined {
  if (model.aihotRank !== undefined && model.aihotScore !== undefined) {
    return `#${model.aihotRank} · ${formatScore(model.aihotScore)}分`;
  }
  if (model.aihotRank !== undefined) return `#${model.aihotRank}`;
  if (model.aihotScore !== undefined) return `${formatScore(model.aihotScore)}分`;
  return undefined;
}

export function CoordinatorModelPicker({
  providerShort,
  activeModelId,
  activeModelName,
  selectedEffort,
  supportedEfforts,
  catalogModels,
  catalogLoading,
  switching,
  open,
  onOpenChange,
  focusTarget = 'list',
  onSelectModel,
  onSelectEffort,
  onRefreshCatalog,
}: CoordinatorModelPickerProps) {
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const listboxRef = React.useRef<HTMLDivElement | null>(null);
  const sliderRef = React.useRef<HTMLDivElement | null>(null);
  const optionRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const [highlightedId, setHighlightedId] = React.useState<string | null>(null);

  const options = React.useMemo<ProviderModelOption[]>(() => {
    if (catalogModels.length === 0) return [];
    if (activeModelId && !catalogModels.some((model) => model.id === activeModelId)) {
      return [
        {
          id: activeModelId,
          name: activeModelId,
          locked: false,
          recommendedDefaultAllowed: true,
        },
        ...catalogModels,
      ];
    }
    return catalogModels;
  }, [catalogModels, activeModelId]);

  React.useEffect(() => {
    if (!open) return;
    const initial =
      options.find((model) => model.id === activeModelId && !model.locked) ??
      options.find((model) => !model.locked);
    setHighlightedId(initial?.id ?? null);
    const timer = window.setTimeout(() => {
      if (focusTarget === 'effort') {
        sliderRef.current?.focus();
        return;
      }
      if (initial) {
        optionRefs.current.get(initial.id)?.focus();
      } else {
        listboxRef.current?.focus();
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, focusTarget, options, activeModelId]);

  React.useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current && !rootRef.current.contains(target)) {
        onOpenChange(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onOpenChange(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onOpenChange]);

  const focusOptionByOffset = (offset: 1 | -1) => {
    const unlocked = options.filter((model) => !model.locked);
    if (unlocked.length === 0) return;
    const currentIndex = unlocked.findIndex((model) => model.id === highlightedId);
    const nextIndex =
      currentIndex === -1
        ? 0
        : (currentIndex + offset + unlocked.length) % unlocked.length;
    const next = unlocked[nextIndex];
    if (!next) return;
    setHighlightedId(next.id);
    optionRefs.current.get(next.id)?.focus();
  };

  const handleModelClick = (model: ProviderModelOption) => {
    if (model.locked) return;
    onSelectModel(model.id);
    onOpenChange(false);
  };

  const handleListboxKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusOptionByOffset(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusOptionByOffset(-1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const targetOption =
        options.find(
          (model) =>
            event.target instanceof HTMLElement &&
            optionRefs.current.get(model.id) === event.target,
        ) ?? options.find((model) => model.id === highlightedId);
      if (targetOption && !targetOption.locked) handleModelClick(targetOption);
    }
  };

  const triggerModelLabel =
    catalogLoading
      ? '正在加载模型目录…'
      : activeModelName || activeModelId || '未探测到模型';
  const activeEffortLabel = selectedEffort ? REASONING_EFFORT_LABELS[selectedEffort] : '未配置';

  return (
    <>
      <div ref={rootRef} className="relative flex min-w-0 items-center">
        <button
          ref={triggerRef}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label="选择总控模型与思考强度"
          data-testid="coordinator-model-picker-trigger"
          data-model={activeModelId}
          data-effort={selectedEffort ?? ''}
          onClick={() => onOpenChange(!open)}
          className="inline-flex h-7 max-w-[280px] min-w-0 items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
        >
          <Cpu className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-foreground/90">{triggerModelLabel}</span>
          {supportedEfforts.length > 0 && selectedEffort && (
            <>
              <span className="shrink-0 text-muted-foreground/50" aria-hidden="true">
                ·
              </span>
              <span className="shrink-0">{activeEffortLabel}</span>
            </>
          )}
          <ChevronDown
            className={cn(
              'size-3 shrink-0 text-muted-foreground transition-transform',
              open && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </button>

        {open && (
          <div
            role="dialog"
            aria-label="模型与思考强度"
            data-testid="coordinator-model-popover"
            className="absolute bottom-full left-0 z-50 mb-2 w-[340px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-lg"
          >
            <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-muted-foreground">模型</span>
                <span className="font-mono text-[10px] text-muted-foreground/75">
                  {providerShort}
                </span>
              </div>
              <button
                type="button"
                data-testid="model-picker-refresh"
                aria-label="重新探测本机可用模型"
                title="重新探测本机可用模型"
                disabled={catalogLoading}
                onClick={() => onRefreshCatalog()}
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              >
                <RefreshCw
                  className={cn('size-3.5', catalogLoading && 'animate-spin')}
                  aria-hidden="true"
                />
              </button>
            </div>

            <div
              ref={listboxRef}
              role="listbox"
              aria-label="可用模型列表"
              tabIndex={-1}
              onKeyDown={handleListboxKeyDown}
              className="max-h-64 overflow-y-auto sb-scroll flex flex-col gap-0.5 p-1.5"
            >
              {catalogModels.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2.5 px-3 py-6 text-center">
                  <span className="text-xs text-muted-foreground">
                    暂未探测到本机可用模型
                  </span>
                  <button
                    type="button"
                    onClick={() => onRefreshCatalog()}
                    disabled={catalogLoading}
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  >
                    <RefreshCw
                      className={cn('size-3', catalogLoading && 'animate-spin')}
                      aria-hidden="true"
                    />
                    重新探测
                  </button>
                </div>
              ) : (
                options.map((model) => {
                  const selected = model.id === activeModelId;
                  const rankScore = modelRankScoreLabel(model);
                  const credit = creditShortLabel(model);
                  return (
                    <button
                      key={model.id}
                      ref={(node) => {
                        if (node) optionRefs.current.set(model.id, node);
                        else optionRefs.current.delete(model.id);
                      }}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={model.locked}
                      data-testid={`model-option-${model.id}`}
                      onFocus={() => setHighlightedId(model.id)}
                      onClick={() => handleModelClick(model)}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        selected
                          ? 'bg-accent text-accent-foreground'
                          : 'text-foreground hover:bg-accent/65',
                        model.locked && 'cursor-not-allowed opacity-50',
                      )}
                    >
                      <Sparkles
                        className={cn(
                          'size-3.5 shrink-0',
                          selected ? 'text-foreground' : 'text-muted-foreground',
                        )}
                        aria-hidden="true"
                      />
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium">{model.name}</span>
                        {rankScore && (
                          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                            {rankScore}
                          </span>
                        )}
                        {credit && (
                          <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                            {credit}
                          </span>
                        )}
                      </span>
                      {model.locked && (
                        <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                          <Lock className="size-3" aria-hidden="true" />
                          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px]">
                            已锁定
                          </span>
                        </span>
                      )}
                      <span className="flex size-4 shrink-0 items-center justify-center">
                        {selected && !model.locked && (
                          <Check className="size-3.5 text-foreground" aria-hidden="true" />
                        )}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            <div
              data-testid="coordinator-effort-section"
              className="border-t border-border bg-muted/35 px-3.5 py-3"
            >
              <ReasoningEffortSlider
                ref={sliderRef}
                efforts={supportedEfforts}
                value={selectedEffort}
                onChange={onSelectEffort}
                disabled={switching}
                label="思考强度"
                currentLabelTestId="coordinator-effort-current"
                testId="coordinator-effort-slider"
                optionTestIdPrefix="effort-option"
              />
            </div>
          </div>
        )}
      </div>

      {!catalogLoading && catalogModels.length === 0 && (
        <button
          type="button"
          onClick={() => onRefreshCatalog()}
          data-testid="coordinator-refresh-catalog"
          title="探测本机 CLI 可用模型"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5"
        >
          <RefreshCw aria-hidden="true" />
          探测模型
        </button>
      )}
    </>
  );
}
