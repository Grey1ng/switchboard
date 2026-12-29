import type { AcpSlashCommand } from '@switchboard/contracts';
import type { ProjectFileEntry } from '@switchboard/client-runtime';
import { FileCode2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

export const BUILTIN_SLASH_COMMANDS: AcpSlashCommand[] = [
  {
    name: 'new',
    description: '开启新会话，重置总控上下文',
    source: 'builtin',
  },
  {
    name: 'model',
    description: '切换总控模型',
    inputHint: '<modelId>',
    source: 'builtin',
  },
  {
    name: 'effort',
    description: '切换总控思考强度',
    inputHint: '<low|medium|high|xhigh>',
    source: 'builtin',
  },
  {
    name: 'clear',
    description: '清空当前输入框',
    source: 'builtin',
  },
];

function normalizeCommandName(name: string): string {
  return name.replace(/^\/+/u, '').trim();
}

/** 合并内置命令与实时 ACP 命令：内置优先、同名去重、保留后端描述覆盖。 */
export function mergeSlashCommands(commands: AcpSlashCommand[] | undefined): AcpSlashCommand[] {
  const backend = new Map<string, AcpSlashCommand>();
  for (const command of commands ?? []) {
    const name = normalizeCommandName(command.name);
    if (!name) continue;
    backend.set(name.toLowerCase(), { ...command, name });
  }
  const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
  const seen = new Set<string>();
  const merged: AcpSlashCommand[] = [];
  for (const builtin of BUILTIN_SLASH_COMMANDS) {
    const override = backend.get(builtin.name);
    merged.push({
      ...builtin,
      ...(override?.description ? { description: override.description } : {}),
      ...(override?.inputHint ? { inputHint: override.inputHint } : {}),
      source: 'builtin',
    });
    seen.add(builtin.name);
  }
  for (const command of commands ?? []) {
    const name = normalizeCommandName(command.name);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    merged.push({
      ...command,
      name,
      source: builtinNames.has(key) ? 'builtin' : (command.source ?? 'acp'),
    });
  }
  return merged;
}

export function matchSlashCommands(
  commands: AcpSlashCommand[],
  query: string,
): AcpSlashCommand[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return commands;
  return commands.filter((command) => command.name.toLowerCase().startsWith(normalized));
}

export interface SlashCommandMenuProps {
  commands: AcpSlashCommand[];
  activeIndex: number;
  onSelect: (command: AcpSlashCommand) => void;
  onHover: (index: number) => void;
}

export function SlashCommandMenu({
  commands,
  activeIndex,
  onSelect,
  onHover,
}: SlashCommandMenuProps) {
  return (
    <div
      role="listbox"
      aria-label="斜杠命令"
      data-testid="slash-command-menu"
      className="absolute bottom-[calc(100%+6px)] left-0 z-50 w-full max-w-[560px] overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
    >
      <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5 text-[10px] text-muted-foreground">
        <span>斜杠命令</span>
        <span className="font-mono">↑↓ 选择 · Enter 执行 · Esc 关闭</span>
      </div>
      <ul className="max-h-60 overflow-y-auto sb-scroll py-1">
        {commands.map((command, index) => {
          const isBuiltin = command.source === 'builtin';
          return (
            <li key={command.name}>
              <button
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                data-testid={`slash-option-${command.name}`}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => onHover(index)}
                onClick={() => onSelect(command)}
                className={cn(
                  'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors',
                  index === activeIndex
                    ? 'bg-muted text-foreground'
                    : 'text-foreground hover:bg-muted/60',
                )}
              >
                <span className="shrink-0 font-mono text-[11px] font-medium text-accent-text">
                  /{command.name}
                </span>
                <Badge variant={isBuiltin ? 'outline' : 'accent'} className="shrink-0 text-[10px]">
                  {isBuiltin ? '内置' : 'CLI'}
                </Badge>
                <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                  {command.description ?? ''}
                </span>
                {command.inputHint && (
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {command.inputHint}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  const normalized = query.toLowerCase();
  const index = normalized ? text.toLowerCase().indexOf(normalized) : -1;
  if (index === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <span className="text-accent-text">{text.slice(index, index + query.length)}</span>
      {text.slice(index + query.length)}
    </>
  );
}

export interface FileMentionMenuProps {
  files: ProjectFileEntry[];
  query: string;
  activeIndex: number;
  onSelect: (file: ProjectFileEntry) => void;
  onHover: (index: number) => void;
}

export function FileMentionMenu({
  files,
  query,
  activeIndex,
  onSelect,
  onHover,
}: FileMentionMenuProps) {
  return (
    <div
      role="listbox"
      aria-label="仓库文件引用"
      data-testid="file-mention-menu"
      className="absolute bottom-[calc(100%+6px)] left-0 z-50 w-full max-w-[560px] overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
    >
      <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5 text-[10px] text-muted-foreground">
        <span>引用仓库文件</span>
        <span className="font-mono">↑↓ 选择 · Enter 填入 · Esc 关闭</span>
      </div>
      <ul className="max-h-60 overflow-y-auto sb-scroll py-1">
        {files.map((file, index) => (
          <li key={file.path}>
            <button
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              data-testid={`file-option-${file.path}`}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => onHover(index)}
              onClick={() => onSelect(file)}
              className={cn(
                'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors',
                index === activeIndex
                  ? 'bg-muted text-foreground'
                  : 'text-foreground hover:bg-muted/60',
              )}
            >
              <FileCode2 className="size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
              <span className="min-w-0 truncate font-medium text-foreground">
                <HighlightMatch text={file.name} query={query} />
              </span>
              <span className="min-w-0 flex-1 truncate text-right font-mono text-[10px] text-muted-foreground">
                {file.dir || './'}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
