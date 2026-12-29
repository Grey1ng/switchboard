import * as React from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Code2, Download, Eye } from 'lucide-react';
import { CodeBlock } from '@/components/ui/code-block';
import { cn } from '@/lib/utils';

/** 防御性剥离 SVG 内联脚本与事件处理器，供 <img> 预览与下载使用。 */
export function sanitizeSvgForPreview(input: string): string {
  return input
    .replace(/<script\b[\s\S]*?<\/script\s*>/giu, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, '')
    .replace(/javascript:/giu, '');
}

export function buildSvgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function extractText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map((item) => extractText(item)).join('');
  if (React.isValidElement(node)) {
    const props = node.props as { children?: React.ReactNode };
    return extractText(props.children);
  }
  return '';
}

function MarkdownInlineCode(
  props: React.HTMLAttributes<HTMLElement> & { node?: unknown },
) {
  const { node, className, children, ...rest } = props;
  void node;
  return (
    <code
      className={cn(
        'rounded border border-border/60 bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground',
        className,
      )}
      {...rest}
    >
      {children}
    </code>
  );
}

function MarkdownCodeBlock({ code, language }: { code: string; language: string }) {
  const normalizedLang = language.toLowerCase();
  const trimmed = code.trim();
  const isSvgLike =
    normalizedLang === 'svg' ||
    ((normalizedLang === 'xml' || normalizedLang === 'html' || normalizedLang === 'htm') &&
      /^<svg[\s>]/iu.test(trimmed));
  const hasClosingTag = /<\/svg>\s*$/iu.test(trimmed);
  const showPreviewToggle = isSvgLike && hasClosingTag;
  const [userMode, setUserMode] = React.useState<'preview' | 'code' | null>(null);
  const mode: 'preview' | 'code' = showPreviewToggle ? (userMode ?? 'preview') : 'code';

  const dataUri = React.useMemo(() => {
    if (mode !== 'preview') return '';
    return buildSvgDataUri(sanitizeSvgForPreview(trimmed));
  }, [mode, trimmed]);

  const handleDownload = React.useCallback(() => {
    if (typeof document === 'undefined') return;
    const href = buildSvgDataUri(sanitizeSvgForPreview(trimmed));
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = 'switchboard-preview.svg';
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }, [trimmed]);

  const actions = showPreviewToggle ? (
    <div className="flex items-center gap-1">
      <div
        role="group"
        aria-label="SVG 展示方式"
        className="inline-flex overflow-hidden rounded-sm border border-border bg-card"
      >
        <button
          type="button"
          onClick={() => setUserMode('preview')}
          aria-pressed={mode === 'preview'}
          data-testid="svg-toggle-preview"
          className={cn(
            'inline-flex h-5 items-center gap-1 px-1.5 text-[10px] transition-colors',
            mode === 'preview'
              ? 'bg-muted text-foreground'
              : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
          )}
        >
          <Eye className="size-3" aria-hidden="true" />
          预览
        </button>
        <button
          type="button"
          onClick={() => setUserMode('code')}
          aria-pressed={mode === 'code'}
          data-testid="svg-toggle-code"
          className={cn(
            'inline-flex h-5 items-center gap-1 px-1.5 text-[10px] transition-colors',
            mode === 'code'
              ? 'bg-muted text-foreground'
              : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
          )}
        >
          <Code2 className="size-3" aria-hidden="true" />
          代码
        </button>
      </div>
      <button
        type="button"
        onClick={handleDownload}
        data-testid="svg-download"
        className="inline-flex h-5 items-center gap-1 rounded-sm border border-border bg-card px-1.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Download className="size-3" aria-hidden="true" />
        下载 .svg
      </button>
    </div>
  ) : undefined;

  return (
    <CodeBlock
      language={language || 'text'}
      code={code}
      copyable
      actions={actions}
      className="my-2"
      data-svg-preview={showPreviewToggle ? 'ready' : undefined}
    >
      {mode === 'preview' ? (
        <div
          className="flex w-full items-center justify-center border-border bg-muted/40 p-4"
          data-testid="svg-preview"
        >
          <img
            src={dataUri}
            alt="SVG 预览"
            className="max-h-96 max-w-full object-contain"
            data-testid="svg-preview-image"
          />
        </div>
      ) : undefined}
    </CodeBlock>
  );
}

const markdownComponents: Components = {
  h1: ({ children }) => (
    <h1 className="mt-3 mb-2 text-base font-semibold tracking-tight text-foreground first:mt-0">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-3 mb-1.5 text-sm font-semibold tracking-tight text-foreground first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-2.5 mb-1 text-[13px] font-semibold text-foreground first:mt-0">
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-2 mb-1 text-xs font-semibold text-foreground first:mt-0">{children}</h4>
  ),
  h5: ({ children }) => (
    <h5 className="mt-2 mb-1 text-xs font-semibold text-muted-foreground first:mt-0">
      {children}
    </h5>
  ),
  h6: ({ children }) => (
    <h6 className="mt-2 mb-1 text-[11px] font-semibold text-muted-foreground first:mt-0">
      {children}
    </h6>
  ),
  p: ({ children }) => (
    <p className="my-2 text-sm leading-[1.7] text-foreground first:mt-0 last:mb-0">
      {children}
    </p>
  ),
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="text-muted-foreground line-through">{children}</del>,
  a: ({ href, children, title }) => (
    <a
      href={href}
      title={title}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent-text underline underline-offset-2 hover:opacity-80"
    >
      {children}
    </a>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-border bg-muted/40 py-1 pr-2 pl-2.5 text-muted-foreground">
      {children}
    </blockquote>
  ),
  ul: ({ children }) => (
    <ul className="my-2 flex list-disc flex-col gap-1 pl-5 text-sm leading-[1.7]">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 flex list-decimal flex-col gap-1 pl-5 text-sm leading-[1.7]">{children}</ol>
  ),
  li: ({ children }) => (
    <li className="pl-0.5 text-foreground marker:text-muted-foreground">{children}</li>
  ),
  input: ({ node, ...props }) => {
    void node;
    return (
      <input
        {...props}
        disabled
        readOnly
        className="mr-1.5 size-3 translate-y-0.5 align-middle accent-primary"
      />
    );
  },
  hr: () => <hr className="my-3 border-0 border-t border-border" />,
  table: ({ children }) => (
    <div className="my-2 w-full min-w-0 overflow-x-auto rounded-xl border border-border sb-scroll">
      <table className="w-full border-collapse text-[12px] tabular-nums">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => <tr className="border-b border-border last:border-b-0">{children}</tr>,
  th: ({ children }) => (
    <th className="border-r border-border px-2.5 py-1.5 text-left font-semibold text-foreground last:border-r-0">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="border-r border-border px-2.5 py-1.5 align-top text-foreground last:border-r-0">
      {children}
    </td>
  ),
  pre: ({ children }) => {
    const first = React.Children.toArray(children)[0];
    if (React.isValidElement(first) && first.type === MarkdownInlineCode) {
      const props = first.props as { className?: string; children?: React.ReactNode };
      const className = props.className ?? '';
      const match = /language-([^\s]+)/u.exec(className);
      const language = match?.[1] ?? '';
      const code = extractText(props.children).replace(/\n$/u, '');
      return <MarkdownCodeBlock code={code} language={language} />;
    }
    return (
      <pre className="my-2 overflow-x-auto rounded-xl border border-code-border bg-code-bg p-3 font-mono text-[12px] leading-relaxed">
        {children}
      </pre>
    );
  },
  code: MarkdownInlineCode,
};

export interface ChatMarkdownProps {
  content: string;
  className?: string;
}

export function ChatMarkdown({ content, className }: ChatMarkdownProps) {
  return (
    <div
      className={cn(
        'min-w-0 w-full max-w-full break-words text-sm leading-[1.7] text-foreground',
        className,
      )}
      data-testid="chat-markdown"
    >
      <Markdown remarkPlugins={[remarkGfm]} skipHtml components={markdownComponents}>
        {content}
      </Markdown>
    </div>
  );
}
