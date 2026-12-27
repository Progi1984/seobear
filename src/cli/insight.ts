import type { Command } from 'commander';
import { Crux, cruxReport } from '../api/crux';
import { periods, SearchConsole, siteProperty } from '../api/searchConsole';
import { aiAccess } from '../commands/aiAccess';
import { citabilityOf, citabilityReport } from '../commands/citability';
import { crawlCommand } from '../commands/crawl';
import { linkSuggestions } from '../commands/linkSuggestions';
import { planReport } from '../commands/plan';
import { schemaReport } from '../commands/schema';
import { readReport } from '../core/baseline';
import type { Config } from '../core/config';
import type { Finding, Report } from '../core/types';
import { crawl, type PageLoader, type Site } from '../crawl/crawler';
import { stripControl } from '../utils/output';
import { bareHost, parseTarget, UsageError } from '../utils/target';
import {
  crawlOptions, crawlProgress, createClient, percentage, positiveInt, withCrawlOptions, withLoader, withNetworkOptions, withRenderOption, withReportOptions,
  type CrawlFlags, type NetworkOptions, type RenderFlag, type ReportOptions, type TrackerFlag,
} from './options';
import { runReport } from './search';

export type SiteFlags = ReportOptions & CrawlFlags & NetworkOptions & RenderFlag & TrackerFlag;

export const withSiteOptions = (command: Command) => withReportOptions(withCrawlOptions(withRenderOption(withNetworkOptions(command))));

/** Report of a previous crawl, that must be about the same site. */
function savedCrawl(file: string, input: string): Report {
  const report = readReport(file);
  if (report.command !== 'crawl') throw new UsageError(`${file} is not the JSON report of the crawl command`);
  const { host } = parseTarget(input);
  // The start page may redirect to another host.
  const hosts = [report.target, String(report.data?.origin)].filter((url) => URL.canParse(url)).map((url) => bareHost(new URL(url).host));
  if (!hosts.includes(bareHost(host))) throw new UsageError(`${file} is the crawl of ${report.target}, not of ${host}`);
  return report;
}

async function newCrawl(input: string, flags: SiteFlags, config: Config): Promise<Report> {
  const start = parseTarget(input);
  const { onProgress, clear } = crawlProgress();
  return withLoader(flags, start, config, (client, loadPage) =>
    crawlCommand(start, crawlOptions(flags, config), config, { client, loadPage, onProgress })).finally(clear);
}

/** Core Web Vitals of the host that was crawled. The crawl is not lost when they cannot be read. */
export async function fieldData(crux: Crux, origin: string, config: Config): Promise<{ vitals?: Finding[]; vitalsStatus?: string; failures?: string[] }> {
  try {
    const report = await cruxReport(crux, [parseTarget(origin)], { origin: true, history: false }, config);
    const vitals = report.findings.filter((f) => f.severity !== 'info');
    const status = !report.table?.rows.length ? 'not enough visitors to have data' : vitals.length ? `${vitals.length} to improve` : 'good';
    return { vitals, vitalsStatus: `${status} (${origin})` };
  } catch (error) {
    return { failures: [(error as Error).message] };
  }
}

export async function crawlSite(input: string, flags: SiteFlags, config: Config): Promise<Site> {
  const start = parseTarget(input);
  const { onProgress, clear } = crawlProgress();
  const options = { ...crawlOptions(flags, config), checkExternal: false, checkResources: false };
  return withLoader(flags, start, config, (client, loadPage) =>
    crawl(start.href, options, { client, loadPage, onProgress })).finally(clear);
}

/** Runs a task on pages of a single host, with the network options. */
async function onPages(urls: string[], flags: NetworkOptions & RenderFlag & TrackerFlag, config: Config, task: (urls: string[], loadPage: PageLoader) => Promise<Report>) {
  const targets = urls.map((u) => parseTarget(u));
  if (new Set(targets.map((t) => t.host)).size > 1) throw new UsageError('All URLs must be on the same host');
  return withLoader(flags, targets[0], config, (_, loadPage) => task(targets.map((t) => t.href), loadPage));
}

export function registerInsightCommands(program: Command): void {
  withReportOptions(
    withRenderOption(withNetworkOptions(program.command('schema <urls...>').description('Propose the JSON-LD that pages lack, from their own content'))),
  ).action((urls: string[], o: ReportOptions & NetworkOptions & RenderFlag & TrackerFlag) =>
    runReport(o, async (config) => {
      const report = await onPages(urls, o, config, (list, loadPage) => schemaReport(list, loadPage, config));
      if (o.format === 'console') {
        for (const { url, script } of report.data!.proposals as { url: string; script: string | null }[]) {
          // Line by line: page content must not drive the terminal.
          if (script) console.log(`<!-- ${stripControl(url)} -->\n${script.split('\n').map(stripControl).join('\n')}\n`);
        }
      }
      return report;
    }));

  withSiteOptions(
    program
      .command('citability <urls...>')
      .description('How easy pages are to quote for AI assistants: direct answers, clear sections, figures, sources')
      .option('--site', 'crawl the site from the URL and score every page')
      .option('--min-score <n>', 'fail when a page scores less, up to 100', percentage)
      .option('--limit <n>', 'rows to display', positiveInt, 50),
  ).action((urls: string[], o: SiteFlags & { site?: boolean; minScore?: number; limit: number }) =>
    runReport(o, async (config) => {
      if (!o.site) return onPages(urls, o, config, (list, loadPage) => citabilityOf(list, loadPage, o, config));
      if (urls.length > 1) throw new UsageError('--site takes a single URL');
      const site = await crawlSite(urls[0], o, config);
      const live = [...site.pages.values()].filter((p) => p.isHtml && p.status < 300);
      if (!live.length) throw new Error(`No page of ${site.origin} could be read`);
      const pages = live.filter((p) => !p.noindex && (!p.canonical || p.canonical === p.url));
      return citabilityReport(pages, site.origin, { minScore: o.minScore, limit: o.limit, truncated: site.truncated }, config);
    }));

  withSiteOptions(
    program
      .command('links <url>')
      .description('Internal links to add: pages that mention the topic of another one without linking to it')
      .option('--per-page <n>', 'suggestions for each target page', positiveInt, 5)
      .option('--limit <n>', 'rows to display', positiveInt, 50),
  ).action((url: string, o: SiteFlags & { perPage: number; limit: number }) =>
    runReport(o, async (config) => linkSuggestions(await crawlSite(url, o, config), o, config)));

  withSiteOptions(
    program
      .command('plan <url>')
      .description('What to fix first: crawl, weighted by the traffic of each page and the work needed')
      .option('--crawl <report.json>', 'use the JSON report of a previous crawl')
      .option('--gsc <property>', 'weight pages with Search Console, and add ranking opportunities')
      .option('--crux', 'add the Core Web Vitals of real visitors')
      .option('--limit <n>', 'actions to display', positiveInt, 20),
  ).action((url: string, o: SiteFlags & { crawl?: string; gsc?: string; crux?: boolean; limit: number }) =>
    runReport(o, async (config) => {
      // Files and credentials first: a mistake must not waste a crawl.
      const saved = o.crawl ? savedCrawl(o.crawl, url) : undefined;
      const crux = o.crux ? new Crux() : undefined;
      const traffic = o.gsc ? await new SearchConsole().query(siteProperty(o.gsc), periods(28).current, ['page']) : undefined;
      const crawl = saved ?? await newCrawl(url, o, config);
      const field = crux ? await fieldData(crux, String(crawl.data?.origin ?? crawl.target), config) : {};
      return planReport({ crawl, traffic, ...field }, o.limit, config);
    }));

  withReportOptions(
    withNetworkOptions(program.command('ai:access <url>').description('What AI robots really get: robots.txt, firewall and content, compared with a visitor')),
  ).action((url: string, o: ReportOptions & NetworkOptions) =>
    runReport(o, async (config) => {
      if (o.userAgent) throw new UsageError('--user-agent does not apply: this command uses the ones of the robots');
      const target = parseTarget(url);
      return aiAccess(target.href, createClient(o, target, config), config);
    }));
}
