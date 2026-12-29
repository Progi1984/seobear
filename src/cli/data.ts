import type { Command } from 'commander';
import { forEachTolerant } from '../api/request';
import { contentGap } from '../commands/contentGap';
import { analyseLogs } from '../commands/logs';
import { authority, keywordIdeas, referringDomains } from '../commands/openData';
import { crawl, type Site } from '../crawl/crawler';
import type { PageStore } from '../crawl/store';
import { WebGraph } from '../data/commonCrawl';
import { parseTarget } from '../utils/target';
import {
  collect, crawlOptions, crawlProgress, positiveInt, withCrawlOptions, withLoader, withNetworkOptions, withRenderOption, withReportOptions, withStore,
  type CrawlFlags, type NetworkOptions, type RenderFlag, type ReportOptions,
} from './options';
import { runReport } from './search';

interface GraphFlags {
  release?: string;
  graphDir?: string;
  cacheDir?: string;
}

const withGraphOptions = (command: Command) =>
  command
    .option('--release <id>', 'Common Crawl web graph (default: the one of --graph-dir, or the latest)')
    .option('--graph-dir <dir>', 'folder with graph files already downloaded')
    .option('--cache-dir <dir>', 'where results are kept (default: ~/.cache/seobear)');

async function withGraph<T>(flags: GraphFlags, task: (graph: WebGraph) => Promise<T>): Promise<T> {
  const tty = process.stderr.isTTY;
  let last = 0;
  const onProgress = (file: string, read: number, total: number) => {
    // Every second in a terminal, every 30 seconds in CI logs.
    if (Date.now() - last < (tty ? 1000 : 30_000)) return;
    last = Date.now();
    const text = `Common Crawl ${file}: ${(read / 1e9).toFixed(1)}/${(total / 1e9).toFixed(1)} GB`;
    process.stderr.write(tty ? `\r${text} ` : `${text}\n`);
  };
  try {
    return await task(new WebGraph({ ...flags, onProgress }));
  } finally {
    if (tty && last) process.stderr.write('\r\x1b[K');
  }
}

export function registerDataCommands(program: Command): void {
  withReportOptions(
    withGraphOptions(program.command('authority <domains...>').description('Authority of domains in the Common Crawl web graph (reads up to 2.5 GB, then cached)')),
  ).action((domains: string[], o: ReportOptions & GraphFlags) =>
    runReport(o, (config) => withGraph(o, (graph) => authority(graph, domains, config))));

  withReportOptions(
    withGraphOptions(
      program
        .command('backlinks <domain>')
        .description('Domains linking to a domain, from Common Crawl (reads about 8 GB, then cached)')
        .option('--compare <domain>', 'list domains linking to this competitor and not to you (repeatable)', collect)
        .option('--limit <n>', 'rows to display', positiveInt, 100),
    ),
  ).action((domain: string, o: ReportOptions & GraphFlags & { compare?: string[]; limit: number }) =>
    runReport(o, (config) => withGraph(o, (graph) => referringDomains(graph, domain, o, config))));

  withReportOptions(
    program
      .command('keywords <seeds...>')
      .description('Keyword ideas from Google and Bing autocompletion')
      .option('--lang <code>', 'language', 'en')
      .option('--country <code>', 'country', 'us')
      .option('--deep', 'also try each letter of the alphabet'),
  ).action((seeds: string[], o: ReportOptions & { lang: string; country: string; deep?: boolean }) =>
    runReport(o, (config) => keywordIdeas(seeds, { lang: o.lang, country: o.country, deep: o.deep ?? false, delayMs: 200 }, config)));

  withReportOptions(
    withCrawlOptions(
      withRenderOption(
        withNetworkOptions(
          program
            .command('content-gap <url> <competitors...>')
            .description('Topics that competitors cover and that your site never mentions')
            .option('--limit <n>', 'rows to display', positiveInt, 50)
            .option('--min-competitors <n>', 'competitors that must cover the topic', positiveInt, 1),
        ),
      ),
    ),
  ).action((url: string, competitors: string[], o: ReportOptions & CrawlFlags & NetworkOptions & RenderFlag & { limit: number; minCompetitors: number }) =>
    runReport(o, async (config) => {
      const { onProgress, clear } = crawlProgress();
      const maxPages = o.maxPages ?? config.crawl.maxPages ?? 100;
      const options = { ...crawlOptions(o, config), maxPages, checkExternal: false, checkResources: false };
      const start = parseTarget(url);
      const rivals = competitors.map((input) => parseTarget(input));
      const read = async (start: URL, own: boolean, store: PageStore | undefined) => {
        // Credentials, URL patterns and robots.txt exceptions are for your own site only.
        const network = own ? o : { ...o, header: undefined, auth: undefined };
        const settings = own ? config : { ...config, headers: {} };
        return withLoader(network, start, settings, (client, loadPage) =>
          crawl(start.href, own ? options : { ...options, include: [], exclude: [], ignoreRobots: false }, { client, loadPage, onProgress, store }));
      };
      try {
        return await withStore(o, start.href, config, async (store) => {
          const own = await read(start, true, store);
          const others: Site[] = [];
          const failures = await forEachTolerant(rivals, 1, (rival) => rival.href, async (rival) => void others.push(await read(rival, false, store)));
          const report = contentGap(own, others, o, config);
          return { ...report, failures: [...failures, ...(report.failures ?? [])] };
        });
      } finally {
        clear();
      }
    }));

  withReportOptions(
    program
      .command('logs <files...>')
      .description('Visits of search and AI robots in Apache/nginx access logs (.gz supported)')
      .option('--crawl <report.json>', 'JSON report of a crawl: list the pages Googlebot never visited')
      .option('--verify', 'unmask fake robots with reverse DNS'),
  ).action((files: string[], o: ReportOptions & { crawl?: string; verify?: boolean }) =>
    runReport(o, (config) => analyseLogs(files, { crawl: o.crawl, verify: o.verify ?? false }, config)));
}
