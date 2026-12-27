import { test, expect } from '@playwright/test';
import { crawlCommand } from '../../src/commands/crawl';
import { defaultConfig } from '../../src/core/config';
import { DEFAULT_CRAWL_OPTIONS } from '../../src/crawl/crawler';
import { auditSite } from '../../src/crawl/rules';
import { lastmodDay, parseEntries, readSitemaps } from '../../src/crawl/sitemap';
import { HttpClient } from '../../src/http/client';
import { fakeFetch, startServer } from '../helpers/server';
import { siteFrom } from '../helpers/site';

test('reads the date and the alternate versions of each URL', () => {
  const entries = parseEntries(`<?xml version="1.0"?><urlset xmlns:xhtml="http://www.w3.org/1999/xhtml">
    <url><xhtml:link rel="alternate" hreflang="fr" href="https://a.com/fr?x=1&amp;y=2"/><loc>https://a.com/</loc><lastmod> 2026-01-31 </lastmod></url>
    <url><loc><![CDATA[https://a.com/b]]></loc><xhtml:link href='https://a.com/s.css' rel='stylesheet'/></url><url></url></urlset>`);
  expect(entries).toEqual([
    { location: 'https://a.com/', lastmod: '2026-01-31', hreflangs: [{ lang: 'fr', href: 'https://a.com/fr?x=1&y=2' }] },
    { location: 'https://a.com/b', hreflangs: [] },
  ]);
});

test('lastmod must be a W3C date that is not in the future', () => {
  const now = Date.parse('2026-06-01');
  for (const value of ['2026', '2026-05', '2026-05-31', '2026-05-31T10:00+02:00', '2026-05-31T10:00:00.123Z', '2026-06-01T20:00:00Z']) {
    expect(lastmodDay(value, now), value).toBeDefined();
  }
  for (const value of ['31/05/2026', '2026-05-31T10:00:00', '2026-05-31 10:00', '2026-13-01', '2026-02-31', '2027-01-01', 'yesterday']) {
    expect(lastmodDay(value, now), value).toBeUndefined();
  }
});

test('a crawl checks what the sitemap says', async () => {
  const versions = (base: string, langs: string[]) => langs.map((l) => `<xhtml:link rel="alternate" hreflang="${l}" href="${base}/${l}"/>`).join('');
  let sameDay = false;
  const server = await startServer((req, res) => {
    const base = `http://${req.headers.host}`;
    if (req.url === '/sitemap.xml') {
      const entry = (path: string, date: string, more = '') => `<url><loc>${base}${path}</loc><lastmod>${date}</lastmod>${more}</url>`;
      return res.end(`<urlset>${sameDay
        ? Array.from({ length: 20 }, (_, i) => entry(`/${i}`, `2026-01-02T00:00:${String(i).padStart(2, '0')}Z`)).join('')
        : entry('/en', '2026-01-02', versions(base, ['en', 'fr'])) + entry('/fr', '02/01/2026', versions(base, ['fr', 'jp']))}</urlset>`);
    }
    if (req.url === '/robots.txt') return res.writeHead(404).end();
    return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>x</title>');
  });
  try {
    const run = async () => (await crawlCommand(new URL(`${server.url}/en`), DEFAULT_CRAWL_OPTIONS, defaultConfig(), { client: new HttpClient({ retries: 0 }) }));
    const report = await run();
    const find = (rule: string) => report.findings.filter((f) => f.rule === rule);
    expect(find('sitemap-lastmod')[0]?.details).toEqual([`02/01/2026: ${server.url}/fr`]);
    expect(find('hreflang-return')).toMatchObject([{ url: `${server.url}/en`, details: [`fr ${server.url}/fr: no return link`] }]);
    expect(find('hreflang-invalid')).toMatchObject([{ url: `${server.url}/fr` }]);
    expect(find('sitemap-lastmod-same')).toEqual([]);
    sameDay = true;
    expect((await run()).findings.filter((f) => f.rule.startsWith('sitemap-lastmod')).map((f) => f.rule)).toEqual(['sitemap-lastmod-same']);
  } finally {
    await server.close();
  }
});

test('several sitemaps are read together, and those that do not answer are told', async () => {
  const entry = (base: string, langs: string[], date = '2026-01-02') =>
    `<urlset><url><loc>${base}/en</loc><lastmod>${date}</lastmod>${langs.map((l) => `<link rel="alternate" hreflang="${l}" href="${base}/${l}"/>`).join('')}</url></urlset>`;
  const server = await startServer((req, res) => {
    const base = `http://${req.headers.host}`;
    const files: Record<string, string> = {
      '/index.xml': `<sitemapindex>${['1', '2', '3', 'down', 'gone'].map((f) => `<sitemap><loc>${base}/${f}.xml</loc></sitemap>`).join('')}</sitemapindex>`,
      '/1.xml': entry(base, ['en', 'fr']), '/2.xml': entry(base, ['de'], 'yesterday'), '/3.xml': entry(base, []),
    };
    res.writeHead(files[req.url!] ? 200 : req.url === '/gone.xml' ? 404 : 503).end(files[req.url!]);
  });
  try {
    const client = new HttpClient({ retries: 0 });
    const result = await readSitemaps(client, [`${server.url}/index.xml`], server.url);
    expect(result.hreflangsOf([`${server.url}/en`]).get(`${server.url}/en`)?.map((h) => h.lang)).toEqual(['en', 'fr', 'de']);
    expect(result.lastmod.invalid).toEqual([{ file: `${server.url}/2.xml`, url: `${server.url}/en`, value: 'yesterday' }]);
    expect(result.unread).toEqual([`${server.url}/down.xml`]);
    // The default sitemap is only guessed: no error, but its languages are unknown.
    expect(await readSitemaps(client, [], server.url)).toMatchObject({ errors: [], unread: [`${server.url}/sitemap.xml`] });
  } finally {
    await server.close();
  }
});

test('a page whose noindex is removed by JavaScript is not asked for in the sitemap', () => {
  const site = siteFrom({ '/': '<title>a</title>', '/js': '<title>b</title>' });
  site.sitemap.files = ['https://example.com/sitemap.xml'];
  site.sitemap.urls = [];
  const missing = () => auditSite(site, defaultConfig()).find((f) => f.rule === 'sitemap-incomplete')?.details?.length;
  expect(missing()).toBe(2);
  [...site.pages.values()][1].server = { words: 1, noindex: true, schemaTypes: [] };
  expect(missing()).toBe(1);
});

test('only complains about the sitemaps that the site declares', async () => {
  const xml = (...locations: string[]) => `<urlset>${locations.map((l) => `<url><loc>${l}</loc></url>`).join('')}</urlset>`;
  const client = new HttpClient({ retries: 0, fetchImpl: fakeFetch({
    'https://a.com/sitemap.xml': { status: 404 }, 'https://a.com/page.xml': { body: '<html>Not found</html>' }, 'https://a.com/paths.xml': { body: xml('/relative', 'https://a.com/ok') },
    'https://a.com/huge.xml': { body: xml(...Array<string>(50_001).fill('https://a.com/ok')) }, 'https://a.com/cut.xml': { body: xml('https://a.com/ok') + ' '.repeat(61 * 1024 * 1024) },
  }) });
  const read = async (...files: string[]) => {
    const { urls, errors } = await readSitemaps(client, files.map((f) => `https://a.com/${f}.xml`), 'https://a.com');
    return { urls, errors: errors.map((e) => e.message) };
  };
  expect(await read()).toEqual({ urls: [], errors: [] });
  expect(await read('sitemap', 'sitemap', 'page')).toEqual({ urls: [], errors: ['The sitemap answers 404', 'Not a valid XML sitemap'] });
  expect(await read('paths')).toEqual({ urls: ['https://a.com/ok'], errors: ['Invalid URL in sitemap: /relative'] });
  expect(await read('huge')).toEqual({ urls: ['https://a.com/ok'], errors: ['50001 URLs (limit 50000)'] });
  expect(await read('cut')).toEqual({ urls: ['https://a.com/ok'], errors: ['The sitemap is too large and was only partly read'] });
  expect((await read('down')).errors).toEqual(['Host not found: a.com']);
});
