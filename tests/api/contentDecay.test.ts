import { test, expect } from '@playwright/test';
import { contentDecay, diagnose, lastMonths } from '../../src/api/contentDecay';
import { SearchConsole } from '../../src/api/searchConsole';
import { defaultConfig, type Config } from '../../src/core/config';
import { fakeApi, withEnv } from '../helpers/api';
import { runCli } from '../helpers/cli';

const now = new Date('2026-03-15T00:00:00Z');

test('uses complete months, across years', () => {
  expect(lastMonths(3, now)).toEqual([
    { startDate: '2025-12-01', endDate: '2025-12-31' }, { startDate: '2026-01-01', endDate: '2026-01-31' }, { startDate: '2026-02-01', endDate: '2026-02-28' },
  ]);
  // On the 2nd, the data of the previous month is not complete.
  expect(lastMonths(1, new Date('2026-03-02T00:00:00Z'))[0].startDate).toBe('2026-01-01');
});

type Month = [clicks: number, position: number, impressions?: number] | null;

/** `at` gives the data of each page for a month, from 0 to 14. */
async function decay(series: Record<string, (i: number) => Month>, { refused = [], config = {}, ...options }: { refused?: number[]; config?: Partial<Config>; limit?: number } = {}) {
  const months = lastMonths(15, now).map((m) => m.startDate);
  const { fetchImpl } = fakeApi(({ body }) => {
    const i = months.indexOf(body.startDate);
    if (refused.includes(i)) return new Response('{"error":{"message":"Refused"}}', { status: 400 });
    return {
      rows: Object.entries(series).flatMap(([path, at]) => {
        const month = at(i);
        if (!month) return [];
        const [clicks, position, impressions = 1000] = month;
        return { keys: [path.startsWith('http') ? path : `https://a.com${path}`], clicks, position, impressions, ctr: clicks / impressions };
      }),
    };
  });
  const report = await withEnv({ GSC_ACCESS_TOKEN: 't' }, () => contentDecay(
    new SearchConsole({ fetchImpl, retries: 0 }), 'a.com',
    { months: 15, dropPercent: 30, minClicks: 20, limit: 50, ...options }, { ...defaultConfig(), ...config }, now,
  ));
  const status = Object.fromEntries(report.table!.rows.map((r) => [String(r[0]).replace('https://a.com', ''), r[1]]));
  return { report, status, messages: report.findings.map((f) => f.message) };
}

const decline = (i: number): Month => (i < 9 ? [100, 3] : [40, 8]);

test('finds declining pages, but neither seasonal nor small ones', async () => {
  const { report, status, messages } = await decay({
    '/decline': decline,
    '/season': (i) => ([5, 6].includes(i) ? [300, 3] : [50, 3]),
    '/small': (i) => (i < 9 ? [5, 3] : [0, 3]),
    '/stable': () => [100, 3],
  });
  expect(report.findings.map((f) => f.url)).toEqual(['https://a.com/decline']);
  expect(messages[0]).toBe('40 clicks a month, 100 a year earlier (-60%) and 100 at best: position went from 3.0 to 8.0: update the content');
  expect(status).toEqual({ '/decline': 'declining', '/season': 'same as last year' });
  expect(report.stats).toMatchObject({ 'Declining pages': 1, 'Same as last year': 1, 'Pages analysed': 4 });
  expect(report.data!.months).toHaveLength(15);
  expect((report.data!.declining as { clicks: number[] }[])[0].clicks).toHaveLength(15);
});

test('a page younger than a year is not taken for a seasonal one', async () => {
  const { messages } = await decay({ '/new': (i) => (i < 6 ? null : i < 11 ? [300, 3] : [30, 12]), '/old': () => [100, 3] });
  expect(messages).toEqual([expect.stringContaining('30 clicks a month, 300 at best (-90%, no previous year to rule out a season)')]);
});

test('a season is compared with the previous one, not with its peak', async () => {
  const { messages } = await decay({ '/season': (i) => ([5, 6, 7].includes(i) ? [1000, 3, 9000] : i < 3 ? [100, 3, 900] : [70, 3, 600]) });
  expect(messages).toEqual(['70 clicks a month, 100 a year earlier (-30%) and 1000 at best: shown 33% less, by fewer searches or for fewer queries: check the topic']);
});

test('pages that come back are not reported', async () => {
  const { status, messages } = await decay({
    '/back': (i) => (i < 5 ? [100, 3] : [[20, 8], [40, 6], [90, 3]][i - 12] as Month ?? [5, 9]),
    '/still-low': (i) => (i < 5 ? [100, 3] : [[2, 8], [4, 6], [8, 3]][i - 12] as Month ?? [1, 9]),
  });
  expect(status).toEqual({ '/back': 'recovering', '/still-low': 'declining' });
  expect(messages).toHaveLength(1);
});

test('a change of address is not a loss', async () => {
  const before = (i: number): Month => (i < 8 ? [100, 3] : null);
  const after = (i: number): Month => (i < 8 ? null : [100, 3]);
  const { report } = await decay({
    '/p': before, '/p/': after, 'http://a.com/h': before, '/h': after, 'https://www.a.com/w': before, '/w': after, '/s': (i) => [i < 8 ? 50 : 100, 3], '/s#part': (i) => (i < 8 ? [50, 3] : null), '/gone': before,
  });
  expect(report.stats['Pages analysed']).toBe(5);
  expect(report.findings.map((f) => f.message)).toEqual([expect.stringContaining('no longer shown in Google')]);
});

test('the reason is what weighs the most in the loss', () => {
  const period = (clicks: number, impressions: number, position: number) => ({ clicks, impressions, position });
  expect(diagnose(period(300, 1000, 1.2), period(120, 1000, 2.9))).toContain('position went from 1.2 to 2.9');
  expect(diagnose(period(30, 10_000, 40), period(3, 1500, 43))).toContain('shown 85% less');
  expect(diagnose(period(300, 1000, 2), period(100, 990, 2.1))).toContain('fewer clicks for a similar position');
});

test('a month that cannot be read does not lose the others', async () => {
  const { report, status } = await decay({ '/decline': decline, '/stable': () => [100, 3] }, { refused: [4, 13] });
  expect(status).toEqual({ '/decline': 'declining' });
  expect(report.failures).toEqual(['2026-01: Search Console answers 400: Refused', '2025-04: Search Console answers 400: Refused']);
  expect(report.table!.rows[0][6]).toBe('100 100 100 100 ? 100 100 100 100 40 40 40 40 ? 40');
  await expect(decay({ '/a': decline }, { refused: [12, 13, 14] })).rejects.toThrow('The last 3 months could not be read: 2026-02');
});

test('says when there is no data, or not enough to know the seasons', async () => {
  await expect(decay({})).rejects.toThrow('Search Console has no data for sc-domain:a.com');
  const { report } = await decay({ '/a': (i) => (i < 8 ? null : i < 11 ? [200, 3] : [50, 3]) });
  expect(report.stats).toMatchObject({ Period: '2025-08-01 to 2026-02-28', Seasons: 'unknown, less than 15 months of data' });
  expect(report.findings).toHaveLength(1);
});

test('counts pages even when the rule is off, and limits the table only', async () => {
  const { report } = await decay({ '/a': decline, '/b': decline }, { limit: 1, config: { rules: { 'content-decay': 'off' } } });
  expect(report.findings).toEqual([]);
  expect(report.stats['Declining pages']).toBe(2);
  expect(report.table!.rows).toHaveLength(1);
  expect(report.data!.declining).toHaveLength(2);
});

test('refuses impossible options', async () => {
  for (const args of [['--drop', '200'], ['--months', '16'], ['--months', '5']]) {
    expect((await runCli(['gsc:decay', 'a.com', ...args])).code, args.join(' ')).toBe(2);
  }
});
