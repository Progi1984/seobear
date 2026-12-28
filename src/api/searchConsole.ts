import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { bareHost, parseTarget } from '../utils/target';
import { googleAccessToken } from './googleAuth';
import { ApiClient, forEachTolerant, type ApiOptions } from './request';

const SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const SERVICE = 'Search Console';
const PAGE_SIZE = 25_000;
/** Search Console data is complete after about three days. */
const DATA_DELAY_DAYS = 3;
/** Google keeps 16 months. */
export const MAX_DAYS = 480;
/** Beyond, the previous period would be partly erased. */
const MAX_COMPARED_DAYS = 240;

export const GSC_RULES: RuleMeta[] = [
  { id: 'gsc-not-indexed', severity: 'error', category: 'search', description: 'Google must have the page in its index' },
  { id: 'gsc-canonical', severity: 'warning', category: 'search', description: 'Google should keep the canonical URL declared by the page' },
  { id: 'gsc-rich-results', severity: 'warning', category: 'search', description: 'Google must accept the structured data of the page' },
  { id: 'gsc-sitemap', severity: 'error', category: 'search', description: 'Google must be able to read the submitted sitemaps' },
  { id: 'gsc-clicks-drop', severity: 'warning', category: 'search', description: 'Clicks must not fall compared with the previous period' },
  { id: 'gsc-opportunity', severity: 'info', category: 'search', description: 'Queries between positions 4 and 20 that are close to more traffic' },
  { id: 'gsc-cannibalization', severity: 'info', category: 'search', description: 'Several pages compete for the same query' },
];
const rule = (id: string) => GSC_RULES.find((r) => r.id === id)!;

export const GSC_DIMENSIONS = ['query', 'page', 'country', 'device', 'date', 'searchAppearance'] as const;
export type Dimension = (typeof GSC_DIMENSIONS)[number];

export interface Row {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

/** Same page with or without a final slash, a section, HTTPS or www. */
export const pageKey = (url: string): string => {
  if (!URL.canParse(url)) return url;
  const { host, pathname, search } = new URL(url);
  return `${bareHost(host)}${pathname.replace(/\/$/, '')}${search}`;
};

/** Adds up the addresses of each page. Google also counts links to a section, for the same searches as their page. */
export function byPage(rows: Row[]): Map<string, Row> {
  const pages = new Map<string, Row[]>();
  for (const row of rows) {
    const key = pageKey(row.keys[0]);
    const same = pages.get(key);
    if (same) same.push(row);
    else pages.set(key, [row]);
  }
  return new Map([...pages].map(([key, list]) => {
    const isSection = (r: Row) => r.keys[0].includes('#');
    const whole = list.filter((r) => !isSection(r));
    const main = whole.length ? whole : list;
    const shown = main.reduce((sum, r) => sum + r.impressions, 0);
    const impressions = Math.max(shown, ...list.filter(isSection).map((r) => r.impressions));
    const clicks = list.reduce((sum, r) => sum + r.clicks, 0);
    const best = main.reduce((a, b) => (b.impressions > a.impressions ? b : a));
    return [key, {
      keys: [best.keys[0].replace(/#.*$/s, '')], clicks, impressions, ctr: clicks / (impressions || 1),
      position: main.reduce((sum, r) => sum + r.position * r.impressions, 0) / (shown || 1),
    }];
  }));
}

/** `example.com` designates the domain property, a URL the URL-prefix property. */
export function siteProperty(input: string): string {
  if (input.startsWith('sc-domain:')) return input;
  if (!input.includes('/')) return `sc-domain:${parseTarget(input).hostname}`;
  const url = parseTarget(input);
  return url.pathname.endsWith('/') ? url.href : `${url.href}/`;
}

const day = (offset: number, now: Date) => new Date(now.getTime() - offset * 86_400_000).toISOString().slice(0, 10);

/** Last complete period of `days` days and the one just before it. */
export function periods(days: number, now = new Date()) {
  const end = DATA_DELAY_DAYS;
  return {
    current: { startDate: day(end + days - 1, now), endDate: day(end, now) },
    previous: { startDate: day(end + 2 * days - 1, now), endDate: day(end + days, now) },
  };
}

export class SearchConsole {
  private readonly api: ApiClient;
  private token?: Promise<string>;

  constructor(options: ApiOptions = {}) {
    this.api = new ApiClient(options);
  }

  private async call<T>(url: string, json?: unknown): Promise<T> {
    this.token ??= googleAccessToken(this.api, SCOPE);
    const headers = { authorization: `Bearer ${await this.token}` };
    return (await this.api.call<T | undefined>({ service: SERVICE, url, json, headers })).data ?? ({} as T);
  }

  private site = (property: string) => `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}`;

  async sites() {
    const data = await this.call<{ siteEntry?: { siteUrl: string; permissionLevel: string }[] }>(
      'https://www.googleapis.com/webmasters/v3/sites',
    );
    return data.siteEntry ?? [];
  }

  async query(property: string, range: { startDate: string; endDate: string }, dimensions: Dimension[], limit = Infinity) {
    const rows: Row[] = [];
    while (rows.length < limit) {
      const rowLimit = Math.min(PAGE_SIZE, limit - rows.length);
      const { rows: page = [] } = await this.call<{ rows?: Row[] }>(`${this.site(property)}/searchAnalytics/query`, {
        ...range, dimensions, rowLimit, startRow: rows.length,
      });
      rows.push(...page);
      if (page.length < rowLimit) break;
    }
    return rows;
  }

  async sitemaps(property: string) {
    type Sitemap = { path: string; lastDownloaded?: string; isPending?: boolean; errors?: string; warnings?: string };
    return (await this.call<{ sitemap?: Sitemap[] }>(`${this.site(property)}/sitemaps`)).sitemap ?? [];
  }

  async inspect(property: string, inspectionUrl: string) {
    const data = await this.call<{ inspectionResult: Inspection }>(
      'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',
      { inspectionUrl, siteUrl: property },
    );
    return data.inspectionResult;
  }
}

interface Inspection {
  inspectionResultLink?: string;
  indexStatusResult?: {
    verdict?: string;
    coverageState?: string;
    robotsTxtState?: string;
    indexingState?: string;
    pageFetchState?: string;
    lastCrawlTime?: string;
    googleCanonical?: string;
    userCanonical?: string;
  };
  richResultsResult?: {
    verdict?: string;
    detectedItems?: { richResultType?: string; items?: { name?: string; issues?: { issueMessage?: string; severity?: string }[] }[] }[];
  };
}

export interface PerformanceOptions {
  days: number;
  dimensions: Dimension[];
  limit: number;
  /** Loss of clicks, in percent, above which a page or query is reported. */
  dropPercent: number;
  /** Rows with fewer clicks in the previous period are too noisy to compare. */
  minClicks: number;
}

const total = (rows: Row[]) => rows.reduce((sum, r) => ({ clicks: sum.clicks + r.clicks, impressions: sum.impressions + r.impressions }), { clicks: 0, impressions: 0 });
const change = (before: number, after: number) => (before ? `${after >= before ? '+' : ''}${Math.round(((after - before) / before) * 100)}%` : 'n/a');

/**
 * Links to a section (`/page#section`) are listed apart, for the same searches
 * as their page: they do not compete with it.
 */
function withoutSections(rows: Row[]): Row[] {
  const pages = new Map<string, Row>();
  for (const row of rows) {
    const [query = '', url = ''] = row.keys;
    const page = url.replace(/#.*$/s, '');
    const key = `${query}\n${page}`;
    const same = pages.get(key);
    const clicks = row.clicks + (same?.clicks ?? 0);
    const impressions = Math.max(row.impressions, same?.impressions ?? 0);
    pages.set(key, { keys: [query, page], clicks, impressions, ctr: clicks / (impressions || 1), position: Math.min(row.position, same?.position ?? Infinity) });
  }
  return [...pages.values()];
}

export async function gscPerformance(gsc: SearchConsole, input: string, options: PerformanceOptions, config: Config): Promise<Report> {
  const property = siteProperty(input);
  const { current, previous } = periods(options.days);
  const isCompared = options.days <= MAX_COMPARED_DAYS;
  const [rows, oldRows, totals, oldTotals, queryPages] = await Promise.all([
    gsc.query(property, current, options.dimensions),
    isCompared ? gsc.query(property, previous, options.dimensions) : [],
    // Without dimension, Google also counts the anonymised queries.
    gsc.query(property, current, []),
    isCompared ? gsc.query(property, previous, []) : [],
    gsc.query(property, current, ['query', 'page']),
  ]);
  const old = new Map(oldRows.map((r) => [r.keys.join('\n'), r]));
  const recent = new Map(rows.map((r) => [r.keys.join('\n'), r]));
  const findings: Finding[] = [];

  // Google sends the oldest first: they would be the only ones displayed.
  const dateIndex = options.dimensions.indexOf('date');
  if (dateIndex >= 0) rows.sort((a, b) => (b.keys[dateIndex] ?? '').localeCompare(a.keys[dateIndex] ?? ''));

  // Dates do not repeat from one period to the next.
  if (!options.dimensions.includes('date')) {
    for (const [key, before] of old) {
      const clicks = recent.get(key)?.clicks ?? 0;
      const loss = ((before.clicks - clicks) / before.clicks) * 100;
      if (before.clicks < options.minClicks || loss <= 0 || loss < options.dropPercent) continue;
      const url = before.keys.find((k) => k.startsWith('http')) ?? property;
      const message = `Clicks fell from ${before.clicks} to ${clicks} (${change(before.clicks, clicks)}): ${before.keys.join(', ')}`;
      findings.push(...toFindings(rule('gsc-clicks-drop'), message, url, config));
    }
  }

  const byQuery = new Map<string, Row[]>();
  for (const row of withoutSections(queryPages)) byQuery.set(row.keys[0], [...(byQuery.get(row.keys[0]) ?? []), row]);
  const opportunities = [...byQuery].flatMap(([query, list]) => {
    // A page seen once at the top does not hide the one that people see.
    const { impressions } = total(list);
    const seen = list.filter((r) => r.impressions >= impressions * 0.2);
    const best = (seen.length ? seen : list).reduce((a, b) => (b.position < a.position ? b : a));
    return best.position > 3.5 && best.position <= 20 && best.impressions >= 100 ? [{ query, best }] : [];
  });
  for (const { query, best } of opportunities.sort((a, b) => b.best.impressions - a.best.impressions).slice(0, 50)) {
    const message = `"${query}" is at position ${best.position.toFixed(1)} with ${best.impressions} impressions and ${best.clicks} clicks`;
    findings.push(...toFindings(rule('gsc-opportunity'), message, best.keys[1], config));
  }
  for (const [query, list] of byQuery) {
    const impressions = total(list).impressions;
    // Pages that both get a real share of the impressions.
    const rivals = list.filter((r) => r.impressions >= impressions * 0.2 && r.position <= 30);
    if (impressions < 100 || rivals.length < 2) continue;
    findings.push(...toFindings(rule('gsc-cannibalization'), {
      message: `${rivals.length} pages share the query "${query}"`,
      details: rivals.map((r) => `${r.keys[1]} (position ${r.position.toFixed(1)}, ${r.impressions} impressions)`),
    }, property, config));
  }

  const [now, before] = [total(totals), total(oldTotals)];
  return createReport({
    command: 'gsc:performance',
    target: property,
    findings,
    stats: {
      Period: `${current.startDate} to ${current.endDate}`,
      ...(isCompared ? {} : { Comparison: `none, Google only keeps 16 months (--days ${MAX_COMPARED_DAYS} or less)` }),
      Clicks: `${now.clicks} (${change(before.clicks, now.clicks)})`,
      Impressions: `${now.impressions} (${change(before.impressions, now.impressions)})`,
      CTR: `${((100 * now.clicks) / (now.impressions || 1)).toFixed(2)}%`,
      'Average position': totals[0]?.position.toFixed(1) ?? 'n/a',
    },
    table: {
      columns: [...options.dimensions, 'clicks', 'change', 'impressions', 'ctr', 'position'],
      rows: rows.slice(0, options.limit).map((r) => [
        ...r.keys, r.clicks, change(old.get(r.keys.join('\n'))?.clicks ?? 0, r.clicks), r.impressions,
        `${(r.ctr * 100).toFixed(1)}%`, Math.round(r.position * 10) / 10,
      ]),
    },
  }, config);
}

export async function gscInspect(gsc: SearchConsole, input: string, urls: string[], config: Config): Promise<Report> {
  const property = siteProperty(input);
  const findings: Finding[] = [];
  const results = new Map<string, Inspection>();
  // The API allows 600 inspections a minute and 2000 a day for each property.
  const failures = await forEachTolerant(urls, 5, (url) => url, async (url) => void results.set(url, await gsc.inspect(property, url)));
  const inspected = urls.flatMap((url) => {
    const result = results.get(url);
    return result ? [{ url, ...result }] : [];
  });

  for (const { url, indexStatusResult: status = {}, richResultsResult: rich } of inspected) {
    if (status.verdict !== 'PASS') {
      const details = [status.robotsTxtState, status.indexingState, status.pageFetchState].filter(
        (s): s is string => Boolean(s) && !/UNSPECIFIED|^ALLOWED$|INDEXING_ALLOWED|SUCCESSFUL/.test(s!),
      );
      findings.push(...toFindings(rule('gsc-not-indexed'), { message: status.coverageState ?? 'Not indexed', details }, url, config));
    }
    if (status.googleCanonical && status.userCanonical && status.googleCanonical !== status.userCanonical) {
      findings.push(...toFindings(rule('gsc-canonical'), `Google chose ${status.googleCanonical} instead of ${status.userCanonical}`, url, config));
    }
    const issues = (rich?.detectedItems ?? []).flatMap((type) =>
      (type.items ?? []).flatMap((item) => (item.issues ?? []).map((i) => `${type.richResultType}: ${i.issueMessage} (${i.severity})`)));
    if (issues.length) {
      findings.push(...toFindings(rule('gsc-rich-results'), { message: `${issues.length} structured data issue(s)`, details: [...new Set(issues)] }, url, config));
    }
  }
  return createReport({
    command: 'gsc:inspect',
    target: property,
    findings,
    stats: { 'URLs inspected': inspected.length, Indexed: inspected.filter((r) => r.indexStatusResult?.verdict === 'PASS').length },
    table: {
      columns: ['url', 'verdict', 'state', 'last crawl'],
      rows: inspected.map(({ url, indexStatusResult: status }) =>
        [url, status?.verdict ?? '', status?.coverageState ?? '', status?.lastCrawlTime?.slice(0, 10) ?? 'never']),
    },
    failures,
    data: { pages: inspected.map(({ url }) => ({ url })) },
  }, config);
}

export async function gscSitemaps(gsc: SearchConsole, input: string, config: Config): Promise<Report> {
  const property = siteProperty(input);
  const sitemaps = await gsc.sitemaps(property);
  return createReport({
    command: 'gsc:sitemaps',
    target: property,
    findings: sitemaps.flatMap((s) =>
      Number(s.errors) > 0 ? toFindings(rule('gsc-sitemap'), `Google found ${s.errors} error(s) in this sitemap`, s.path, config) : []),
    stats: { Sitemaps: sitemaps.length },
    table: {
      columns: ['sitemap', 'last read', 'errors', 'warnings', 'pending'],
      rows: sitemaps.map((s) => [s.path, s.lastDownloaded?.slice(0, 10) ?? 'never', Number(s.errors ?? 0), Number(s.warnings ?? 0), s.isPending ? 'yes' : 'no']),
    },
  }, config);
}

export async function gscSites(gsc: SearchConsole, config: Config): Promise<Report> {
  const sites = await gsc.sites();
  return createReport({
    command: 'gsc:sites', target: 'Search Console', findings: [], stats: { Properties: sites.length },
    table: { columns: ['property', 'permission'], rows: sites.map((s) => [s.siteUrl, s.permissionLevel]) },
  }, config);
}
