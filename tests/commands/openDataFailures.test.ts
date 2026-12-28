import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import dns from 'node:dns/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentGap } from '../../src/commands/contentGap';
import { analyseLogs } from '../../src/commands/logs';
import { keywordIdeas } from '../../src/commands/openData';
import { defaultConfig } from '../../src/core/config';
import type { Site } from '../../src/crawl/crawler';
import { fakeApi } from '../helpers/api';
import { runCli } from '../helpers/cli';
import { pageFrom } from '../helpers/page';
import { startServer, type TestServer } from '../helpers/server';

const config = defaultConfig();
const site = (origin: string, pages: string[], truncated = false) =>
  ({ origin, truncated, pages: new Map(pages.map((html, i) => [`${origin}/${i}`, pageFrom(html, { url: `${origin}/${i}` })])) }) as unknown as Site;
const gap = (own: Site, ...rivals: Site[]) => contentGap(own, rivals, { limit: 10, minCompetitors: 1 }, config);

test('content gap ignores plurals and the way accents are written', () => {
  const own = site('https://me.com', ['<p>Nos audits, le referencement et une chaussure de sport. Tableau, prix.</p>']);
  const rival = site('https://r.com', ['<h1>Audit</h1>', `<h1>${'Référencement'.normalize('NFD')}</h1>`, '<h1>Chaussures de sport</h1>', '<h1>Tableaux</h1>', `<h1>${'Stratégie éditoriale'.normalize('NFD')}</h1>`]);
  expect(gap(own, rival).table!.rows.map((r) => r[0])).toEqual(['stratégie éditoriale']);
});

test('content gap says when a site could not be read', () => {
  const rival = site('https://r.com', ['<h1>Pricing plans</h1>']);
  expect(() => gap(site('https://me.com', []), rival)).toThrow('No page of https://me.com could be read');
  const partial = gap(site('https://me.com', ['<p>x</p>'], true), rival, site('https://empty.com', []));
  expect(partial.stats['To check']).toContain('only partly read');
  expect(partial.failures).toEqual(['No page of https://empty.com could be read']);
});

test('content-gap keeps the other competitors, and its options for the own site', async () => {
  const servers: TestServer[] = [];
  const serve = async (name: string, isDown = false) => {
    const server = await startServer((req, res) => {
      if (isDown) return void res.writeHead(503).end();
      if (req.url === '/robots.txt') return void res.end('');
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>${name}</title><h1>${name} ${req.url === '/' ? 'home' : 'topic'}</h1><a href="/a">a</a><a href="/b">b</a>`);
    });
    servers.push(server);
    return server.url;
  };
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  writeFileSync(join(cwd, 'seobear.config.json'), JSON.stringify({ crawl: { maxPages: 2 } }));
  try {
    const [own, down, rival] = [await serve('Mine'), await serve('Down', true), await serve('Rival')];
    const { code, stdout, stderr } = await runCli(['content-gap', own, down, rival, '--include', `${own}/*`, '--format', 'json'], { cwd });
    const report = JSON.parse(stdout);
    expect(code).toBe(2);
    expect(stderr).toContain(`${down}/: ${down}/robots.txt answers 503`);
    // Without its own patterns, the competitor would be reduced to its first page. The limit comes from the configuration.
    expect(report.stats).toMatchObject({ 'Pages read': 2, [`Pages read on ${new URL(rival).host}`]: 2 });
    expect(report.table.rows.map((r: string[]) => r[0])).toContain('rival topic');
  } finally {
    await Promise.all(servers.map((s) => s.close()));
  }
});

test('keywords survives a passing error, and merges the case', async () => {
  let count = 0;
  const { fetchImpl, calls } = fakeApi(({ url }) => {
    if (url.host.includes('bing')) return ['q', ['Audit SEO']];
    return ++count === 2 ? new Response('', { status: 500 }) : ['q', ['audit seo', `idea ${count}`]];
  });
  const options = { lang: 'en', country: 'us', deep: false };
  const report = await keywordIdeas(['audit'], options, config, { fetchImpl, retries: 0 });
  expect(count).toBe(8);
  expect(report.table!.rows[0]).toEqual(['audit seo', 2, 15, 'bing google', 'audit']);
  expect(report.stats.Incomplete).toContain('500');
  expect(calls).toHaveLength(16);
  const refused = fakeApi(({ url }) => (url.host.includes('bing') ? new Response(null, { status: 204 }) : new Response('', { status: 403 })));
  expect((await keywordIdeas(['audit'], options, config, { fetchImpl: refused.fetchImpl })).stats).toMatchObject({ Ideas: 0, Unavailable: expect.stringContaining('403') });
  expect(refused.calls.filter((c) => c.url.host.includes('google'))).toHaveLength(3);
});

const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
let files = 0;
const write = (text: string, extension = 'log') => {
  const file = join(dir, `${++files}.${extension}`);
  writeFileSync(file, text);
  return file;
};
const line = (path: string, status: number, agent: string, ip = '66.249.66.1') =>
  `${ip} - - [10/Dec/2026:13:55:36 +0100] "GET ${path} HTTP/1.1" ${status} 1 "-" "${agent}"`;
const crawl = (...paths: string[]) =>
  write(JSON.stringify({ tool: 'seobear', command: 'crawl', target: 'https://a.com', findings: [], data: { pages: paths.map((p) => ({ url: `https://a.com${p}`, status: 200 })) } }), 'json');

test('logs leaves fake robots out, IPv6 included', async () => {
  const real = { ...dns };
  const names: Record<string, string> = { '66.249.66.1': 'crawl.googlebot.com', '2001:4860::1': 'v6.googlebot.com', '2001:db8::bad': 'v6.googlebot.com', '9.9.9.9': 'evil.example.com' };
  dns.reverse = (ip) => (names[ip] ? Promise.resolve([names[ip]]) : Promise.reject(Object.assign(new Error('x'), { code: 'ESERVFAIL' })));
  dns.resolve4 = (() => Promise.resolve(['66.249.66.1'])) as unknown as typeof dns.resolve4;
  dns.resolve6 = (() => Promise.resolve(['2001:4860:0:0:0:0:0:1'])) as unknown as typeof dns.resolve6;
  try {
    const log = write([
      line('/', 200, 'Googlebot'), line('/v6', 200, 'Googlebot', '2001:4860::1'), line('/mapped', 200, 'Googlebot', '::ffff:66.249.66.1'),
      line('/fake', 200, 'Googlebot', '9.9.9.9'), line('/wp-login.php', 404, 'Googlebot', '2001:db8::bad'), line('/unsure', 404, 'Googlebot', '8.8.8.8'),
    ].join('\n'));
    const report = await analyseLogs([log], { verify: true, crawl: crawl('/', '/v6', '/mapped', '/fake') }, config);
    expect(report.table!.rows).toEqual([['Googlebot', 'search', 4, 4, 1, 4]]);
    expect(report.stats).toMatchObject({ 'Visits of fake robots, left out': 2, 'Addresses that DNS could not verify': 1 });
    expect(report.findings.map((f) => [f.rule, f.details])).toEqual([
      ['log-bot-errors', ['404 /unsure (1 hits)']],
      ['log-fake-bot', ['2001:db8::bad', '9.9.9.9']],
      ['log-not-crawled', ['https://a.com/fake']],
    ]);
  } finally {
    Object.assign(dns, real);
  }
});

test('logs compares addresses, not the way they are encoded', async () => {
  const log = write([line('/caf%c3%a9', 200, 'Googlebot'), line('/th\\xc3\\xa9', 200, 'Googlebot'), line('https://a.com/abs?x=1', 200, 'Googlebot'), line('/%7Eb', 200, 'Googlebot')].join('\n'));
  const report = await analyseLogs([log], { verify: false, crawl: crawl('/caf%C3%A9', '/th%C3%A9', '/abs?x=1', '/~b', '/new') }, config);
  expect(report.findings.map((f) => f.details)).toEqual([['https://a.com/new']]);
});

test('logs does not report SEO tools that are refused', async () => {
  const log = write([line('/', 403, 'AhrefsBot'), line('/', 403, 'GPTBot')].join('\n'));
  const report = await analyseLogs([log], { verify: false }, config);
  expect(report.findings.map((f) => f.url)).toEqual(['GPTBot']);
  expect(report.table!.rows).toHaveLength(2);
});

test('logs refuses files it cannot use', async () => {
  const log = write(line('/', 200, 'Googlebot'));
  const empty = write(JSON.stringify({ tool: 'seobear', command: 'crux', target: 'x', findings: [], data: { pages: [{ url: 'https://a.com/' }] } }), 'json');
  await expect(analyseLogs([log], { verify: false, crawl: empty }, config)).rejects.toThrow('has no list of pages');
  await expect(analyseLogs([write('text', 'log.gz')], { verify: false }, config)).rejects.toThrow(/Cannot read .*\.log\.gz: incorrect header/);
});
