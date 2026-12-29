import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'dark' | 'light' | 'system';
export type ResolvedTheme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'switchboard.theme';

function safeLocalStorage(): Storage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'dark' || value === 'light' || value === 'system';
}

export function readStoredThemeMode(storage: Pick<Storage, 'getItem'> | undefined = safeLocalStorage()): ThemeMode {
  try {
    const raw = storage?.getItem(THEME_STORAGE_KEY);
    return isThemeMode(raw) ? raw : 'dark';
  } catch {
    return 'dark';
  }
}

export function resolveThemeMode(mode: ThemeMode, prefersDark: boolean): ResolvedTheme {
  if (mode === 'system') return prefersDark ? 'dark' : 'light';
  return mode;
}

function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/**
 * 将主题语义 class / data 属性写入 <html>：
 * 组件样式只消费语义 Token，不写死颜色，也不手写 dark: 颜色覆写。
 */
export function applyThemeToDocument(
  mode: ThemeMode,
  options: { doc?: Document; prefersDark?: boolean } = {},
): ResolvedTheme {
  const doc = options.doc ?? document;
  const resolved = resolveThemeMode(mode, options.prefersDark ?? systemPrefersDark());
  const root = doc.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.classList.toggle('light', resolved === 'light');
  root.dataset.theme = resolved;
  root.dataset.themeMode = mode;
  return resolved;
}

export function setThemeMode(mode: ThemeMode): ResolvedTheme {
  try {
    safeLocalStorage()?.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // 存储不可用时仍应用主题
  }
  return applyThemeToDocument(mode);
}

export interface ThemeController {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  setMode: (mode: ThemeMode) => void;
}

export function useTheme(): ThemeController {
  const [mode, setModeState] = useState<ThemeMode>(() => readStoredThemeMode());
  const [resolved, setResolved] = useState<ResolvedTheme>(() =>
    resolveThemeMode(readStoredThemeMode(), systemPrefersDark()),
  );

  useEffect(() => {
    setResolved(applyThemeToDocument(mode));
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => setResolved(applyThemeToDocument(mode));
    query.addEventListener?.('change', handleChange);
    return () => query.removeEventListener?.('change', handleChange);
  }, [mode]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    setResolved(setThemeMode(next));
  }, []);

  return { mode, resolved, setMode };
}
