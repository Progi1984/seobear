import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Renderer } from '../../src/browser/renderer';
import { createTrackerFilter, createTrackingLinkFilter, HIT_PATTERNS } from '../../src/browser/trackers';
import { loadConfig, matchesPattern } from '../../src/core/config';
import { siteDomain } from '../../src/utils/domain';
import { runCli } from '../helpers/cli';
import { crawl, DEFAULT_CRAWL_OPTIONS } from '../../src/crawl/crawler';
import { HttpClient } from '../../src/http/client';
import { credentialScope } from '../../src/utils/target';
import { startServer } from '../helpers/server';

const isTracker = createTrackerFilter(['https://stats.example.com/*']);

test('recognises trackers, hosted or not', () => {
  for (const url of [
    'https://www.google-analytics.com/g/collect?v=2', 'https://region1.google-analytics.com/g/collect', 'https://www.googletagmanager.com/gtag/js?id=G-1',
    'https://example.com/matomo/matomo.js', 'https://example.com/matomo.php?idsite=1', 'https://acme.matomo.cloud/matomo.php', 'https://cdn.matomo.cloud/acme/container_x.js',
    'https://example.com/js/container_AbC.js', 'https://plausible.io/js/script.js', 'https://www.facebook.com/tr?id=1', 'https://stats.example.com/x',
    'https://example.com/matomo/js/tracker.php?idsite=1', 'https://bat.bing.net/action/0', 'https://track-eu1.hubspot.com/__ptq.gif', 'https://www.google.com/pagead/1p-conversion/1/',
  ]) expect(isTracker(url), url).toBe(true);
  for (const url of [
    'https://example.com/', 'https://example.com/app.js', 'https://example.com/blog/google-analytics.com-guide', 'https://matomo.org/',
    'https://www.facebook.com/acme', 'https://notplausible.io/x.js', 'https://fonts.googleapis.com/css2', 'https://www.google.com/recaptcha/api.js',
    'https://example.com/analytics.js', 'https://example.com/share?u=https://b.com/matomo.js', 'https://example.com/share?u=https://b.com/matomo.php?x',
  ]) expect(isTracker(url), url).toBe(false);
});

test('Lighthouse keeps the scripts and only blocks what they send', () => {
  const blocked = (url: string) => HIT_PATTERNS.some((pattern) => matchesPattern(pattern, url));
  for (const url of [
    'https://region1.google-analytics.com/g/collect?v=2', 'https://example.com/matomo.php?idsite=1', 'https://plausible.io/api/event',
    'https://www.google.fr/ads/ga-audiences?x', 'https://www.google.com/ccm/collect?rcb=4', 'https://www.facebook.com/tr/?id=1', 'https://x.clarity.ms/collect',
    'https://ad.doubleclick.net/activity;src=1', 'https://in.hotjar.com/api/v2/client', 'https://n2.mouseflow.com/init', 'https://tracking.crazyegg.com/x',
    'https://sslwidget.criteo.com/event?a=1', 'https://app.posthog.com/e/?ip=1', 'https://c.us.heap-api.com/h?a=1', 'https://edge.adobedc.net/ee/v1/interact',
  ]) expect(blocked(url), url).toBe(true);
  for (const url of [
    'https://www.googletagmanager.com/gtag/js?id=G-1', 'https://www.googletagmanager.com/gtm.js?id=GTM-1', 'https://example.com/matomo.js',
    'https://cdn.matomo.cloud/acme/container_x.js', 'https://plausible.io/js/script.js', 'https://static.hotjar.com/c/hotjar-1.js',
    'https://connect.facebook.net/en_US/fbevents.js', 'https://www.clarity.ms/tag/abc', 'https://example.com/',
    'https://script.hotjar.com/modules.js', 'https://cdn.mouseflow.com/projects/x.js', 'https://script.crazyegg.com/x.js', 'https://dynamic.criteo.com/js/ld/ld.js',
    'https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'https://bat.bing.com/bat.js', 'https://cdn.us.heap-api.com/config/1/heap_config.js',
  ]) expect(blocked(url), url).toBe(false);
});

test('the site of a tool can be audited', () => {
  expect(isTracker('https://plausible.io/js/app.js', 'https://plausible.io/docs')).toBe(false);
  expect(isTracker('https://plausible.io/js/script.js', 'https://example.com/')).toBe(true);
  // Its own statistics stay clean too.
  expect(isTracker('https://plausible.io/api/event', 'https://plausible.io/docs')).toBe(true);
});

test('only the links that record something are left out', () => {
  const isTrackingLink = createTrackingLinkFilter(['https://go.example.com/*']);
  for (const url of ['https://ad.doubleclick.net/ddm/clk/1', 'https://www.googleadservices.com/pagead/aclk?x', 'https://a.com/matomo.php?url=x', 'https://go.example.com/1']) expect(isTrackingLink(url), url).toBe(true);
  for (const url of ['https://www.hotjar.com/privacy', 'https://plausible.io/', 'https://matomo.org/']) expect(isTrackingLink(url), url).toBe(false);
});

test('blockTrackers accepts a host', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'seobear-')), 'c.json');
  const read = (...blockTrackers: string[]) => {
    writeFileSync(file, JSON.stringify({ blockTrackers }));
    return loadConfig(file, new Set()).blockTrackers;
  };
  expect(read('stats.example.com', 'https://stats.example.com', 'https://a.com/collect*', '*/hit.gif*', '/hit.gif', 'a.com/collect')).toEqual([
    '*://stats.example.com/*', '*://*.stats.example.com/*', 'https://stats.example.com/*', 'https://a.com/collect*', '*/hit.gif*', '*://*/hit.gif', '*://a.com/collect', '*://*.a.com/collect',
  ]);
  expect(() => read(' ')).toThrow('blockTrackers');
});

test('finds the domain of a site', () => {
  for (const [host, domain] of [['static.example.com', 'example.com'], ['example.com', 'example.com'], ['blog.shop.co.uk', 'shop.co.uk'], ['me.github.io', 'me.github.io'], ['127.0.0.1', '127.0.0.1'], ['localhost', 'localhost']]) expect(siteDomain(host)).toBe(domain);
});

const PAGE = `<p>content</p><img src="/matomo.php?idsite=1&rec=1" alt=""><img src="/moved" alt="">
  <a href="http://localhost:1/matomo.php?link">ad</a>
  <script src="/matomo.js"></script><script src="/app.js"></script>
  <script>navigator.sendBeacon('/matomo.php?beacon'); fetch('/g/collect?v=2').catch(() => {}); fetch('/moved').catch(() => {});
  document.title = [navigator.doNotTrack, navigator.globalPrivacyControl].join()</script>`;

const site = () =>
  startServer((req, res) => req.url === '/moved' ? res.writeHead(302, { location: '/matomo.php?moved' }).end() : res.writeHead(200, { 'content-type': req.url === '/' ? 'text/html' : 'text/javascript' }).end(req.url === '/' ? PAGE : ''));
const TRACKED = /matomo|collect/;

test('the browser never contacts trackers, unless allowed', async () => {
  const server = await site();
  const visit = async (filter?: typeof isTracker) => {
    server.requests.length = 0;
    const renderer = await Renderer.create(new HttpClient(), { timeoutMs: 10_000, headers: {}, headersFor: credentialScope(new URL(server.url)), isTracker: filter, trackingPatterns: filter ? HIT_PATTERNS : [] });
    try {
      const page = await renderer.load(server.url);
      return { page, urls: server.requests.map((r) => r.url!), dnt: server.requests.at(-1)?.headers.dnt };
    } finally {
      await renderer.close();
    }
  };
  try {
    const blocked = await visit(isTracker);
    expect(blocked.urls.filter((u) => TRACKED.test(u))).toEqual([]);
    expect(blocked.urls).toContain('/app.js');
    expect(blocked.urls).toContain('/moved');
    expect(blocked.page.titles).toEqual(['1,true']);
    expect(blocked.dnt).toBe('1');
    // Proves that the page does try to track.
    const allowed = await visit();
    expect([...new Set(allowed.urls.filter((u) => TRACKED.test(u)))].sort()).toEqual(['/g/collect?v=2', '/matomo.js', '/matomo.php?beacon', '/matomo.php?idsite=1&rec=1', '/matomo.php?moved']);
  } finally {
    await server.close();
  }
});

test('the crawler does not request tracking pixels', async () => {
  const server = await site();
  try {
    const { trackers, external } = await crawl(server.url, { ...DEFAULT_CRAWL_OPTIONS, isTracker, isTrackingLink: createTrackingLinkFilter() }, { client: new HttpClient() });
    const urls = server.requests.map((r) => r.url!);
    expect([...trackers].sort()).toEqual([`${server.url}/matomo.js`, `${server.url}/matomo.php?idsite=1&rec=1`, 'http://localhost:1/matomo.php?link']);
    expect(external.size).toBe(0);
    expect(urls).toContain('/moved');
    expect(urls).toContain('/app.js');
    expect(urls.filter((u) => TRACKED.test(u))).toEqual([]);
  } finally {
    await server.close();
  }
});

test('--allow-trackers sends no privacy header', async () => {
  const server = await site();
  try {
    await runCli(['audit', server.url]);
    expect(server.requests[0].headers).toMatchObject({ dnt: '1', 'sec-gpc': '1' });
    server.requests.length = 0;
    await runCli(['audit', server.url, '--allow-trackers']);
    expect(server.requests[0].headers).not.toHaveProperty('dnt');
  } finally {
    await server.close();
  }
});
