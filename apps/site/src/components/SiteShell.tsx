import { useState } from 'react';
import type { ReactNode } from 'react';
import { Download, Menu, Moon, Sun, X } from 'lucide-react';
import { BrandMark } from '@site/components/BrandMark';
import { Button } from '@site/components/ui/button';
import { Separator } from '@site/components/ui/separator';
import { pageHref, useSite } from '@site/lib/site-state';
import { copies } from '@site/data/content';
import type { SitePage } from '@site/lib/site-state';
import { RELEASE } from '@site/data/release';
import { cn } from '@site/lib/utils';

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className={cn('size-4 shrink-0', className)}
    >
      <path d="M12 2C6.48 2 2 6.58 2 12.26c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49 0-.24-.01-.88-.01-1.73-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.62.07-.62 1 .07 1.53 1.06 1.53 1.06.89 1.57 2.34 1.12 2.91.85.09-.66.35-1.12.63-1.38-2.22-.26-4.56-1.14-4.56-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.7 0 0 .84-.28 2.75 1.05A9.38 9.38 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.4.2 2.44.1 2.7.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9 0 1.37-.01 2.47-.01 2.81 0 .27.18.59.69.49A10.27 10.27 0 0 0 22 12.26C22 6.58 17.52 2 12 2Z" />
    </svg>
  );
}

export function SiteShell({ children }: { children: ReactNode }) {
  const { lang, setLang, theme, setTheme, page } = useSite();
  const copy = copies[lang];
  const [menuOpen, setMenuOpen] = useState(false);

  const navItems: { key: SitePage; label: string }[] = [
    { key: 'home', label: copy.nav.home },
    { key: 'quickstart', label: copy.nav.quickstart },
    { key: 'engines', label: copy.nav.engines },
  ];

  return (
    <div id="top" className="flex min-h-screen flex-col bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-primary-foreground"
      >
        {copy.nav.skipToContent}
      </a>

      <header className="sticky top-0 z-50 border-b border-border/80 bg-background/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-2 px-4 sm:px-6">
          <a
            href={pageHref('home')}
            className="flex min-h-11 shrink-0 items-center gap-2.5 rounded-md pr-2 text-foreground"
          >
            <BrandMark className="size-6 text-foreground" />
            <span className="text-base font-semibold tracking-tight">Switchboard</span>
          </a>

          <nav aria-label="Main" className="hidden items-center gap-1 md:flex">
            {navItems.map((item) => {
              const active = item.key === page;
              return (
                <a
                  key={item.key}
                  href={pageHref(item.key)}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'flex min-h-11 items-center rounded-md px-3.5 text-sm font-medium transition-colors',
                    active
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                  )}
                >
                  {item.label}
                </a>
              );
            })}
          </nav>

          <div className="flex items-center gap-1 sm:gap-1.5">
            <Button
              type="button"
              variant="ghost"
              className="min-w-11 px-2 font-semibold"
              aria-label={copy.nav.langSwitch}
              data-testid="lang-toggle"
              onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}
            >
              {lang === 'zh' ? 'EN' : '中'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={theme === 'dark' ? copy.nav.themeToLight : copy.nav.themeToDark}
              data-testid="theme-toggle"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            >
              {theme === 'dark' ? <Sun /> : <Moon />}
            </Button>
            <a
              href={RELEASE.repoUrl}
              target="_blank"
              rel="noreferrer"
              aria-label={copy.nav.github}
              title={copy.nav.github}
              className="hidden h-11 w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground sm:inline-flex"
            >
              <GitHubIcon />
            </a>
            <Button asChild className="hidden md:inline-flex">
              <a href={RELEASE.installer.url}>
                <Download />
                {copy.nav.download}
              </a>
            </Button>
            <Button asChild size="icon" className="md:hidden" variant="default">
              <a href={RELEASE.installer.url} aria-label={copy.nav.download}>
                <Download />
              </a>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="md:hidden"
              aria-expanded={menuOpen}
              aria-controls="mobile-nav"
              aria-label={menuOpen ? copy.nav.closeMenu : copy.nav.menu}
              onClick={() => setMenuOpen((v) => !v)}
            >
              {menuOpen ? <X /> : <Menu />}
            </Button>
          </div>
        </div>

        {menuOpen ? (
          <nav
            id="mobile-nav"
            aria-label="Mobile"
            className="border-t border-border bg-background px-4 pb-4 pt-2 md:hidden"
          >
            <div className="flex flex-col gap-1">
              {navItems.map((item) => {
                const active = item.key === page;
                return (
                  <a
                    key={item.key}
                    href={pageHref(item.key)}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setMenuOpen(false)}
                    className={cn(
                      'flex min-h-11 items-center rounded-md px-3 text-base font-medium',
                      active ? 'bg-secondary text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {item.label}
                  </a>
                );
              })}
              <a
                href={RELEASE.repoUrl}
                target="_blank"
                rel="noreferrer"
                className="flex min-h-11 items-center gap-2 rounded-md px-3 text-sm text-muted-foreground"
              >
                <GitHubIcon />
                {copy.nav.github}
              </a>
            </div>
          </nav>
        ) : null}
      </header>

      <main id="main-content" className="flex-1">
        {children}
      </main>

      <footer className="border-t border-border bg-canvas">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-10 sm:px-6">
          <div className="flex flex-col justify-between gap-5 md:flex-row md:items-center">
            <div className="flex items-start gap-3">
              <BrandMark className="mt-0.5 size-6 shrink-0 text-foreground" />
              <div>
                <div className="text-sm font-semibold">Switchboard</div>
                <p className="mt-1 text-sm text-muted-foreground">{copy.footer.tagline}</p>
              </div>
            </div>
            <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-1 gap-y-1">
              {[
                { label: copy.footer.license, href: RELEASE.licenseUrl, external: true },
                { label: copy.nav.github, href: RELEASE.repoUrl, external: true },
                { label: copy.footer.releases, href: RELEASE.releasesUrl, external: true },
                { label: copy.footer.security, href: RELEASE.securityUrl, external: true },
                { label: copy.footer.contributing, href: RELEASE.contributingUrl, external: true },
              ].map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  target={link.external ? '_blank' : undefined}
                  rel={link.external ? 'noreferrer' : undefined}
                  className="inline-flex min-h-11 items-center rounded-md px-3 text-sm text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                >
                  {link.label}
                </a>
              ))}
              <a
                href="#top"
                className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-foreground hover:bg-accent/60"
              >
                {copy.footer.backTop}
              </a>
            </nav>
          </div>
          <Separator />
          <p className="text-xs leading-relaxed text-muted-foreground">{copy.footer.platform}</p>
        </div>
      </footer>
    </div>
  );
}
