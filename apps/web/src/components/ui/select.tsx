import * as React from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Lock } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface AlmaSelectOption {
  value: string;
  label: React.ReactNode;
  badge?: React.ReactNode;
  secondary?: React.ReactNode;
  action?: React.ReactNode;
  disabled?: boolean;
  locked?: boolean;
  title?: string;
}

export interface AlmaSelectChangeEvent {
  target: { value: string };
  currentTarget: { value: string };
}

export interface SelectProps {
  value?: string;
  defaultValue?: string;
  onChange?: (event: AlmaSelectChangeEvent) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  children?: React.ReactNode;
  options?: AlmaSelectOption[];
  placeholder?: string;
  'aria-label'?: string;
  'data-testid'?: string;
  name?: string;
}

function extractNodeText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

function parseChildrenOptions(children: React.ReactNode): AlmaSelectOption[] {
  const result: AlmaSelectOption[] = [];
  const visit = (nodes: React.ReactNode) => {
    React.Children.forEach(nodes, (child) => {
      if (!React.isValidElement(child)) return;
      if (child.type === React.Fragment) {
        visit((child.props as { children?: React.ReactNode }).children);
        return;
      }
      const props = child.props as { value?: string | number; disabled?: boolean; children?: React.ReactNode };
      if (props.value === undefined) return;
      result.push({
        value: String(props.value),
        label: props.children,
        disabled: Boolean(props.disabled),
      });
    });
  };
  visit(children);
  return result;
}

interface MenuPosition {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  side: 'bottom' | 'top';
}

export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(function Select(
  {
    value,
    defaultValue,
    onChange,
    disabled = false,
    id,
    className,
    children,
    options: optionsProp,
    placeholder = '请选择',
    'aria-label': ariaLabel,
    'data-testid': testId,
    name,
  },
  forwardedRef,
) {
  const parsedOptions = React.useMemo(
    () => (optionsProp ? optionsProp : parseChildrenOptions(children)),
    [optionsProp, children],
  );
  const [internalValue, setInternalValue] = React.useState<string>(value ?? defaultValue ?? '');
  const currentValue = value !== undefined ? String(value) : internalValue;
  const selectedIndex = parsedOptions.findIndex((opt) => opt.value === currentValue);
  const selectedOption = selectedIndex >= 0 ? parsedOptions[selectedIndex] : undefined;

  const [open, setOpen] = React.useState(false);
  const [highlightedIndex, setHighlightedIndex] = React.useState<number>(-1);
  const [position, setPosition] = React.useState<MenuPosition | null>(null);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const optionRefs = React.useRef<Map<number, HTMLDivElement>>(new Map());
  const reactId = React.useId();
  const listboxId = `alma-select-listbox-${reactId.replace(/:/g, '')}`;

  const setTriggerRef = React.useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef],
  );

  const isOptionDisabled = React.useCallback((opt: AlmaSelectOption) => Boolean(opt.disabled || opt.locked), []);

  const findEnabledIndex = React.useCallback(
    (start: number, direction: 1 | -1): number => {
      if (parsedOptions.length === 0) return -1;
      for (let step = 0; step < parsedOptions.length; step += 1) {
        const idx =
          (start + direction * step + parsedOptions.length) % parsedOptions.length;
        const opt = parsedOptions[idx];
        if (opt && !isOptionDisabled(opt)) return idx;
      }
      return -1;
    },
    [parsedOptions, isOptionDisabled],
  );

  const updatePosition = React.useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportW = window.innerWidth || 1024;
    const viewportH = window.innerHeight || 768;
    const measuredHeight = contentRef.current?.offsetHeight ?? 0;
    const estimatedHeight = Math.min(256, Math.max(44, parsedOptions.length * 34 + 14));
    const menuHeight = measuredHeight > 0 ? measuredHeight : estimatedHeight;
    const spaceBelow = viewportH - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const side: 'bottom' | 'top' =
      spaceBelow < menuHeight + 4 && spaceAbove > spaceBelow ? 'top' : 'bottom';
    const availableSpace = side === 'top' ? spaceAbove - 6 : spaceBelow - 6;
    const maxHeight = Math.max(96, Math.min(280, availableSpace));
    const width = Math.min(viewportW - 16, Math.max(rect.width, 140));
    const rawLeft = Math.min(rect.left, viewportW - width - 8);
    const left = Math.max(8, rawLeft);
    const top =
      side === 'top'
        ? Math.max(8, rect.top - Math.min(menuHeight, maxHeight) - 4)
        : rect.bottom + 4;
    setPosition({ top, left, width, maxHeight, side });
  }, [parsedOptions.length]);

  React.useLayoutEffect(() => {
    if (open) updatePosition();
  }, [open, updatePosition]);

  const openMenu = React.useCallback(
    (preferredIndex?: number) => {
      if (disabled) return;
      let initial = preferredIndex ?? -1;
      if (initial < 0 || initial >= parsedOptions.length || isOptionDisabled(parsedOptions[initial]!)) {
        initial = selectedIndex >= 0 && !isOptionDisabled(parsedOptions[selectedIndex]!)
          ? selectedIndex
          : findEnabledIndex(0, 1);
      }
      setHighlightedIndex(initial);
      setOpen(true);
    },
    [disabled, parsedOptions, selectedIndex, findEnabledIndex, isOptionDisabled],
  );

  const closeMenu = React.useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const chooseOption = React.useCallback(
    (opt: AlmaSelectOption | undefined) => {
      if (!opt || isOptionDisabled(opt) || disabled) return;
      setInternalValue(opt.value);
      onChange?.({
        target: { value: opt.value },
        currentTarget: { value: opt.value },
      });
      closeMenu(true);
    },
    [disabled, isOptionDisabled, onChange, closeMenu],
  );

  React.useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (contentRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      const trigger = triggerRef.current;
      if (trigger) {
        const labelEl = target instanceof Element ? target.closest('label') : null;
        const labelForTrigger =
          labelEl &&
          (labelEl.contains(trigger) ||
            (trigger.id !== '' && labelEl.getAttribute('for') === trigger.id));
        if (labelForTrigger) return;
      }
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };
    const handleResize = () => updatePosition();
    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && contentRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleResize);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [open, closeMenu, updatePosition]);

  React.useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const node = optionRefs.current.get(highlightedIndex);
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [open, highlightedIndex]);

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        openMenu(event.key === 'ArrowUp' ? findEnabledIndex(parsedOptions.length - 1, -1) : undefined);
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlightedIndex((prev) => findEnabledIndex(prev < 0 ? 0 : prev + 1, 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlightedIndex((prev) => findEnabledIndex(prev < 0 ? parsedOptions.length - 1 : prev - 1, -1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHighlightedIndex(findEnabledIndex(0, 1));
    } else if (event.key === 'End') {
      event.preventDefault();
      setHighlightedIndex(findEnabledIndex(parsedOptions.length - 1, -1));
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const opt = highlightedIndex >= 0 ? parsedOptions[highlightedIndex] : undefined;
      chooseOption(opt);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  const highlightedOptionId =
    open && highlightedIndex >= 0 ? `${listboxId}-opt-${highlightedIndex}` : undefined;

  return (
    <div ref={rootRef} className={cn('relative inline-flex min-w-0', className)}>
      <button
        ref={setTriggerRef}
        type="button"
        id={id}
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        aria-activedescendant={highlightedOptionId}
        data-slot="select-trigger"
        data-value={currentValue}
        data-testid={testId}
        disabled={disabled}
        onClick={() => {
          if (open) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={handleTriggerKeyDown}
        className={cn(
          'inline-flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-input bg-background/90 px-2.5 text-xs text-foreground shadow-xs transition-colors',
          'hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          'disabled:cursor-not-allowed disabled:opacity-50',
        )}
      >
        <span className="min-w-0 flex-1 truncate text-left">
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDown
          className={cn(
            'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
            open && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>
      {name ? <input type="hidden" name={name} value={currentValue} /> : null}
      {open
        ? createPortal(
            <div
              ref={contentRef}
              id={listboxId}
              role="listbox"
              aria-label={ariaLabel}
              aria-activedescendant={highlightedOptionId}
              data-slot="select-content"
              data-side={position?.side ?? 'bottom'}
              onClick={(event) => event.stopPropagation()}
              style={{
                position: 'fixed',
                top: position ? position.top : -9999,
                left: position ? position.left : -9999,
                width: position ? position.width : undefined,
                zIndex: 70,
                pointerEvents: 'auto',
              }}
              className="pointer-events-auto z-[70] flex flex-col rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
            >
              <div
                className="sb-scroll flex min-h-0 flex-col gap-0.5 overflow-y-auto"
                style={{ maxHeight: position ? position.maxHeight : 256 }}
              >
                {parsedOptions.length === 0 ? (
                  <div className="px-2.5 py-2 text-xs text-muted-foreground">暂无可选项</div>
                ) : (
                  parsedOptions.map((opt, index) => {
                    const optDisabled = isOptionDisabled(opt);
                    const selected = opt.value === currentValue;
                    const highlighted = index === highlightedIndex;
                    return (
                      <div
                        key={`${opt.value}-${index}`}
                        id={`${listboxId}-opt-${index}`}
                        ref={(node) => {
                          if (node) optionRefs.current.set(index, node);
                          else optionRefs.current.delete(index);
                        }}
                        role="option"
                        aria-selected={selected}
                        aria-disabled={optDisabled || undefined}
                        data-slot="select-option"
                        data-value={opt.value}
                        data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                        title={opt.title}
                        onMouseEnter={() => {
                          if (!optDisabled) setHighlightedIndex(index);
                        }}
                        onMouseDown={(event) => {
                          event.preventDefault();
                        }}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          chooseOption(opt);
                        }}
                        className={cn(
                          'flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors',
                          selected
                            ? 'bg-accent font-medium text-accent-foreground'
                            : highlighted
                              ? 'bg-accent/65 text-foreground'
                              : 'text-foreground',
                          optDisabled && 'cursor-not-allowed opacity-50 hover:bg-transparent',
                        )}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span className="truncate">{opt.label}</span>
                          {opt.badge}
                          {opt.secondary}
                        </span>
                        {opt.locked && (
                          <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                            <Lock className="size-3" aria-hidden="true" />
                            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px]">
                              已锁定
                            </span>
                          </span>
                        )}
                        {opt.action ? (
                          <span
                            className="flex shrink-0 items-center"
                            data-slot="select-option-action"
                            onMouseDown={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                            }}
                            onClick={(event) => {
                              event.stopPropagation();
                            }}
                          >
                            {opt.action}
                          </span>
                        ) : null}
                        <span className="flex size-3.5 shrink-0 items-center justify-center">
                          {selected && !optDisabled && (
                            <Check className="size-3.5 text-foreground" aria-hidden="true" />
                          )}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
});
