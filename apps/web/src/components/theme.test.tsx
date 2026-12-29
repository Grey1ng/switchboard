// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeToggle } from '@/components/ThemeToggle';
import { applyThemeToDocument, readStoredThemeMode, setThemeMode, THEME_STORAGE_KEY } from '@/lib/theme';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  document.documentElement.className = '';
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeMode;
});

describe('亮暗双主题切换', () => {
  it('applyThemeToDocument 仅通过语义 class 与 data 属性切换亮暗主题', () => {
    const resolvedLight = applyThemeToDocument('light', { doc: document, prefersDark: true });
    expect(resolvedLight).toBe('light');
    expect(document.documentElement.classList.contains('light')).toBe(true);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.themeMode).toBe('light');

    const resolvedDark = applyThemeToDocument('dark', { doc: document, prefersDark: false });
    expect(resolvedDark).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.classList.contains('light')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.themeMode).toBe('dark');

    const resolvedSystem = applyThemeToDocument('system', { doc: document, prefersDark: false });
    expect(resolvedSystem).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.themeMode).toBe('system');
  });

  it('ThemeToggle 点击切换「暗色 / 亮色 / 跟随系统」并持久化到 localStorage', async () => {
    const user = userEvent.setup();
    render(<ThemeToggle />);

    await user.click(screen.getByTestId('theme-light'));
    expect(document.documentElement.classList.contains('light')).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(readStoredThemeMode(window.localStorage)).toBe('light');

    await user.click(screen.getByTestId('theme-dark'));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.classList.contains('light')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    await user.click(screen.getByTestId('theme-system'));
    expect(document.documentElement.dataset.themeMode).toBe('system');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');

    const resolved = setThemeMode('dark');
    expect(resolved).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('组件源码零硬编码色值、零手写 dark: 颜色覆写，全部消费语义 Token', () => {
    const componentsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'components',
    );
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/u.test(entry.name)) files.push(full);
      }
    };
    walk(componentsDir);
    expect(files.length).toBeGreaterThan(10);

    const violations: string[] = [];
    const hexColor = /#[0-9a-fA-F]{3,8}\b/u;
    const functionalColor = /\b(?:rgb|rgba|hsl|hsla)\(/u;
    const darkOverride = /\bdark:[a-z]/u;
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      if (hexColor.test(source)) violations.push(`${path.basename(file)}: 含硬编码十六进制色值`);
      if (functionalColor.test(source)) violations.push(`${path.basename(file)}: 含硬编码 rgb/hsl 色值`);
      if (darkOverride.test(source)) violations.push(`${path.basename(file)}: 含手写 dark: 颜色覆写`);
    }
    expect(violations).toEqual([]);
  });
});
