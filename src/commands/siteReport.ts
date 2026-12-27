import type { Row } from '../api/searchConsole';
import { applyBaseline, readReport } from '../core/baseline';
import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Finding, Report, Section, Table } from '../core/types';
import type { Site } from '../crawl/crawler';
import type { HttpClient } from '../http/client';
import { UsageError } from '../utils/target';
import { aiAccess } from './aiAccess';
import { citabilityReport } from './citability';
import { linkSuggestions } from './linkSuggestions';
import { planReport } from './plan';

/** Results of other tools. */
export interface Extras {
  /** Search Console rows by page, to weigh the action plan. */
  traffic?: Row[];
  performance?: Report;
  decay?: Report;
  crux?: Report;
  lighthouse?: Report;
  /** Saved reports of any other command. */
  added: Report[];
  failures: string[];
}

const ACTIONS = 15;
const ROWS = 20;
/** Saved reports may list thousands of rows. */
const ADDED_ROWS = 100;

/** Commands whose results are already in the report, or that compare reports. */
const INCLUDED = new Set(['crawl', 'plan', 'links', 'citability', 'ai:access', 'report', 'diff']);

/** Reads a report to add. Checked before the crawl: a damaged file must not waste it. */
export function readAdded(file: string): Report {
  const report = readReport(file);
  const { command, target, stats, table, failures } = report as Partial<Report>;
  const isText = (value: unknown) => typeof value === 'string' || typeof value === 'number' || value === null;
  const isList = (value: unknown, test: (item: unknown) => boolean) => Array.isArray(value) && value.every(test);
  if (typeof command !== 'string' || typeof target !== 'string' ||
    (stats !== undefined && (typeof stats !== 'object' || stats === null)) ||
    (failures !== undefined && !isList(failures, isText)) ||
    (table !== undefined && !(isList(table?.columns, isText) && isList(table?.rows, (row) => isList(row, isText))))) {
    throw new UsageError(`${file} is damaged: its results cannot be read`);
  }
  if (INCLUDED.has(command)) throw new UsageError(`${file} is a report of ${command}: these results are already in the complete report, or cannot be added to it`);
  return report;
}

interface PageData {
  url: string;
  status: number;
  title: string | null;
  depth: number | null;
  inlinks: number;
  pageRank: number;
  words: number;
}

const section = (title: string, intro: string, { stats, table, failures }: Report, rows = ROWS): Section => ({
  title, intro, stats: stats ?? {}, ...incomplete(failures), ...(table ? { table: { columns: table.columns, rows: table.rows.slice(0, rows) }, hidden: Math.max(0, table.rows.length - rows) } : {}),
});

/** Without Search Console, these columns would be empty. */
const withoutTraffic = (table: Table): Table => {
  const isKept = (_: unknown, i: number) => !['impressions', 'possible clicks'].includes(table.columns[i] ?? '');
  return { columns: table.columns.filter(isKept), rows: table.rows.map((row) => row.filter(isKept)) };
};

const placeOf = (f: Finding) => `${f.rule} ${f.url}`;
const incomplete = (failures: string[] = []) => (failures.length ? { error: `Incomplete: ${failures.slice(0, 3).join('; ')}${failures.length > 3 ? `; and ${failures.length - 3} more` : ''}.` } : {});

export interface FullReportOptions {
  /** Report of a previous run: the action plan then only has what is new. */
  baseline?: Report;
  /** Requests pages as AI robots do. */
  testRobots: boolean;
}

/** Everything seobear knows about a site, from a single crawl. Without `site`, it could not be opened. */
export async function fullReport(
  { report: crawl, site }: { report: Report; site?: Site }, client: HttpClient, extras: Extras, options: FullReportOptions, config: Config,
): Promise<Report> {
  const { target } = crawl;
  const failures = [...extras.failures];
  const live = site ? [...site.pages.values()].filter((p) => p.isHtml && p.status < 300) : [];
  const links = site && live.length ? linkSuggestions(site, { perPage: 3, limit: Infinity }, config) : undefined;
  const readable = live.filter((p) => !p.noindex && (!p.canonical || p.canonical === p.url));
  const citability = site && live.length ? citabilityReport(readable, target, { limit: Infinity, truncated: site.truncated }, config) : undefined;

  let access: Report | undefined;
  let accessError: string | undefined;
  if (site && live.length && options.testRobots) {
    try {
      access = await aiAccess(site.startUrl, client, config);
    } catch (error) {
      // Some sites refuse this test: the rest of the report is still worth having.
      accessError = (error as Error).message;
      failures.push(`Access of AI robots: ${accessError}`);
    }
  }

  const { performance, decay, crux, lighthouse, added } = extras;
  const parts: [string, Report][] = [['crawl', crawl]];
  for (const report of [citability, access, performance, decay, crux, lighthouse]) if (report) parts.push([report.command, report]);
  for (const report of added) parts.push([`${report.command} ${report.target}`, report]);
  for (const [name, report] of parts) failures.push(...(report.failures ?? []).map((failure) => `${name}: ${failure}`));

  // A saved report may repeat what this run found.
  const known = new Set<string>();
  const findings = parts.flatMap(([, report]) => {
    const fresh = report.findings.filter((f) => !known.has(placeOf(f)));
    for (const f of fresh) known.add(placeOf(f));
    return fresh;
  });
  const base = {
    command: 'report', target, findings, failures, stats: crawl.stats,
    data: { ...crawl.data, parts: Object.fromEntries(parts.map(([name, report]) => [name, [...new Set(report.findings.map((f) => f.rule))]])) },
  };

  let planned = crawl;
  let vitals = crux?.findings.filter((f) => f.severity !== 'info');
  let all = createReport(base, config).findings;
  const inCrawl = new Set(crawl.findings.map(placeOf));
  const inVitals = new Set(vitals?.map(placeOf));
  if (options.baseline) {
    all = applyBaseline(createReport(base, config), options.baseline, config).findings;
    planned = { ...crawl, findings: all.filter((f) => inCrawl.has(placeOf(f))) };
    vitals = vitals && all.filter((f) => inVitals.has(placeOf(f)));
  }
  const planOf = (findings: Finding[]) => planReport({ crawl: { ...planned, findings }, traffic: extras.traffic, vitals }, Infinity, config);
  const plan = planOf(planned.findings);
  // The other parts have their own section, but a dashboard wants everything in one list.
  const { actions } = planOf([...planned.findings, ...all.filter((f) => !inCrawl.has(placeOf(f)) && !inVitals.has(placeOf(f)))]).data!;
  if (!extras.traffic?.length) plan.table = withoutTraffic(plan.table!);

  const pages = (crawl.data!.pages as PageData[]).filter((p) => p.status < 300).sort((a, b) => b.pageRank - a.pageRank);
  const only = options.baseline ? 'Only what is new since the baseline. ' : '';
  const sections: Section[] = [
    section('What to fix first', `${only}Priority from 1 to 100: severity, share of the site concerned, work needed.`, plan, ACTIONS),
    ...(performance ? [section('Google Search', 'Clicks and positions, compared with the previous period.', performance)] : []),
    ...(decay ? [section('Declining pages', 'Pages losing clicks for months.', decay)] : []),
    ...(crux ? [section('Speed for real visitors', 'Core Web Vitals measured by Chrome.', crux)] : []),
    ...(lighthouse ? [section('Lighthouse', 'Start page, in a simulated phone. Scripts by weight.', lighthouse)] : []),
    ...(pages.length ? [{
      title: 'Strongest pages', intro: 'Pages receiving most of the internal links, by internal PageRank.', stats: {},
      table: {
        columns: ['PageRank', 'links in', 'clicks from start', 'words', 'title', 'page'],
        rows: pages.slice(0, ROWS).map((p) => [p.pageRank, p.inlinks, p.depth ?? '-', p.words, p.title ?? '', p.url]),
      },
      hidden: Math.max(0, pages.length - ROWS),
    }] : []),
    ...(links ? [section('Internal links to add', 'Pages that mention the topic of another one without linking to it.', links)] : []),
    ...(access ? [section('Access of AI robots', 'What robots get, compared with a visitor. They are imitated by name: server logs give the final answer.', access)] : []),
    ...(accessError ? [{ title: 'Access of AI robots', intro: 'Not tested.', stats: {}, error: accessError }] : []),
    ...(citability ? [section('Ease of quoting for AI assistants', 'Lowest scores first. Editorial hints: engines do not publish their criteria.', citability)] : []),
    ...added.map((r) => section(`${r.command}: ${r.target}`, `Saved report of ${String(r.generatedAt ?? 'unknown date').slice(0, 10)}.`, r, ADDED_ROWS)),
  ];
  return createReport({ ...base, table: plan.table, sections, data: { ...base.data, actions } }, config);
}
