import { test, expect } from '@playwright/test';
import { linkSuggestions, suggestLinks } from '../../src/commands/linkSuggestions';
import { defaultConfig } from '../../src/core/config';
import { siteFrom } from '../helpers/site';
import { atMost } from '../helpers/project';

test('suggests contextual links with a precise text', () => {
  const site = siteFrom({
    '/': '<title>Home</title><a href="/audit">x</a><a href="/linked">y</a>',
    '/audit': '<title>SEO audit | Acme</title><h1>SEO audit</h1><p>Start with keyword research. See broken links too.</p>',
    '/linked': '<title>Tips | Acme</title><p>Do <a href="/keywords">keyword research</a> first, then an SEO audit.</p>',
    '/keywords': '<title>Keyword research | Acme</title><h1>Keyword research</h1><p>Our own keyword research page.</p>',
    '/links': '<title>Broken links | Acme</title><h1>Broken links</h1>',
    '/links-2': '<title>Broken links | Acme</title><h1>Broken links</h1>',
  });
  // "broken links" is the subject of two pages; /linked already links to /keywords.
  expect(suggestLinks(site, 5).map((s) => [new URL(s.source).pathname, s.anchor, new URL(s.target).pathname]).sort()).toEqual([
    ['/audit', 'keyword research', '/keywords'],
    ['/linked', 'SEO audit', '/audit'],
  ]);
  expect(suggestLinks(site, 0)).toEqual([]);
});

const HOME = '<title>Acme Studio</title><p>Welcome</p>';
const AUDIT = '<title>SEO audit | Acme</title><h1>SEO audit</h1>';
const suggest = (pages: Record<string, string>) =>
  suggestLinks(siteFrom({ '/': HOME, '/audit': AUDIT, ...pages }), 9).map((s) => [new URL(s.source).pathname, s.anchor, new URL(s.target).pathname]);
const page = (html: string) => `<title>Blog</title>${html}`;

test('a phrase stays within a sentence and a block', () => {
  for (const html of ['<p>We love SEO. Audit your site.</p>', '<ul><li>We love SEO</li><li>Audit it</li></ul>', '<p>SEO, audit</p>', 'SEO<br>audit', '<p>SEO (audit)</p>']) {
    expect(suggest({ '/a': page(html) }), html).toEqual([]);
  }
  expect(suggest({ '/a': page('<p>An <b>SEO</b> audit, now.</p>') })).toEqual([['/a', 'SEO audit', '/audit']]);
});

test('the text is the one of the page, whatever its plural and accents', () => {
  const target = { '/x': "<title>L'audit d'un site</title>", '/y': '<title>Référencement local</title>' };
  expect(suggest({ ...target, '/a': page('<p>Pensez à l’audit d’un site, au referencement local et aux SEO audits.</p>') }).sort()).toEqual([
    ['/a', 'SEO audits', '/audit'], ['/a', 'l’audit d’un site', '/x'], ['/a', 'referencement local', '/y'],
  ]);
});

test('details of titles, dates and the brand are not subjects', () => {
  expect(suggest({
    '/shopify-seo': '<title>Shopify SEO: get better results today</title><h1>Shopify SEO</h1>',
    '/december-2026': '<title>December 2026</title><h1>December 2026</h1>',
    '/contact': '<title>Contact | Acme Studio</title><h1>Contact</h1>',
    '/keyword-research-guide': '<title>Our complete keyword research guide</title>',
    '/a': page('<p>Acme Studio got better results in December 2026 with keyword research.</p>'),
  })).toEqual([['/a', 'keyword research', '/keyword-research-guide']]);
});

test('pages in another language are left out', () => {
  const text = '<title>Blog</title><p>Un SEO audit.</p>';
  expect(suggest({ '/audit': `<html lang="en-US">${AUDIT}`, '/fr': `<html lang="fr">${text}`, '/en': `<html lang="en">${text}` })).toEqual([['/en', 'SEO audit', '/audit']]);
});

test('knows the links to a variant of the page', () => {
  const canonical = '<link rel="canonical" href="/audit">';
  expect(suggest({ '/audit': canonical + AUDIT, '/audit?ref=1': canonical + AUDIT, '/a': page('<p><a href="/audit?ref=1">This</a> SEO audit</p>') })).toEqual([]);
});

test('recognises menus without <nav>, and pages in a form', () => {
  const text = '<p>Do an SEO audit now.</p>';
  expect(suggest({ '/a': `<body><div role="navigation"><a href="/audit">Audit</a></div>${text}</body>` })).toHaveLength(1);
  expect(suggest({ '/a': `<body><form>${text}</form></body>` })).toHaveLength(1);
  const menu = '<div class="menu"><a href="/audit">Audit</a></div>';
  const others = Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`/${i}`, `<title>${i}</title>${menu}`]));
  expect(suggest({ ...others, '/a': page(menu + text) })).toEqual([['/a', 'SEO audit', '/audit']]);
});

test('the report is complete, and says what is missing', () => {
  const site = { ...siteFrom({ '/': HOME, '/audit': AUDIT, '/a': page('<p>SEO audit</p>'), '/b': page('<p>SEO audit</p>') }), truncated: true };
  const report = linkSuggestions(site, { perPage: 5, limit: 1 }, defaultConfig());
  expect(report.table!.rows).toHaveLength(1);
  expect(report.data!.suggestions).toHaveLength(2);
  expect(report.stats.Crawl).toContain('partial');
  for (const p of site.pages.values()) p.status = 500;
  expect(() => linkSuggestions(site, { perPage: 5, limit: 1 }, defaultConfig())).toThrow('No page of https://example.com could be read');
});

test('large sites are read quickly', () => {
  const pages = Object.fromEntries(Array.from({ length: 2000 }, (_, i) =>
    [`/${i}`, `<title>Guide topic${i} alpha${i}</title><h1>All about word${i} gamma${i}</h1><p>${`lorem ipsum word${i + 1} gamma${i + 1} `.repeat(60)}</p>`]));
  const site = siteFrom({ '/': HOME, ...pages });
  const startedAt = Date.now();
  suggestLinks(site, 5);
  expect(Date.now() - startedAt).toBeLessThan(atMost(6000));
});
