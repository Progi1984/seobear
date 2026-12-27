import { test, expect } from '@playwright/test';
import { Renderer } from '../../src/browser/renderer';
import { createTrackerFilter } from '../../src/browser/trackers';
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
  ]) expect(isTracker(url), url).toBe(true);
  for (const url of [
    'https://example.com/', 'https://example.com/app.js', 'https://example.com/blog/google-analytics.com-guide', 'https://matomo.org/',
    'https://www.facebook.com/acme', 'https://notplausible.io/x.js', 'https://fonts.googleapis.com/css2', 'https://www.google.com/recaptcha/api.js',
  ]) expect(isTracker(url), url).toBe(false);
});

const PAGE = `<p>content</p><img src="/matomo.php?idsite=1&rec=1" alt="">
  <script src="/matomo.js"></script><script src="/app.js"></script>
  <script>navigator.sendBeacon('/matomo.php?beacon'); fetch('/g/collect?v=2').catch(() => {});
  document.title = [navigator.doNotTrack, navigator.globalPrivacyControl].join()</script>`;

const site = () =>
  startServer((req, res) => res.writeHead(200, { 'content-type': req.url === '/' ? 'text/html' : 'text/javascript' }).end(req.url === '/' ? PAGE : ''));
const TRACKED = /matomo|collect/;

test('the browser never contacts trackers, unless allowed', async () => {
  const server = await site();
  const visit = async (filter?: typeof isTracker) => {
    server.requests.length = 0;
    const renderer = await Renderer.create(new HttpClient(), { timeoutMs: 10_000, headers: {}, headersFor: credentialScope(new URL(server.url)), isTracker: filter });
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
    expect(blocked.page.titles).toEqual(['1,true']);
    expect(blocked.dnt).toBe('1');
    // Proves that the page does try to track.
    const allowed = await visit();
    expect(allowed.urls.filter((u) => TRACKED.test(u)).sort()).toEqual(['/g/collect?v=2', '/matomo.js', '/matomo.php?beacon', '/matomo.php?idsite=1&rec=1']);
  } finally {
    await server.close();
  }
});

test('the crawler does not request tracking pixels', async () => {
  const server = await site();
  try {
    await crawl(server.url, { ...DEFAULT_CRAWL_OPTIONS, isTracker }, { client: new HttpClient() });
    const urls = server.requests.map((r) => r.url!);
    expect(urls).toContain('/app.js');
    expect(urls.filter((u) => TRACKED.test(u))).toEqual([]);
  } finally {
    await server.close();
  }
});
