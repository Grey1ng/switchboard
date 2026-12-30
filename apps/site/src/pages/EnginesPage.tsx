import { useEffect, useMemo, useState } from 'react';
import { ExternalLink, GitBranch, KeyRound, Lock, Shield } from 'lucide-react';
import { SiteShell } from '@site/components/SiteShell';
import { Badge } from '@site/components/ui/badge';
import { Button } from '@site/components/ui/button';
import { ToggleGroup, ToggleGroupItem } from '@site/components/ui/toggle-group';
import { SiteProvider, useSite } from '@site/lib/site-state';
import { API_PRESETS, CLI_SPECS, copies } from '@site/data/content';
import type { CliMode } from '@site/data/content';
import { RELEASE } from '@site/data/release';
import { cn } from '@site/lib/utils';

type CliFilter = 'all' | 'native-acp' | 'dual-mode' | 'installable';

function modeBadgeVariant(mode: CliMode): 'accent' | 'success' | 'outline' {
  if (mode === 'native-acp') return 'accent';
  if (mode === 'dual-mode') return 'success';
  return 'outline';
}

function EnginesContent() {
  const { lang } = useSite();
  const t = copies[lang].engines;
  const [filter, setFilter] = useState<CliFilter>('all');

  useEffect(() => {
    document.title = t.docTitle;
  }, [t.docTitle]);

  const filteredCli = useMemo(() => {
    return CLI_SPECS.filter((cli) => {
      if (filter === 'native-acp') return cli.mode === 'native-acp';
      if (filter === 'dual-mode') return cli.mode === 'dual-mode';
      if (filter === 'installable') return cli.installable;
      return true;
    });
  }, [filter]);

  const modeLabel = (mode: CliMode) =>
    mode === 'native-acp' ? t.modeNative : mode === 'dual-mode' ? t.modeDual : t.modeBridge;

  const secIcons = [Shield, KeyRound, GitBranch, Lock];

  return (
    <SiteShell>
      <section className="border-b border-border">
        <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6 sm:py-20">
          <h1 className="max-w-3xl text-4xl font-semibold leading-tight sm:text-5xl">{t.title}</h1>
          <p className="mt-4 max-w-3xl text-base text-muted-foreground sm:text-lg">{t.lead}</p>
        </div>
      </section>

      <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6 sm:py-16">
        <section id="cli" className="scroll-mt-24">
          <h2 className="text-2xl font-semibold sm:text-3xl">{t.cliSectionTitle}</h2>
          <p className="mt-3 max-w-3xl text-muted-foreground">{t.cliSectionDesc}</p>

          <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <ToggleGroup
              type="single"
              value={filter}
              aria-label={t.cliSectionTitle}
              onValueChange={(next) => {
                if (
                  next === 'all' ||
                  next === 'native-acp' ||
                  next === 'dual-mode' ||
                  next === 'installable'
                ) {
                  setFilter(next);
                }
              }}
            >
              <ToggleGroupItem value="all" data-testid="cli-filter-all">
                {t.filterAll}
              </ToggleGroupItem>
              <ToggleGroupItem value="native-acp" data-testid="cli-filter-native-acp">
                {t.filterNative}
              </ToggleGroupItem>
              <ToggleGroupItem value="dual-mode" data-testid="cli-filter-dual-mode">
                {t.filterDual}
              </ToggleGroupItem>
              <ToggleGroupItem value="installable" data-testid="cli-filter-installable">
                {t.filterInstallable}
              </ToggleGroupItem>
            </ToggleGroup>
            <p className="font-mono text-xs text-muted-foreground" aria-live="polite">
              {t.showingCount} {filteredCli.length} {t.unitCount}
            </p>
          </div>

          <div className="mt-4 overflow-x-auto rounded-lg border border-border bg-card">
            <table className="w-full min-w-[820px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-xs text-muted-foreground">
                  <th scope="col" className="whitespace-nowrap px-4 py-3.5 font-semibold">{t.colEngine}</th>
                  <th scope="col" className="whitespace-nowrap px-4 py-3.5 font-semibold">{t.colMode}</th>
                  <th scope="col" className="whitespace-nowrap px-4 py-3.5 font-semibold">{t.colCoord}</th>
                  <th scope="col" className="whitespace-nowrap px-4 py-3.5 font-semibold">{t.colInstall}</th>
                  <th scope="col" className="whitespace-nowrap px-4 py-3.5 font-semibold">{t.colNotes}</th>
                </tr>
              </thead>
              <tbody>
                {filteredCli.map((cli) => (
                  <tr
                    key={cli.id}
                    data-testid="cli-row"
                    data-provider={cli.id}
                    className="border-b border-border align-top last:border-b-0"
                  >
                    <td className="px-4 py-4">
                      <div className="font-semibold text-foreground">{cli.name}</div>
                      <code className="mt-1 block text-xs text-muted-foreground">{cli.command}</code>
                    </td>
                    <td className="px-4 py-4">
                      <Badge variant={modeBadgeVariant(cli.mode)}>{modeLabel(cli.mode)}</Badge>
                    </td>
                    <td className="px-4 py-4 text-sm">
                      {cli.coordinator ? (
                        <span className="font-medium text-foreground">{copies[lang].common.yes}</span>
                      ) : (
                        <span className="text-muted-foreground">{copies[lang].common.no}</span>
                      )}
                    </td>
                    <td className="px-4 py-4 text-xs text-muted-foreground">
                      <div>{cli.installable ? t.installYes : t.installManual}</div>
                      <code className="mt-1 block break-all text-[11px]">{cli.installSpec}</code>
                    </td>
                    <td className="max-w-md px-4 py-4 text-xs leading-relaxed text-muted-foreground sm:text-sm">
                      {cli.note[lang]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-6 rounded-lg border border-border bg-card p-5 sm:p-6">
            <h3 className="font-mono text-base font-semibold sm:text-lg">{t.customAcpTitle}</h3>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{t.customAcpBody}</p>
          </div>
        </section>

        <section id="api" className="mt-20 scroll-mt-24">
          <h2 className="text-2xl font-semibold sm:text-3xl">{t.apiSectionTitle}</h2>
          <p className="mt-3 max-w-3xl text-muted-foreground">{t.apiSectionDesc}</p>

          <div className="mt-8 grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
            {API_PRESETS.map((preset) => (
              <div
                key={preset.vendor}
                data-testid="api-preset"
                data-vendor={preset.vendor}
                className="flex flex-col gap-3 bg-card p-5"
              >
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-base font-semibold leading-snug">{preset.label[lang]}</h3>
                  <Badge variant={preset.requiresApiKey ? 'outline' : 'success'} className="shrink-0">
                    {preset.requiresApiKey ? t.keyNeeded : t.keyFree}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
                  <span className="rounded bg-muted px-2 py-0.5">{preset.sdkKind}</span>
                  <span>{preset.vendor === 'ollama' ? 'GET /api/tags' : 'GET /models'}</span>
                </div>
                <p className="text-sm text-muted-foreground">{preset.note[lang]}</p>
              </div>
            ))}
          </div>

          <div className="mt-8 rounded-xl border border-border bg-card p-6 sm:p-8">
            <Badge variant="accent" className="font-mono">api-agent · Vercel AI SDK</Badge>
            <h3 className="mt-4 text-xl font-semibold sm:text-2xl">{t.apiAgentTitle}</h3>
            <p className="mt-3 max-w-4xl text-sm leading-relaxed text-muted-foreground sm:text-base">
              {t.apiAgentBody}
            </p>
          </div>
        </section>

        <section id="security" className="mt-20 scroll-mt-24">
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
            <div>
              <h2 className="text-2xl font-semibold sm:text-3xl">{t.secSectionTitle}</h2>
              <p className="mt-3 text-muted-foreground">{t.secSectionDesc}</p>
            </div>
            <Button asChild variant="outline" className="w-fit">
              <a href={RELEASE.securityUrl} target="_blank" rel="noreferrer">
                {t.securityPolicyLink}
                <ExternalLink />
              </a>
            </Button>
          </div>

          <div className="mt-8 grid gap-px overflow-hidden rounded-lg border border-border bg-border md:grid-cols-2">
            {t.securityItems.map((item, idx) => {
              const Icon = secIcons[idx] ?? Shield;
              return (
                <div
                  key={item.title}
                  data-testid="security-item"
                  className="bg-card p-6 sm:p-7"
                >
                  <div className="flex items-center gap-3">
                    <Icon className={cn('size-5 text-foreground')} />
                    <h3 className="text-base font-semibold sm:text-lg">{item.title}</h3>
                  </div>
                  <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{item.body}</p>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </SiteShell>
  );
}

export function EnginesPage() {
  return (
    <SiteProvider page="engines">
      <EnginesContent />
    </SiteProvider>
  );
}
