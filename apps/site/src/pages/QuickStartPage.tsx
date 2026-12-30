import { useEffect, useState } from 'react';
import { ArrowUpRight, CheckCircle2, ChevronDown, Download } from 'lucide-react';
import { SiteShell } from '@site/components/SiteShell';
import { CopyCodeBlock } from '@site/components/CopyCodeBlock';
import { Badge } from '@site/components/ui/badge';
import { Button } from '@site/components/ui/button';
import { Card, CardContent } from '@site/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@site/components/ui/collapsible';
import { Separator } from '@site/components/ui/separator';
import { ToggleGroup, ToggleGroupItem } from '@site/components/ui/toggle-group';
import { SiteProvider, pageHref, useSite } from '@site/lib/site-state';
import { SOURCE_RUN_COMMANDS, copies } from '@site/data/content';
import { RELEASE } from '@site/data/release';

type EnginePath = 'api' | 'cli';

function QuickStartContent() {
  const { lang } = useSite();
  const t = copies[lang].quickstart;
  const [path, setPath] = useState<EnginePath>('api');
  const [sourceOpen, setSourceOpen] = useState(false);
  const [openFaq, setOpenFaq] = useState<string | null>('faq-0');

  useEffect(() => {
    document.title = t.docTitle;
  }, [t.docTitle]);

  const installerCmd = `Get-FileHash .\\${RELEASE.installer.fileName} -Algorithm SHA256`;
  const portableCmd = `Get-FileHash .\\${RELEASE.portable.fileName} -Algorithm SHA256`;

  return (
    <SiteShell>
      <section className="border-b border-border">
        <div className="mx-auto max-w-4xl px-4 py-14 sm:px-6 sm:py-20">
          <h1 className="text-4xl font-semibold leading-tight sm:text-5xl">{t.title}</h1>
          <p className="mt-4 text-base text-muted-foreground sm:text-lg">{t.lead}</p>
        </div>
      </section>

      <div className="mx-auto max-w-4xl px-4 py-12 sm:px-6 sm:py-16">
        <section id="step-1" className="scroll-mt-24">
          <h2 className="text-2xl font-semibold sm:text-3xl">
            <span className="mr-2 font-mono text-base font-normal text-muted-foreground">Step 1</span>
            {t.step1Title}
          </h2>
          <p className="mt-3 text-muted-foreground">{t.step1Desc}</p>

          <div className="mt-6 flex flex-col gap-3 sm:flex-row">
            <Button asChild size="lg">
              <a href={RELEASE.installer.url}>
                <Download />
                {t.downloadInstaller}
              </a>
            </Button>
            <Button asChild size="lg" variant="outline">
              <a href={RELEASE.portable.url}>
                <Download />
                {t.downloadPortable}
              </a>
            </Button>
          </div>
          <p className="mt-3 text-sm text-muted-foreground">{t.smartTip}</p>

          <div className="mt-6 rounded-lg border border-border bg-card p-5 sm:p-6">
            <h3 className="text-base font-semibold">{t.verifyHeading}</h3>
            <div className="mt-4 grid gap-4">
              <div className="flex min-w-0 flex-col gap-3">
                <CopyCodeBlock
                  code={RELEASE.installer.sha256}
                  label="SHA-256 · Switchboard.Setup.0.1.0.exe"
                  wrap
                />
                <CopyCodeBlock code={installerCmd} label="PowerShell · Setup.exe" />
              </div>
              <div className="flex min-w-0 flex-col gap-3">
                <CopyCodeBlock
                  code={RELEASE.portable.sha256}
                  label="SHA-256 · Switchboard-0.1.0-win-x64-portable.zip"
                  wrap
                />
                <CopyCodeBlock code={portableCmd} label="PowerShell · Portable.zip" />
              </div>
            </div>
          </div>

          <Collapsible
            open={sourceOpen}
            onOpenChange={setSourceOpen}
            className="mt-6 rounded-lg border border-border bg-card"
          >
            <CollapsibleTrigger asChild>
              <button
                type="button"
                data-testid="source-collapsible-trigger"
                className="flex min-h-14 w-full items-center justify-between gap-3 px-5 py-4 text-left text-sm font-semibold hover:bg-accent/40 cursor-pointer"
              >
                <span>{t.sourceToggle}</span>
                <ChevronDown className="size-4 shrink-0 transition-transform data-[state=open]:rotate-180" />
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent className="px-5 pb-5">
              <p className="mb-4 text-sm text-muted-foreground">{t.sourceIntro}</p>
              <CopyCodeBlock code={SOURCE_RUN_COMMANDS} label="powershell" />
            </CollapsibleContent>
          </Collapsible>
        </section>

        <Separator className="my-14" />

        <section id="step-2" className="scroll-mt-24">
          <h2 className="text-2xl font-semibold sm:text-3xl">
            <span className="mr-2 font-mono text-base font-normal text-muted-foreground">Step 2</span>
            {t.step2Title}
          </h2>
          <p className="mt-3 text-muted-foreground">{t.step2Desc}</p>

          <div className="mt-6">
            <ToggleGroup
              type="single"
              value={path}
              aria-label={t.step2Title}
              onValueChange={(next) => {
                if (next === 'api' || next === 'cli') setPath(next);
              }}
            >
              <ToggleGroupItem
                value="api"
                data-testid="path-toggle-api"
                className="h-auto min-h-11 whitespace-normal text-left"
              >
                {t.pathApi}
              </ToggleGroupItem>
              <ToggleGroupItem
                value="cli"
                data-testid="path-toggle-cli"
                className="h-auto min-h-11 whitespace-normal text-left"
              >
                {t.pathCli}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>

          <Card className="mt-4" data-testid={`path-panel-${path}`}>
            <CardContent className="pt-6">
              <Badge variant={path === 'api' ? 'accent' : 'outline'} className="mb-4">
                {path === 'api' ? 'Direct API · api-agent' : 'External CLI · ACP / Headless'}
              </Badge>
              <ul className="flex flex-col gap-4">
                {(path === 'api' ? t.pathApiBullets : t.pathCliBullets).map((bullet) => (
                  <li key={bullet} className="flex items-start gap-3">
                    <CheckCircle2 className="mt-1 size-4 shrink-0 text-success" />
                    <span className="text-sm leading-relaxed sm:text-base">{bullet}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-6 flex flex-wrap gap-4 border-t border-border pt-4 text-sm">
                <a
                  href={pageHref('engines', path === 'api' ? 'api' : 'cli')}
                  className="inline-flex min-h-11 items-center gap-1 font-medium text-accent-text hover:underline"
                >
                  {path === 'api' ? '13 API presets' : '11 CLI matrix'}
                  <ArrowUpRight className="size-4" />
                </a>
              </div>
            </CardContent>
          </Card>
        </section>

        <Separator className="my-14" />

        <section id="step-3" className="scroll-mt-24">
          <h2 className="text-2xl font-semibold sm:text-3xl">
            <span className="mr-2 font-mono text-base font-normal text-muted-foreground">Step 3</span>
            {t.step3Title}
          </h2>
          <p className="mt-3 text-muted-foreground">{t.step3Desc}</p>
          <ul className="mt-6 flex flex-col gap-4 rounded-lg border border-border bg-card p-5 sm:p-6">
            {t.step3Bullets.map((bullet) => (
              <li key={bullet} className="flex items-start gap-3">
                <CheckCircle2 className="mt-1 size-4 shrink-0 text-success" />
                <span className="text-sm leading-relaxed sm:text-base">{bullet}</span>
              </li>
            ))}
          </ul>
        </section>

        <section className="mt-16">
          <h2 className="text-2xl font-semibold sm:text-3xl">{t.faqTitle}</h2>
          <div className="mt-6 rounded-lg border border-border bg-card px-5 sm:px-6">
            {t.faqs.map((faq, idx) => {
              const id = `faq-${idx}`;
              return (
                <Collapsible
                  key={faq.q}
                  open={openFaq === id}
                  onOpenChange={(open) => setOpenFaq(open ? id : null)}
                  className="border-b border-border last:border-b-0"
                >
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="flex min-h-14 w-full items-center justify-between gap-4 py-4 text-left text-sm font-semibold sm:text-base cursor-pointer"
                    >
                      <span>{faq.q}</span>
                      <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform data-[state=open]:rotate-180" />
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="pb-5 text-sm leading-relaxed text-muted-foreground">
                    {faq.a}
                  </CollapsibleContent>
                </Collapsible>
              );
            })}
          </div>
        </section>
      </div>
    </SiteShell>
  );
}

export function QuickStartPage() {
  return (
    <SiteProvider page="quickstart">
      <QuickStartContent />
    </SiteProvider>
  );
}
