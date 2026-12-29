import { Command, CommanderError, Option } from 'commander';
import { lighthouse, LIGHTHOUSE_TIMEOUT_MS } from '../browser/lighthouse';
import { HIT_PATTERNS } from '../browser/trackers';
import { audit } from '../commands/audit';
import { crawlCommand } from '../commands/crawl';
import { diff } from '../commands/diff';
import { checkHttpsRedirect, type DoctorResult } from '../commands/doctorHttps';
import { checkWwwRedirect, type WwwPreference } from '../commands/doctorWww';
import type { Config } from '../core/config';
import { ALL_RULES } from '../core/registry';
import type { Report } from '../core/types';
import { EXIT_ERROR, EXIT_FAILED, EXIT_OK } from '../utils/exitCodes';
import { err, ko, ok, warn } from '../utils/output';
import { credentialScope, parseTarget } from '../utils/target';
import { VERSION } from '../utils/version';
import { registerInsightCommands } from './insight';
import {
  checkSingleHost,
  crawlOptions,
  crawlProgress,
  createClient,
  percentage,
  positiveInt,
  publish,
  readConfig,
  validateReportOptions,
  withBaselineOption,
  withCrawlOptions,
  withLoader,
  withNetworkOptions,
  withRenderOption,
  withReportOptions,
  withResumeOption,
  withStore,
  withTrackerOption,
  type CrawlFlags,
  type NetworkOptions,
  type RenderFlag,
  type ReportOptions,
  type ResumeFlag,
  type TrackerFlag,
} from './options';
import { registerDataCommands } from './data';
import { registerSearchCommands } from './search';
import { registerTrackingCommands } from './tracking';
import type { NonEmpty } from '../utils/group';

/** The redirects to check go through both hosts: www and non-www. */
function doctorClient(domain: string, options: NetworkOptions) {
  const target = parseTarget(domain);
  return createClient(options, target, undefined, credentialScope(target, { withWww: true }));
}

interface LighthouseFlags {
  runs: number;
  timeout: number;
  desktop?: boolean;
  maxJs?: number;
  minPerformance?: number;
  minAccessibility?: number;
  minBestPractices?: number;
  minSeo?: number;
}

function reportDoctor(domain: string, result: DoctorResult): void {
  if (result.success) {
    ok(`${domain} - ${result.message}`);
  } else {
    ko(`${domain} - ${result.message}`);
    process.exitCode = EXIT_FAILED;
  }
}

/** A page that could not be checked makes the audit incomplete: this wins over its findings. */
function publishAudit(report: Report, failures: string[], options: ReportOptions, config: Config): void {
  publish(report, options, config);
  failures.forEach(err);
  if (failures.length) process.exitCode = EXIT_ERROR;
}

export function buildProgram(): Command {
  const program = new Command();
  program.name('seobear').description('SEO audit CLI for the terminal and CI').version(VERSION).exitOverride();

  withNetworkOptions(
    program.command('doctor:https <domain>').description('Check that HTTP redirects to HTTPS'),
  ).action(async (domain: string, options: NetworkOptions) => {
    reportDoctor(domain, await checkHttpsRedirect(domain, doctorClient(domain, options)));
  });

  withNetworkOptions(
    program
      .command('doctor:www <domain>')
      .description('Check that www and non-www end on a single host')
      .addOption(new Option('--prefer <host>', 'host expected').choices(['any', 'www', 'apex']).default('any')),
  ).action(async (domain: string, options: NetworkOptions & { prefer: WwwPreference }) => {
    reportDoctor(domain, await checkWwwRedirect(domain, options.prefer, doctorClient(domain, options)));
  });

  withBaselineOption(
    withReportOptions(
      withRenderOption(
        withNetworkOptions(program.command('audit <urls...>').description('Audit one or more pages, without crawling')),
      ),
    ),
  ).action(async (inputs: NonEmpty<string>, options: NetworkOptions & ReportOptions & RenderFlag) => {
    validateReportOptions(options);
    const config = readConfig(options);
    const urls = inputs.map((input) => parseTarget(input));
    checkSingleHost(urls, options, config);
    const { report, failures } = await withLoader(options, parseTarget(inputs[0]), config, (_, loadPage) => audit(urls, config, loadPage));
    publishAudit(report, failures, options, config);
  });

  withResumeOption(withBaselineOption(
    withReportOptions(
      withCrawlOptions(
        withRenderOption(
          withNetworkOptions(program.command('crawl <url>').description('Crawl a site and audit every page, link and sitemap')),
        ),
      ),
    ),
  )).action(async (input: string, options: NetworkOptions & ReportOptions & CrawlFlags & RenderFlag & ResumeFlag) => {
    validateReportOptions(options);
    const config = readConfig(options);
    const start = parseTarget(input);
    const { onProgress, clear } = crawlProgress();
    const report = await withStore(options, start.href, config, (store) =>
      withLoader(options, start, config, (client, loadPage) =>
        crawlCommand(start, crawlOptions(options, config), config, { client, loadPage, onProgress, store })),
    ).finally(clear);
    publish(report, options, config);
  });

  withReportOptions(withTrackerOption(
    program
      .command('lighthouse <urls...>')
      .description('Measure pages with Lighthouse (needs Lighthouse and Chrome)')
      .option('--runs <n>', 'runs per page, the median one is kept', positiveInt, 3)
      .option('--timeout <ms>', 'time allowed for each run', positiveInt, LIGHTHOUSE_TIMEOUT_MS)
      .option('--desktop', 'emulate a desktop instead of a phone')
      .option('--max-js <kb>', 'fail when the page loads more JavaScript, trackers included', positiveInt)
      .option('--min-performance <score>', 'fail below this score, from 0 to 100', percentage)
      .option('--min-accessibility <score>', 'fail below this score, from 0 to 100', percentage)
      .option('--min-best-practices <score>', 'fail below this score, from 0 to 100', percentage)
      .option('--min-seo <score>', 'fail below this score, from 0 to 100', percentage),
  )).action(async (inputs: string[], options: ReportOptions & LighthouseFlags & TrackerFlag) => {
    validateReportOptions(options);
    const config = readConfig(options);
    const minimum = {
      performance: options.minPerformance,
      accessibility: options.minAccessibility,
      'best-practices': options.minBestPractices,
      seo: options.minSeo,
    };
    const urls = inputs.map((input) => parseTarget(input));
    if (process.env.SEOBEAR_AUTH || Object.keys(config.headers).length) {
      warn('Lighthouse does not receive SEOBEAR_AUTH nor the headers of the configuration: it would send them to third parties');
    }
    const blocked = options.allowTrackers ? [] : [...HIT_PATTERNS, ...config.blockTrackers];
    const settings = { runs: options.runs, timeoutMs: options.timeout, desktop: options.desktop ?? false, maxJsKb: options.maxJs, blocked, minimum };
    const { report, failures } = await lighthouse(urls, settings, config);
    publishAudit(report, failures, options, config);
  });

  withReportOptions(
    program.command('diff <before.json> <after.json>').description('Compare two JSON reports: new and fixed problems, changed pages, lost tags'),
  ).action((before: string, after: string, options: ReportOptions) => {
    validateReportOptions(options);
    const config = readConfig(options);
    publish(diff(before, after, config), options, config);
  });

  registerSearchCommands(program);
  registerDataCommands(program);
  registerTrackingCommands(program);
  registerInsightCommands(program);

  program
    .command('rules')
    .description('List the audit rules')
    .option('--json', 'JSON output')
    .action((options: { json?: boolean }) => {
      const rules = ALL_RULES.map(({ id, severity, category, description }) => ({ id, severity, category, description }));
      if (options.json) return console.log(JSON.stringify(rules, null, 2));
      for (const r of rules) console.log(`${r.id.padEnd(24)} ${r.severity.padEnd(8)} ${r.category.padEnd(16)} ${r.description}`);
    });

  return program;
}

export async function run(argv: string[]): Promise<void> {
  try {
    await buildProgram().parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      // Commander has already printed its message.
      process.exitCode = error.exitCode === 0 ? EXIT_OK : EXIT_ERROR;
      return;
    }
    err(error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT_ERROR;
  }
}
