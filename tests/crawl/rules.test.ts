import { test, expect } from '@playwright/test';
import { siteReport } from '../../src/commands/crawl';
import { defaultConfig } from '../../src/core/config';
import { crawl, DEFAULT_CRAWL_OPTIONS, type Site } from '../../src/crawl/crawler';
import { parseRobots } from '../../src/crawl/robots';
import { HttpClient } from '../../src/http/client';
import { startServer } from '../helpers/server';
import { siteFrom } from '../helpers/site';

const u = (path: string) => `https://example.com${path}`;
const messages = (site: Site, rule: string) => siteReport(site, u('/'), defaultConfig()).findings.filter((f) => f.rule === rule).map((f) => f.message);

test('says why a canonical URL is wrong', () => {
  const canonical = (path: string) => `<link rel="canonical" href="${path}">`;
  const site = siteFrom({
    '/': canonical('/down'), '/1': canonical('/moved'), '/2': canonical('/hidden'), '/3': canonical('/1'), '/hidden': '<meta name="robots" content="noindex">', '/fine': canonical('/fine'),
  });
  site.visits.set(u('/down'), { finalUrl: u('/down'), error: 'timeout', redirected: false });
  site.visits.set(u('/moved'), { finalUrl: u('/fine'), status: 200, redirected: true });
  expect(messages(site, 'canonical-broken').map((m) => m.replace('The canonical URL is ', ''))).toEqual([
    `unreachable: ${u('/down')}`, `a redirect: ${u('/moved')}`, `noindex: ${u('/hidden')}`, `pointing to yet another canonical: ${u('/1')}`,
  ]);
});

test('says why a URL has no place in the sitemap', () => {
  const site = siteFrom({ '/': 'x', '/copy': '<link rel="canonical" href="/">' });
  site.visits.set(u('/down'), { finalUrl: u('/down'), error: 'timeout', redirected: false });
  site.visits.set(u('/gone'), { finalUrl: u('/gone'), status: 410, redirected: false });
  site.blocked.add(u('/private'));
  site.sitemap.urls = [u('/'), 'https://other.com/', u('/private'), u('/down'), u('/gone'), u('/copy')];
  expect(messages(site, 'sitemap-url').sort()).toEqual([
    'Sitemap URL answers 410', 'Sitemap URL belongs to another host', `Sitemap URL has another canonical: ${u('/')}`, 'Sitemap URL is blocked by robots.txt',
    'Sitemap URL is unreachable (timeout)',
  ]);
});

test('checks robots.txt, unknown URLs and hreflang targets', () => {
  const site = siteFrom({ '/': '<link rel="alternate" hreflang="fr" href="/fr">' });
  site.visits.set(u('/fr'), { finalUrl: u('/fr'), status: 404, redirected: false });
  Object.assign(site, { robots: parseRobots('User-agent: Googlebot\nDisallow: /'), robotsStatus: undefined, notFoundStatus: 200 });
  expect(messages(site, 'robots-googlebot')).toEqual(['robots.txt blocks Googlebot']);
  expect(messages(site, 'robots-txt')).toEqual(['robots.txt is unreachable']);
  expect(messages(site, 'soft-404')).toEqual(['A page that does not exist answers 200']);
  expect(messages(site, 'hreflang-return')).toEqual(['1 hreflang target(s) broken or without return link']);
  expect(messages({ ...site, robotsStatus: 500 }, 'robots-txt')).toEqual(['robots.txt answers 500']);
});

test('finds almost identical pages', () => {
  const words = Array.from({ length: 300 }, (_, i) => `word${i}`).join(' ');
  const site = siteFrom({ '/': '<p>home</p>', '/a': `<p>${words} first</p>`, '/b': `<p>${words} second</p>` });
  expect(messages(site, 'near-duplicate')).toEqual(['1 page(s) with almost the same text']);
});

test('survives pages, images and files that do not answer', async () => {
  const server = await startServer((req, res) => {
    if (req.url === '/') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<a href="/lost">x</a><a href="/deep">y</a><img src="/lost.png">');
    if (req.url === '/deep') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<a href="/deeper">z</a>');
    if (req.url === '/robots.txt') return void res.writeHead(404).end();
    req.socket.destroy();
  });
  try {
    const site = await crawl(`${server.url}/`, { ...DEFAULT_CRAWL_OPTIONS, maxDepth: 1, delayMs: 20, concurrency: 1 }, { client: new HttpClient({ retries: 0 }) });
    expect(site.visits.get(`${server.url}/lost`)?.error).toContain('failed');
    expect(site.resources.get(`${server.url}/lost.png`)?.error).toContain('failed');
    expect(site.notFoundStatus).toBeUndefined();
    // /deeper is known, but beyond the limit.
    expect(site.truncated).toBe(true);
    expect(site.pages.size).toBe(2);
  } finally {
    await server.close();
  }
});
