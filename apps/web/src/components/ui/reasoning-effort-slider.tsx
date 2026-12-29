import * as React from 'react';
import type { ReasoningEffort } from '@switchboard/contracts';
import { REASONING_EFFORT_LABELS, REASONING_EFFORT_ORDER } from '@/lib/labels';
import { cn } from '@/lib/utils';

const EFFORT_SHORT_LABELS: Record<ReasoningEffort, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
};

const TRACK_PADDING_PX = 14;

export interface ReasoningEffortSliderProps {
  efforts: ReasoningEffort[];
  value: ReasoningEffort | undefined;
  onChange: (effort: ReasoningEffort) => void;
  disabled?: boolean;
  id?: string;
  testId?: string;
  currentLabelTestId?: string;
  optionTestIdPrefix?: string;
  label?: string;
  showHeader?: boolean;
  emptyText?: string;
  className?: string;
}

interface DotParticle {
  offsetX: number;
  yRatio: number;
  radius: number;
  speed: number;
  alpha: number;
}

interface StarGlint {
  offsetX: number;
  yRatio: number;
  size: number;
  speed: number;
  phase: number;
}

function createSeededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildParticles(): { dots: DotParticle[]; stars: StarGlint[] } {
  const rand = createSeededRandom(20261228);
  const dots: DotParticle[] = Array.from({ length: 26 }, () => ({
    offsetX: rand(),
    yRatio: 0.18 + rand() * 0.64,
    radius: 0.7 + rand() * 0.65,
    speed: 16 + rand() * 26,
    alpha: 0.45 + rand() * 0.5,
  }));
  const stars: StarGlint[] = Array.from({ length: 4 }, () => ({
    offsetX: rand(),
    yRatio: 0.24 + rand() * 0.52,
    size: 2.6 + rand() * 1.8,
    speed: 20 + rand() * 18,
    phase: rand() * Math.PI * 2,
  }));
  return { dots, stars };
}

function parseColorLuminance(raw: string): number | null {
  const value = raw.trim();
  const hexMatch = /^#([0-9a-f]{6})$/iu.exec(value);
  if (hexMatch) {
    const hex = hexMatch[1]!;
    const r = parseInt(hex.slice(0, 2), 16) / 255;
    const g = parseInt(hex.slice(2, 4), 16) / 255;
    const b = parseInt(hex.slice(4, 6), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const rgbMatch = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/iu.exec(value);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]) / 255;
    const g = Number(rgbMatch[2]) / 255;
    const b = Number(rgbMatch[3]) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

export const ReasoningEffortSlider = React.forwardRef<
  HTMLDivElement,
  ReasoningEffortSliderProps
>(function ReasoningEffortSlider(
  {
    efforts,
    value,
    onChange,
    disabled = false,
    id,
    testId = 'reasoning-effort-slider',
    currentLabelTestId,
    optionTestIdPrefix,
    label,
    showHeader = true,
    emptyText = '当前引擎暂不支持调节思考强度',
    className,
  },
  forwardedRef,
) {
  const orderedEfforts = React.useMemo(() => {
    return [...efforts].sort(
      (a, b) => REASONING_EFFORT_ORDER.indexOf(a) - REASONING_EFFORT_ORDER.indexOf(b),
    );
  }, [efforts]);
  const count = orderedEfforts.length;
  const maxIndex = Math.max(0, count - 1);
  const valueIndex = value ? orderedEfforts.indexOf(value) : -1;
  const activeIndex = valueIndex >= 0 ? valueIndex : 0;
  const baseRatio = count <= 1 ? 0 : activeIndex / maxIndex;

  const [dragging, setDragging] = React.useState(false);
  const [visualRatio, setVisualRatio] = React.useState<number | null>(null);
  const [reducedMotion, setReducedMotion] = React.useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  const [isDark, setIsDark] = React.useState(true);

  const displayedRatio = clamp(visualRatio ?? baseRatio, 0, 1);
  const displayedRatioRef = React.useRef(displayedRatio);
  displayedRatioRef.current = displayedRatio;
  const committedRatioRef = React.useRef(baseRatio);

  const draggingRef = React.useRef(false);
  const dragRatioRef = React.useRef(baseRatio);
  const previewIndexFromRatio = (ratio: number) => clamp(Math.round(ratio * maxIndex), 0, maxIndex);
  const committedIndex = previewIndexFromRatio(committedRatioRef.current);
  const committedEffort = orderedEfforts[committedIndex];
  const previewEffort = dragging
    ? orderedEfforts[previewIndexFromRatio(displayedRatio)]
    : (value ?? committedEffort);
  const previewLabel = previewEffort ? REASONING_EFFORT_LABELS[previewEffort] : '未配置';

  const isHighestSettled =
    count >= 2 && !dragging && activeIndex === maxIndex && valueIndex === maxIndex;
  const warmupActive = dragging && displayedRatio > 0.72 && count >= 2;
  const particleActive = isHighestSettled || warmupActive;
  const particleEnergyTarget = particleActive
    ? warmupActive
      ? clamp(0.35 + ((displayedRatio - 0.72) / 0.28) * 0.65, 0.35, 1)
      : 1
    : 0;

  const trackRef = React.useRef<HTMLDivElement | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const sliderRef = React.useRef<HTMLDivElement | null>(null);
  const settleRafRef = React.useRef<number | null>(null);
  const particleRafRef = React.useRef<number | null>(null);
  const energyRef = React.useRef(0);
  const sizeRef = React.useRef({ w: 280, h: 28 });
  const particlesRef = React.useRef(buildParticles());
  const colorsRef = React.useRef({ dot: '', star: '', sweep: '' });

  const setSliderRefs = React.useCallback(
    (node: HTMLDivElement | null) => {
      sliderRef.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef],
  );

  const cancelSettle = React.useCallback(() => {
    if (settleRafRef.current !== null) {
      window.cancelAnimationFrame(settleRafRef.current);
      settleRafRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    if (!draggingRef.current) {
      committedRatioRef.current = baseRatio;
      if (settleRafRef.current === null) {
        setVisualRatio(null);
      }
    }
  }, [value, baseRatio]);

  React.useEffect(() => {
    return () => cancelSettle();
  }, [cancelSettle]);

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChangeMedia = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    setReducedMotion(media.matches);
    media.addEventListener?.('change', onChangeMedia);
    return () => media.removeEventListener?.('change', onChangeMedia);
  }, []);

  const readThemeColors = React.useCallback(() => {
    const node = canvasRef.current ?? trackRef.current;
    if (!node || typeof window === 'undefined') return;
    const styles = window.getComputedStyle(node);
    const cardLum = parseColorLuminance(styles.getPropertyValue('--card'));
    const dark =
      cardLum !== null
        ? cardLum < 0.5
        : typeof document !== 'undefined' && document.documentElement.dataset.theme !== 'light';
    setIsDark(dark);
    colorsRef.current = {
      dot: styles.getPropertyValue(dark ? '--primary' : '--primary-foreground').trim(),
      star: styles.getPropertyValue(dark ? '--primary' : '--primary-foreground').trim(),
      sweep: styles.getPropertyValue(dark ? '--foreground' : '--primary-foreground').trim(),
    };
  }, []);

  const drawFrame = React.useCallback((deltaSeconds: number, staticOnly: boolean) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return;
    const { w, h } = sizeRef.current;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const fillW = clamp(displayedRatioRef.current, 0, 1) * w;
    const energy = energyRef.current;
    if (fillW > 1 && energy > 0.01) {
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.max(h / 2, fillW - h / 2), 0);
      ctx.arc(Math.max(h / 2, fillW - h / 2), h / 2, h / 2 - 0.5, -Math.PI / 2, Math.PI / 2);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.clip();

      const colors = colorsRef.current;
      ctx.fillStyle = colors.dot;
      for (const dot of particlesRef.current.dots) {
        if (!staticOnly) {
          dot.offsetX = (dot.offsetX + (dot.speed * deltaSeconds) / Math.max(w, 1)) % 1;
        }
        const x = dot.offsetX * fillW;
        const y = dot.yRatio * h;
        ctx.globalAlpha = dot.alpha * energy;
        ctx.beginPath();
        ctx.arc(x, y, dot.radius, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = colors.star;
      for (const star of particlesRef.current.stars) {
        if (!staticOnly) {
          star.offsetX = (star.offsetX + (star.speed * deltaSeconds) / Math.max(w, 1)) % 1;
          star.phase += deltaSeconds * 2.4;
        }
        const x = star.offsetX * fillW;
        const y = star.yRatio * h;
        const twinkle = staticOnly ? 0.85 : 0.55 + 0.45 * Math.sin(star.phase);
        const r = star.size;
        ctx.globalAlpha = twinkle * energy;
        ctx.beginPath();
        ctx.moveTo(x, y - r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.quadraticCurveTo(x, y, x, y + r);
        ctx.quadraticCurveTo(x, y, x - r, y);
        ctx.quadraticCurveTo(x, y, x, y - r);
        ctx.fill();
      }

      if (!staticOnly) {
        const sweepX = ((performance.now() * 0.12) % (fillW + 80)) - 40;
        const gradient = ctx.createLinearGradient(sweepX - 30, 0, sweepX + 30, 0);
        gradient.addColorStop(0, 'transparent');
        gradient.addColorStop(0.5, colors.sweep);
        gradient.addColorStop(1, 'transparent');
        ctx.globalAlpha = 0.12 * energy;
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, fillW, h);
      }
    }
    ctx.restore();
  }, []);

  const stopParticleLoop = React.useCallback(() => {
    if (particleRafRef.current !== null) {
      window.cancelAnimationFrame(particleRafRef.current);
      particleRafRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    const track = trackRef.current;
    if (!canvas || !track) return;

    const syncSize = () => {
      const rect = track.getBoundingClientRect();
      const w = rect.width || 280;
      const h = rect.height || 28;
      sizeRef.current = { w, h };
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
    };
    syncSize();
    readThemeColors();

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        syncSize();
        if (reducedMotion && particleActive) drawFrame(0, true);
      });
      resizeObserver.observe(track);
    }

    let themeObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      themeObserver = new MutationObserver(() => {
        readThemeColors();
        if (reducedMotion && particleActive) drawFrame(0, true);
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-theme'],
      });
    }

    return () => {
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
    };
  }, [drawFrame, readThemeColors, reducedMotion, particleActive]);

  React.useEffect(() => {
    stopParticleLoop();
    if (!particleActive) {
      energyRef.current = 0;
      const canvas = canvasRef.current;
      if (canvas) {
        try {
          canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
        } catch {
          // jsdom 无 canvas 实现时静默跳过
        }
      }
      return;
    }

    if (reducedMotion) {
      energyRef.current = 1;
      drawFrame(0, true);
      return;
    }

    let lastTime = performance.now();
    const tick = (now: number) => {
      if (typeof document !== 'undefined' && document.hidden) {
        particleRafRef.current = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      energyRef.current += (particleEnergyTarget - energyRef.current) * Math.min(1, dt * 12 + 0.2);
      drawFrame(dt, false);
      particleRafRef.current = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (particleRafRef.current === null && !document.hidden) {
        lastTime = performance.now();
        particleRafRef.current = window.requestAnimationFrame(tick);
      }
    };
    startLoop();
    document.addEventListener('visibilitychange', startLoop);
    return () => {
      document.removeEventListener('visibilitychange', startLoop);
      stopParticleLoop();
    };
  }, [particleActive, reducedMotion, drawFrame, stopParticleLoop, particleEnergyTarget]);

  const ratioFromClientX = React.useCallback((clientX: number) => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const usable = rect.width - TRACK_PADDING_PX * 2;
    if (usable <= 0) return clamp((clientX - rect.left) / rect.width, 0, 1);
    return clamp((clientX - rect.left - TRACK_PADDING_PX) / usable, 0, 1);
  }, []);

  const animateTo = React.useCallback(
    (targetRatio: number) => {
      committedRatioRef.current = targetRatio;
      cancelSettle();
      if (reducedMotion || typeof window === 'undefined') {
        displayedRatioRef.current = targetRatio;
        setVisualRatio(targetRatio);
        return;
      }
      const startRatio = displayedRatioRef.current;
      const startTime = performance.now();
      const step = (now: number) => {
        const elapsed = clamp((now - startTime) / 150, 0, 1);
        const next = startRatio + (targetRatio - startRatio) * easeOutCubic(elapsed);
        displayedRatioRef.current = next;
        setVisualRatio(next);
        if (elapsed < 1) {
          settleRafRef.current = window.requestAnimationFrame(step);
        } else {
          settleRafRef.current = null;
        }
      };
      settleRafRef.current = window.requestAnimationFrame(step);
    },
    [cancelSettle, reducedMotion],
  );

  const commitIndex = React.useCallback(
    (index: number, animateFromCurrent = true) => {
      if (disabled || count === 0) return;
      const clamped = clamp(index, 0, maxIndex);
      const nextEffort = orderedEfforts[clamped];
      if (!nextEffort) return;
      const targetRatio = count <= 1 ? 0 : clamped / maxIndex;
      if (animateFromCurrent) animateTo(targetRatio);
      else {
        cancelSettle();
        committedRatioRef.current = targetRatio;
        setVisualRatio(targetRatio);
        displayedRatioRef.current = targetRatio;
      }
      if (nextEffort !== value) onChange(nextEffort);
    },
    [disabled, count, maxIndex, orderedEfforts, animateTo, cancelSettle, value, onChange],
  );

  React.useEffect(() => {
    if (!dragging) return;
    const handlePointerMove = (event: PointerEvent) => {
      if (!draggingRef.current) return;
      const ratio = ratioFromClientX(event.clientX);
      dragRatioRef.current = ratio;
      displayedRatioRef.current = ratio;
      setVisualRatio(ratio);
    };
    const finishDrag = (event: PointerEvent, cancelled: boolean) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setDragging(false);
      const ratio = ratioFromClientX(event.clientX);
      const effectiveRatio = cancelled ? dragRatioRef.current : ratio;
      const targetIndex = previewIndexFromRatio(effectiveRatio);
      commitIndex(targetIndex, true);
    };
    const handlePointerUp = (event: PointerEvent) => finishDrag(event, false);
    const handlePointerCancel = (event: PointerEvent) => finishDrag(event, true);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
    };
  }, [dragging, ratioFromClientX, commitIndex]);

  const handleTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || count === 0 || event.button !== 0) return;
    event.preventDefault();
    cancelSettle();
    sliderRef.current?.focus();
    draggingRef.current = true;
    setDragging(true);
    const ratio = ratioFromClientX(event.clientX);
    dragRatioRef.current = ratio;
    displayedRatioRef.current = ratio;
    setVisualRatio(ratio);
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // jsdom 等环境不支持 pointer capture 时安全忽略
    }
  };

  const handleSliderKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || count === 0) return;
    const currentIdx =
      valueIndex >= 0 ? activeIndex : previewIndexFromRatio(committedRatioRef.current);
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      event.preventDefault();
      commitIndex(Math.min(maxIndex, currentIdx + 1), true);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      event.preventDefault();
      commitIndex(Math.max(0, currentIdx - 1), true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      commitIndex(0, true);
    } else if (event.key === 'End') {
      event.preventDefault();
      commitIndex(maxIndex, true);
    }
  };

  const fillBackground = isDark
    ? 'linear-gradient(90deg, color-mix(in srgb, var(--card) 86%, var(--primary)), color-mix(in srgb, var(--card) 68%, var(--primary)))'
    : 'var(--primary)';

  if (count === 0) {
    return <p className="text-xs text-muted-foreground">{emptyText}</p>;
  }

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      {showHeader && (
        <div className={cn('flex items-center gap-2', label ? 'justify-between' : 'justify-end')}>
          {label && <span className="text-xs font-medium text-muted-foreground">{label}</span>}
          <span
            data-testid={currentLabelTestId}
            className="text-xs font-semibold text-foreground tabular-nums"
          >
            {previewLabel}
          </span>
        </div>
      )}

      <div
        ref={trackRef}
        data-testid={`${testId}-track`}
        data-dragging={dragging ? 'true' : 'false'}
        data-particle-active={particleActive ? 'true' : 'false'}
        onPointerDown={handleTrackPointerDown}
        className={cn(
          'relative h-7 w-full touch-none select-none overflow-hidden rounded-full border border-border bg-muted/80 transition-shadow',
          !disabled && 'cursor-pointer hover:border-ring/60',
          dragging && 'ring-2 ring-ring/40',
          disabled && 'cursor-not-allowed opacity-50',
        )}
      >
        <div
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-y-0 left-0 rounded-full',
            dragging ? 'transition-none' : 'transition-[width] duration-150 ease-out',
          )}
          style={{
            width: `${displayedRatio * 100}%`,
            background: fillBackground,
          }}
        />
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          data-testid={`${testId}-particles`}
          className="pointer-events-none absolute inset-0 size-full rounded-full"
        />
        {orderedEfforts.map((effort, idx) => {
          const tickRatio = count <= 1 ? 0 : idx / maxIndex;
          const reached = displayedRatio >= tickRatio - 0.005;
          return (
            <span
              key={effort}
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors',
                reached
                  ? isDark
                    ? 'bg-primary'
                    : 'bg-primary-foreground'
                  : 'bg-muted-foreground/45',
              )}
              style={{ left: `calc(${TRACK_PADDING_PX}px + (100% - ${TRACK_PADDING_PX * 2}px) * ${tickRatio})` }}
            />
          );
        })}
        <div
          ref={setSliderRefs}
          id={id}
          role="slider"
          tabIndex={disabled ? -1 : 0}
          aria-label="思考强度"
          aria-valuemin={0}
          aria-valuemax={maxIndex}
          aria-valuenow={activeIndex}
          aria-valuetext={previewLabel}
          aria-disabled={disabled || undefined}
          data-testid={testId}
          data-value={value ?? ''}
          data-ratio={Number(displayedRatio.toFixed(4))}
          data-particle-active={particleActive ? 'true' : 'false'}
          onKeyDown={handleSliderKeyDown}
          className={cn(
            'absolute top-1/2 size-5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow-md ring-2 ring-background focus-visible:outline-none',
            dragging ? 'scale-110 transition-none' : 'transition-[left,transform] duration-150 ease-out',
            !disabled && 'hover:scale-105',
            disabled && 'pointer-events-none',
          )}
          style={{
            left: `calc(${TRACK_PADDING_PX}px + (100% - ${TRACK_PADDING_PX * 2}px) * ${displayedRatio})`,
          }}
        />
      </div>

      <div className="flex items-center justify-between gap-1">
        {orderedEfforts.map((effort) => {
          const active = effort === value;
          return (
            <button
              key={effort}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              title={REASONING_EFFORT_LABELS[effort]}
              data-testid={optionTestIdPrefix ? `${optionTestIdPrefix}-${effort}` : undefined}
              onClick={() => {
                const idx = orderedEfforts.indexOf(effort);
                commitIndex(idx, true);
              }}
              className={cn(
                'rounded-md px-2 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
                active
                  ? 'bg-accent font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
              )}
            >
              {EFFORT_SHORT_LABELS[effort]}
            </button>
          );
        })}
      </div>
    </div>
  );
});
