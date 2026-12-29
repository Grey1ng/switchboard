import * as React from 'react';
import { Check, ChevronDown, ChevronUp, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface CodeBlockProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  title?: React.ReactNode;
  language?: string;
  code?: string;
  meta?: React.ReactNode;
  copyable?: boolean;
  /** 头部右侧自定义操作插槽（如预览切换、下载等）。 */
  actions?: React.ReactNode;
}

type LanguageFamily = 'js' | 'json' | 'css' | 'markup' | 'shell' | 'python' | 'plain';

const JS_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'boolean',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'declare',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'from',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'is',
  'keyof',
  'let',
  'namespace',
  'never',
  'new',
  'null',
  'number',
  'of',
  'private',
  'protected',
  'public',
  'readonly',
  'return',
  'satisfies',
  'static',
  'string',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'unknown',
  'var',
  'void',
  'while',
  'yield',
]);

const PYTHON_KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

const SHELL_KEYWORDS = new Set([
  'case',
  'do',
  'done',
  'elif',
  'else',
  'esac',
  'export',
  'fi',
  'for',
  'function',
  'if',
  'in',
  'local',
  'return',
  'then',
  'until',
  'while',
]);

const JSON_KEYWORDS = new Set(['true', 'false', 'null']);

function detectLanguageFamily(language: string | undefined): LanguageFamily {
  const lang = (language ?? '').toLowerCase();
  if (!lang) return 'plain';
  if (lang === 'json' || lang === 'jsonc') return lang === 'json' ? 'json' : 'js';
  if (
    [
      'js',
      'javascript',
      'ts',
      'typescript',
      'tsx',
      'jsx',
      'mjs',
      'cjs',
      'java',
      'go',
      'rust',
      'c',
      'cpp',
      'c++',
      'cs',
      'php',
      'kotlin',
      'swift',
    ].includes(lang)
  ) {
    return 'js';
  }
  if (['css', 'scss', 'less'].includes(lang)) return 'css';
  if (['html', 'xml', 'svg', 'vue', 'svelte'].includes(lang)) return 'markup';
  if (['sh', 'bash', 'zsh', 'shell', 'powershell', 'ps1'].includes(lang)) return 'shell';
  if (['py', 'python'].includes(lang)) return 'python';
  return 'plain';
}

const TOKEN_CLASS = {
  comment: 'text-muted-foreground italic',
  string: 'text-success',
  number: 'text-accent-text',
  keyword: 'text-accent-text font-medium',
  tag: 'text-accent-text font-medium',
  attr: 'text-foreground',
  punctuation: 'text-muted-foreground',
  plain: 'text-foreground',
} as const;

function highlightLine(line: string, family: LanguageFamily): React.ReactNode[] {
  if (family === 'plain' || line.length === 0) return [line];
  const nodes: React.ReactNode[] = [];
  let i = 0;
  let key = 0;
  let inTag = false;
  let justOpenedTag = false;
  const isMarkup = family === 'markup';
  const identChar = isMarkup || family === 'css' ? /[A-Za-z0-9_$-]/ : /[A-Za-z0-9_$]/;
  const push = (text: string, className?: string) => {
    if (!text) return;
    if (className) {
      nodes.push(
        <span key={key++} className={className}>
          {text}
        </span>,
      );
    } else {
      nodes.push(text);
    }
  };

  while (i < line.length) {
    const ch = line[i] ?? '';
    const rest = line.slice(i);
    const next = line[i + 1] ?? '';

    if (isMarkup && rest.startsWith('<!--')) {
      const end = line.indexOf('-->', i + 4);
      const stop = end === -1 ? line.length : end + 3;
      push(line.slice(i, stop), TOKEN_CLASS.comment);
      i = stop;
      continue;
    }

    if (!isMarkup && (family === 'js' || family === 'css') && rest.startsWith('/*')) {
      const end = line.indexOf('*/', i + 2);
      const stop = end === -1 ? line.length : end + 2;
      push(line.slice(i, stop), TOKEN_CLASS.comment);
      i = stop;
      continue;
    }

    if (
      !isMarkup &&
      (family === 'js' || family === 'css') &&
      rest.startsWith('//') &&
      family === 'js'
    ) {
      push(rest, TOKEN_CLASS.comment);
      break;
    }

    if (!isMarkup && (family === 'shell' || family === 'python') && ch === '#') {
      push(rest, TOKEN_CLASS.comment);
      break;
    }

    if (ch === '"' || ch === "'" || (ch === '`' && (family === 'js' || family === 'shell'))) {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      push(line.slice(i, j), TOKEN_CLASS.string);
      i = j;
      continue;
    }

    if (isMarkup) {
      if (ch === '<') {
        inTag = true;
        justOpenedTag = true;
        push(ch, TOKEN_CLASS.punctuation);
        i += 1;
        continue;
      }
      if (ch === '>') {
        inTag = false;
        justOpenedTag = false;
        push(ch, TOKEN_CLASS.punctuation);
        i += 1;
        continue;
      }
      if (ch === '/' && next === '>') {
        inTag = false;
        justOpenedTag = false;
        push('/>', TOKEN_CLASS.punctuation);
        i += 2;
        continue;
      }
      if (inTag && ch === '/') {
        push(ch, TOKEN_CLASS.punctuation);
        i += 1;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && identChar.test(line[j] ?? '')) j += 1;
      const word = line.slice(i, j);
      if (isMarkup && inTag && justOpenedTag) {
        push(word, TOKEN_CLASS.tag);
        justOpenedTag = false;
      } else if (isMarkup && inTag) {
        push(word, TOKEN_CLASS.attr);
      } else if (family === 'js' && JS_KEYWORDS.has(word)) {
        push(word, TOKEN_CLASS.keyword);
      } else if (family === 'json' && JSON_KEYWORDS.has(word)) {
        push(word, TOKEN_CLASS.keyword);
      } else if (family === 'python' && PYTHON_KEYWORDS.has(word)) {
        push(word, TOKEN_CLASS.keyword);
      } else if (family === 'shell' && SHELL_KEYWORDS.has(word)) {
        push(word, TOKEN_CLASS.keyword);
      } else if (ch === '$' && family === 'shell') {
        push(word, TOKEN_CLASS.keyword);
      } else {
        push(word, TOKEN_CLASS.plain);
      }
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-F_xX.%]/.test(line[j] ?? '')) j += 1;
      push(line.slice(i, j), TOKEN_CLASS.number);
      i = j;
      continue;
    }

    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /\s/.test(line[j] ?? '')) j += 1;
      push(line.slice(i, j));
      i = j;
      continue;
    }

    push(ch, TOKEN_CLASS.punctuation);
    i += 1;
  }

  return nodes;
}

async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续尝试兜底复制
  }
  try {
    if (typeof document === 'undefined') return false;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

export function CodeBlock({
  title,
  language,
  code,
  meta,
  copyable = false,
  actions,
  className,
  children,
  ...props
}: CodeBlockProps) {
  const [copied, setCopied] = React.useState(false);
  const [collapsed, setCollapsed] = React.useState(true);
  const timerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const family = React.useMemo(() => detectLanguageFamily(language), [language]);
  const rawLines = React.useMemo(
    () => (code === undefined ? [] : code.replace(/\r\n?/gu, '\n').split('\n')),
    [code],
  );
  const lineCount = code === undefined || code === '' ? 0 : rawLines.length;
  const collapsible = children == null && code !== undefined && lineCount > 40;
  const visibleLines =
    collapsible && collapsed ? rawLines.slice(0, 24) : rawLines;

  const handleCopy = React.useCallback(async () => {
    if (!code) return;
    const ok = await copyPlainText(code);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1500);
  }, [code]);

  const showHeader = Boolean(
    title || language || code !== undefined || meta || actions || (copyable && code),
  );
  const showActions = Boolean(actions || (copyable && code));

  return (
    <div
      data-slot="code-block"
      className={cn(
        'flex min-h-0 w-full min-w-0 max-w-full flex-col overflow-hidden rounded-xl border border-code-border bg-code-bg text-card-foreground',
        className,
      )}
      {...props}
    >
      {showHeader && (
        <div className="flex items-center gap-2 border-b border-code-border bg-transparent px-3 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            {title && (
              <span className="min-w-0 truncate font-mono text-[11px] font-medium text-foreground">
                {title}
              </span>
            )}
            {language && (
              <span className="shrink-0 rounded-md border border-code-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {language}
              </span>
            )}
            {code !== undefined && lineCount > 0 && (
              <span className="shrink-0 rounded-md border border-code-border px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                {lineCount} 行
              </span>
            )}
            {meta && (
              <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                {meta}
              </span>
            )}
          </div>
          {showActions && (
            <div className="flex shrink-0 items-center gap-1" data-slot="code-block-actions">
              {actions}
              {copyable && code && (
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-code-border px-1.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={copied ? '已复制' : '复制代码'}
                  data-testid="code-block-copy"
                >
                  {copied ? (
                    <Check className="size-3 text-success" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3" aria-hidden="true" />
                  )}
                  <span>{copied ? '已复制' : '复制'}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className="min-h-0 w-full min-w-0 flex-1 overflow-x-auto overflow-y-auto sb-scroll">
        {children ?? (
          <pre className="w-max min-w-full p-2.5 font-mono text-[11px] leading-relaxed">
            <code>
              {visibleLines.map((line, index) => (
                <React.Fragment key={`${index}-${line.length}`}>
                  {highlightLine(line, family)}
                  {index < visibleLines.length - 1 ? '\n' : null}
                </React.Fragment>
              ))}
            </code>
          </pre>
        )}
      </div>
      {collapsible && (
        <div className="flex items-center justify-between gap-2 border-t border-code-border bg-transparent px-3 py-1.5">
          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
            {collapsed ? `已折叠，仅显示前 24 行 / 共 ${lineCount} 行` : `已展开全部 ${lineCount} 行`}
          </span>
          <button
            type="button"
            onClick={() => setCollapsed((previous) => !previous)}
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[10px] font-medium text-accent-text transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="code-block-toggle"
          >
            {collapsed ? (
              <ChevronDown className="size-3" aria-hidden="true" />
            ) : (
              <ChevronUp className="size-3" aria-hidden="true" />
            )}
            {collapsed ? `展开全部 ${lineCount} 行` : '收起代码'}
          </button>
        </div>
      )}
    </div>
  );
}
