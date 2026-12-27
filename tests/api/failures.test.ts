import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bing, bingBacklinks, bingCrawlIssues, bingSites } from '../../src/api/bing';
import { Crux, cruxReport } from '../../src/api/crux';
import { gscInspect, gscPerformance, periods, SearchConsole, type Dimension } from '../../src/api/searchConsole';
import { diff } from '../../src/commands/diff';
import { defaultConfig } from '../../src/core/config';
import type { Report } from '../../src/core/types';
import { fakeApi, withEnv, type ApiCall } from '../helpers/api';
import { runCli } from '../helpers/cli';
import { startServer } from '../helpers/server';
import { PROJECT } from '../helpers/project';

const config = defaultConfig();
const NO_GOOGLE = { GSC_ACCESS_TOKEN: undefined, GSC_CREDENTIALS_JSON: undefined, GOOGLE_APPLICATION_CREDENTIALS: undefined };
const refuse = (message: string, status = 403) => new Response(JSON.stringify({ error: { message } }), { status });
const bing = (handler: (call: ApiCall) => unknown) =>
  withEnv({ BING_WEBMASTER_API_KEY: 'k' }, () => Promise.resolve(new Bing({ fetchImpl: fakeApi(handler).fetchImpl, retries: 0 })));
const crux = (handler: (call: ApiCall) => unknown) =>
  withEnv({ CRUX_API_KEY: 'k' }, () => Promise.resolve(new Crux({ fetchImpl: fakeApi(handler).fetchImpl, retries: 0 })));
const urlsOf = (report: Report) => (report.data!.pages as { url: string }[]).map((p) => p.url);

const inspect = (urls: string[], handler: (call: ApiCall) => unknown) => {
  const { fetchImpl, calls } = fakeApi(handler);
  return withEnv({ ...NO_GOOGLE, GSC_ACCESS_TOKEN: 'token' }, async () => ({ calls, report: await gscInspect(new SearchConsole({ fetchImpl, retries: 0 }), 'a.com', urls, config) }));
};
const verdict = (value: string) => ({ inspectionResult: { indexStatusResult: { verdict: value, coverageState: 'State' } } });

test('credentials are never shown, whatever is wrong with them', async () => {
  const message = async (env: Record<string, string>, answer: unknown = {}) => {
    const { fetchImpl } = fakeApi(() => answer);
    const error: unknown = await withEnv({ ...NO_GOOGLE, ...env }, () => new SearchConsole({ fetchImpl }).sites()).catch((e: unknown) => e);
    return (error as Error).message;
  };
  for (const token of ['sec\nret', 'sec€ret']) {
    expect(await message({ GSC_ACCESS_TOKEN: token })).toBe('Search Console: the credential contains a line break or a character that is not allowed');
  }
  expect(await message({ GSC_CREDENTIALS_JSON: 'null' })).toContain('Unsupported Google credentials');
  expect(await message({ GOOGLE_APPLICATION_CREDENTIALS: tmpdir() })).toContain('Cannot read the Google credentials file');
  expect(await message({ GOOGLE_APPLICATION_CREDENTIALS: '/does/not/exist' })).toContain('not found');
  const refresh = JSON.stringify({ refresh_token: 'a', client_id: 'b', client_secret: 'c' });
  expect(await message({ GSC_CREDENTIALS_JSON: refresh })).toBe('Google authentication: no access token in the answer');
});

test('an inspection that fails does not lose the others', async () => {
  const { report } = await inspect(['https://a.com/1', 'https://a.com/bad', 'https://a.com/2'], ({ body }) =>
    (body.inspectionUrl.endsWith('bad') ? refuse('Not yours') : verdict('PASS')));
  expect(report.stats).toEqual({ 'URLs inspected': 2, Indexed: 2 });
  expect(report.failures).toEqual(['https://a.com/bad: Search Console answers 403: Not yours']);
  expect(urlsOf(report)).toEqual(['https://a.com/1', 'https://a.com/2']);
});

test('stops asking once the quota is used up, and fails when nothing worked', async () => {
  const urls = Array.from({ length: 100 }, (_, i) => `https://a.com/${i}`);
  let count = 0;
  const { report, calls } = await inspect(urls, () => (++count > 20 ? refuse('Quota exceeded', 429) : verdict('PASS')));
  expect(report.stats['URLs inspected']).toBe(20);
  expect(calls.length).toBeLessThan(35);
  expect(report.failures!.at(-1)).toMatch(/^\d+ other\(s\) not requested after 5 failures in a row$/);
  await expect(inspect(urls, () => refuse('Forbidden'))).rejects.toThrow('Search Console answers 403: Forbidden');
});

test('a URL that is not inspected again is not fixed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  const save = async (name: string, urls: string[]) => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify((await inspect(urls, () => verdict('NEUTRAL'))).report));
    return file;
  };
  const report = diff(await save('1.json', ['https://a.com/1', 'https://a.com/2']), await save('2.json', ['https://a.com/1']), config);
  expect(report.stats).toMatchObject({ 'Fixed problems': 0, 'Problems not checked this time': 1, 'Pages removed': 0 });
});

const row = (keys: string[], clicks: number, impressions: number, position: number) => ({ keys, clicks, impressions, ctr: 0, position });
const performance = async (options: { days?: number; dimensions?: Dimension[] }, pages: unknown[], rows: unknown[] = []) => {
  const { fetchImpl, calls } = fakeApi(({ body }) => ({ rows: body.dimensions.join() === 'query,page' ? pages : body.dimensions.length ? rows : [row([], 1, 1, 1)] }));
  const settings = { days: 28, dimensions: ['query'] as Dimension[], limit: 50, dropPercent: 0, minClicks: 1, ...options };
  const report = await withEnv({ ...NO_GOOGLE, GSC_ACCESS_TOKEN: 'token' }, () => gscPerformance(new SearchConsole({ fetchImpl }), 'a.com', settings, config));
  return { report, calls };
};

test('sections of a page do not compete with it', async () => {
  const { report } = await performance({}, [row(['q', 'https://a.com/p'], 5, 500, 6), row(['q', 'https://a.com/p#one'], 5, 400, 5)]);
  expect(report.findings.map((f) => [f.rule, f.url, f.message])).toEqual([
    ['gsc-opportunity', 'https://a.com/p', '"q" is at position 5.0 with 500 impressions and 10 clicks'],
  ]);
});

test('a page seen once does not hide an opportunity', async () => {
  const { report } = await performance({}, [row(['q', 'https://a.com/p'], 50, 5000, 8), row(['q', 'https://a.com/z'], 0, 1, 2)]);
  expect(report.findings.map((f) => [f.rule, f.url])).toEqual([['gsc-opportunity', 'https://a.com/p']]);
});

test('shows the latest days, and compares nothing that Google erased', async () => {
  const days = Array.from({ length: 90 }, (_, i) => row([new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10)], 1, 1, 1));
  const dated = await performance({ days: 90, dimensions: ['date'] }, [], days);
  expect(dated.report.table!.rows[0][0]).toBe('2026-03-31');
  const long = await performance({ days: 365 }, []);
  expect(long.report.stats).toMatchObject({ Clicks: '1 (n/a)', Comparison: expect.stringContaining('16 months') });
  const { previous } = periods(365);
  expect(long.calls.some((c) => c.body.startDate === previous.startDate)).toBe(false);
});

test('CrUX: failures, duplicates and outdated values', async () => {
  const good = { record: { metrics: { largest_contentful_paint: { percentiles: { p75: 100 } } } } };
  const mixed = await cruxReport(await crux(({ body }) => (body.url.includes('localhost') ? refuse('invalid url', 400) : good)),
    [new URL('https://a.com/'), new URL('http://localhost/')], { origin: false, history: false }, config);
  expect(mixed.failures).toEqual(['http://localhost/: CrUX answers 400: invalid url']);
  expect(urlsOf(mixed)).toEqual(['https://a.com/']);
  const same = await cruxReport(await crux(() => good), [new URL('https://a.com/'), new URL('https://a.com/b')], { origin: true, history: false }, config);
  expect([same.target, same.table!.rows.length]).toEqual(['https://a.com', 1]);
  const p75s = [5000, 5000, null, null];
  const old = await cruxReport(await crux(() => ({ record: { metrics: { largest_contentful_paint: { percentilesTimeseries: { p75s } } } } })),
    [new URL('https://a.com/')], { origin: false, history: true }, config);
  expect(old.findings.map((f) => [f.rule, f.message])).toEqual([['crux-no-data', 'No recent field data for LCP']]);
});

test('Bing: odd links, failures, partial totals and empty answers', async () => {
  const site = await bing(({ url }) => {
    if (url.pathname.endsWith('GetLinkCounts')) {
      return { d: { Links: ['', '2', '3'].map((path, i) => ({ Url: `https://a.com/${path}`, Count: 10 * (i + 1) })), TotalPages: 1 } };
    }
    if (url.searchParams.get('link') === 'https://a.com/2') return new Response('{"Message":"Throttled"}', { status: 400 });
    return { d: { Details: [{ Url: 'android-app://com.b/x', AnchorText: null }, { Url: 'not a url', AnchorText: 'x' }], TotalPages: 1 } };
  });
  const all = await bingBacklinks(site, 'a.com', { pages: 20, perPage: 10 }, config);
  expect(all.stats).toEqual({ 'Backlinks known by Bing': 60, 'Backlinks listed': 4, 'Referring hosts': 1 });
  expect(all.table!.rows[0]).toEqual(['android-app://com.b/x', '', 'https://a.com/']);
  expect(all.failures).toEqual(['https://a.com/2: Bing Webmaster Tools answers 400: Throttled']);
  const some = await bingBacklinks(site, 'a.com', { pages: 1, perPage: 10 }, config);
  expect(some.stats['Backlinks known by Bing']).toBe('10 for the first 1 page(s), --pages for more');
  const empty = await bing(() => ({ d: null }));
  expect((await bingSites(empty, config)).stats).toEqual({ Sites: 0 });
  expect((await bingBacklinks(empty, 'a.com', { pages: 1, perPage: 1 }, config)).table!.rows).toEqual([]);
});

test('Bing: redirects and robots.txt do not fail the build, unless asked', async () => {
  const issues = [1, 2 | 16, 1 | 4, 64, 0].map((Issues, i) => ({ Url: `https://a.com/${i}`, HttpCode: 301, InLinks: 0, Issues }));
  const severities = async (rules: typeof config.rules) =>
    (await bingCrawlIssues(await bing(() => ({ d: issues })), 'a.com', { ...config, rules })).findings.map((f) => `${f.url.slice(-1)} ${f.severity}`).sort();
  expect(await severities({})).toEqual(['0 info', '1 info', '2 error', '3 error', '4 error']);
  expect(new Set((await severities({ 'bing-crawl-issue': 'warning' })).map((s) => s.slice(2)))).toEqual(new Set(['warning']));
});

test('tells which URLs of a sitemap were left out', async () => {
  const key = 'abcdefgh';
  const server = await startServer((req, res) => {
    const origin = `http://${req.headers.host}`;
    const files: Record<string, string> = {
      '/index.xml': `<sitemapindex><sitemap><loc>${origin}/a.xml</loc></sitemap><sitemap><loc>${origin}/b.xml</loc></sitemap></sitemapindex>`,
      '/a.xml': `<urlset>${[1, 2, 3].map((i) => `<url><loc>${origin}/${i}</loc></url>`).join('')}<url><loc>/relative</loc></url></urlset>`,
      [`/${key}.txt`]: key,
    };
    const body = req.headers['x-key'] === 'v' ? files[req.url!] : undefined;
    res.writeHead(body ? 200 : 403).end(body);
  });
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  writeFileSync(join(cwd, 'seobear.config.json'), JSON.stringify({ headers: { 'X-Key': 'v' } }));
  const mock = join(cwd, 'mock.js');
  writeFileSync(mock, `const undici = require(${JSON.stringify(join(PROJECT, 'node_modules/undici'))}); const { fetch } = undici;
    undici.fetch = (url, init) => String(url).startsWith('https://api.indexnow.org') ? Promise.resolve(new Response('')) : fetch(url, init);`);
  try {
    const { code, stdout, stderr } = await runCli(['indexnow', '--sitemap', `${server.url}/index.xml`, '--limit', '2', '--format', 'json'],
      { cwd, env: { INDEXNOW_KEY: key, NODE_OPTIONS: `--require ${mock}` } });
    expect(stderr).toContain('1 URL(s) left out');
    expect(stderr).toContain('Invalid URL in sitemap: /relative');
    expect(stderr).toContain(`[ERROR] ${server.url}/b.xml: The sitemap answers 403`);
    expect(code).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({ stats: { 'URLs submitted': 2, 'URLs left out by --limit': 1 }, failures: [`${server.url}/b.xml: The sitemap answers 403`] });
  } finally {
    await server.close();
  }
});

test('refuses options that Google cannot answer', async () => {
  const run = async (...args: string[]) => (await runCli(['gsc:performance', 'a.com', ...args])).stderr;
  expect(await run('--drop', '150')).toContain('from 0 to 100');
  expect(await run('--days', '9999')).toContain('Google keeps 16 months');
  expect(await run('--by', 'query,searchAppearance')).toContain('only gives searchAppearance alone');
});
