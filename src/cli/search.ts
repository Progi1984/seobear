import { readFileSync } from 'node:fs';
import { InvalidArgumentError, Option, type Command } from 'commander';
import { Bing, bingBacklinks, bingCrawlIssues, bingPerformance, bingSites } from '../api/bing';
import { contentDecay, MAX_MONTHS } from '../api/contentDecay';
import { Crux, cruxReport, FORM_FACTORS, type FormFactor } from '../api/crux';
import { indexNow } from '../api/indexNow';
import { requireEnv } from '../api/request';
import {
  GSC_DIMENSIONS, gscInspect, gscPerformance, gscSitemaps, gscSites, MAX_DAYS, SearchConsole, type Dimension,
} from '../api/searchConsole';
import type { Config } from '../core/config';
import type { Report } from '../core/types';
import { readSitemaps } from '../crawl/sitemap';
import { EXIT_ERROR } from '../utils/exitCodes';
import { isNonEmpty } from '../utils/group';
import { err, warn } from '../utils/output';
import { parseTarget, UsageError } from '../utils/target';
import {
  createClient, percentage, positiveInt, publish, readConfig, validateReportOptions, withReportOptions, type ReportOptions,
} from './options';

function dayCount(value: string): number {
  const days = positiveInt(value);
  if (days > MAX_DAYS) throw new InvalidArgumentError(`Google keeps 16 months: expected ${MAX_DAYS} at most.`);
  return days;
}

function monthCount(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 6 || n > MAX_MONTHS) throw new InvalidArgumentError(`expected 6 to ${MAX_MONTHS}.`);
  return n;
}

function dimensions(value: string): Dimension[] {
  const list = value.split(',').map((v) => v.trim());
  const unknown = list.find((v) => !GSC_DIMENSIONS.includes(v as Dimension));
  if (unknown !== undefined) throw new InvalidArgumentError(`expected ${GSC_DIMENSIONS.join(', ')}.`);
  if (list.length > 1 && list.includes('searchAppearance')) throw new InvalidArgumentError('Google only gives searchAppearance alone.');
  return list as Dimension[];
}

/** One URL per line; empty lines and # comments are skipped. */
export const readList = (file: string): string[] => {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  } catch (error) {
    throw new UsageError(`Cannot read ${file}: ${(error as Error).message}`);
  }
};

interface UrlSource {
  file?: string;
  sitemap?: string;
  limit: number;
}

/** URLs from the arguments, a file and/or the sitemap of the site. `complete` tells in the report which ones are missing. */
async function collectUrls(urls: string[], options: UrlSource, config: Config) {
  const failures: string[] = [];
  const all = [...urls, ...(options.file ? readList(options.file) : [])].map((u) => parseTarget(u).href);
  if (options.sitemap) {
    const target = parseTarget(options.sitemap);
    const { urls: found, errors, files } = await readSitemaps(createClient({ timeout: 15_000 }, target, config), [target.href], target.origin);
    if (!found.length) throw new UsageError(`No URL in ${options.sitemap}${errors[0] ? `: ${errors[0].message}` : ''}`);
    for (const { url, message } of errors) {
      if (files.includes(url)) warn(`${url}: ${message}`);
      else failures.push(`${url}: ${message}`);
    }
    for (const url of found) all.push(url);
  }
  if (!all.length) throw new UsageError('No URL: give some as arguments, or use --file or --sitemap');
  const unique = [...new Set(all)];
  const leftOut = unique.length - options.limit;
  if (leftOut > 0) warn(`${leftOut} URL(s) left out: use --limit to send more than ${options.limit}`);
  const complete = (report: Report): Report => ({
    ...report,
    stats: { ...report.stats, ...(leftOut > 0 ? { 'URLs left out by --limit': leftOut } : {}) },
    ...(failures.length || report.failures ? { failures: [...failures, ...(report.failures ?? [])] } : {}),
  });
  return { urls: unique.slice(0, options.limit), complete };
}

const withUrlSources = (command: Command, limit: number) =>
  command
    .option('--file <file>', 'read URLs from a file, one per line')
    .option('--sitemap <url>', 'read URLs from a sitemap')
    .option('--limit <n>', 'URLs to send', positiveInt, limit);

/** Shared by every command that only produces a report. */
export async function runReport(options: ReportOptions, task: (config: Config) => Promise<Report>): Promise<void> {
  validateReportOptions(options);
  const config = readConfig(options);
  const report = await task(config);
  publish(report, options, config);
  report.failures?.forEach(err);
  if (report.failures?.length) process.exitCode = EXIT_ERROR;
}

export function registerSearchCommands(program: Command): void {
  withReportOptions(program.command('gsc:sites').description('Search Console: list the properties you can read')).action(
    (options: ReportOptions) => runReport(options, (config) => gscSites(new SearchConsole(), config)),
  );

  withReportOptions(
    program
      .command('gsc:performance <site>')
      .description('Search Console: clicks, positions, drops, opportunities and cannibalization')
      .option('--days <n>', 'length of the period, compared with the previous one', dayCount, 28)
      .option('--by <dimensions>', `comma separated: ${GSC_DIMENSIONS.join(', ')}`, dimensions, ['query'])
      .option('--limit <n>', 'rows to display', positiveInt, 50)
      .option('--drop <percent>', 'report losses of clicks above this share', percentage, 30)
      .option('--min-clicks <n>', 'ignore rows with fewer clicks before', positiveInt, 10),
  ).action((site: string, o: ReportOptions & { days: number; by: Dimension[]; limit: number; drop: number; minClicks: number }) =>
    runReport(o, (config) =>
      gscPerformance(new SearchConsole(), site, { days: o.days, dimensions: o.by, limit: o.limit, dropPercent: o.drop, minClicks: o.minClicks }, config)),
  );

  withReportOptions(
    withUrlSources(program.command('gsc:inspect <site> [urls...]').description('Search Console: check that Google indexed the URLs'), 200),
  ).action((site: string, urls: string[], o: ReportOptions & { file?: string; sitemap?: string; limit: number }) =>
    runReport(o, async (config) => {
      const source = await collectUrls(urls, o, config);
      return source.complete(await gscInspect(new SearchConsole(), site, source.urls, config));
    }),
  );

  withReportOptions(
    program
      .command('gsc:decay <site>')
      .description('Search Console: pages losing clicks for months, and why')
      .option('--months <n>', `months to read, up to ${MAX_MONTHS}, needed to tell seasons apart`, monthCount, MAX_MONTHS)
      .option('--drop <percent>', 'loss since the best period', percentage, 30)
      .option('--limit <n>', 'rows to display', positiveInt, 50)
      .option('--min-clicks <n>', 'monthly clicks at best', positiveInt, 20),
  ).action((site: string, o: ReportOptions & { months: number; drop: number; limit: number; minClicks: number }) =>
    runReport(o, (config) =>
      contentDecay(new SearchConsole(), site, { months: o.months, dropPercent: o.drop, minClicks: o.minClicks, limit: o.limit }, config)));

  withReportOptions(program.command('gsc:sitemaps <site>').description('Search Console: state of the submitted sitemaps')).action(
    (site: string, options: ReportOptions) => runReport(options, (config) => gscSitemaps(new SearchConsole(), site, config)),
  );

  withReportOptions(
    program
      .command('crux <urls...>')
      .description('Chrome UX Report: Core Web Vitals of real visitors')
      .option('--origin', 'whole site instead of the page')
      .option('--history', 'last 25 periods, and regressions')
      .addOption(new Option('--device <device>', 'only this device').choices(FORM_FACTORS.map((f) => f.toLowerCase()))),
  ).action((urls: string[], o: ReportOptions & { origin?: boolean; history?: boolean; device?: string }) =>
    runReport(o, (config) =>
      cruxReport(
        new Crux(),
        urls.map((u) => parseTarget(u)),
        { origin: o.origin ?? false, history: o.history ?? false, formFactor: o.device?.toUpperCase() as FormFactor | undefined },
        config,
      )),
  );

  withReportOptions(program.command('bing:sites').description('Bing Webmaster Tools: list your sites')).action((options: ReportOptions) =>
    runReport(options, (config) => bingSites(new Bing(), config)),
  );

  withReportOptions(
    program
      .command('bing:performance <site>')
      .description('Bing Webmaster Tools: clicks and positions')
      .addOption(new Option('--by <dimension>', 'group by').choices(['query', 'page']).default('query'))
      .option('--days <n>', 'length of the period', positiveInt, 28)
      .option('--limit <n>', 'rows to display', positiveInt, 50),
  ).action((site: string, o: ReportOptions & { by: 'query' | 'page'; days: number; limit: number }) =>
    runReport(o, (config) => bingPerformance(new Bing(), site, o.by, o.days, o.limit, config)),
  );

  withReportOptions(
    program
      .command('bing:backlinks <site>')
      .description('Bing Webmaster Tools: backlinks with their anchor')
      .option('--pages <n>', 'pages of the site to look up', positiveInt, 20)
      .option('--per-page <n>', 'backlinks to list for each page', positiveInt, 100),
  ).action((site: string, o: ReportOptions & { pages: number; perPage: number }) =>
    runReport(o, (config) => bingBacklinks(new Bing(), site, o, config)),
  );

  withReportOptions(program.command('bing:crawl-issues <site>').description('Bing Webmaster Tools: pages Bing cannot crawl')).action(
    (site: string, options: ReportOptions) => runReport(options, (config) => bingCrawlIssues(new Bing(), site, config)),
  );

  withReportOptions(
    withUrlSources(program.command('indexnow [urls...]').description('Tell Bing, Yandex... that pages changed (needs INDEXNOW_KEY)'), 10_000),
  ).action((urls: string[], o: ReportOptions & { file?: string; sitemap?: string; limit: number }) =>
    runReport(o, async (config) => {
      const key = requireEnv('INDEXNOW_KEY', 'Choose a key and publish it at https://<site>/<key>.txt.');
      const source = await collectUrls(urls, o, config);
      const targets = source.urls.map((u) => new URL(u));
      if (!isNonEmpty(targets)) throw new UsageError('No URL to submit');
      return source.complete(await indexNow(targets, key, createClient({ timeout: 15_000 }, targets[0], config), config));
    }),
  );
}
