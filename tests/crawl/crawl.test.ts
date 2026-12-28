import { test, expect } from '@playwright/test';
import { gzipSync } from 'node:zlib';
import { crawlCommand } from '../../src/commands/crawl';
import { defaultConfig } from '../../src/core/config';
import type { Report } from '../../src/core/types';
import { DEFAULT_CRAWL_OPTIONS, type CrawlOptions } from '../../src/crawl/crawler';
import { HttpClient } from '../../src/http/client';
import { startServer, type TestServer } from '../helpers/server';

let server: TestServer;
let external: TestServer;

const html = (head: string, body: string) => `<html lang="en"><head>${head}</head><body>${body}</body></html>`;

test.beforeAll(async () => {
  external = await startServer((req, res) => res.writeHead(req.url === '/gone' ? 404 : req.url === '/refused' ? 403 : 200).end());
  server = await startServer((req, res) => {
    const base = `http://${req.headers.host}`;
    const pages: Record<string, string> = {
      '/': html('<title>Home</title>', `
        <a href="/a">A</a><a href="/old">Old</a><a href="/missing">Missing</a><a href="/private">Private</a>
        <a href="${external.url}/gone">gone</a><a href="${external.url}/refused">refused</a>
        <img src="/big.png" alt=""><img src="/lost.png" alt="">`),
      '/a': html(`<title>Same</title><link rel="canonical" href="${base}/a"><link rel="alternate" hreflang="fr" href="/b">`, '<p>same text</p><a href="/b">Next</a>'),
      '/b': html('<title>Same</title>', '<p>same text</p><a href="/c" rel="nofollow">Next</a>'),
      '/c': html(`<title>C</title><link rel="canonical" href="${base}/missing">`, '<a href="/">Home</a>'),
      '/orphan': html('<title>Orphan</title>', '<p>alone</p>'),
      '/hidden': html('<title>Hidden</title><meta name="robots" content="noindex">', 'x'),
    };
    const page = pages[req.url!];
    if (page) return res.writeHead(200, { 'content-type': 'text/html' }).end(page);
    switch (req.url) {
      case '/old': return res.writeHead(301, { location: '/a' }).end();
      case '/robots.txt': return res.end(`User-agent: *\nDisallow: /private\nUser-agent: GPTBot\nDisallow: /\nSitemap: ${base}/index.xml`);
      case '/index.xml': return res.end(`<sitemapindex><sitemap><loc>${base}/map.xml.gz</loc></sitemap></sitemapindex>`);
      case '/map.xml.gz':
        return res.end(gzipSync(`<urlset>${['/', '/a', '/orphan', '/hidden', '/old'].map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`));
      case '/big.png': return res.writeHead(200, { 'content-length': 900 * 1024 }).end(req.method === 'HEAD' ? undefined : Buffer.alloc(900 * 1024));
      default: return res.writeHead(404, { 'content-type': 'text/html' }).end('not found');
    }
  });
});
test.afterAll(async () => {
  await server.close();
  await external.close();
});

const run = (options: Partial<CrawlOptions> = {}) =>
  crawlCommand(new URL(server.url), { ...DEFAULT_CRAWL_OPTIONS, ...options }, defaultConfig(), { client: new HttpClient({ retries: 0 }) });
const find = (report: Report, rule: string) => report.findings.filter((f) => f.rule === rule);

test('finds the problems of a whole site', async () => {
  const report = await run();
  const url = (path: string) => server.url + path;

  expect(find(report, 'broken-link')[0]).toMatchObject({ url: url('/'), details: [`404 ${url('/missing')} "Missing"`] });
  expect(find(report, 'redirected-link')[0].details).toEqual([`${url('/old')} -> ${url('/a')}`]);
  // 403 only means that a robot was refused.
  expect(find(report, 'broken-external-link')[0].details).toEqual([`404 ${external.url}/gone "gone"`]);
  expect(find(report, 'broken-resource')[0].details).toEqual([`404 ${url('/lost.png')}`]);
  expect(find(report, 'image-weight')[0].details).toEqual([`900 KB ${url('/big.png')}`]);
  expect(find(report, 'orphan-page').map((f) => f.url)).toEqual([url('/orphan')]);
  expect(find(report, 'duplicate-title')[0].details).toEqual([url('/a'), url('/b')]);
  expect(find(report, 'duplicate-content')).toHaveLength(1);
  expect(find(report, 'canonical-broken')[0].url).toBe(url('/c'));
  expect(find(report, 'hreflang-return')[0].url).toBe(url('/a'));
  expect(find(report, 'robots-blocked')[0].details).toEqual([url('/private')]);
  expect(find(report, 'ai-crawlers')[0].details).toEqual(['GPTBot']);
  expect(find(report, 'sitemap-url').map((f) => f.url).sort()).toEqual([url('/hidden'), url('/old')]);
  expect(find(report, 'sitemap-incomplete')[0].details).toEqual([url('/b')]);
  expect(find(report, 'soft-404')).toHaveLength(0);
  // The broken page itself is reported through its links only.
  expect(find(report, 'http-status')).toHaveLength(0);
});

test('records depth and incoming links', async () => {
  const pages = (await run()).data!.pages as { url: string; depth: number | null; inlinks: number; pageRank: number }[];
  const page = (path: string) => pages.find((p) => p.url === server.url + path)!;
  expect(page('/').depth).toBe(0);
  expect(page('/b').depth).toBe(2);
  expect(page('/orphan').depth).toBeNull();
  // "/" links to /a directly and through /old: a single linking page.
  expect(page('/a').inlinks).toBe(1);
  expect(pages.reduce((sum, p) => sum + p.pageRank, 0)).toBeCloseTo(100, 0);
});

test('never requests what robots.txt blocks', async () => {
  server.requests.length = 0;
  await run();
  expect(server.requests.map((r) => r.url)).not.toContain('/private');
  await run({ ignoreRobots: true });
  expect(server.requests.map((r) => r.url)).toContain('/private');
});

test('stays within limits and reports no orphan when partial', async () => {
  const report = await run({ maxPages: 2, checkExternal: false, checkResources: false });
  expect((report.data!.pages as unknown[]).length).toBeLessThanOrEqual(2);
  expect(report.data!.truncated).toBe(true);
  expect(find(report, 'orphan-page')).toHaveLength(0);
  const excluded = await run({ exclude: ['*/a', '*/old'] });
  expect((excluded.data!.pages as { url: string }[]).map((p) => p.url)).not.toContain(`${server.url}/a`);
});
