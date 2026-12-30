// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HomePage } from '@site/pages/HomePage';
import { QuickStartPage } from '@site/pages/QuickStartPage';
import { EnginesPage } from '@site/pages/EnginesPage';
import { pageHref } from '@site/lib/site-state';
import { RELEASE } from '@site/data/release';

const clipboardWrite = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });
  clipboardWrite.mockClear();
  document.documentElement.dataset.theme = 'dark';
  document.documentElement.classList.remove('light');
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

describe('HomePage', () => {
  it('renders hero title, real v0.1.0 download URLs, SHA-256 hashes and SmartScreen notice', () => {
    render(<HomePage />);

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      '一个总控，调度本机全部 AI 编程引擎',
    );

    const heroCta = screen.getByTestId('hero-download-installer') as HTMLAnchorElement;
    expect(heroCta.getAttribute('href')).toBe(RELEASE.installer.url);
    expect(heroCta.getAttribute('href')).toContain('v0.1.0');
    expect(heroCta.textContent).toContain('下载 Windows 安装包（v0.1.0）');

    const installerLink = screen.getByTestId('download-installer') as HTMLAnchorElement;
    const portableLink = screen.getByTestId('download-portable') as HTMLAnchorElement;
    expect(installerLink.getAttribute('href')).toBe(RELEASE.installer.url);
    expect(portableLink.getAttribute('href')).toBe(RELEASE.portable.url);

    expect(screen.getByText(RELEASE.installer.sha256)).toBeTruthy();
    expect(screen.getByText(RELEASE.portable.sha256)).toBeTruthy();
    expect(RELEASE.installer.sha256).toBe(
      '5b94e0ad341f4e039faf88b92e6af4deb9bfdda83e26ca310a6d9e131b8a8036',
    );
    expect(RELEASE.portable.sha256).toBe(
      'acb8de6a32db21ddc29ce0941adbc5c9499687303e3d44e3a9f7ff59991d5468',
    );
    expect(screen.getAllByText(/SmartScreen/).length).toBeGreaterThan(0);
  });

  it('switches light/dark theme with matching screenshots, persists theme, and toggles showcase view', () => {
    const { unmount } = render(<HomePage />);
    const img = screen.getByTestId('hero-screenshot') as HTMLImageElement;

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(img.getAttribute('src')).toContain('workbench-dark');

    fireEvent.click(screen.getByTestId('showcase-tab-settings'));
    expect(screen.getByTestId('hero-screenshot').getAttribute('src')).toContain('settings-dark');

    fireEvent.click(screen.getByTestId('theme-toggle'));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.classList.contains('light')).toBe(true);
    expect(window.localStorage.getItem('switchboard-site-theme')).toBe('light');
    expect((screen.getByTestId('hero-screenshot') as HTMLImageElement).getAttribute('src')).toContain(
      'settings-light',
    );

    fireEvent.click(screen.getByTestId('showcase-tab-workbench'));
    expect((screen.getByTestId('hero-screenshot') as HTMLImageElement).getAttribute('src')).toContain(
      'workbench-light',
    );

    unmount();
    render(<HomePage />);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('switches zh <-> en with html lang and title sync, and honours ?lang=en over localStorage', () => {
    const { unmount } = render(<HomePage />);
    expect(document.documentElement.lang).toBe('zh-CN');

    fireEvent.click(screen.getByTestId('lang-toggle'));
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe('Switchboard — One coordinator for every coding agent on your machine');
    expect(window.localStorage.getItem('switchboard-site-lang')).toBe('en');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'One coordinator for every coding agent on your machine',
    );

    unmount();
    render(<QuickStartPage />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('3-Minute Quickstart');
    expect(document.title).toBe('Quickstart — Switchboard');
    cleanup();

    window.localStorage.setItem('switchboard-site-lang', 'zh');
    window.history.replaceState({}, '', '/engines/?lang=en');
    render(<EnginesPage />);
    expect(document.documentElement.lang).toBe('en');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Engine Matrix & Local Security Boundaries',
    );
  });

  it('walks all 5 dispatch loop steps by click and ArrowRight keyboard navigation', () => {
    render(<HomePage />);

    const panel = () => screen.getByTestId('loop-detail-panel');
    expect(panel().textContent).toContain('GRADED');

    fireEvent.click(screen.getByTestId('loop-step-route'));
    expect(screen.getByTestId('loop-step-route').getAttribute('aria-selected')).toBe('true');
    expect(panel().textContent).toContain('board_create_tasks');

    fireEvent.click(screen.getByTestId('loop-step-worktree'));
    expect(panel().textContent).toContain('collab/card-1-idempotent-retry');

    fireEvent.click(screen.getByTestId('loop-step-verify'));
    expect(panel().textContent).toContain('14 passed (14)');

    fireEvent.click(screen.getByTestId('loop-step-review'));
    expect(panel().textContent).toContain('review_submit_verdict');
    expect(panel().textContent).toContain('PASS');

    const goalTab = screen.getByTestId('loop-step-goal');
    goalTab.focus();
    fireEvent.keyDown(goalTab, { key: 'ArrowRight' });
    expect(screen.getByTestId('loop-step-route').getAttribute('aria-selected')).toBe('true');
  });
});

describe('QuickStartPage', () => {
  it('switches API vs CLI engine path, expands source collapsible, and shows copy feedback', async () => {
    render(<QuickStartPage />);

    expect(screen.getByTestId('path-panel-api').textContent).toContain('Windows DPAPI');

    fireEvent.click(screen.getByTestId('path-toggle-cli'));
    expect(screen.getByTestId('path-panel-cli').textContent).toContain('一键安装');
    expect(screen.queryByTestId('path-panel-api')).toBeNull();

    expect(screen.queryByText(/git clone https:\/\/github.com\/Grey1ng\/switchboard\.git/)).toBeNull();
    fireEvent.click(screen.getByTestId('source-collapsible-trigger'));

    await waitFor(() => {
      expect(
        screen.getAllByText(/git clone https:\/\/github.com\/Grey1ng\/switchboard\.git/).length,
      ).toBeGreaterThan(0);
    });

    const copyButtons = screen.getAllByRole('button', { name: '复制' });
    fireEvent.click(copyButtons[0]!);
    await waitFor(() => {
      expect(clipboardWrite).toHaveBeenCalled();
      expect(screen.getAllByText('已复制').length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByText(/会被上传到 Switchboard 服务器吗/));
    await waitFor(() => {
      expect(screen.getByText(/Windows 原生 DPAPI/)).toBeTruthy();
    });
  });
});

describe('EnginesPage', () => {
  it('filters the 11 CLI matrix accurately and lists 13 API presets and 4 security boundaries', () => {
    render(<EnginesPage />);

    expect(screen.getAllByTestId('cli-row')).toHaveLength(11);

    fireEvent.click(screen.getByTestId('cli-filter-native-acp'));
    expect(screen.getAllByTestId('cli-row')).toHaveLength(8);

    fireEvent.click(screen.getByTestId('cli-filter-dual-mode'));
    const dualRows = screen.getAllByTestId('cli-row');
    expect(dualRows).toHaveLength(2);
    expect(dualRows.map((r) => r.getAttribute('data-provider'))).toEqual(['claude', 'codex']);

    fireEvent.click(screen.getByTestId('cli-filter-installable'));
    expect(screen.getAllByTestId('cli-row')).toHaveLength(9);

    fireEvent.click(screen.getByTestId('cli-filter-all'));
    expect(screen.getAllByTestId('cli-row')).toHaveLength(11);

    expect(screen.getAllByTestId('api-preset')).toHaveLength(13);
    expect(document.querySelector('[data-vendor="ollama"]')).toBeTruthy();
    expect(screen.getAllByTestId('security-item')).toHaveLength(4);
    expect(within(document.body).getByText(/custom-acp:<slug>/)).toBeTruthy();
  });
});

describe('pageHref', () => {
  it('builds clean links for ./, / and /switchboard/ bases without double slashes', () => {
    expect(pageHref('home', undefined, './')).toBe('./');
    expect(pageHref('quickstart', undefined, './')).toBe('./quickstart/');
    expect(pageHref('engines', undefined, './')).toBe('./engines/');

    expect(pageHref('home', undefined, '/')).toBe('/');
    expect(pageHref('quickstart', undefined, '/')).toBe('/quickstart/');
    expect(pageHref('engines', undefined, '/')).toBe('/engines/');

    expect(pageHref('home', undefined, '/switchboard/')).toBe('/switchboard/');
    expect(pageHref('quickstart', undefined, '/switchboard/')).toBe('/switchboard/quickstart/');
    expect(pageHref('engines', undefined, '/switchboard/')).toBe('/switchboard/engines/');

    const hashed = [
      pageHref('home', 'download', '/'),
      pageHref('quickstart', '#step-3', '/switchboard/'),
      pageHref('engines', 'cli', '/switchboard/'),
      pageHref('engines', 'security', './'),
    ];
    for (const url of hashed) {
      expect(url).not.toContain('//');
      expect(url.split('#')).toHaveLength(2);
    }
    expect(pageHref('home', 'download', '/switchboard/')).toBe('/switchboard/#download');
    expect(pageHref('quickstart', 'step-3', '/switchboard/')).toBe('/switchboard/quickstart/#step-3');
  });
});
