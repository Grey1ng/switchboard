import { useEffect, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Download,
  ShieldCheck,
} from 'lucide-react';
import workbenchDark from '../../../../docs/screenshots/workbench-dark.png';
import workbenchLight from '../../../../docs/screenshots/workbench-light.png';
import settingsDark from '../../../../docs/screenshots/settings-dark.png';
import settingsLight from '../../../../docs/screenshots/settings-light.png';
import { SiteShell } from '@site/components/SiteShell';
import { DispatchLoopDemo } from '@site/components/DispatchLoopDemo';
import { CopyCodeBlock } from '@site/components/CopyCodeBlock';
import { Badge } from '@site/components/ui/badge';
import { Button } from '@site/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@site/components/ui/card';
import { ToggleGroup, ToggleGroupItem } from '@site/components/ui/toggle-group';
import { SiteProvider, pageHref, useSite } from '@site/lib/site-state';
import { copies } from '@site/data/content';
import { RELEASE } from '@site/data/release';

type ShowcaseView = 'workbench' | 'settings';

function HomeContent() {
  const { lang, theme } = useSite();
  const copy = copies[lang];
  const t = copy.home;
  const [view, setView] = useState<ShowcaseView>('workbench');

  useEffect(() => {
    document.title = t.docTitle;
  }, [t.docTitle]);

  const screenshotSrc =
    view === 'workbench'
      ? theme === 'dark'
        ? workbenchDark
        : workbenchLight
      : theme === 'dark'
        ? settingsDark
        : settingsLight;
  const screenshotAlt =
    view === 'workbench'
      ? theme === 'dark'
        ? t.screenshotAltWorkbenchDark
        : t.screenshotAltWorkbenchLight
      : theme === 'dark'
        ? t.screenshotAltSettingsDark
        : t.screenshotAltSettingsLight;

  const installerCmd = `Get-FileHash .\\${RELEASE.installer.fileName} -Algorithm SHA256`;
  const portableCmd = `Get-FileHash .\\${RELEASE.portable.fileName} -Algorithm SHA256`;
  const capabilitySpans = ['md:col-span-7', 'md:col-span-5', 'md:col-span-5', 'md:col-span-7'];

  return (
    <SiteShell>
      <section className="border-b border-border">
        <div className="mx-auto max-w-6xl px-4 pb-12 pt-14 text-center sm:px-6 sm:pb-16 sm:pt-20">
          <Badge variant="outline" className="mx-auto mb-6 font-mono">
            {t.heroBadge}
          </Badge>
          <h1 className="mx-auto max-w-4xl text-4xl font-semibold leading-[1.12] tracking-tight sm:text-5xl lg:text-6xl">
            {t.heroTitle}
          </h1>
          <p className="mx-auto mt-6 max-w-3xl text-base leading-relaxed text-muted-foreground sm:text-lg">
            {t.heroLead}
          </p>
          <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Button asChild size="lg" className="w-full sm:w-auto">
              <a href={RELEASE.installer.url} data-testid="hero-download-installer">
                <Download />
                {t.heroPrimary}
              </a>
            </Button>
            <Button asChild size="lg" variant="outline" className="w-full sm:w-auto">
              <a href={pageHref('quickstart')}>{t.heroSecondary}</a>
            </Button>
          </div>
          <ul className="mt-7 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-xs text-muted-foreground sm:text-sm">
            {t.heroFacts.map((fact) => (
              <li key={fact} className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="size-3.5 text-success" />
                {fact}
              </li>
            ))}
          </ul>
        </div>

        <div className="mx-auto max-w-6xl px-4 pb-14 sm:px-6 sm:pb-20">
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-col justify-between gap-3 border-b border-border px-4 py-3 sm:flex-row sm:items-center sm:px-5">
              <span className="text-sm font-semibold text-foreground">{t.showcaseTitle}</span>
              <ToggleGroup
                type="single"
                value={view}
                aria-label={t.showcaseTitle}
                onValueChange={(next) => {
                  if (next === 'workbench' || next === 'settings') setView(next);
                }}
              >
                <ToggleGroupItem value="workbench" data-testid="showcase-tab-workbench">
                  {t.viewWorkbench}
                </ToggleGroupItem>
                <ToggleGroupItem value="settings" data-testid="showcase-tab-settings">
                  {t.viewSettings}
                </ToggleGroupItem>
              </ToggleGroup>
            </div>
            <img
              src={screenshotSrc}
              alt={screenshotAlt}
              width={1600}
              height={1000}
              className="block h-auto w-full"
              data-testid="hero-screenshot"
            />
          </div>
          <p className="mt-3 text-xs text-muted-foreground sm:text-sm">{t.showcaseDesc}</p>
        </div>
      </section>

      <section className="border-b border-border bg-canvas">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20">
          <div className="max-w-3xl">
            <p className="text-sm font-medium text-accent-text">{t.compareKicker}</p>
            <h2 className="mt-2 text-2xl font-semibold sm:text-3xl">{t.compareTitle}</h2>
            <p className="mt-3 text-muted-foreground">{t.compareDesc}</p>
          </div>
          <div className="mt-10">
            <div className="hidden grid-cols-2 gap-10 border-b border-border pb-3 text-sm font-semibold md:grid">
              <span className="text-muted-foreground">{t.compareLeftHead}</span>
              <span className="text-foreground">{t.compareRightHead}</span>
            </div>
            <div>
              {t.comparisons.map((row) => (
                <div
                  key={row.left}
                  className="grid gap-3 border-b border-border py-6 last:border-b-0 md:grid-cols-2 md:gap-10"
                >
                  <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">{row.left}</p>
                  <div className="flex items-start gap-3">
                    <CheckCircle2 className="mt-1 size-4 shrink-0 text-success" />
                    <p className="text-sm font-medium leading-relaxed text-foreground sm:text-base">
                      {row.right}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="border-b border-border">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20">
          <div className="mb-10 max-w-3xl">
            <p className="text-sm font-medium text-accent-text">{t.loopKicker}</p>
            <h2 className="mt-2 text-2xl font-semibold sm:text-3xl">{t.loopTitle}</h2>
            <p className="mt-3 text-muted-foreground">{t.loopDesc}</p>
          </div>
          <DispatchLoopDemo />
        </div>
      </section>

      <section className="border-b border-border bg-canvas">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20">
          <div className="mb-10 max-w-3xl">
            <p className="text-sm font-medium text-accent-text">{t.capKicker}</p>
            <h2 className="mt-2 text-2xl font-semibold sm:text-3xl">{t.capTitle}</h2>
            <p className="mt-3 text-muted-foreground">{t.capDesc}</p>
          </div>
          <div className="grid gap-px overflow-hidden rounded-xl border border-border bg-border md:grid-cols-12">
            {t.capabilities.map((cap, idx) => (
              <div
                key={cap.title}
                className={`flex flex-col justify-between gap-8 bg-card p-6 sm:p-8 ${capabilitySpans[idx] ?? 'md:col-span-6'}`}
              >
                <div className="flex flex-col gap-3">
                  <h3 className="text-xl font-semibold leading-snug">{cap.title}</h3>
                  <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">{cap.body}</p>
                </div>
                <div>
                  <a
                    href={pageHref(cap.targetPage, cap.hash)}
                    className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-foreground hover:text-accent-text"
                  >
                    {cap.linkLabel}
                    <ArrowUpRight className="size-4" />
                  </a>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="border-b border-border">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20">
          <div className="mb-10 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
            <div>
              <p className="text-sm font-medium text-accent-text">{t.quickKicker}</p>
              <h2 className="mt-2 text-2xl font-semibold sm:text-3xl">{t.quickTitle}</h2>
            </div>
            <Button asChild variant="outline">
              <a href={pageHref('quickstart')}>
                {t.quickCta}
                <ArrowRight />
              </a>
            </Button>
          </div>
          <ol className="grid gap-8 border-y border-border py-8 md:grid-cols-3 md:gap-10">
            {t.quickSteps.map((step, idx) => (
              <li key={step.title} className="flex flex-col gap-2">
                <span className="font-mono text-xs text-muted-foreground">Step {idx + 1}</span>
                <h3 className="text-lg font-semibold">{step.title}</h3>
                <p className="text-sm text-muted-foreground">{step.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section id="download" className="bg-canvas">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20">
          <div className="mb-10 max-w-3xl">
            <p className="text-sm font-medium text-accent-text">{t.downloadKicker}</p>
            <h2 className="mt-2 text-2xl font-semibold sm:text-3xl">{t.downloadTitle}</h2>
            <p className="mt-3 text-muted-foreground">{t.downloadDesc}</p>
          </div>

          <div className="grid gap-6 md:grid-cols-2">
            {[
              {
                key: 'installer',
                badge: t.installerBadge,
                desc: t.installerDesc,
                file: RELEASE.installer,
                cmd: installerCmd,
              },
              {
                key: 'portable',
                badge: t.portableBadge,
                desc: t.portableDesc,
                file: RELEASE.portable,
                cmd: portableCmd,
              },
            ].map((item) => (
              <Card key={item.key} className="flex min-w-0 flex-col">
                <CardHeader>
                  <Badge variant={item.key === 'installer' ? 'accent' : 'outline'} className="w-fit">
                    {item.badge}
                  </Badge>
                  <CardTitle className="mt-2 break-all font-mono text-base sm:text-lg">
                    {item.file.fileName}
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">{item.desc}</p>
                </CardHeader>
                <CardContent className="flex flex-1 flex-col justify-between gap-5">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">{t.sizeLabel}</span>
                    <span className="font-mono font-semibold tabular-nums">{item.file.size}</span>
                  </div>
                  <Button asChild size="lg" className="w-full">
                    <a
                      href={item.file.url}
                      data-testid={item.key === 'installer' ? 'download-installer' : 'download-portable'}
                    >
                      <Download />
                      {t.downloadButton} {item.file.size}
                    </a>
                  </Button>
                  <div className="flex flex-col gap-3">
                    <span className="text-xs font-medium text-muted-foreground">{t.shaLabel}</span>
                    <CopyCodeBlock code={item.file.sha256} label="SHA-256" wrap />
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          <div className="mt-8 rounded-lg border border-border bg-card p-5 sm:p-6">
            <h3 className="text-base font-semibold">{t.verifyTitle}</h3>
            <p className="mt-1 text-sm text-muted-foreground">{t.verifyDesc}</p>
            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              <CopyCodeBlock code={installerCmd} label="PowerShell · Setup.exe" />
              <CopyCodeBlock code={portableCmd} label="PowerShell · Portable.zip" />
            </div>
            <div className="mt-4">
              <a
                href={RELEASE.checksumsUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-accent-text hover:underline"
              >
                {t.checksumsLink}
                <ArrowUpRight className="size-4" />
              </a>
            </div>
          </div>

          <div className="mt-6 flex items-start gap-3 rounded-lg border border-border bg-secondary/40 p-5 sm:p-6">
            <ShieldCheck className="mt-0.5 size-5 shrink-0 text-accent-text" />
            <div>
              <h3 className="text-sm font-semibold sm:text-base">{t.smartTitle}</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{t.smartBody}</p>
              <p className="mt-3 text-xs text-muted-foreground sm:text-sm">{t.platformNote}</p>
            </div>
          </div>
        </div>
      </section>
    </SiteShell>
  );
}

export function HomePage() {
  return (
    <SiteProvider page="home">
      <HomeContent />
    </SiteProvider>
  );
}
