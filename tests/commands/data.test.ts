import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { contentGap, phrases } from '../../src/commands/contentGap';
import { analyseLogs, parseLogLine } from '../../src/commands/logs';
import { keywordIdeas } from '../../src/commands/openData';
import { defaultConfig } from '../../src/core/config';
import type { Site } from '../../src/crawl/crawler';
import { fakeApi } from '../helpers/api';
import { pageFrom } from '../helpers/page';

const config = defaultConfig();

test('keywords merges engines and survives the refusal of one', async () => {
  const options = { lang: 'fr', country: 'fr', deep: false };
  const both = fakeApi(({ url }) => ['q', url.host.includes('google') ? ['audit seo', 'audit prix'] : ['audit seo']]);
  const report = await keywordIdeas(['audit'], options, config, { fetchImpl: both.fetchImpl });
  expect(report.table!.rows[0].slice(0, 4)).toEqual(['audit seo', 2, 16, 'bing google']);
  expect(both.calls.some((c) => c.url.searchParams.get('q') === 'comment audit')).toBe(true);

  const refused = fakeApi(({ url }) => (url.host.includes('google') ? new Response('', { status: 403 }) : ['q', ['idea']]));
  const partial = await keywordIdeas(['audit'], options, config, { fetchImpl: refused.fetchImpl });
  expect(partial.table!.rows).toHaveLength(1);
  expect(partial.stats.Unavailable).toContain('403');
});

const site = (origin: string, pages: string[]) =>
  ({ origin, pages: new Map(pages.map((html, i) => [`${origin}/${i}`, pageFrom(html, { url: `${origin}/${i}` })])) }) as unknown as Site;

test('content gap lists topics that the site never mentions', () => {
  expect([...phrases("L'audit de site")]).toEqual(['audit', 'site', 'audit de site']);
  const own = site('https://me.com', ['<title>Audit</title><p>We mention pricing here</p>']);
  const rival = site('https://rival.com', ['<h1>Audit</h1><h2>Pricing</h2>', '<h1>Keyword research</h1>']);
  const report = contentGap(own, [rival], { limit: 10, minCompetitors: 1 }, config);
  expect(report.table!.rows).toEqual([['keyword research', 1, 1, 'https://rival.com/1']]);
});

const line = (path: string, status: number, agent: string, ip = '66.249.66.1') =>
  `${ip} - - [10/Dec/2026:13:55:36 +0100] "GET ${path} HTTP/1.1" ${status} 2326 "-" "${agent}"`;

test('parses combined logs', () => {
  expect(parseLogLine(line('/a?b=1', 200, 'Mozilla \\"x\\" Googlebot/2.1'))).toMatchObject({ ip: '66.249.66.1', path: '/a?b=1', status: 200 });
  expect(parseLogLine(`example.com:443 ${line('/a', 404, 'x')}`)).toMatchObject({ ip: '66.249.66.1', status: 404 });
  expect(parseLogLine('garbage')).toBeUndefined();
});

test('logs shows robots, their errors and the pages they miss', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  const file = join(dir, 'access.log.gz');
  writeFileSync(file, gzipSync([
    line('/', 200, 'Googlebot/2.1'), line('/gone', 404, 'Googlebot/2.1'), line('/gone', 404, 'Googlebot/2.1'),
    line('/', 200, 'GPTBot/1.2'), line('/', 200, 'Firefox'), 'garbage',
  ].join('\n')));
  const crawl = join(dir, 'crawl.json');
  writeFileSync(crawl, JSON.stringify({
    tool: 'seobear', findings: [], data: { pages: [{ url: 'https://a.com/', status: 200 }, { url: 'https://a.com/new', status: 200 }] },
  }));
  const report = await analyseLogs([file], { crawl, verify: false }, config);
  expect(report.table!.rows).toEqual([['Googlebot', 'search', 3, 2, 1, 1], ['GPTBot', 'ai', 1, 1, 0, 1]]);
  expect(report.findings).toMatchObject([
    { rule: 'log-bot-errors', details: ['404 /gone (2 hits)'] },
    { rule: 'log-not-crawled', details: ['https://a.com/new'] },
  ]);
  writeFileSync(join(dir, 'bad.log'), 'nope\nnope');
  await expect(analyseLogs([join(dir, 'bad.log')], { verify: false }, config)).rejects.toThrow('Unknown log format');
});
