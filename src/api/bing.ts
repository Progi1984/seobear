import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { parseTarget } from '../utils/target';
import { ApiClient, forEachTolerant, requireEnv, type ApiOptions } from './request';

export const BING_RULES = [
  { id: 'bing-crawl-issue', severity: 'error', category: 'search', description: 'Bing must be able to crawl the pages of the site' },
] as const satisfies readonly RuleMeta[];

/** Bit field documented as UrlWithCrawlIssues.CrawlIssues. */
const REDIRECTS = 1 | 2;
const BLOCKED_BY_ROBOTS = 16;
const ISSUES: [number, string][] = [
  [1, 'permanent redirect'], [2, 'temporary redirect'], [4, '4xx error'], [8, '5xx error'],
  [16, 'blocked by robots.txt'], [32, 'contains malware'], [64, 'important URL blocked by robots.txt'],
  [128, 'DNS error'], [256, 'timeout'],
];

export interface QueryStats {
  Query: string;
  Clicks: number;
  Impressions: number;
  AvgClickPosition: number;
  AvgImpressionPosition: number;
  Date: string;
}

/** WCF date: "/Date(1399100400000-0700)/". */
export const parseBingDate = (value: string): Date => new Date(Number(/\((-?\d+)/.exec(value)?.[1] ?? NaN));

export class Bing {
  private readonly api: ApiClient;
  private readonly key: string;

  constructor(options: ApiOptions = {}) {
    this.key = requireEnv('BING_WEBMASTER_API_KEY', 'Create one in Bing Webmaster Tools, Settings > API Access.');
    this.api = new ApiClient(options);
  }

  /** Bing sends null rather than an empty list. */
  private list = async <T>(method: string, parameters?: Record<string, string>): Promise<T[]> =>
    (await this.get<T[] | null>(method, parameters)) ?? [];

  private async get<T>(method: string, parameters: Record<string, string> = {}): Promise<T> {
    const query = new URLSearchParams({ ...parameters, apikey: this.key });
    const url = `https://ssl.bing.com/webmaster/api.svc/json/${method}?${query.toString()}`;
    return (await this.api.call<{ d: T } | undefined>({ service: 'Bing Webmaster Tools', url })).data?.d ?? (null as T);
  }

  sites = () => this.list<{ Url: string; IsVerified: boolean }>('GetUserSites');
  /** For GetPageStats, the page URL is in the Query field. */
  stats = (siteUrl: string, by: 'query' | 'page') =>
    this.list<QueryStats>(by === 'page' ? 'GetPageStats' : 'GetQueryStats', { siteUrl });
  crawlIssues = (siteUrl: string) =>
    this.list<{ Url: string; HttpCode: number; InLinks: number; Issues: number }>('GetCrawlIssues', { siteUrl });

  async linkCounts(siteUrl: string, limit: number) {
    return this.pages(limit, (page) =>
      this.get<{ Links: { Url: string; Count: number }[] | null; TotalPages: number } | null>('GetLinkCounts', { siteUrl, page: String(page) })
        .then((r) => ({ items: r?.Links ?? [], total: r?.TotalPages ?? 0 })));
  }

  async links(siteUrl: string, link: string, limit: number) {
    return this.pages(limit, (page) =>
      this.get<{ Details: { Url: string; AnchorText: string | null }[] | null; TotalPages: number } | null>('GetUrlLinks', { siteUrl, link, page: String(page) })
        .then((r) => ({ items: r?.Details ?? [], total: r?.TotalPages ?? 0 })));
  }

  private async pages<T>(limit: number, load: (page: number) => Promise<{ items: T[]; total: number }>): Promise<{ items: T[]; hasMore: boolean }> {
    const all: T[] = [];
    let hasMore = true;
    for (let page = 0; hasMore && all.length < limit; page++) {
      const { items, total } = await load(page);
      all.push(...items);
      hasMore = items.length > 0 && page + 1 < total;
    }
    return { items: all.slice(0, limit), hasMore: hasMore || all.length > limit };
  }
}

/** Bing expects the root URL of the site. */
export const bingSite = (input: string) => `${parseTarget(input).origin}/`;

export async function bingSites(bing: Bing, config: Config): Promise<Report> {
  const sites = await bing.sites();
  return createReport({
    command: 'bing:sites', target: 'Bing Webmaster Tools', findings: [], stats: { Sites: sites.length },
    table: { columns: ['site', 'verified'], rows: sites.map((s) => [s.Url, s.IsVerified ? 'yes' : 'no']) },
  }, config);
}

/** Sums the periods returned by Bing; positions are weighted by impressions. */
export function aggregateStats(stats: QueryStats[], since: Date) {
  const totals = new Map<string, { clicks: number; impressions: number; weighted: number }>();
  for (const s of stats) {
    if (parseBingDate(s.Date) < since) continue;
    const t = totals.get(s.Query) ?? { clicks: 0, impressions: 0, weighted: 0 };
    t.clicks += s.Clicks;
    t.impressions += s.Impressions;
    t.weighted += s.AvgImpressionPosition * s.Impressions;
    totals.set(s.Query, t);
  }
  return [...totals]
    .map(([key, t]) => ({ key, clicks: t.clicks, impressions: t.impressions, position: t.impressions ? t.weighted / t.impressions : 0 }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
}

export async function bingPerformance(bing: Bing, input: string, by: 'query' | 'page', days: number, limit: number, config: Config): Promise<Report> {
  const site = bingSite(input);
  const rows = aggregateStats(await bing.stats(site, by), new Date(Date.now() - days * 86_400_000));
  const sum = (field: 'clicks' | 'impressions') => rows.reduce((s, r) => s + r[field], 0);
  return createReport({
    command: 'bing:performance', target: site, findings: [],
    stats: { Period: `last ${days} days`, Clicks: sum('clicks'), Impressions: sum('impressions') },
    table: {
      columns: [by, 'clicks', 'impressions', 'position'],
      rows: rows.slice(0, limit).map((r) => [r.key, r.clicks, r.impressions, Math.round(r.position * 10) / 10]),
    },
  }, config);
}

export async function bingBacklinks(bing: Bing, input: string, options: { pages: number; perPage: number }, config: Config): Promise<Report> {
  const site = bingSite(input);
  const { items: targets, hasMore } = await bing.linkCounts(site, options.pages);
  const rows: (string | number)[][] = [];
  const domains = new Map<string, number>();
  const failures = await forEachTolerant(targets, 1, (target) => target.Url, async ({ Url: target }) => {
    for (const link of (await bing.links(site, target, options.perPage)).items) {
      rows.push([link.Url, link.AnchorText ?? '', target]);
      // Applications also link to pages: android-app://...
      if (!URL.canParse(link.Url)) continue;
      const { hostname } = new URL(link.Url);
      domains.set(hostname, (domains.get(hostname) ?? 0) + 1);
    }
  });
  const known = targets.reduce((sum, t) => sum + t.Count, 0);
  return createReport({
    command: 'bing:backlinks', target: site, findings: [],
    stats: {
      'Backlinks known by Bing': hasMore ? `${known} for the first ${targets.length} page(s), --pages for more` : known,
      'Backlinks listed': rows.length,
      'Referring hosts': domains.size,
    },
    table: { columns: ['source', 'anchor', 'target'], rows },
    failures,
    data: { targets, referringHosts: Object.fromEntries([...domains].sort((a, b) => b[1] - a[1])) },
  }, config);
}

export async function bingCrawlIssues(bing: Bing, input: string, config: Config): Promise<Report> {
  const site = bingSite(input);
  const issues = await bing.crawlIssues(site);
  const findings: Finding[] = issues.flatMap((issue) => {
    const names = ISSUES.filter(([bit]) => issue.Issues & bit).map(([, name]) => name);
    const message = `${names.join(', ') || 'Crawl issue'} (HTTP ${issue.HttpCode}, ${issue.InLinks} incoming links)`;
    const found = toFindings(BING_RULES[0], message, issue.Url, config);
    // Usually what the site wants. The configuration can say otherwise.
    const isMinor = issue.Issues > 0 && !(issue.Issues & ~(REDIRECTS | BLOCKED_BY_ROBOTS));
    return isMinor && !config.rules['bing-crawl-issue'] ? found.map((f) => ({ ...f, severity: 'info' as const })) : found;
  });
  return createReport({ command: 'bing:crawl-issues', target: site, findings, stats: { 'URLs with issues': issues.length } }, config);
}
