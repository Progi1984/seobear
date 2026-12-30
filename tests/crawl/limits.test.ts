import { test, expect } from '@playwright/test';
import { crawlCommand } from '../../src/commands/crawl';
import { defaultConfig } from '../../src/core/config';
import { crawl, DEFAULT_CRAWL_OPTIONS, type CrawlOptions } from '../../src/crawl/crawler';
import { parseRobots } from '../../src/crawl/robots';
import { parseSitemap } from '../../src/crawl/sitemap';
import { HttpClient } from '../../src/http/client';
import { atMost } from '../helpers/project';

interface Answer {
  status?: number;
  body?: string;
  location?: string;
  cookie?: string;
  /** Network failure. */
  error?: string;
}
type Site = (path: string, request: { method: string; cookie?: string }) => Answer | string | undefined;

/** A site made of a function, with a log of the requests. */
function fakeSite(site: Site) {
  const requests: { path: string; method: string; at: number }[] = [];
  const fetchImpl = (async (input: string, init: { method: string; headers: Record<string, string> }) => {
    const { host, pathname, search } = new URL(input);
    const path = host === 'a.com' ? pathname + search : input;
    requests.push({ path, method: init.method, at: Date.now() });
    const found = site(path, { method: init.method, cookie: init.headers.cookie }) ?? { status: 404 };
    const answer = typeof found === 'string' ? { body: found } : found;
    if (answer.error) throw Object.assign(new TypeError('fetch failed'), { cause: { code: answer.error } });
    return new Response(init.method === 'HEAD' ? null : (answer.body ?? ''), {
      status: answer.status ?? (answer.location ? 302 : 200),
      headers: {
        'content-type': 'text/html',
        ...(answer.location ? { location: answer.location } : {}),
        ...(answer.cookie ? { 'set-cookie': answer.cookie } : {}),
      },
    });
  }) as unknown as typeof fetch;
  const client = new HttpClient({ fetchImpl, retries: 0 });
  const options = (changes: Partial<CrawlOptions>) => ({ ...DEFAULT_CRAWL_OPTIONS, ...changes });
  return {
    requests,
    paths: () => requests.map((r) => r.path),
    crawl: (changes: Partial<CrawlOptions> = {}) => crawl('https://a.com/', options(changes), { client }),
    findings: async (rule: string, changes: Partial<CrawlOptions> = {}) =>
      (await crawlCommand(new URL('https://a.com/'), options(changes), defaultConfig(), { client })).findings.filter((f) => f.rule === rule),
  };
}

const links = (...urls: string[]) => `<h1>x</h1>${urls.map((url) => `<a href="${url}">to ${url}</a>`).join('')}`;
const sitemap = (...paths: string[]) => `<urlset>${paths.map((p) => `<url><loc>https://a.com${p}</loc></url>`).join('')}</urlset>`;

test('waits between all requests, whatever the depth, files included', async () => {
  const site = fakeSite((path) => ({
    '/': links('/1'), '/1': links('/2'), '/2': `${links('/3')}<script src="/a.js"></script>`, '/3': links('/'), '/a.js': 'x',
  })[path]);
  await site.crawl({ delayMs: 60 });
  const times = site.requests.filter((r) => /^\/(\d|a\.js)/.test(r.path)).map((r) => r.at);
  expect(times).toHaveLength(4);
  // Timers may be a little early.
  times.slice(1).forEach((time, i) => expect(time - times[i]).toBeGreaterThan(50));
});

test('files blocked by robots.txt are not requested', async () => {
  const site = fakeSite((path) => ({
    '/': '<img src="/assets/a.png" alt=""><img src="/b.png" alt=""><img src="https://cdn.com/assets/c.png" alt="">',
    '/robots.txt': 'User-agent: *\nDisallow: /assets/', '/b.png': 'x', 'https://cdn.com/assets/c.png': 'x',
  })[path]);
  await site.crawl();
  expect(site.paths()).toEqual(expect.arrayContaining(['/b.png', 'https://cdn.com/assets/c.png']));
  expect(site.paths()).not.toContain('/assets/a.png');
});

test('a redirect does not open what robots.txt or --exclude close', async () => {
  const site = fakeSite((path) => ({
    '/': links('/to-private', '/to-old', '/to-fine'), '/robots.txt': 'User-agent: *\nDisallow: /private',
    '/to-private': { location: '/private' }, '/to-old': { location: '/old/1' }, '/to-fine': { location: '/fine' },
    '/private': 'secret', '/old/1': 'old', '/fine': 'fine',
  })[path]);
  const result = await site.crawl({ exclude: ['*/old/*'] });
  expect([...result.pages.keys()]).toEqual(['https://a.com/', 'https://a.com/fine']);
  expect(site.paths()).not.toContain('/private');
  expect(site.paths()).not.toContain('/old/1');
  expect([...result.blocked]).toEqual(['https://a.com/private']);
  expect((await site.findings('broken-link'))).toHaveLength(0);
});

test('stays away while robots.txt is out of order', async () => {
  for (const answer of [{ status: 503 }, { status: 429 }, { error: 'ECONNRESET' }]) {
    const site = fakeSite((path) => (path === '/robots.txt' ? answer : path === '/' ? links('/b') : 'x'));
    await expect(site.crawl()).rejects.toThrow('robots must not crawl the site meanwhile');
    expect(site.paths()).not.toContain('/b');
    expect((await site.crawl({ ignoreRobots: true })).pages.size).toBe(2);
  }
});

test('--max-depth also limits what the sitemap opens', async () => {
  const chain: Site = (path) =>
    path === '/' ? links('/b') : path === '/b' ? links('/c') : path === '/sitemap.xml' ? sitemap('/c')
    : path === '/c' ? links('/c1') : /^\/c\d+$/.test(path) ? links(`/c${Number(path.slice(2)) + 1}`) : undefined;
  const { pages, truncated } = await fakeSite(chain).crawl({ maxDepth: 1, maxPages: 50 });
  expect([...pages.keys()].map((url) => new URL(url).pathname)).toEqual(['/', '/b', '/c']);
  expect(truncated).toBe(true);
  // "/b", which links to "/c", was not read.
  expect(await fakeSite(chain).findings('orphan-page', { maxDepth: 0 })).toHaveLength(0);
});

test('does not follow the links of error pages', async () => {
  const site = fakeSite((path) => (path === '/' ? links('/x/') : path.startsWith('/x/') ? { status: 404, body: links('more/') } : undefined));
  const result = await site.crawl({ maxPages: 20 });
  expect(result.pages.size).toBe(2);
  expect(result.inlinks.has('https://a.com/x/more/')).toBe(false);
});

test('a refusal is not a broken link', async () => {
  const site: Site = (path) => ({ '/': links('/login', '/busy', '/bad'), '/login': { status: 403 }, '/busy': { status: 429 }, '/bad': { status: 400 } })[path];
  expect((await fakeSite(site).findings('broken-link'))[0].details).toEqual(['400 https://a.com/bad "to /bad"']);
});

test('a server that cuts HEAD requests is asked with GET', async () => {
  const site: Site = (path, { method }) =>
    path === '/' ? '<script src="/a.js"></script><script src="/b.js"></script>'
    : path === '/a.js' ? (method === 'HEAD' ? { error: 'ECONNRESET' } : 'x') : path === '/b.js' ? { error: 'ECONNRESET' } : undefined;
  expect((await fakeSite(site).findings('broken-resource'))[0].details).toEqual(['Connection to a.com failed (ECONNRESET) https://a.com/b.js']);
});

test('a page that sets a cookie and redirects to itself is not a redirect', async () => {
  const site: Site = (path, { cookie }) =>
    path === '/sitemap.xml' ? sitemap('/b') : path !== '/' && path !== '/b' ? undefined
    : cookie ? links('/', '/b') : { location: path, cookie: 'seen=1' };
  expect(await fakeSite(site).findings('redirected-link')).toHaveLength(0);
  expect(await fakeSite(site).findings('sitemap-url')).toHaveLength(0);
});

test('checks canonical and hreflang URLs that nothing links to', async () => {
  const site: Site = (path) =>
    path === '/' ? '<link rel="canonical" href="https://a.com/old">' + links('/b')
    : path === '/b' ? '<link rel="alternate" hreflang="fr" href="/fr"><link rel="alternate" hreflang="de" href="https://a.de/">' : undefined;
  expect((await fakeSite(site).findings('canonical-broken'))[0].message).toContain('answering 404');
  expect((await fakeSite(site).findings('hreflang-return'))[0].details).toEqual(['fr https://a.com/fr: 404', 'de https://a.de/: 404']);
  expect((await fakeSite(site).findings('hreflang-return', { checkExternal: false }))[0].details).toHaveLength(1);
});

test('variants of a page are not asked for hreflang return links', async () => {
  const languages = '<link rel="canonical" href="https://a.com/a"><link rel="alternate" hreflang="en" href="/a"><link rel="alternate" hreflang="fr" href="/b">';
  const site: Site = (path) =>
    path === '/' ? links('/a', '/a?ref=menu', '/b') : path.startsWith('/a') ? languages : path === '/b' ? languages.replace('com/a"', 'com/b"') : undefined;
  expect(await fakeSite(site).findings('hreflang-return')).toHaveLength(0);
});

test('reports a start page that cannot be read as audit does', async () => {
  const [finding] = await fakeSite(() => ({ location: '/' })).findings('unreachable');
  expect(finding).toMatchObject({ severity: 'error', url: 'https://a.com/' });
  await expect(fakeSite(() => ({ error: 'ECONNRESET' })).findings('unreachable')).rejects.toThrow('Connection to a.com failed');
});

test('reads large sitemaps, and reports the broken files of an index', async () => {
  const site = (robots: string): Site => (path) =>
    path === '/' ? links() : path === '/robots.txt' ? robots
    : path === '/sitemap.xml' ? '<sitemapindex><sitemap><loc>https://a.com/big.xml</loc></sitemap><sitemap><loc>https://a.com/down.xml</loc></sitemap></sitemapindex>'
    : path === '/big.xml' ? sitemap('/b') + ' '.repeat(11 * 1024 * 1024) : path === '/down.xml' ? { status: 500 } : undefined;
  for (const robots of ['', 'Sitemap: https://a.com/sitemap.xml']) {
    const { sitemap: found } = await fakeSite(site(robots)).crawl({ maxPages: 1 });
    expect(found.urls).toEqual(['https://a.com/b']);
    expect(found.errors).toEqual([{ url: 'https://a.com/down.xml', message: 'The sitemap answers 500' }]);
  }
  expect((await fakeSite((path) => (path === '/' ? links() : undefined)).crawl()).sitemap.errors).toEqual([]);
});

test('reads prefixes, entities and comments of sitemaps', () => {
  expect(parseSitemap('<sm:urlset><sm:url><sm:loc>https://a.com/</sm:loc><image:loc>https://a.com/i.png</image:loc></sm:url></sm:urlset>'))
    .toEqual({ type: 'urlset', locations: ['https://a.com/'] });
  expect(parseSitemap(`<urlset><loc>https://a.com/?a&#38;b&#x26;c&amp;d</loc><!-- <loc>https://a.com/old</loc> -->
    <loc><![CDATA[https://a.com/?x&y]]></loc><loc>&#9999999;</loc></urlset><!-- open <loc>no</loc>`).locations)
    .toEqual(['https://a.com/?a&b&c&d', 'https://a.com/?x&y', '&#9999999;']);
});

test('hostile files are read quickly', () => {
  const spaces = ' '.repeat(200_000);
  const start = Date.now();
  parseRobots(`Disallow:${spaces}x${spaces}x`);
  for (const text of ['<loc>', '<!--', '<loc><![CDATA[', ']]> ']) parseSitemap(`<urlset>${text.repeat(200_000)}`);
  expect(Date.now() - start).toBeLessThan(atMost(1000));
});

test('--sample reads some pages of each template, always the same ones', async () => {
  const cities = Array.from({ length: 60 }, (_, i) => `/france/region-${i % 12}/city-${i}`);
  const posts = ['/blog/a', '/blog/b', '/blog/c'];
  const listed = ['/about', ...posts, ...cities];
  const site = (extra: string[] = []) => fakeSite((path) => (path === '/sitemap.xml' ? sitemap(...listed, ...extra)
    : path === '/' ? links(...cities.slice(0, 30), '/contact') : [...listed, ...extra, '/contact'].includes(path) ? links('/hidden') : undefined));
  const read = async (changes: Partial<CrawlOptions>, extra?: string[]) => {
    const result = await site(extra).crawl(changes);
    return { result, paths: [...result.pages.keys()].map((url) => new URL(url).pathname) };
  };

  const { result, paths } = await read({ maxPages: 12, sample: true });
  expect(paths).toHaveLength(12);
  expect(paths).toEqual(expect.arrayContaining(['/', '/about', '/contact', ...posts]));
  expect(paths.filter((p) => p.startsWith('/france/'))).toHaveLength(6);
  expect(result).toMatchObject({ sampled: true, truncated: true });
  // The links of the sample are not followed.
  expect(paths).not.toContain('/hidden');
  const later = await read({ maxPages: 12, sample: true }, ['/france/region-1/new-city']);
  expect(later.paths.filter((p) => paths.includes(p)).length).toBeGreaterThanOrEqual(11);

  // Nothing changes without the option, or when every page can be read.
  expect((await read({ maxPages: 12 })).paths).not.toContain('/blog/a');
  const whole = await read({ maxPages: 100, sample: true });
  expect(whole.result.sampled).toBeUndefined();
  expect(whole.paths).toHaveLength(67);
});
