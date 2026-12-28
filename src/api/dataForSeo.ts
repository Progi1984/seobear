import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import { uniqueKeywords } from '../utils/keywords';
import { parseTarget, UsageError } from '../utils/target';
import { ApiClient, requireEnv, type ApiOptions } from './request';

export interface Market {
  /** Name used by DataForSEO, such as "France" or "Paris,Paris,Ile-de-France,France". */
  location: string;
  lang: string;
}

interface Answer<T> {
  status_code: number;
  status_message: string;
  cost?: number;
  tasks?: { status_code: number; status_message: string; result: T[] | null }[];
}

export interface SerpResult {
  position: number;
  url: string;
  domain: string;
  title: string;
}

const SUCCESS = 20_000;
/** A valid answer: Google has nothing for this request. */
const NO_RESULTS = 40_102;
/** Results that DataForSEO reads at most. Each page of 10 is billed. */
export const MAX_DEPTH = 200;
const round = (value: number | null | undefined) => Math.round(value ?? 0);

/** Pay-as-you-go data that no free source offers. Every call is billed. */
export class DataForSeo {
  private readonly api: ApiClient;
  private readonly authorization: string;
  /** Total billed since the client was created, in US dollars. */
  cost = 0;

  constructor(options: ApiOptions = {}) {
    const help = 'Get API credentials at https://app.dataforseo.com/api-access.';
    const login = requireEnv('DATAFORSEO_LOGIN', help);
    const password = requireEnv('DATAFORSEO_PASSWORD', help);
    this.authorization = `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`;
    // No retry: a request that timed out may have been billed.
    this.api = new ApiClient({ timeoutMs: 120_000, retries: 0, ...options });
  }

  /** Results of a task. Most endpoints return a single one. */
  async callAll<T>(path: string, task: Record<string, unknown>): Promise<T[]> {
    const { data } = await this.api.call<Answer<T>>({
      service: 'DataForSEO',
      url: `https://api.dataforseo.com/v3/${path}`,
      headers: { authorization: this.authorization },
      json: [task],
    });
    this.cost += data.cost ?? 0;
    const result = data.tasks?.[0];
    if (result?.status_code === NO_RESULTS) return [];
    if (data.status_code !== SUCCESS || result?.status_code !== SUCCESS) {
      throw new Error(`DataForSEO: ${result?.status_message ?? data.status_message}`);
    }
    return result.result ?? [];
  }

  async call<T>(path: string, task: Record<string, unknown>): Promise<T | undefined> {
    return (await this.callAll<T>(path, task))[0];
  }

  async serp(keyword: string, market: Market, depth: number): Promise<SerpResult[]> {
    type Item = { type: string; rank_group: number; url: string; domain: string; title: string };
    const result = await this.call<{ items: Item[] | null }>('serp/google/organic/live/advanced', {
      keyword, location_name: market.location, language_code: market.lang, depth,
    });
    return (result?.items ?? [])
      .filter((i) => i.type === 'organic')
      .map((i) => ({ position: i.rank_group, url: i.url, domain: i.domain, title: i.title }));
  }

  costText = () => `$${this.cost.toFixed(4)}`;
}

const hostOf = (input: string) => parseTarget(input).hostname.replace(/^www\./, '');
const inMarket = (market: Market) => ({ location_name: market.location, language_code: market.lang });
const MAX_KEYWORDS = 1000;

/** The results already paid for are kept when the next request fails. */
async function optional<T>(failures: string[], name: string, request: Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await request;
  } catch (error) {
    failures.push(`${name}: ${(error as Error).message}`);
    return undefined;
  }
}

export async function keywordMetrics(api: DataForSeo, inputs: string[], market: Market, config: Config): Promise<Report> {
  const keywords = uniqueKeywords(inputs);
  const failures: string[] = [];
  if (keywords.length > MAX_KEYWORDS) throw new UsageError(`${MAX_KEYWORDS} keywords at most`);
  type Volume = { keyword: string; search_volume: number | null; cpc: number | null; competition: string | null };
  type Difficulty = { items: { keyword: string; keyword_difficulty: number | null }[] | null };
  const volumes = await api.callAll<Volume>('keywords_data/google_ads/search_volume/live', { keywords, ...inMarket(market) });
  const difficulty = await optional(failures, 'Difficulty',
    api.call<Difficulty>('dataforseo_labs/google/bulk_keyword_difficulty/live', { keywords, ...inMarket(market) }));
  const difficulties = new Map((difficulty?.items ?? []).map((i) => [i.keyword.toLowerCase(), i.keyword_difficulty]));
  return createReport({
    command: 'paid:keywords', target: `${market.location}, ${market.lang}`, findings: [], failures,
    stats: { Keywords: keywords.length, Cost: api.costText() },
    table: {
      columns: ['keyword', 'volume', 'difficulty', 'cpc', 'competition'],
      rows: volumes
        .sort((a, b) => (b.search_volume ?? 0) - (a.search_volume ?? 0))
        .map((v) => [v.keyword, v.search_volume ?? 0, difficulties.get(v.keyword.toLowerCase()) ?? 'n/a', v.cpc ?? 0, v.competition ?? 'n/a']),
    },
  }, config);
}

export async function organicKeywords(api: DataForSeo, input: string, market: Market, limit: number, config: Config): Promise<Report> {
  type Result = {
    total_count: number;
    metrics?: { organic?: { etv: number; count: number } };
    items: {
      keyword_data: { keyword: string; keyword_info?: { search_volume: number | null }; keyword_properties?: { keyword_difficulty: number | null } };
      ranked_serp_element: { serp_item: { rank_group: number; url: string; etv: number | null } };
    }[] | null;
  };
  const target = hostOf(input);
  const result = await api.call<Result>('dataforseo_labs/google/ranked_keywords/live', {
    target, ...inMarket(market), limit, item_types: ['organic'], order_by: ['ranked_serp_element.serp_item.etv,desc'],
  });
  return createReport({
    command: 'paid:organic', target, findings: [],
    stats: {
      'Ranked keywords': result?.metrics?.organic?.count ?? result?.total_count ?? 0,
      'Estimated monthly traffic': round(result?.metrics?.organic?.etv),
      Cost: api.costText(),
    },
    table: {
      columns: ['keyword', 'position', 'volume', 'difficulty', 'traffic', 'url'],
      rows: (result?.items ?? []).map(({ keyword_data: k, ranked_serp_element: { serp_item: s } }) => [
        k.keyword, s.rank_group, k.keyword_info?.search_volume ?? 0, k.keyword_properties?.keyword_difficulty ?? 'n/a', round(s.etv), s.url,
      ]),
    },
  }, config);
}

export async function organicCompetitors(api: DataForSeo, input: string, market: Market, limit: number, config: Config): Promise<Report> {
  type Result = { items: { domain: string; avg_position: number; intersections: number; full_domain_metrics?: { organic?: { etv: number; count: number } } }[] | null };
  const target = hostOf(input);
  const result = await api.call<Result>('dataforseo_labs/google/competitors_domain/live', { target, ...inMarket(market), limit: limit + 1 });
  return createReport({
    command: 'paid:competitors', target, findings: [], stats: { Cost: api.costText() },
    table: {
      columns: ['domain', 'shared keywords', 'average position', 'keywords', 'traffic'],
      rows: (result?.items ?? [])
        .filter((i) => i.domain.replace(/^www\./, '') !== target)
        .slice(0, limit)
        .map((i) => [i.domain, i.intersections, Math.round(i.avg_position * 10) / 10, i.full_domain_metrics?.organic?.count ?? 0, round(i.full_domain_metrics?.organic?.etv)]),
    },
  }, config);
}

export async function paidBacklinks(api: DataForSeo, input: string, limit: number, config: Config): Promise<Report> {
  type Summary = { rank: number; backlinks: number; referring_domains: number; broken_backlinks: number; backlinks_spam_score: number };
  type Links = { items: { url_from: string; url_to: string; anchor: string | null; alt?: string | null; dofollow: boolean; domain_from_rank: number; first_seen: string; is_lost: boolean }[] | null };
  const target = hostOf(input);
  const summary = await api.call<Summary>('backlinks/summary/live', { target, rank_scale: 'one_hundred' });
  const failures: string[] = [];
  const links = await optional(failures, 'List of backlinks', api.call<Links>('backlinks/backlinks/live', {
    target, limit, mode: 'one_per_domain', order_by: ['domain_from_rank,desc'], rank_scale: 'one_hundred',
  }));
  return createReport({
    command: 'paid:backlinks', target, findings: [], failures,
    stats: {
      'Domain rank': `${summary?.rank ?? 0}/100`, Backlinks: summary?.backlinks ?? 0, 'Referring domains': summary?.referring_domains ?? 0,
      'Broken backlinks': summary?.broken_backlinks ?? 0, 'Spam score': summary?.backlinks_spam_score ?? 0, Cost: api.costText(),
    },
    table: {
      columns: ['source', 'domain rank', 'anchor', 'follow', 'first seen', 'target'],
      rows: (links?.items ?? []).map((l) => [l.url_from, l.domain_from_rank, l.anchor ?? l.alt ?? '', l.dofollow ? 'yes' : 'no', (l.first_seen ?? '').slice(0, 10), l.url_to]),
    },
  }, config);
}

export async function contentMentions(api: DataForSeo, keyword: string, limit: number, config: Config): Promise<Report> {
  type Result = { total_count: number; items: { url: string; main_domain: string; domain_rank: number; fetch_time: string; content_info?: { main_title: string | null; title: string | null } }[] | null };
  const result = await api.call<Result>('content_analysis/search/live', { keyword, limit, search_mode: 'one_per_domain' });
  return createReport({
    command: 'paid:mentions', target: keyword, findings: [], stats: { Mentions: result?.total_count ?? 0, Cost: api.costText() },
    table: {
      columns: ['domain', 'domain rank', 'title', 'url'],
      rows: (result?.items ?? []).map((i) => [i.main_domain, i.domain_rank ?? 0, i.content_info?.main_title ?? i.content_info?.title ?? '', i.url]),
    },
  }, config);
}
