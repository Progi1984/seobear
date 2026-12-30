import { test, expect } from '@playwright/test';
import { siteReport } from '../../src/commands/crawl';
import { planReport } from '../../src/commands/plan';
import { defaultConfig } from '../../src/core/config';
import { isNextPage, sample, templatesOf } from '../../src/crawl/templates';
import { siteFrom } from '../helpers/site';

const u = (path: string) => `https://example.com${path}`;
const page = (title: string, canonical = '') => `<html lang="en"><head><title>${title}</title>${canonical}</head><body><h1>${title}</h1></body></html>`;

test('guesses the template of a page from the shape of its address', () => {
  const regions = Array.from({ length: 11 }, (_, i) => u(`/france/region-${i}/city-${i}/district/north`));
  const templateOf = templatesOf([u('/'), ...regions, u('/blog/2025/01/a'), u('/blog/2026/12/b'), u('/en/about'), u('/fr/a-propos')]);
  expect(templateOf(u('/'))).toBe('/');
  expect(templateOf(u('/france/'))).toBe('/*');
  expect(templateOf(u('/france/region-3'))).toBe('/france/*');
  expect(templateOf(u('/france/region-3/city-3'))).toBe('/france/*/*');
  expect(templateOf(u('/france/region-3/city-3/district/south'))).toBe('/france/*/*/district/*');
  expect(templateOf(u('/blog/2024/06/c?x=1'))).toBe('/blog/*/*/*');
  // A few folders are the parts of the site.
  expect(templateOf(u('/en/contact'))).toBe('/en/*');
});

test('a sample gives the share of small templates to the others', () => {
  const cities = Array.from({ length: 50 }, (_, i) => u(`/city/${i}`));
  const chosen = sample([u('/blog/a'), ...cities, u('/blog/b')], 10);
  expect(chosen.filter((url) => url.includes('/blog/'))).toHaveLength(2);
  expect(new Set(chosen).size).toBe(10);
  expect(sample(cities, 50)).toEqual(cities);
});

test('a problem of a template is told apart, and named in the plan', () => {
  const canonical = (path: string) => `<link rel="canonical" href="${u(path)}">`;
  const site = siteFrom({
    '/': page('Home', canonical('/')),
    ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`/city/${i}`, page(`City ${i}`)])),
    ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`/blog/${i}`, page(`Post ${i}`, i ? '' : canonical('/blog/0'))])),
    // Too few pages, then too few of them
    '/shop/a': page('Shop'),
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`/faq/${i}`, page(`Question ${i}`, i < 4 ? canonical(`/faq/${i}`) : '')])),
  });
  const report = siteReport(site, u('/'), defaultConfig());
  const templates = report.data!.templates as { rule: string }[];
  expect(templates.filter((t) => t.rule === 'canonical-missing')).toEqual([
    { rule: 'canonical-missing', template: '/city/*', pages: 6, read: 6 },
    { rule: 'canonical-missing', template: '/blog/*', pages: 5, read: 6 },
  ]);
  const rows = planReport({ crawl: report }, Infinity, defaultConfig()).table!.rows.map((row) => row[1]);
  expect(rows).toContain('Add a self-referencing canonical to the template (template of /city/*, /blog/*)');
});

test('the next pages of a list are not duplicates, nor missing from the sitemap', () => {
  expect(['/page/2/', '/blog/page/12', '/blog?page=3', '/blog?a=1&paged=2&b'].filter((path) => !isNextPage(u(path)))).toEqual([]);
  expect(['/page/', '/page/about', '/homepage=2', '/blog?pages=2', '/page/2/comments'].filter((path) => isNextPage(u(path)))).toEqual([]);

  const same = `<meta name="description" content="All the posts">`;
  const site = siteFrom({ '/blog': page('Blog', same), '/blog/page/2': page('Blog', same), '/blog/page/3': page('Blog', same), '/a': page('A'), '/b': page('A') });
  site.sitemap = { ...site.sitemap, files: [u('/sitemap.xml')], urls: [u('/blog'), u('/a')] };
  const { findings } = siteReport(site, u('/'), defaultConfig());
  expect(findings.filter((f) => f.rule === 'duplicate-title').map((f) => f.details)).toEqual([[u('/a'), u('/b')]]);
  expect(findings.filter((f) => f.rule === 'duplicate-description')).toEqual([]);
  expect(findings.filter((f) => f.rule === 'sitemap-incomplete').map((f) => f.details)).toEqual([[u('/b')]]);
});
