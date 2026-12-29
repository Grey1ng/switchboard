import type { ITheme } from '@xterm/xterm';

export interface TerminalThemeConfig {
  theme: ITheme;
  fontFamily: string;
}

export function readTerminalThemeFromCss(doc?: Document): TerminalThemeConfig {
  const targetDoc = doc ?? document;
  const root = targetDoc.documentElement;
  const computed = targetDoc.defaultView?.getComputedStyle(root) ?? getComputedStyle(root);

  const readVar = (name: string, fallback: string): string => {
    const raw = computed.getPropertyValue(name).trim();
    return raw || fallback;
  };

  const card = readVar('--card', 'Canvas');
  const foreground = readVar('--foreground', 'CanvasText');
  const mutedForeground = readVar('--muted-foreground', foreground);
  const accent = readVar('--accent', foreground);
  const accentText = readVar('--accent-text', accent);
  const success = readVar('--success', foreground);
  const destructive = readVar('--destructive', foreground);
  const border = readVar('--border', accent);
  const muted = readVar('--muted', border);
  const fontFamily =
    readVar('--font-mono', '') ||
    "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace";

  return {
    theme: {
      background: card,
      foreground,
      cursor: accentText,
      cursorAccent: card,
      selectionBackground: border,
      selectionForeground: foreground,
      black: muted,
      brightBlack: mutedForeground,
      red: destructive,
      brightRed: destructive,
      green: success,
      brightGreen: success,
      yellow: accent,
      brightYellow: accent,
      blue: accentText,
      brightBlue: accentText,
      magenta: accent,
      brightMagenta: accent,
      cyan: accentText,
      brightCyan: accentText,
      white: foreground,
      brightWhite: foreground,
    },
    fontFamily,
  };
}
