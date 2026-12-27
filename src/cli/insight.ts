import { normalize, resolve } from 'node:path';
import type { Command } from 'commander';
import { Crux, cruxReport } from '../api/crux';
import { contentDecay, MAX_MONTHS } from '../api/contentDecay';
import { gscPerformance, periods, SearchConsole, siteProperty } from '../api/searchConsole';
import { lighthouse, LIGHTHOUSE_TIMEOUT_MS } from '../browser/lighthouse';
import { HIT_PATTERNS } from '../browser/trackers';
import { aiAccess } from '../commands/aiAccess';
import { citabilityOf, citabilityReport } from '../commands/citability';
import { contentReport, type Article } from '../commands/content';
import { crawlCommand, siteReport, unreachableReport } from '../commands/crawl';
import { linkSuggestions } from '../commands/linkSuggestions';
import { planReport } from '../commands/plan';
import { schemaReport } from '../commands/schema';
import { fullReport, readAdded, type Extras } from '../commands/siteReport';
import { readBaseline, readReport } from '../core/baseline';
import type { Config } from '../core/config';
import type { Finding, Report } from '../core/types';
import { crawl, type CrawlDependencies, type CrawlOptions, type PageLoader, type Site } from '../crawl/crawler';
import { readPages } from '../crawl/readPages';
import { draftFiles, readDraft } from '../page/draft';
import { hasWords } from '../page/keyword';
import { EXIT_ERROR } from '../utils/exitCodes';
import { groupBy, isNonEmpty, type NonEmpty } from '../utils/group';
import { err, stripControl } from '../utils/output';
import { bareHost, parseTarget, UsageError } from '../utils/target';
import {
  checkWritable, collect, crawlOptions, crawlProgress, createClient, percentage, positiveInt, publish, readConfig, validateReportOptions, withBaselineOption, withCrawlOptions, withLoader, withNetworkOptions, withRenderOption, withReportOptions,
  withResumeOption, withStore,
  type CrawlFlags, type NetworkOptions, type RenderFlag, type ReportOptions, type ResumeFlag, type TrackerFlag,
} from './options';
import { runReport } from './search';

export type SiteFlags = ReportOptions & CrawlFlags & NetworkOptions & RenderFlag & TrackerFlag & ResumeFlag;

export const withSiteOptions = (command: Command) =>
  withReportOptions(withResumeOption(withCrawlOptions(withRenderOption(withNetworkOptions(command)))));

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

/** Gives a task what it needs to crawl. The pages cannot be read once it is over. */
async function withCrawl<T>(start: URL, flags: SiteFlags, config: Config, task: (dependencies: CrawlDependencies) => Promise<T>): Promise<T> {
  const { onProgress, clear } = crawlProgress();
  return withStore(flags, start.href, config, (store) =>
    withLoader(flags, start, config, (client, loadPage) => task({ client, loadPage, onProgress, store })),
  ).finally(clear);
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

/** Crawls the pages of a site, for the commands that only read their text. */
async function withSite<T>(input: string, flags: SiteFlags, config: Config, task: (site: Site) => T): Promise<T> {
  const start = parseTarget(input);
  const options = { ...crawlOptions(flags, config), checkExternal: false, checkResources: false };
  return withCrawl(start, flags, config, async (dependencies) => task(await crawl(start.href, options, dependencies)));
}

/** Runs a task on pages of a single host, with the network options. */
async function onPages(urls: string[], flags: NetworkOptions & RenderFlag & TrackerFlag, config: Config, task: (urls: string[], loadPage: PageLoader) => Promise<Report>) {
  const targets = urls.map((u) => parseTarget(u));
  if (!isNonEmpty(targets)) throw new UsageError('No URL to read');
  if (new Set(targets.map((t) => t.host)).size > 1) throw new UsageError('All URLs must be on the same host');
  return withLoader(flags, targets[0], config, (_, loadPage) => task(targets.map((t) => t.href), loadPage));
}

/** Reads drafts, once each however their paths are written. One that cannot be read does not lose the others. */
function readDrafts(files: string[], keyword: string | undefined): { articles: Article[]; failures: string[] } {
  const articles: Article[] = [];
  const failures: string[] = [];
  for (const [first] of groupBy(files, (file) => resolve(file)).values()) {
    const file = normalize(first);
    try {
      const draft = readDraft(file);
      const isUsable = !draft.keyword || hasWords(draft.keyword);
      if (!isUsable && !keyword) failures.push(`${file}: the keyword "${draft.keyword}" has no word to look for`);
      articles.push({ page: draft.page, keyword: keyword ?? (isUsable ? draft.keyword : undefined) });
    } catch (error) {
      if (!(error as NodeJS.ErrnoException).code) throw error;
      failures.push(`${file} cannot be read: ${(error as Error).message}`);
    }
  }
  return { articles, failures };
}

function formatOf(file: string): 'html' | 'markdown' {
  if (/\.html?$/i.test(file)) return 'html';
  if (/\.(md|markdown)$/i.test(file)) return 'markdown';
  throw new UsageError(`Unknown extension for ${file}: expected .html or .md`);
}

const DEFAULT_OUTPUT = 'seobear-report.html';

/** Crawls a site. One that cannot be opened by its own fault still has a report. */
async function crawlOrDefect(start: URL, options: CrawlOptions, dependencies: CrawlDependencies, config: Config): Promise<{ report: Report; site?: Site }> {
  let site: Site;
  try {
    site = await crawl(start.href, options, dependencies);
  } catch (error) {
    const report = unreachableReport(error, start, config);
    if (!report) throw error;
    return { report };
  }
  return { report: siteReport(site, start.href, config), site };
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

  withBaselineOption(withSiteOptions(
    program
      .command('report <url>')
      .description('Complete audit of a site, in the terminal and in HTML or Markdown files: action plan, problems, internal links, AI assistants, and more with options')
      .option('--output <file>', `file to write, .html or .md (repeatable; ${DEFAULT_OUTPUT} when the report is only for the terminal)`, collect)
      .option('--gsc <property>', 'add Search Console: traffic, drops, declining pages')
      .option('--crux', 'add the Core Web Vitals of real visitors')
      .option('--lighthouse', 'add Lighthouse on the start page')
      .option('--add <report.json>', 'add the saved JSON report of another command (repeatable)', collect)
      .option('--no-ai-access', 'do not open the start page as AI robots do'),
  )).action(async (url: string, o: SiteFlags & { output?: string[]; gsc?: string; crux?: boolean; lighthouse?: boolean; add?: string[]; aiAccess: boolean }) => {
    validateReportOptions(o);
    const outputs = (o.output ?? (o.format === 'console' && !o.report ? [DEFAULT_OUTPUT] : [])).map((file) => ({ file, format: formatOf(file) }));
    for (const { file } of outputs) checkWritable(file);
    const config = readConfig(o);
    const start = parseTarget(url);
    const baseline = o.baseline ? readBaseline(o.baseline) : undefined;
    // What may fail comes before the crawl.
    const extras: Extras = { added: (o.add ?? []).map(readAdded), failures: [] };
    const crux = o.crux ? new Crux() : undefined;
    if (o.gsc) {
      const gsc = new SearchConsole();
      extras.traffic = await gsc.query(siteProperty(o.gsc), periods(28).current, ['page']);
      extras.performance = await gscPerformance(gsc, o.gsc, { days: 28, dimensions: ['query'], limit: Infinity, dropPercent: 30, minClicks: 10 }, config);
      extras.decay = await contentDecay(gsc, o.gsc, { months: MAX_MONTHS, dropPercent: 30, minClicks: 20, limit: Infinity }, config);
    }
    if (o.lighthouse) {
      const blocked = o.allowTrackers ? [] : [...HIT_PATTERNS, ...config.blockTrackers];
      const { report, failures } = await lighthouse([start], { runs: 3, timeoutMs: LIGHTHOUSE_TIMEOUT_MS, desktop: false, blocked, minimum: {} }, config);
      if (failures.length) throw new Error(failures.join('\n'));
      extras.lighthouse = report;
    }
    const report = await withCrawl(start, o, config, async (dependencies) => {
      const crawled = await crawlOrDefect(start, crawlOptions(o, config), dependencies, config);
      if (crux) {
        // The start page may redirect to another host, such as www: the only one with data.
        try {
          extras.crux = await cruxReport(crux, [new URL(crawled.site?.origin ?? start.origin)], { origin: true, history: false }, config);
        } catch (error) {
          extras.failures.push(`Core Web Vitals: ${(error as Error).message}`);
        }
      }
      return fullReport(crawled, dependencies.client, extras, { baseline, testRobots: o.aiAccess }, config);
    });
    publish(report, { ...o, report: [...(o.report ?? []), ...outputs.map(({ file, format }) => `${format}=${file}`)] }, config);
    if (outputs.length) process.stderr.write(`Report written to ${outputs.map(({ file }) => file).join(', ')}\n`);
    report.failures?.forEach(err);
    if (report.failures?.length) process.exitCode = EXIT_ERROR;
  });

  withSiteOptions(
    program
      .command('citability <urls...>')
      .description('How easy pages are to quote for AI assistants: direct answers, clear sections, figures, sources')
      .option('--site', 'crawl the site from the URL and score every page')
      .option('--min-score <n>', 'fail when a page scores less, up to 100', percentage)
      .option('--limit <n>', 'rows to display', positiveInt, 50),
  ).action((urls: NonEmpty<string>, o: SiteFlags & { site?: boolean; minScore?: number; limit: number }) =>
    runReport(o, async (config) => {
      if (!o.site && o.resume) throw new UsageError('--resume needs --site');
      if (!o.site) return onPages(urls, o, config, (list, loadPage) => citabilityOf(list, loadPage, o, config));
      if (urls.length > 1) throw new UsageError('--site takes a single URL');
      return withSite(urls[0], o, config, (site) => {
        const live = [...site.pages.values()].filter((p) => p.isHtml && p.status < 300);
        if (!live.length) throw new Error(`No page of ${site.origin} could be read`);
        const pages = live.filter((p) => !p.noindex && (!p.canonical || p.canonical === p.url));
        return citabilityReport(pages, site.origin, { minScore: o.minScore, limit: o.limit, truncated: site.truncated }, config);
      });
    }));

  withReportOptions(
    withRenderOption(withNetworkOptions(
      program
        .command('content <targets...>')
        .description('Check the writing of articles, published or not: URLs, Markdown or HTML files, folders')
        .option('--keyword <text>', 'topic that the article must make clear (default: "keyword" in the front matter)')
        .option('--lang <code>', 'language of the text, fr or en to recognise plurals (default: the one of the page)'),
    )),
  ).action((targets: string[], o: ReportOptions & NetworkOptions & RenderFlag & TrackerFlag & { keyword?: string; lang?: string }) =>
    runReport(o, async (config) => {
      if (o.keyword !== undefined && !hasWords(o.keyword)) throw new UsageError('--keyword needs at least one word');
      const drafts: string[] = [];
      const urls: string[] = [];
      for (const target of targets) {
        const files = draftFiles(target);
        if (files) drafts.push(...files);
        else urls.push(target);
      }
      const { articles, failures } = readDrafts(drafts, o.keyword);
      const target = targets.join(', ');
      if (!urls.length) return contentReport(articles, target, { lang: o.lang, failures }, config);
      return onPages(urls, o, config, async (list, loadPage) => {
        const online = await readPages(list, loadPage);
        const all = [...articles, ...online.pages.map((page) => ({ page, keyword: o.keyword }))];
        return contentReport(all, target, { lang: o.lang, failures: [...failures, ...online.failures] }, config);
      });
    }));

  withSiteOptions(
    program
      .command('links <url>')
      .description('Internal links to add: pages that mention the topic of another one without linking to it')
      .option('--per-page <n>', 'suggestions for each target page', positiveInt, 5)
      .option('--limit <n>', 'rows to display', positiveInt, 50),
  ).action((url: string, o: SiteFlags & { perPage: number; limit: number }) =>
    runReport(o, (config) => withSite(url, o, config, (site) => linkSuggestions(site, o, config))));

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
      const start = parseTarget(url);
      const crawl = saved ?? await withCrawl(start, o, config, (dependencies) => crawlCommand(start, crawlOptions(o, config), config, dependencies));
      const field = crux ? await fieldData(crux, typeof crawl.data?.origin === 'string' ? crawl.data.origin : crawl.target, config) : {};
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
