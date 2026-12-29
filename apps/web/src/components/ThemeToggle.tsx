import { Monitor, Moon, Sun } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTheme, type ThemeMode } from '@/lib/theme';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';

const OPTIONS: Array<{ value: ThemeMode; label: string; icon: typeof Sun }> = [
  { value: 'dark', label: '暗色主题', icon: Moon },
  { value: 'light', label: '亮色主题', icon: Sun },
  { value: 'system', label: '跟随系统', icon: Monitor },
];

export function ThemeToggle({ className }: { className?: string }) {
  const { mode, setMode } = useTheme();
  return (
    <ToggleGroup
      type="single"
      value={mode}
      onValueChange={(value) => {
        if (value === 'dark' || value === 'light' || value === 'system') setMode(value);
      }}
      className={cn('gap-0.5 rounded-lg border-0 bg-transparent p-0', className)}
      data-testid="theme-toggle"
      aria-label="主题切换"
    >
      {OPTIONS.map((option) => {
        const Icon = option.icon;
        return (
          <ToggleGroupItem
            key={option.value}
            value={option.value}
            className="size-7 rounded-lg px-0 text-muted-foreground data-[state=on]:bg-accent data-[state=on]:text-foreground"
            data-testid={`theme-${option.value}`}
            aria-label={option.label}
            title={option.label}
          >
            <Icon className="size-3.5" aria-hidden="true" />
            <span className="sr-only">{option.label}</span>
          </ToggleGroupItem>
        );
      })}
    </ToggleGroup>
  );
}
