import { Command, CommanderError, Option } from 'commander';
import { audit } from '../commands/audit';
import { crawlCommand } from '../commands/crawl';
import { diff } from '../commands/diff';
import { checkHttpsRedirect, type DoctorResult } from '../commands/doctorHttps';
import { checkWwwRedirect, type WwwPreference } from '../commands/doctorWww';
import type { Config } from '../core/config';
import { ALL_RULES } from '../core/registry';
import type { Report } from '../core/types';
import { EXIT_ERROR, EXIT_FAILED, EXIT_OK } from '../utils/exitCodes';
import { err, ko, ok } from '../utils/output';
import { credentialScope, parseTarget } from '../utils/target';
import { VERSION } from '../utils/version';
import {
  crawlOptions,
  crawlProgress,
  createClient,
  publish,
  readConfig,
  validateReportOptions,
  withBaselineOption,
  withCrawlOptions,
  withNetworkOptions,
  withReportOptions,
  type CrawlFlags,
  type NetworkOptions,
  type ReportOptions,
} from './options';

/** The redirects to check go through both hosts: www and non-www. */
function doctorClient(domain: string, options: NetworkOptions) {
  const target = parseTarget(domain);
  return createClient(options, target, undefined, credentialScope(target, { withWww: true }));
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
      withNetworkOptions(program.command('audit <urls...>').description('Audit one or more pages, without crawling')),
    ),
  ).action(async (inputs: string[], options: NetworkOptions & ReportOptions) => {
    validateReportOptions(options);
    const config = readConfig(options);
    const urls = inputs.map((input) => parseTarget(input));
    const { report, failures } = await audit(urls, config, (url) => createClient(options, url, config));
    publishAudit(report, failures, options, config);
  });

  withBaselineOption(
    withReportOptions(
      withCrawlOptions(
        withNetworkOptions(program.command('crawl <url>').description('Crawl a site and audit every page, link and sitemap')),
      ),
    ),
  ).action(async (input: string, options: NetworkOptions & ReportOptions & CrawlFlags) => {
    validateReportOptions(options);
    const config = readConfig(options);
    const start = parseTarget(input);
    const { onProgress, clear } = crawlProgress();
    const client = createClient(options, start, config);
    const report = await crawlCommand(start, crawlOptions(options, config), config, { client, onProgress }).finally(clear);
    publish(report, options, config);
  });

  withReportOptions(
    program.command('diff <before.json> <after.json>').description('Compare two JSON reports: new and fixed problems, changed pages'),
  ).action((before: string, after: string, options: ReportOptions) => {
    validateReportOptions(options);
    const config = readConfig(options);
    publish(diff(before, after, config), options, config);
  });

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
