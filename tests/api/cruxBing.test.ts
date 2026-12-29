import { test, expect } from '@playwright/test';
import { aggregateStats, Bing, bingBacklinks, bingCrawlIssues, parseBingDate } from '../../src/api/bing';
import { Crux, cruxReport } from '../../src/api/crux';
import { indexNow } from '../../src/api/indexNow';
import { defaultConfig } from '../../src/core/config';
import { HttpClient } from '../../src/http/client';
import { fakeApi, withEnv } from '../helpers/api';
import { fakeFetch } from '../helpers/server';

const crux = (fetchImpl: typeof fetch) => withEnv({ CRUX_API_KEY: 'k' }, async () => new Crux({ fetchImpl }));
const bing = (fetchImpl: typeof fetch) => withEnv({ BING_WEBMASTER_API_KEY: 'k' }, async () => new Bing({ fetchImpl, retries: 0 }));
const urls = [new URL('https://a.com/')];

test('CrUX rates metrics, including CLS sent as text', async () => {
  const p75 = (value: number | string) => ({ percentiles: { p75: value } });
  const { calls, fetchImpl } = fakeApi(() => ({
    record: { metrics: { largest_contentful_paint: p75(4500), cumulative_layout_shift: p75('0.15'), interaction_to_next_paint: p75(100), experimental_time_to_first_byte: p75(2000) } },
  }));
  const report = await cruxReport(await crux(fetchImpl), urls, { origin: true, history: false, formFactor: 'PHONE' }, defaultConfig());
  expect(calls[0].body).toMatchObject({ origin: 'https://a.com', formFactor: 'PHONE' });
  expect(calls[0].url.search).toBe('');
  expect(report.findings.map((f) => [f.rule, f.severity, f.message.slice(0, 4)])).toEqual([
    ['crux-poor', 'error', 'LCP '], ['crux-needs-improvement', 'warning', 'CLS '], ['crux-poor', 'info', 'TTFB'],
  ]);
});

test('CrUX history detects regressions and skips missing periods', async () => {
  const { fetchImpl } = fakeApi(() => ({
    record: { metrics: { largest_contentful_paint: { percentilesTimeseries: { p75s: [1500, null, 'NaN', 2400] } } } },
  }));
  const report = await cruxReport(await crux(fetchImpl), urls, { origin: false, history: true }, defaultConfig());
  expect(report.findings.map((f) => f.message)).toEqual(['LCP went from 1500 ms to 2400 ms']);
});

test('CrUX without data is not an error', async () => {
  const { fetchImpl } = fakeApi(() => new Response('{"error":{"message":"chrome ux report data not found"}}', { status: 404 }));
  const report = await cruxReport(await crux(fetchImpl), urls, { origin: false, history: false }, defaultConfig());
  expect(report.summary).toEqual({ error: 0, warning: 0, info: 1 });
});

test('Bing statistics are summed over the period', () => {
  const stat = (Date: string, Clicks: number, Impressions: number, AvgImpressionPosition: number) =>
    ({ Query: 'q', Date, Clicks, Impressions, AvgImpressionPosition, AvgClickPosition: 1 });
  const stats = [stat('/Date(2000-0700)/', 1, 10, 2), stat('/Date(3000)/', 2, 30, 6), stat('/Date(0)/', 9, 9, 9)];
  expect(aggregateStats(stats, new Date(1000))).toEqual([{ key: 'q', clicks: 3, impressions: 40, position: 5 }]);
  expect(parseBingDate('/Date(1399100400000-0700)/').getTime()).toBe(1399100400000);
});

test('Bing backlinks follow result pages', async () => {
  const { calls, fetchImpl } = fakeApi(({ url }) => {
    if (url.pathname.endsWith('GetLinkCounts')) return { d: { Links: [{ Url: 'https://a.com/', Count: 2 }], TotalPages: 1 } };
    const page = url.searchParams.get('page');
    return { d: { Details: [{ Url: `https://b.com/${page}`, AnchorText: 'text' }], TotalPages: 2 } };
  });
  const report = await bingBacklinks(await bing(fetchImpl), 'a.com', { pages: 5, perPage: 10 }, defaultConfig());
  expect(report.table!.rows).toEqual([['https://b.com/0', 'text', 'https://a.com/'], ['https://b.com/1', 'text', 'https://a.com/']]);
  expect(report.stats['Referring hosts']).toBe(1);
  expect(calls[0].url.searchParams.get('siteUrl')).toBe('https://a.com/');
});

test('Bing crawl issues decode the bit field, and errors never show the key', async () => {
  const { fetchImpl } = fakeApi(() => ({ d: [{ Url: 'https://a.com/x', HttpCode: 404, InLinks: 3, Issues: 4 | 16 }] }));
  const report = await bingCrawlIssues(await bing(fetchImpl), 'a.com', defaultConfig());
  expect(report.findings[0].message).toBe('4xx error, blocked by robots.txt (HTTP 404, 3 incoming links)');
  const down = await withEnv({ BING_WEBMASTER_API_KEY: 'secret-key' }, async () => new Bing({ fetchImpl: fakeFetch({}), retries: 0 }));
  const error = await down.sites().catch((e: Error) => e);
  expect((error as Error).message).not.toContain('secret-key');
});

test('IndexNow checks the key file before submitting', async () => {
  const site = (body: string) => new HttpClient({ fetchImpl: fakeFetch({ 'https://a.com/abcdefgh.txt': { body } }) });
  const { calls, fetchImpl } = fakeApi(() => new Response('', { status: 202 }));
  await expect(indexNow(urls, 'abcdefgh', site('other'), defaultConfig(), { fetchImpl })).rejects.toThrow('must exist and contain the key');
  expect(calls).toHaveLength(0);
  await indexNow(urls, 'abcdefgh', site('abcdefgh\n'), defaultConfig(), { fetchImpl });
  expect(calls[0].body).toMatchObject({ host: 'a.com', key: 'abcdefgh', urlList: ['https://a.com/'] });
});

test('IndexNow refuses bad keys and lists', async () => {
  const submit = (key: string, list: URL[]) => indexNow(list, key, new HttpClient({ fetchImpl: fakeFetch({}) }), defaultConfig());
  await expect(submit('short', urls)).rejects.toThrow('8 to 128 letters');
  await expect(submit('abcdefgh', [])).rejects.toThrow('No URL to submit');
  await expect(submit('abcdefgh', [...urls, new URL('https://b.com/')])).rejects.toThrow('same host');
  await expect(submit('abcdefgh', Array<URL>(10_001).fill(urls[0]))).rejects.toThrow('10000 URLs at most');
});
