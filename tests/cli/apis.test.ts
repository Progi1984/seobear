import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { test, expect } from '@playwright/test';
import { lastMonths } from '../../src/api/contentDecay';
import { startApis, type ApiRequest, type FakeApis } from '../helpers/apis';
import { runCli } from '../helpers/cli';

/** Answers of the services, in the format of their documentation. */
function answer({ host, path, query, body }: ApiRequest): unknown {
  switch (host) {
    case 'www.googleapis.com': return searchConsole(path, body);
    case 'searchconsole.googleapis.com': {
      const isBad = body.inspectionUrl.endsWith('/bad');
      const issue = { issueMessage: 'Missing field "price"', severity: 'ERROR' };
      return { inspectionResult: {
        indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', lastCrawlTime: '2026-01-02T03:04:05Z' },
        ...(isBad ? { richResultsResult: { detectedItems: [{ richResultType: 'Product', items: [{ issues: [issue, issue] }] }] } } : {}),
      } };
    }
    case 'chromeuxreport.googleapis.com':
      return path.endsWith('queryHistoryRecord')
        ? { record: { metrics: { largest_contentful_paint: { percentilesTimeseries: { p75s: [2000, 3000] } } } } }
        : { record: { metrics: { largest_contentful_paint: { percentiles: { p75: 4500 } } } } };
    case 'ssl.bing.com': return { d: bing(path.split('/').pop()!, query) };
    case 'api.indexnow.org': return '';
    case 'api.dataforseo.com': return { status_code: 20000, status_message: 'Ok.', cost: 0.01, tasks: [{ status_code: 20000, status_message: 'Ok.', result: dataForSeo(path) }] };
    case 'api.openai.com':
      return { output: [{ type: 'message', content: [{ type: 'output_text', text: openAiText, annotations: [{ type: 'url_citation', url: 'https://review.com/best' }] }] }] };
    case 'review.com': return '<p>We like Rival.</p>';
    case 'suggestqueries.google.com':
    case 'api.bing.com': return [query.get('q') ?? query.get('query'), ['audit seo']];
    case 'index.commoncrawl.org': return [{ id: 'cc-test' }];
    case 'data.commoncrawl.org': return gzipSync(graph[/domain-(\w+)\.txt/.exec(path)![1]]);
    case 'site.com':
      if (path === '/abcdefgh.txt') return 'abcdefgh';
      if (path === '/sitemap.xml') return '<urlset><url><loc>https://site.com/ok</loc></url><url><loc>https://site.com/bad</loc></url></urlset>';
      return undefined;
    default: return undefined;
  }
}

let openAiText = '';
const graph: Record<string, string> = {
  vertices: '0\tcom.a\t1\n1\tcom.b\t1\n2\torg.z\t1\n',
  edges: '0\t1\n2\t1\n',
  ranks: '1\t9.0\t2\t0.1\torg.z\t1\n2\t8.0\t1\t0.2\tcom.b\t3\n',
};
const months = lastMonths(15).map((m) => m.startDate);

function searchConsole(path: string, body: any): unknown {
  if (path.endsWith('/sites')) return { siteEntry: [{ siteUrl: 'sc-domain:site.com', permissionLevel: 'siteOwner' }] };
  if (path.endsWith('/sitemaps')) {
    return { sitemap: [
      { path: 'https://site.com/sitemap.xml', lastDownloaded: '2026-01-02T00:00:00Z', errors: '2', warnings: '1' }, { path: 'https://site.com/new.xml', isPending: true },
    ] };
  }
  const values: Record<string, string> = { query: 'seo audit', page: 'https://site.com/page', country: 'fra' };
  const clicks = months.indexOf(body.startDate) >= 10 ? 10 : 100;
  return { rows: [{ keys: body.dimensions.map((d: string) => values[d]), clicks, impressions: 1000, ctr: clicks / 1000, position: 4 }] };
}

function bing(method: string, query: URLSearchParams): unknown {
  const stat = { Query: 'seo', Clicks: 2, Impressions: 10, AvgImpressionPosition: 3.14, AvgClickPosition: 1, Date: `/Date(${Date.now()})/` };
  switch (method) {
    case 'GetUserSites': return [{ Url: 'https://site.com/', IsVerified: true }, { Url: 'https://new.com/', IsVerified: false }];
    case 'GetQueryStats': return [stat, stat];
    case 'GetPageStats': return [{ ...stat, Query: 'https://site.com/page' }, { ...stat, Query: 'old', Date: '/Date(0)/' }];
    case 'GetLinkCounts': return { Links: [{ Url: 'https://site.com/', Count: 1 }], TotalPages: 1 };
    case 'GetUrlLinks': return { Details: [{ Url: 'https://b.com/', AnchorText: query.get('link') }], TotalPages: 1 };
    case 'GetCrawlIssues': return [{ Url: 'https://site.com/x', HttpCode: 500, InLinks: 1, Issues: 0 }];
    default: return undefined;
  }
}

function dataForSeo(path: string): unknown[] {
  switch (path.replace('/v3/', '')) {
    case 'serp/google/organic/live/advanced':
      return [{ items: [{ type: 'organic', domain: 'site.com', rank_group: 4, url: 'https://site.com/page', title: '' }] }];
    case 'keywords_data/google_ads/search_volume/live': return [{ keyword: 'seo', search_volume: 900, cpc: 1.5, competition: 'LOW' }];
    case 'dataforseo_labs/google/bulk_keyword_difficulty/live': return [{ items: [{ keyword: 'seo', keyword_difficulty: 42 }] }];
    case 'dataforseo_labs/google/ranked_keywords/live': {
      const item = (keyword: string, rank_group: number, etv: number | null) => ({ keyword_data: { keyword }, ranked_serp_element: { serp_item: { rank_group, url: 'https://site.com/', etv } } });
      const known = item('seo', 2, 120.6);
      return [{ total_count: 2, metrics: { organic: { etv: 120.6, count: 2 } }, items: [
        { ...known, keyword_data: { keyword: 'seo', keyword_info: { search_volume: 900 }, keyword_properties: { keyword_difficulty: 42 } } }, item('rare', 9, null),
      ] }];
    }
    case 'dataforseo_labs/google/competitors_domain/live':
      return [{ items: [
        { domain: 'www.site.com', avg_position: 1, intersections: 99 },
        { domain: 'rival.com', avg_position: 7.26, intersections: 12, full_domain_metrics: { organic: { etv: 50.2, count: 30 } } },
        { domain: 'other.com', avg_position: 9, intersections: 3 },
      ] }];
    case 'backlinks/summary/live': return [{ rank: 35, backlinks: 10, referring_domains: 4, broken_backlinks: 1, backlinks_spam_score: 5 }];
    case 'backlinks/backlinks/live': {
      const link = { url_from: 'https://b.com/', url_to: 'https://site.com/', domain_from_rank: 50, first_seen: '2026-01-02 03:04:05 +00:00', dofollow: true, is_lost: false };
      return [{ items: [{ ...link, anchor: 'seo tool' }, { ...link, anchor: null, alt: 'logo', dofollow: false }] }];
    }
    case 'content_analysis/search/live':
      return [{ total_count: 7, items: [{ url: 'https://b.com/x', main_domain: 'b.com', domain_rank: 50, content_info: { main_title: null, title: 'About Acme' } }] }];
    default: return [];
  }
}

let apis: FakeApis;
let cwd: string;
test.beforeAll(async () => {
  apis = await startApis(answer);
  cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
});
test.afterAll(() => apis.close());
test.beforeEach(() => void (apis.received.length = 0));

const env = {
  GSC_ACCESS_TOKEN: 'token', CRUX_API_KEY: 'k', BING_WEBMASTER_API_KEY: 'k', INDEXNOW_KEY: 'abcdefgh', OPENAI_API_KEY: 'k', DATAFORSEO_LOGIN: 'a', DATAFORSEO_PASSWORD: 'b',
};
const cli = (...args: string[]) => runCli(args, { cwd, apis: apis.url, env });
/** Report of a command that must succeed, or fail because of the problems it found. */
async function report(...args: string[]) {
  const { code, stdout, stderr } = await cli(...args, '--format', 'json');
  expect(stderr).toBe('');
  const result = JSON.parse(stdout);
  expect(code, args.join(' ')).toBe(result.summary.error ? 1 : 0);
  return { ...result, rows: result.table?.rows, rules: result.findings.map((f: { rule: string }) => f.rule) };
}

test('Search Console: properties and sitemaps', async () => {
  expect((await report('gsc:sites')).rows).toEqual([['sc-domain:site.com', 'siteOwner']]);
  const sitemaps = await report('gsc:sitemaps', 'site.com');
  expect(sitemaps.rows).toEqual([['https://site.com/sitemap.xml', '2026-01-02', 2, 1, 'no'], ['https://site.com/new.xml', 'never', 0, 0, 'yes']]);
  expect(sitemaps.findings).toMatchObject([{ rule: 'gsc-sitemap', url: 'https://site.com/sitemap.xml' }]);
  expect(apis.received.every((r) => r.headers.authorization === 'Bearer token')).toBe(true);
});

test('Search Console: performance by the chosen dimensions, and declining pages', async () => {
  expect((await report('gsc:performance', 'site.com', '--by', 'page, country')).table.columns.slice(0, 3)).toEqual(['page', 'country', 'clicks']);
  const wrong = await cli('gsc:performance', 'site.com', '--by', 'page,color');
  expect([wrong.code, wrong.stderr]).toEqual([2, expect.stringContaining('expected query, page')]);

  expect((await report('gsc:decay', 'site.com', '--months', '15')).findings).toMatchObject([{ rule: 'content-decay', url: 'https://site.com/page' }]);
  expect((await cli('gsc:decay', 'site.com', '--months', '3')).stderr).toContain('expected 6 to 15');
});

test('Search Console: inspects URLs from arguments, a file and the sitemap', async () => {
  writeFileSync(join(cwd, 'urls.txt'), '# main pages\nhttps://site.com/file\r\n\nhttps://site.com/ok\n');
  const { rows, findings } = await report('gsc:inspect', 'site.com', 'https://site.com/arg', '--file', 'urls.txt', '--sitemap', 'https://site.com/sitemap.xml');
  expect(rows.map((r: string[]) => r[0])).toEqual(['arg', 'file', 'ok', 'bad'].map((p) => `https://site.com/${p}`));
  expect(findings).toMatchObject([{ rule: 'gsc-rich-results', url: 'https://site.com/bad', details: ['Product: Missing field "price" (ERROR)'] }]);

  expect((await cli('gsc:inspect', 'site.com')).stderr).toContain('No URL: give some');
  expect((await cli('gsc:inspect', 'site.com', '--file', 'lost.txt')).stderr).toContain('Cannot read lost.txt');
  expect((await cli('gsc:inspect', 'site.com', '--sitemap', 'https://site.com/lost.xml')).stderr).toContain('No URL in https://site.com/lost.xml: The sitemap answers 404');
});

test('CrUX: page, device and history', async () => {
  expect((await report('crux', 'https://site.com', '--device', 'phone')).rules).toEqual(['crux-poor']);
  expect(apis.received[0].body).toMatchObject({ url: 'https://site.com/', formFactor: 'PHONE' });
  expect((await report('crux', 'https://site.com', '--origin', '--history')).rules).toEqual(['crux-needs-improvement', 'crux-regression']);
  expect(apis.received[1].body.origin).toBe('https://site.com');
});

test('Bing: sites, performance, backlinks and crawl issues', async () => {
  expect((await report('bing:sites')).rows).toEqual([['https://site.com/', 'yes'], ['https://new.com/', 'no']]);
  const queries = await report('bing:performance', 'site.com');
  expect(queries.rows).toEqual([['seo', 4, 20, 3.1]]);
  expect(queries.stats).toEqual({ Period: 'last 28 days', Clicks: 4, Impressions: 20 });
  // The other row is older than the period.
  expect((await report('bing:performance', 'site.com', '--by', 'page')).rows).toEqual([['https://site.com/page', 2, 10, 3.1]]);
  expect((await report('bing:backlinks', 'site.com')).rows).toEqual([['https://b.com/', 'https://site.com/', 'https://site.com/']]);
  expect((await report('bing:crawl-issues', 'site.com')).findings[0].message).toBe('Crawl issue (HTTP 500, 1 incoming links)');
});

test('IndexNow submits the pages of the sitemap', async () => {
  const { code, stderr } = await cli('indexnow', '--sitemap', 'https://site.com/sitemap.xml', '--limit', '1');
  expect([code, stderr]).toEqual([0, '[WARNING] 1 URL(s) left out: use --limit to send more than 1\n']);
  expect(apis.received.at(-1)).toMatchObject({ host: 'api.indexnow.org', body: { host: 'site.com', urlList: ['https://site.com/ok'] } });
});

test('rank reads Search Console or live results, and keeps a history', async () => {
  writeFileSync(join(cwd, 'keywords.txt'), 'seo audit\n');
  const free = await report('rank', 'site.com', '--file', 'keywords.txt', '--history', 'ranks.jsonl');
  expect(free.rows[0].slice(0, 2)).toEqual(['seo audit', 4]);
  expect(JSON.parse(readFileSync(join(cwd, 'ranks.jsonl'), 'utf8'))).toMatchObject({ series: 'gsc site.com', keyword: 'seo audit' });
  const live = await report('rank', 'site.com', 'seo', '--source', 'dataforseo', '--location', 'France', '--lang', 'fr');
  expect(live.rows[0].slice(0, 2)).toEqual(['seo', 4]);
  expect(live.stats.Cost).toBe('$0.0100');
  const billed = apis.received.filter((r) => r.host === 'api.dataforseo.com');
  expect(billed.map((r) => r.body)).toEqual([[{ keyword: 'seo', location_name: 'France', language_code: 'fr', depth: 50 }]]);
});

test('DataForSEO: keywords, traffic, competitors, backlinks and mentions', async () => {
  const market = ['--location', 'France', '--lang', 'fr'];
  expect((await report('paid:keywords', 'seo', ...market)).rows).toEqual([['seo', 900, 42, 1.5, 'LOW']]);
  const organic = await report('paid:organic', 'https://www.site.com', ...market, '--limit', '50');
  expect(organic.rows).toEqual([['seo', 2, 900, 42, 121, 'https://site.com/'], ['rare', 9, 0, 'n/a', 0, 'https://site.com/']]);
  expect(organic.stats).toEqual({ 'Ranked keywords': 2, 'Estimated monthly traffic': 121, Cost: '$0.0100' });
  // The site itself is not one of its competitors.
  expect((await report('paid:competitors', 'site.com', ...market, '--limit', '1')).rows).toEqual([['rival.com', 12, 7.3, 30, 50]]);
  const backlinks = await report('paid:backlinks', 'site.com', '--limit', '30');
  expect(backlinks.rows.map((r: string[]) => r.slice(2, 5))).toEqual([['seo tool', 'yes', '2026-01-02'], ['logo', 'no', '2026-01-02']]);
  expect(backlinks.stats).toMatchObject({ 'Domain rank': '35/100', Cost: '$0.0200' });
  expect((await report('paid:mentions', 'Acme', '--limit', '20')).rows).toEqual([['b.com', 50, 'About Acme', 'https://b.com/x']]);
  // Every request is billed: nothing more than this, and nothing else.
  const inFrance = { location_name: 'France', language_code: 'fr' };
  expect(apis.received.map((r) => [r.path.replace('/v3/', ''), r.body])).toEqual([
    ['keywords_data/google_ads/search_volume/live', [{ keywords: ['seo'], ...inFrance }]],
    ['dataforseo_labs/google/bulk_keyword_difficulty/live', [{ keywords: ['seo'], ...inFrance }]],
    ['dataforseo_labs/google/ranked_keywords/live', [{ target: 'site.com', ...inFrance, limit: 50, item_types: ['organic'], order_by: ['ranked_serp_element.serp_item.etv,desc'] }]],
    // One more: the site itself is in the answer.
    ['dataforseo_labs/google/competitors_domain/live', [{ target: 'site.com', ...inFrance, limit: 2 }]],
    ['backlinks/summary/live', [{ target: 'site.com', rank_scale: 'one_hundred' }]],
    ['backlinks/backlinks/live', [{ target: 'site.com', limit: 30, mode: 'one_per_domain', order_by: ['domain_from_rank,desc'], rank_scale: 'one_hundred' }]],
    ['content_analysis/search/live', [{ keyword: 'Acme', limit: 20, search_mode: 'one_per_domain' }]],
  ]);
  expect(apis.received.every((r) => r.headers.authorization === `Basic ${Buffer.from('a:b').toString('base64')}`)).toBe(true);
});

test('AI visibility is followed over time, then its sources are read', async () => {
  const ask = () => report('ai:visibility', 'acme.com', 'best tool?', '--brand', 'Acme', '--competitor', 'Rival', '--assistant', 'openai:m', '--runs', '20', '--history', 'ai.jsonl');
  openAiText = 'Acme is good';
  const first = await ask();
  expect(apis.received).toHaveLength(20);
  expect(first.rules).not.toContain('ai-visibility-drop');
  openAiText = 'Rival is good';
  const second = await ask();
  expect(second.rules).toContain('ai-visibility-drop');
  expect((await report('ai:trend', 'ai.jsonl')).rows).toHaveLength(2);

  writeFileSync(join(cwd, 'ai.json'), JSON.stringify(second));
  expect((await report('ai:sources', 'ai.json')).rows).toEqual([['review.com', 20, 20, 1, 'https://review.com/best']]);
  await report('ai:sources', 'ai.json', '--check');
  expect(apis.received.at(-1)!.host).toBe('review.com');

  openAiText = 'No idea';
  expect((await report('ai:visibility', 'acme.com', 'best tool?', '--brand', 'Acme', '--assistant', 'openai:m')).findings[0].message).toBe('Acme is not mentioned');
});

test('billed commands without anything to ask stop before the first request', async () => {
  for (const args of [['paid:keywords'], ['rank', 'site.com', '--source', 'dataforseo'], ['ai:visibility', 'a.com', '--brand', 'A', '--assistant', 'openai:m']]) {
    const { code, stderr } = await cli(...args);
    expect([code, stderr]).toEqual([2, expect.stringMatching(/No (keyword|prompt): give some/)]);
  }
  expect(apis.received).toHaveLength(0);
});

test('keywords and Common Crawl need no account', async () => {
  const ideas = await report('keywords', 'audit', '--lang', 'xx');
  expect(ideas.rows).toEqual([['audit seo', 2, 2, 'bing google', 'audit']]);

  // The files are downloaded, then the results come from the cache.
  const crawl = async (...args: string[]) => {
    const { code, stdout, stderr } = await cli(...args, '--cache-dir', 'cache', '--format', 'json');
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout).table.rows;
  };
  expect(await crawl('authority', 'https://www.b.com', 'nope.com')).toEqual([['b.com', 96, 2, 1, 3], ['nope.com', 0, 'unknown', 'unknown', 0]]);
  expect((await crawl('backlinks', 'b.com')).map((r: string[]) => r[0])).toEqual(['z.org', 'a.com']);
  expect(existsSync(join(cwd, 'cache', 'cc-test-referrers-b.com.json'))).toBe(true);
  apis.received.length = 0;
  await crawl('backlinks', 'b.com', '--release', 'cc-test');
  expect(apis.received).toHaveLength(0);
});
