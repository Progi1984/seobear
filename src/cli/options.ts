import { scryptSync } from 'node:crypto';
import { closeSync, existsSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { InvalidArgumentError, Option, type Command } from 'commander';
import { Renderer } from '../browser/renderer';
import { createTrackerFilter, createTrackingLinkFilter, HIT_PATTERNS, PRIVACY_HEADERS } from '../browser/trackers';
import { applyBaseline, readBaseline } from '../core/baseline';
import { loadConfig, type Config } from '../core/config';
import { ALL_RULES, RULE_IDS } from '../core/registry';
import { shouldFail } from '../core/report';
import type { FailOn, Report } from '../core/types';
import { DEFAULT_CRAWL_OPTIONS, type CrawlOptions, type PageLoader } from '../crawl/crawler';
import { HttpClient } from '../http/client';
import { PageStore } from '../crawl/store';
import { parsePage } from '../page/parse';
import { FORMATS, render, type Format } from '../report/render';
import { EXIT_FAILED } from '../utils/exitCodes';
import { credentialScope, UsageError } from '../utils/target';

export function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError('expected a positive integer.');
  return n;
}

export function nonNegativeInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new InvalidArgumentError('expected zero or a positive integer.');
  return n;
}

export function percentage(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100) throw new InvalidArgumentError('expected a whole number from 0 to 100.');
  return n;
}

export const collect = (value: string, previous: string[] = []) => [...previous, value];

export interface NetworkOptions {
  timeout: number;
  userAgent?: string;
  header?: string[];
  auth?: string;
  insecure?: boolean;
}

export const withNetworkOptions = (command: Command) =>
  command
    .option('--timeout <ms>', 'time allowed for each request', positiveInt, 15_000)
    .option('--user-agent <value>', 'User-Agent header')
    .option('--header <name: value>', 'extra header sent to the audited host only (repeatable)', collect)
    .addOption(new Option('--auth <user:password>', 'HTTP basic authentication, never sent in clear unless the URL starts with http://').env('SEOBEAR_AUTH'))
    .option('--insecure', 'accept invalid certificates (staging only)');

export interface CrawlFlags {
  maxPages?: number;
  maxDepth?: number;
  concurrency?: number;
  delay?: number;
  include?: string[];
  exclude?: string[];
  ignoreRobots?: boolean;
  sample?: boolean;
  external: boolean;
  resources: boolean;
}

export const withCrawlOptions = (command: Command) =>
  command
    .option('--max-pages <n>', `pages to crawl (default: ${DEFAULT_CRAWL_OPTIONS.maxPages})`, positiveInt)
    .option('--max-depth <n>', 'clicks from the start page', nonNegativeInt)
    .option('--concurrency <n>', `parallel requests (default: ${DEFAULT_CRAWL_OPTIONS.concurrency})`, positiveInt)
    .option('--delay <ms>', 'pause between requests', nonNegativeInt)
    .option('--include <pattern>', 'only crawl matching URLs, * is a wildcard (repeatable)', collect)
    .option('--exclude <pattern>', 'skip matching URLs (repeatable)', collect)
    .option('--sample', 'on a site larger than --max-pages, read some pages of each template of the sitemap')
    .option('--ignore-robots', 'crawl URLs blocked by robots.txt (your own site only)')
    .option('--no-external', 'do not check external links')
    .option('--no-resources', 'do not check images, scripts and stylesheets');

export interface ResumeFlag {
  resume?: string;
}
export const withResumeOption = (command: Command) =>
  command.option('--resume <file>', 'save the crawl in this file as it goes, and continue from it after an interruption');

/** Crawls that are over: their files are deleted once the report is published. */
const finished: PageStore[] = [];

const sayResumable = (file: string) => void process.stderr.write(`The crawl is saved in ${file}: run the same command to continue\n`);

/** Tells crawls apart: pages read under other conditions must not be mixed. */
function crawlKey(flags: NetworkOptions & RenderFlag & TrackerFlag, start: string, config: Config): string {
  const headers = Object.entries(requestHeaders(flags, config)).sort(([a], [b]) => (a < b ? -1 : 1));
  const key = JSON.stringify([start, flags.render ?? false, flags.allowTrackers ?? false, flags.userAgent ?? '', headers]);
  // Headers hold secrets: the file must not reveal them, and guessing them must be slow.
  return scryptSync(key, 'seobear', 32).toString('hex');
}

/** Runs a crawl and what uses its pages, with their text on the disk. */
export async function withStore<T>(
  flags: ResumeFlag & NetworkOptions & RenderFlag & TrackerFlag,
  start: string,
  config: Config,
  task: (store: PageStore | undefined) => Promise<T>,
): Promise<T> {
  let store: PageStore | undefined;
  if (flags.resume) {
    store = PageStore.resumable(flags.resume, crawlKey(flags, start, config));
    if (store.resumed) process.stderr.write(`Resuming: ${store.resumed} page(s) already read\n`);
  } else {
    try {
      store = PageStore.temporary();
    } catch {
      // No writable temporary folder: the crawl works in memory.
    }
  }
  try {
    const result = await task(store);
    if (store && flags.resume) {
      if (store.isOutage) {
        process.stderr.write(`${store.failures} page(s) could not be read. `);
        sayResumable(flags.resume);
      } else finished.push(store);
    }
    return result;
  } catch (error) {
    if (flags.resume) sayResumable(flags.resume);
    throw error;
  } finally {
    store?.close(false);
  }
}

/** Command line first, then the configuration file, then the defaults. */
export function crawlOptions(flags: CrawlFlags & TrackerFlag, config: Config): CrawlOptions {
  const { crawl } = config;
  const defaults = DEFAULT_CRAWL_OPTIONS;
  return {
    maxPages: flags.maxPages ?? crawl.maxPages ?? defaults.maxPages,
    maxDepth: flags.maxDepth ?? crawl.maxDepth,
    concurrency: flags.concurrency ?? crawl.concurrency ?? defaults.concurrency,
    delayMs: flags.delay ?? crawl.delay ?? defaults.delayMs,
    include: flags.include ?? crawl.include ?? defaults.include,
    exclude: flags.exclude ?? crawl.exclude ?? defaults.exclude,
    ignoreRobots: flags.ignoreRobots ?? false,
    sample: flags.sample ?? crawl.sample ?? false,
    checkExternal: flags.external,
    checkResources: flags.resources,
    isTracker: trackerFilter(flags, config),
    isTrackingLink: flags.allowTrackers ? undefined : createTrackingLinkFilter(config.blockTrackers),
  };
}

/** Live counter on stderr, only in a terminal. */
export function crawlProgress(): { onProgress?: (done: number, queued: number) => void; clear: () => void } {
  if (!process.stderr.isTTY) return { clear: () => undefined };
  return {
    onProgress: (done, queued) => void process.stderr.write(`\r${done}/${queued} URLs `),
    clear: () => void process.stderr.write('\r\x1b[K'),
  };
}

export interface ReportOptions {
  config?: string;
  failOn?: FailOn;
  format: Format;
  report?: string[];
  baseline?: string;
}

export const withReportOptions = (command: Command) =>
  command
    .option('--config <file>', 'configuration file (default: seobear.config.json)')
    .addOption(new Option('--fail-on <severity>', 'lowest severity that makes the command fail').choices(['error', 'warning', 'info', 'never']))
    .addOption(new Option('--format <format>', 'output format').choices(FORMATS).default('console'))
    .option('--report <format=file>', 'also write a report to a file (repeatable)', collect);

export const withBaselineOption = (command: Command) =>
  command.option('--baseline <file>', 'JSON report of a previous run: only report what is new');

export function readConfig(options: Pick<ReportOptions, 'config' | 'failOn'>): Config {
  const config = loadConfig(options.config, RULE_IDS);
  return { ...config, failOn: options.failOn ?? config.failOn };
}

function requestHeaders(options: NetworkOptions, config?: Config): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(config?.headers ?? {})) headers[name.toLowerCase()] = value;
  for (const header of options.header ?? []) {
    const separator = header.indexOf(':');
    if (separator < 1) throw new UsageError(`Invalid header "${header.slice(0, 20)}", expected "Name: value"`);
    headers[header.slice(0, separator).trim().toLowerCase()] = header.slice(separator + 1).trim();
  }
  if (options.auth) headers.authorization = `Basic ${Buffer.from(options.auth).toString('base64')}`;
  return headers;
}

/** HTTP client for the audited site: `target` limits where credentials are sent. */
export function createClient(
  options: NetworkOptions & TrackerFlag,
  target?: URL,
  config?: Config,
  scope = target && credentialScope(target),
): HttpClient {
  const headers = requestHeaders(options, config);
  if (options.insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  return new HttpClient({ timeoutMs: options.timeout, userAgent: options.userAgent, headers, headersFor: scope, publicHeaders: options.allowTrackers ? {} : PRIVACY_HEADERS });
}

/** A single host receives credentials: better stop than audit the login page of the others. */
export function checkSingleHost(urls: URL[], options: NetworkOptions, config: Config): void {
  if (new Set(urls.map((url) => url.host)).size > 1 && Object.keys(requestHeaders(options, config)).length) {
    throw new UsageError('--auth, --header and the headers of the configuration need all URLs to be on the same host');
  }
}

export interface RenderFlag {
  render?: boolean;
}

export interface TrackerFlag {
  allowTrackers?: boolean;
}

export const withTrackerOption = (command: Command) =>
  command.option('--allow-trackers', 'let Matomo, Google Analytics... record the visit (blocked by default)');

export const trackerFilter = (flags: TrackerFlag, config: Config) =>
  flags.allowTrackers ? undefined : createTrackerFilter(config.blockTrackers);

export const withRenderOption = (command: Command) =>
  withTrackerOption(command).option('--render', 'run JavaScript in Chromium before reading pages (needs Playwright)');

/** Runs a task with the loader matching the options, and closes the browser afterwards. */
export async function withLoader<T>(
  options: NetworkOptions & RenderFlag & TrackerFlag,
  target: URL,
  config: Config,
  task: (client: HttpClient, loadPage: PageLoader) => Promise<T>,
): Promise<T> {
  const client = createClient(options, target, config);
  if (!options.render) return task(client, async (url, follow) => parsePage(await client.request(url, { follow })));
  const renderer = await Renderer.create(client, {
    timeoutMs: options.timeout,
    userAgent: options.userAgent,
    headers: requestHeaders(options, config),
    headersFor: credentialScope(target),
    insecure: options.insecure,
    isTracker: trackerFilter(options, config),
    trackingPatterns: options.allowTrackers ? [] : [...HIT_PATTERNS, ...config.blockTrackers],
  });
  try {
    return await task(client, renderer.load);
  } finally {
    await renderer.close();
  }
}

function parseReports(values: string[] = []): { format: Format; file: string }[] {
  return values.map((value) => {
    const [format, ...rest] = value.split('=');
    const file = rest.join('=');
    if (!FORMATS.includes(format as Format) || !file) {
      throw new UsageError(`Invalid --report "${value}", expected <format>=<file> with format in ${FORMATS.join(', ')}`);
    }
    return { format: format as Format, file };
  });
}

/** Fails before a long command when its result could not be saved. */
export function checkWritable(file: string): void {
  const isNew = !existsSync(file);
  try {
    closeSync(openSync(file, 'a'));
    if (isNew) unlinkSync(file);
  } catch (error) {
    throw new UsageError(`Cannot write ${file}: ${(error as Error).message}`);
  }
}

/** Call before a long command: a typo should not cost a full crawl. */
export function validateReportOptions(options: ReportOptions): void {
  for (const { file } of parseReports(options.report)) checkWritable(file);
  if (options.baseline) readBaseline(options.baseline);
}

export function publish(full: Report, options: ReportOptions, config: Config): void {
  const stores = finished.splice(0);
  try {
    write(full, options, config);
  } catch (error) {
    for (const { file } of stores) sayResumable(file);
    throw error;
  }
  for (const store of stores) store.delete();
}

function write(full: Report, options: ReportOptions, config: Config): void {
  const report = options.baseline ? applyBaseline(full, readBaseline(options.baseline), config) : full;
  // Printed first: nothing is lost if a file cannot be written.
  process.stdout.write(render(report, options.format, ALL_RULES));
  for (const { format, file } of parseReports(options.report)) {
    writeFileSync(file, render(report, format, ALL_RULES));
  }
  if (shouldFail(report.findings, config.failOn)) process.exitCode = EXIT_FAILED;
}
