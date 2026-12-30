import type { Config } from '../core/config';
import { createReport, isIgnored, toFindings } from '../core/report';
import type { Report } from '../core/types';
import { crawl, type CrawlDependencies, type CrawlOptions, type Site } from '../crawl/crawler';
import { internalPageRank } from '../crawl/pagerank';
import { auditSite, isRefused } from '../crawl/rules';
import { templateProblems, templatesOf } from '../crawl/templates';
import { auditPage, UNREACHABLE } from '../page/rules';
import { pageSignals } from '../page/schema';
import { siteDefect } from './doctorHttps';

/** Share of internal URLs without any error, as in other site audit tools. */
function healthScore(site: Site, urlsWithErrors: Set<string>): number {
  // Nothing is known about the pages that robots cannot read.
  const known = [...site.visits.values()].filter((v) => !v.skipped && !isRefused(v.status));
  const urls = new Set(known.map((v) => v.finalUrl).filter((u) => u.startsWith(`${site.origin}/`)));
  const healthy = [...urls].filter((url) => (site.pages.get(url)?.status ?? 0) < 400 && site.pages.has(url) && !urlsWithErrors.has(url));
  return urls.size ? Math.round((healthy.length / urls.size) * 100) : 0;
}

export function siteReport(site: Site, target: string, config: Config): Report {
  const pages = [...site.pages.values()];
  const findings = [
    // Broken pages are reported where they are linked from.
    ...pages.filter((p) => p.status < 400 || p.url === site.startUrl).flatMap((page) => auditPage(page, config)),
    ...auditSite(site, config),
  ].filter((f) => !isIgnored(f, config));
  const errors = new Set(findings.filter((f) => f.severity === 'error').map((f) => f.url));
  const ranks = internalPageRank(site);
  const live = pages.filter((p) => p.isHtml && p.status < 300).map((p) => p.url);
  // The sitemap also tells the shape of the pages that were not read.
  const own = site.sitemap.urls.filter((url) => url.startsWith(`${site.origin}/`));
  const templates = templateProblems(findings, live, templatesOf([...live, ...own]));
  const health = healthScore(site, errors);
  const refused = pages.filter((p) => isRefused(p.status)).length;

  return createReport(
    {
      command: 'crawl',
      target,
      findings,
      stats: {
        'Health score': `${health}/100`,
        'URLs crawled': site.visits.size,
        'HTML pages': live.length,
        'External links checked': site.external.size,
        'Resources checked': site.resources.size,
        ...(site.trackers.size ? { 'Trackers, not requested': site.trackers.size } : {}),
        'Sitemap URLs': site.sitemap.urls.length,
        ...(refused ? { 'Pages that refuse robots, not audited': refused } : {}),
        ...(site.resumed ? { 'Pages from an earlier run': `${site.resumed.pages}, the oldest read on ${site.resumed.since.slice(0, 16).replace('T', ' ')} UTC` } : {}),
        ...(site.truncated ? { Crawl: `partial${site.sampled ? ', some pages of each template' : ''}, orphan pages are not reported` } : {}),
      },
      data: {
        healthScore: health,
        origin: site.origin,
        truncated: site.truncated,
        ...(site.sampled ? { sampled: true } : {}),
        ...(templates.length ? { templates } : {}),
        ...(site.sitemapLanguages ? { sitemapLanguages: true } : {}),
        ...(site.sitemap.unread.length ? { unreadSitemaps: site.sitemap.unread } : {}),
        pages: pages.map((p) => ({
          url: p.url,
          status: p.status,
          depth: site.depth.get(p.url) ?? null,
          title: p.titles[0] ?? null,
          description: p.descriptions[0] ?? null,
          h1: p.headings.find((h) => h.level === 1)?.text ?? null,
          canonical: p.canonical ?? null,
          noindex: p.noindex,
          ...pageSignals(p),
          words: p.wordCount,
          timeMs: p.timeMs,
          bytes: p.bytes,
          inlinks: site.inlinks.get(p.url)?.size ?? 0,
          pageRank: ranks.get(p.url) ?? 0,
        })),
      },
    },
    config,
  );
}

/** Report of a site that cannot be opened by its own fault. */
export function unreachableReport(error: unknown, start: URL, config: Config): Report | undefined {
  const defect = siteDefect(error, start);
  return defect === undefined ? undefined : createReport(
    {
      command: 'crawl', target: start.href, stats: { 'URLs crawled': 0 },
      findings: toFindings(UNREACHABLE, defect, start.href, config),
      data: { healthScore: 0, truncated: true, pages: [] },
    },
    config,
  );
}

export async function crawlCommand(
  start: URL,
  options: CrawlOptions,
  config: Config,
  dependencies: CrawlDependencies,
): Promise<Report> {
  let site: Site;
  try {
    site = await crawl(start.href, options, dependencies);
  } catch (error) {
    const report = unreachableReport(error, start, config);
    if (!report) throw error;
    return report;
  }
  return siteReport(site, start.href, config);
}
