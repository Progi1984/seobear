import { test, expect } from '@playwright/test';
import { defaultConfig, DEFAULT_THRESHOLDS } from '../../src/core/config';
import { auditSite } from '../../src/crawl/rules';
import { proposeSchema } from '../../src/page/schema';
import { PAGE_RULES } from '../../src/page/rules';
import { pageFrom } from '../helpers/page';
import { siteFrom } from '../helpers/site';

const article = '<script type="application/ld+json">{"@type":"Article","headline":"x"}</script>';
const failing = (html: string, path = '/post') =>
  PAGE_RULES.filter((r) => r.category === 'trust' && r.check(pageFrom(html, { url: `https://example.com${path}` }), DEFAULT_THRESHOLDS)).map((r) => r.id);

test('articles need an author and a date', () => {
  expect(failing('<meta property="og:type" content="article"><p>A list of articles</p>')).toEqual([]);
  expect(failing(article)).toEqual(['article-author', 'article-date']);
  expect(failing(`${article}<main><header><a rel="author" href="/jo">Jo</a><time datetime="2010-05-01">2010</time></header></main>`)).toEqual(['article-old']);
  expect(failing(`${article}<main><time datetime="PT5M">5 min</time></main>`)).toContain('article-date');
  const recent = new Date().toISOString();
  expect(failing(`<script type="application/ld+json">{"@type":"BlogPosting","author":{"@type":"Person","name":"Jo"},"datePublished":"2010-01-01","dateModified":"${recent}"}</script>`)).toEqual([]);
});

test('the home page tells who publishes the site', () => {
  const rules = (home: string) => auditSite(siteFrom({ '/': home }), defaultConfig()).filter((f) => f.category === 'trust').map((f) => f.message);
  expect(rules('<p>Hi</p>')).toEqual(['No Organization or Person in the structured data of the home page', 'No link to an about, contact or legal page']);
  expect(rules('<script type="application/ld+json">{"@type":"Organization","name":"A"}</script><a href="/fr/a-propos">x</a>')).toEqual(['The publisher has no sameAs link to a profile on another site']);
  expect(rules('<script type="application/ld+json">{"@type":"WebSite","publisher":{"@type":"Organization","sameAs":["https://x.com/a"]}}</script><a href="/x">Contact</a>')).toEqual([]);
});

const jsonLd = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const now = new Date().toISOString();
const old = { '@type': 'Article', headline: 'x', author: 'Jo', datePublished: '2010-01-01' };

test('only the author and dates of the article count', () => {
  const comment = { '@type': 'Comment', author: { '@type': 'Person', name: 'someone' }, datePublished: now };
  expect(failing(jsonLd({ ...old, author: undefined, comment }))).toEqual(['article-author', 'article-old']);
  expect(failing(jsonLd({ ...old, author: { '@type': 'Person' } }))).toEqual(['article-author', 'article-old']);
  expect(failing(jsonLd({ ...old, author: [{ '@id': '#jo' }] }))).toEqual(['article-old']);
  expect(failing(`${jsonLd(old)}<main><time datetime="2030-01-01">soon</time><time datetime="${now}">new</time></main>`)).toEqual(['article-old']);
  expect(failing(`${jsonLd({ ...old, datePublished: undefined })}<main><time>2011-05-01</time><div class="related-posts"><time datetime="${now}">new</time></div></main>`)).toEqual(['article-old']);
  expect(failing(`${jsonLd({ ...old, datePublished: undefined })}<main><section id="comments"><time datetime="${now}">new</time></section></main>`)).toEqual(['article-date']);
  expect(failing(`${jsonLd({ ...old, datePublished: undefined })}<body class="single comments-open has-related"><main><time datetime="${now}">new</time></main></body>`)).toEqual([]);
});

test('reads the day of dates with another format of time', () => {
  const dated = (content: string) => failing(`<meta property="article:published_time" content="${content}"><meta name="author" content="Jo">`);
  expect(dated(' 2010-12-08 13:00:00 +0000 UTC')).toEqual(['article-old']);
  expect(dated('2010-02-31 13:00:00 +0000 UTC')).toEqual(['article-date']);
});

test('knows what an article is', () => {
  const post = (i: number) => ({ '@type': 'BlogPosting', headline: `p${i}`, url: `https://example.com/p${i}` });
  expect(failing(jsonLd({ '@graph': [1, 2, 3].map(post) }), '/blog')).toEqual([]);
  expect(failing(jsonLd({ '@graph': [1, 2, 3].map(post) }), '/p2')).toEqual(['article-author', 'article-date']);
  expect(failing(article, '/fr/')).toEqual([]);
  expect(failing(jsonLd({ ...old, '@type': 'NewsArticle' }))).toEqual([]);
  expect(failing(jsonLd({ '@type': 'LiveBlogPosting' }))).toEqual(['article-author', 'article-date']);
  const microdata = (content: string) => `<article itemscope itemtype="https://schema.org/BlogPosting"><h1>x</h1>${content}</article>`;
  expect(failing(microdata('<div itemprop="comment" itemscope itemtype="https://schema.org/Comment"><b itemprop="author">x</b></div>'))).toEqual(['article-author', 'article-date']);
  expect(failing(microdata('<b itemprop="author">Jo</b><meta itemprop="datePublished" content="2010-01-01">'))).toEqual(['article-old']);
  expect(failing(microdata('') + microdata(''))).toEqual([]);
});

test('schema still proposes an article from og:type', () => {
  const { jsonLd: data } = proposeSchema(pageFrom('<meta property="og:type" content="article"><h1>T</h1>', { url: 'https://a.com/x' }));
  expect((data['@graph'] as { '@type': string }[])[0]['@type']).toBe('Article');
});

test('finds the publisher, and only it', () => {
  const rules = (home: string) => auditSite(siteFrom({ '/': `${home}<a href="/contact">c</a>` }), defaultConfig()).filter((f) => f.category === 'trust').map((f) => f.message.split(' ', 3).join(' '));
  const sameAs = ['https://x.com/a'];
  expect(rules(jsonLd({ '@type': 'Dentist', sameAs }))).toEqual([]);
  expect(rules('<div itemscope itemtype="https://schema.org/Organization"><a itemprop="sameAs" href="https://x.com/a">x</a></div>')).toEqual([]);
  expect(rules('<div itemscope itemtype="https://schema.org/Organization">x</div>')).toEqual(['The publisher has']);
  expect(rules(jsonLd({ '@type': 'Product', review: { '@type': 'Review', author: { '@type': 'Person', name: 'client', sameAs } } }))).toEqual(['No Organization or']);
  expect(rules(jsonLd({ '@type': 'Organization', sameAs: ['https://www.example.com/', ''] }))).toEqual(['The publisher has']);
});

test('recognises about pages in several languages, on the same site', () => {
  const isFound = (text: string, href = '/x', lang = 'en') =>
    !auditSite(siteFrom({ '/': `<html lang="${lang}"><a href="${href}">${text}</a>` }), defaultConfig()).some((f) => f.rule === 'about-missing');
  for (const text of ['About Acme', 'À propos de nous', 'Über uns', 'Kontakt', 'Sobre nosotros', '¿Quiénes somos?', 'Chi siamo', 'Quem somos', 'Over ons', 'L’équipe', 'Get in touch', 'Qui sommes-nous ?']) expect(isFound(text), text).toBe(true);
  for (const href of ['/ueber-uns', '/%C3%BCber-uns/', '/pages/contact.html', '/about/team', '/about-us']) expect(isFound('x', href), href).toBe(true);
  for (const [text, href] of [['x', 'https://facebook.com/about'], ['Products', '/products'], ['x', '/blog/all-about-cats']]) expect(isFound(text, href), href).toBe(false);
  expect(isFound('会社概要', '/x', 'ja')).toBe(true);
});
