import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

export type SiteLang = 'zh' | 'en';
export type SiteTheme = 'dark' | 'light';
export type SitePage = 'home' | 'quickstart' | 'engines';

const THEME_STORAGE_KEY = 'switchboard-site-theme';
const LANG_STORAGE_KEY = 'switchboard-site-lang';

export interface SiteContextValue {
  lang: SiteLang;
  setLang: (lang: SiteLang) => void;
  theme: SiteTheme;
  setTheme: (theme: SiteTheme) => void;
  page: SitePage;
}

const SiteContext = createContext<SiteContextValue | null>(null);

export function pageHref(
  page: SitePage,
  hash?: string,
  baseUrl: string = import.meta.env.BASE_URL || './',
): string {
  const cleanHash = hash ? `#${hash.replace(/^#+/, '')}` : '';
  if (baseUrl === './' || baseUrl === '') {
    const rel =
      page === 'home' ? './' : page === 'quickstart' ? './quickstart/' : './engines/';
    return `${rel}${cleanHash}`;
  }
  const trimmed = baseUrl.replace(/^\/+|\/+$/g, '');
  const prefix = trimmed ? `/${trimmed}` : '';
  const sub = page === 'home' ? '' : page === 'quickstart' ? '/quickstart/' : '/engines/';
  return `${prefix}${sub || '/'}${cleanHash}`;
}

function readInitialTheme(): SiteTheme {
  if (typeof window === 'undefined') return 'dark';
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    // storage unavailable
  }
  const attr = document.documentElement.dataset.theme;
  return attr === 'light' ? 'light' : 'dark';
}

function readInitialLang(): SiteLang {
  if (typeof window === 'undefined') return 'zh';
  try {
    const param = new URLSearchParams(window.location.search).get('lang');
    if (param === 'en' || param === 'zh') return param;
  } catch {
    // ignore malformed query
  }
  try {
    const stored = window.localStorage.getItem(LANG_STORAGE_KEY);
    if (stored === 'en' || stored === 'zh') return stored;
  } catch {
    // storage unavailable
  }
  return 'zh';
}

function applyThemeToDocument(theme: SiteTheme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle('light', theme === 'light');
  root.classList.toggle('dark', theme === 'dark');
}

export function SiteProvider({
  page,
  children,
}: {
  page: SitePage;
  children: ReactNode;
}) {
  const [theme, setThemeState] = useState<SiteTheme>(readInitialTheme);
  const [lang, setLangState] = useState<SiteLang>(readInitialLang);

  useEffect(() => {
    applyThemeToDocument(theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // storage unavailable
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, lang);
    } catch {
      // storage unavailable
    }
  }, [lang]);

  const setTheme = useCallback((next: SiteTheme) => setThemeState(next), []);
  const setLang = useCallback((next: SiteLang) => setLangState(next), []);

  const value = useMemo<SiteContextValue>(
    () => ({ lang, setLang, theme, setTheme, page }),
    [lang, setLang, theme, setTheme, page],
  );

  return <SiteContext.Provider value={value}>{children}</SiteContext.Provider>;
}

export function useSite(): SiteContextValue {
  const ctx = useContext(SiteContext);
  if (!ctx) throw new Error('useSite must be used inside SiteProvider');
  return ctx;
}
