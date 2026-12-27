import { InvalidArgumentError, Option, type Command } from 'commander';
import { aiVisibility, createAssistant } from '../api/aiVisibility';
import { contentMentions, DataForSeo, keywordMetrics, MAX_DEPTH, organicCompetitors, organicKeywords, paidBacklinks } from '../api/dataForSeo';
import { SearchConsole } from '../api/searchConsole';
import { aiTrend, checkHistory, recordRuns } from '../commands/aiHistory';
import { aiSources } from '../commands/aiSources';
import { searchConsoleRanks, serpRanks, trackRanks } from '../commands/rank';
import { readReport } from '../core/baseline';
import { UsageError } from '../utils/target';
import { collect, createClient, positiveInt, withReportOptions, type ReportOptions } from './options';
import { readList, runReport } from './search';

interface MarketFlags {
  location: string;
  lang: string;
}
const withMarketOptions = (command: Command) =>
  command.option('--location <name>', 'country or city, as named by DataForSEO', 'United States').option('--lang <code>', 'language', 'en');

function depth(value: string): number {
  const results = positiveInt(value);
  if (results > MAX_DEPTH) throw new InvalidArgumentError(`DataForSEO reads ${MAX_DEPTH} results at most.`);
  return results;
}

export function registerTrackingCommands(program: Command): void {
  withReportOptions(
    withMarketOptions(
      program
        .command('rank <site> [keywords...]')
        .description('Track the position of keywords, and report the ones that fall')
        .addOption(new Option('--source <source>', 'gsc is free, dataforseo reads live results and is billed').choices(['gsc', 'dataforseo']).default('gsc'))
        .option('--file <file>', 'keywords, one per line')
        .option('--history <file>', 'JSON Lines file where positions are kept between runs')
        .option('--drop <n>', 'report keywords that lose this many positions', positiveInt, 3)
        .option('--depth <n>', 'results to read with dataforseo, each page of 10 is billed', depth, 50),
    ),
  ).action((site: string, keywords: string[], o: ReportOptions & MarketFlags & { source: string; file?: string; history?: string; drop: number; depth: number }, command: Command) =>
    runReport(o, async (config) => {
      const all = [...keywords, ...(o.file ? readList(o.file) : [])];
      const options = { site, history: o.history, drop: o.drop };
      if (o.source === 'gsc') {
        const ignored = ['location', 'lang', 'depth'].filter((name) => command.getOptionValueSource(name) === 'cli');
        if (ignored.length) {
          throw new UsageError(`${ignored.map((name) => `--${name}`).join(', ')}: only with --source dataforseo. Search Console gives an average of all countries and languages`);
        }
        return trackRanks(searchConsoleRanks(new SearchConsole(), site), all, { ...options, series: `gsc ${site}` }, config);
      }
      const api = new DataForSeo();
      const series = `dataforseo ${site} ${o.location} ${o.lang}`;
      return trackRanks(serpRanks(api, site, o, o.depth), all, { ...options, series, depth: o.depth }, config, () => ({ Cost: api.costText() }));
    }));

  withReportOptions(
    withMarketOptions(program.command('paid:keywords [keywords...]').description('DataForSEO: volume, difficulty and CPC (billed)').option('--file <file>', 'keywords, one per line')),
  ).action((keywords: string[], o: ReportOptions & MarketFlags & { file?: string }) =>
    runReport(o, async (config) => {
      const all = [...keywords, ...(o.file ? readList(o.file) : [])];
      if (!all.length) throw new UsageError('No keyword: give some as arguments, or use --file');
      return keywordMetrics(new DataForSeo(), all, o, config);
    }));

  withReportOptions(
    withMarketOptions(program.command('paid:organic <domain>').description('DataForSEO: keywords and estimated traffic of any site (billed)').option('--limit <n>', 'keywords', positiveInt, 100)),
  ).action((domain: string, o: ReportOptions & MarketFlags & { limit: number }) =>
    runReport(o, (config) => organicKeywords(new DataForSeo(), domain, o, o.limit, config)));

  withReportOptions(
    withMarketOptions(program.command('paid:competitors <domain>').description('DataForSEO: sites ranking for the same keywords (billed)').option('--limit <n>', 'competitors', positiveInt, 20)),
  ).action((domain: string, o: ReportOptions & MarketFlags & { limit: number }) =>
    runReport(o, (config) => organicCompetitors(new DataForSeo(), domain, o, o.limit, config)));

  withReportOptions(
    program.command('paid:backlinks <domain>').description('DataForSEO: backlinks of any site, with anchors (billed)').option('--limit <n>', 'backlinks', positiveInt, 100),
  ).action((domain: string, o: ReportOptions & { limit: number }) => runReport(o, (config) => paidBacklinks(new DataForSeo(), domain, o.limit, config)));

  withReportOptions(
    program.command('paid:mentions <keyword>').description('DataForSEO: pages mentioning a brand or a topic (billed)').option('--limit <n>', 'pages', positiveInt, 50),
  ).action((keyword: string, o: ReportOptions & { limit: number }) => runReport(o, (config) => contentMentions(new DataForSeo(), keyword, o.limit, config)));

  withReportOptions(
    program
      .command('ai:visibility <site> [prompts...]')
      .description('Ask AI assistants questions and check whether they mention and cite you (billed by each provider)')
      .requiredOption('--brand <name>', 'name to look for in the answers')
      .requiredOption('--assistant <provider:model>', 'openai:<model>, anthropic:<model> or perplexity:<effort> (repeatable)', collect)
      .option('--competitor <name>', 'competitor to look for (repeatable)', collect)
      .option('--file <file>', 'prompts, one per line')
      .option('--runs <n>', 'ask each question several times, as answers vary; each one is billed', positiveInt, 1)
      .option('--history <file>', 'JSON Lines file where results are kept, to report real drops'),
  ).action((site: string, prompts: string[], o: ReportOptions & { brand: string; assistant: string[]; competitor?: string[]; file?: string; runs: number; history?: string }) =>
    runReport(o, async (config) => {
      const all = [...prompts, ...(o.file ? readList(o.file) : [])];
      if (!all.length) throw new UsageError('No prompt: give some as arguments, or use --file');
      if (o.history) checkHistory(o.history);
      const options = { brand: o.brand, site, competitors: o.competitor ?? [], runs: o.runs };
      const report = await aiVisibility(o.assistant.map((spec) => createAssistant(spec)), all, options, config);
      return o.history ? recordRuns(report, o.history, config) : report;
    }));

  withReportOptions(program.command('ai:trend <history>').description('Visibility in AI assistants over time, telling real changes from chance'))
    .action((file: string, o: ReportOptions) => runReport(o, (config) => Promise.resolve(aiTrend(file, config))));

  withReportOptions(
    program
      .command('ai:sources <reports...>')
      .description('Sites that AI assistants cite, from JSON reports of ai:visibility: where to be present')
      .option('--check', 'read the cited pages to see whether they name the brand')
      .option('--max-pages <n>', 'pages to read with --check', positiveInt, 50)
      .option('--limit <n>', 'sites to display', positiveInt, 30),
  ).action((files: string[], o: ReportOptions & { check?: boolean; maxPages: number; limit: number }) =>
    runReport(o, (config) =>
      aiSources(files.map(readReport), {
        limit: o.limit,
        // No host: headers of the configuration belong to the audited site only.
        check: o.check ? { client: createClient({ timeout: 15_000 }), pages: o.maxPages } : undefined,
      }, config)));
}
