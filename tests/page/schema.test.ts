import { test, expect } from '@playwright/test';
import { schemaReport } from '../../src/commands/schema';
import { compareReports } from '../../src/core/baseline';
import { defaultConfig } from '../../src/core/config';
import type { Report } from '../../src/core/types';
import { HttpError } from '../../src/http/client';
import { invalidValues, missingProperties, proposeSchema, toScript } from '../../src/page/schema';
import { auditPage } from '../../src/page/rules';
import { pageFrom } from '../helpers/page';

test('checks nested items', () => {
  const items = [{ '@type': 'Product', name: 'x', offers: [{ '@type': 'Offer', priceCurrency: 'EUR' }, { '@id': '#o' }], aggregateRating: { '@type': 'AggregateRating', ratingValue: 4 } }];
  expect(missingProperties(items)).toEqual(['Product.offers[0] (Offer): price or priceSpecification', 'Product.aggregateRating (AggregateRating): ratingCount or reviewCount']);
});

test('checks the format of values', () => {
  const bad = { '@type': 'Product', url: '/x', offers: { '@type': 'Offer', price: '12,50', priceCurrency: '€', availability: 'in stock', priceValidUntil: '31/12/2026' }, aggregateRating: { '@type': 'AggregateRating', ratingValue: 7 } };
  expect(invalidValues([bad]).map((p) => p.split(':')[0])).toEqual([
    'Product.url', 'Product.offers.priceValidUntil', 'Product.offers.price', 'Product.offers.priceCurrency', 'Product.offers.availability', 'Product.aggregateRating.ratingValue',
  ]);
  const good = { '@type': 'https://schema.org/Article', datePublished: '2026-01-02T03:04:05+01:00', dateModified: '2026-01-02', url: 'https://a.com', offers: { '@type': 'Offer', price: 12.5, availability: 'https://schema.org/InStock' }, r: { '@type': 'Rating', ratingValue: 8, bestRating: 10 } };
  expect(invalidValues([good])).toEqual([]);
});

test('survives cyclic depth', () => {
  let item: Record<string, unknown> = { '@type': 'Thing' };
  for (let i = 0; i < 5000; i++) item = { '@type': 'Thing', child: item };
  expect(invalidValues([item])).toEqual([]);
});

test('proposes only what the page says', () => {
  const page = pageFrom(`<html lang="en"><head><title>My post | Acme</title><meta property="og:type" content="article"><meta name="author" content="Jo">
    <meta property="article:published_time" content="2026-01-02"></head><body><a href="/">Home</a><a href="/blog/">Blog</a><h1>My post</h1></body></html>`, { url: 'https://a.com/blog/my-post' });
  const { jsonLd, missing } = proposeSchema(page);
  const [article, breadcrumb] = jsonLd['@graph'] as Record<string, any>[];
  expect(article).toMatchObject({ '@type': 'Article', headline: 'My post', datePublished: '2026-01-02', author: { name: 'Jo' }, inLanguage: 'en' });
  expect(breadcrumb.itemListElement.map((s: { name: string }) => s.name)).toEqual(['Home', 'Blog', 'My post']);
  expect(missing).toEqual(['Article.image (og:image)', 'Article.dateModified']);
  expect(missingProperties([article, breadcrumb])).toEqual([]);
});

test('does not repeat existing data, and the script cannot be closed early', () => {
  const page = pageFrom('<script type="application/ld+json">[{"@type":"Organization"},{"@type":"WebSite"}]</script>');
  expect(proposeSchema(page).jsonLd['@graph']).toEqual([]);
  expect(toScript({ name: '</script><script>alert(1)' }).match(/<\/script>/g)).toHaveLength(1);
});

const rating = (ratingValue: unknown) => [{ '@type': 'AggregateRating', ratingCount: 3, ratingValue }];

test('reads the ratings that Google reads', () => {
  for (const value of [4, '4.5', '90%', '8/10', '6 / 10', 0]) expect(invalidValues(rating(value)), String(value)).toEqual([]);
  for (const value of ['4,5', 'good', '11/10', '120%', 7]) expect(invalidValues(rating(value)), String(value)).toHaveLength(1);
});

test('only the subject of the page needs the properties of rich results', () => {
  const product = { '@type': 'Product', name: 'x' };
  expect(missingProperties([product])).toEqual(['Product: offers or review or aggregateRating']);
  expect(missingProperties([{ '@type': 'WebPage', mainEntity: product }])).toHaveLength(1);
  expect(missingProperties([{ '@type': 'Article', mentions: product }, { '@type': 'Offer', itemOffered: product }, { '@type': 'Service', offers: { '@type': 'Offer' } }])).toEqual([]);
  expect(missingProperties([{ '@type': 'FAQPage', mainEntity: [{ '@type': 'Question' }] }])).toEqual([]);
  expect(missingProperties([{ '@type': 'QAPage', mainEntity: { '@type': 'Question', name: 'x', acceptedAnswer: { '@type': 'Answer' } } }])).toEqual(['QAPage.mainEntity.acceptedAnswer (Answer): text']);
});

test('knows what each type requires, subtypes and untyped items included', () => {
  expect(missingProperties([{ '@type': 'http://www.schema.org/Restaurant', name: 'x' }])).toEqual(['Restaurant: address']);
  expect(missingProperties([{ '@type': 'JobPosting', title: 'x', description: 'y', datePosted: '2026-01-01', hiringOrganization: 'z' }])).toEqual(['JobPosting: jobLocation or applicantLocationRequirements']);
  expect(missingProperties([{ '@type': 'WebApplication', name: 'x', offers: { '@type': 'Offer', price: 0 } }])).toEqual(['WebApplication: aggregateRating or review']);
  expect(missingProperties([{ '@type': 'Product', name: null, offers: [] }])).toEqual(['Product: name, offers or review or aggregateRating']);
  expect(missingProperties([{ '@type': 'Product', name: 'x', offers: { priceCurrency: 'EUR' } }])).toEqual(['Product.offers: @type (Offer)', 'Product.offers (Offer): price or priceSpecification']);
  expect(missingProperties([{ '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1 }, { '@type': 'ListItem', position: 2, item: { '@id': 'https://a.com', name: 'x' } }] }]))
    .toEqual(['BreadcrumbList.itemListElement[0] (ListItem): name, item']);
});

test('refuses days that do not exist', () => {
  const event = (startDate: string) => invalidValues([{ '@type': 'Event', startDate }]);
  for (const date of ['2028-02-29', '2026-12-31T20:00', '2026', '2026-05']) expect(event(date), date).toEqual([]);
  for (const date of ['2026-02-31', '2026-02-29', '2026-13-01']) expect(event(date), date).toHaveLength(1);
});

test('another wrong value or place is not a new problem', () => {
  const report = (...details: string[]) => ({
    command: 'audit', target: 'https://a.com/', stats: {}, data: { pages: [{ url: 'https://a.com/' }] },
    findings: [{ rule: 'jsonld-values', severity: 'warning', category: 'x', url: 'https://a.com/', message: `${details.length} invalid value(s)`, details }],
  }) as unknown as Report;
  const added = (before: string[], after: string[]) => compareReports(report(...before), report(...after)).added.length;
  const price = (i: number, value: string) => `ItemList.itemListElement[${i}].price: "${value}", expected a number with a dot`;
  expect(added([price(1, '12,50')], [price(2, '13,50')])).toBe(0);
  expect(added([price(1, '12,50')], [price(1, '12,50'), price(2, '13,50')])).toBe(1);
  expect(added([price(1, '12,50')], ['Product.url: "/x", expected an absolute URL'])).toBe(1);
});

const propose = (html: string, path = '/blog/x') => {
  const { jsonLd, ...rest } = proposeSchema(pageFrom(html, { url: `https://a.com${path}` }));
  return { graph: jsonLd['@graph'] as Record<string, any>[], ...rest };
};
const property = (name: string, content: string) => `<meta property="${name}" content="${content}">`;

test('does not copy values that are not valid', () => {
  const { graph: [article, breadcrumb], missing } = propose(`${property('og:type', 'article')}${property('article:published_time', '12 janvier 2026')}
    ${property('og:image', '/i.png')}${property('og:site_name', 'Acme')}<meta name="author" content="https://facebook.com/jo"><h1>T</h1><a href="/blog/">← Back</a><a href="/blog/">Blog</a>`);
  expect(article).toMatchObject({ image: 'https://a.com/i.png', publisher: { '@type': 'Organization', name: 'Acme' } });
  expect(Object.keys(article)).not.toContain('datePublished');
  expect(Object.keys(article)).not.toContain('author');
  expect(missing).toEqual(['Article.author: "https://facebook.com/jo" is not valid', 'Article.datePublished: "12 janvier 2026" is not valid', 'Article.dateModified']);
  expect(breadcrumb.itemListElement.map((s: { name: string }) => s.name)).toEqual(['Acme', 'Blog', 'T']);
});

test('proposes a product when the page sells one', () => {
  const page = (price: string) => `${property('og:type', 'product')}${property('og:image', 'https://a.com/i.png')}${property('product:price:amount', price)}
    ${property('product:price:currency', 'EUR')}${property('product:availability', 'in stock')}<h1>Red shoe</h1>`;
  const { graph, missing } = propose(page('12.50'), '/shop/red-shoe');
  expect(graph[0]).toMatchObject({ '@type': 'Product', name: 'Red shoe', offers: { price: '12.50', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' } });
  expect(missing).toEqual([]);
  expect([...missingProperties(graph), ...invalidValues(graph)]).toEqual([]);
  expect(propose(page('12,50')).graph[0].offers).toBeUndefined();
  expect(propose(page('12,50')).missing).toEqual(['Product.offers.price (product:price:amount): "12,50" is not valid']);
});

test('takes the existing data and the kind of page into account', () => {
  const microdata = '<div itemscope itemtype="https://schema.org/Product"><h1>Shoe</h1></div>';
  expect(propose(microdata).graph.map((i) => i['@type'])).toEqual(['BreadcrumbList']);
  expect(auditPage(pageFrom(microdata), defaultConfig()).filter((f) => f.rule === 'jsonld-missing')).toEqual([]);
  expect(propose(`<html lang="fr">${property('og:site_name', 'Acme')}<h1>Bienvenue</h1>`, '/fr/').graph.map((i) => i['@type'])).toEqual(['Organization']);
  expect(propose('<html lang="en"><h1>Go</h1>', '/go').graph.map((i) => i['@type'])).toEqual(['WebPage', 'BreadcrumbList']);
  for (const [html, reason] of [
    ['<script type="application/ld+json">{"@type":"Article",}</script><h1>T</h1>', 'repair the invalid JSON-LD first'],
    ['<meta name="robots" content="noindex"><h1>T</h1>', 'noindex'],
    ['<link rel="canonical" href="https://b.com/y"><h1>T</h1>', 'the canonical page is https://b.com/y'],
  ]) {
    expect(propose(html)).toMatchObject({ graph: [], skipped: expect.stringContaining(reason) });
  }
});

test('a page in error does not lose the others', async () => {
  const report = await schemaReport(['https://a.com/a', 'https://a.com/gone', 'https://a.com/slow'], async (url) => {
    if (url.endsWith('slow')) throw new HttpError('timeout', `${url}: timeout`, url);
    return pageFrom('<h1>T</h1>', { url, status: url.endsWith('gone') ? 404 : 200 });
  }, defaultConfig());
  expect(report.table!.rows.map((r) => r[0])).toEqual(['https://a.com/a']);
  expect(report.failures).toEqual(['https://a.com/gone answers 404', 'https://a.com/slow: timeout']);
});

test('describes the site on its start page, and a plain page elsewhere', () => {
  const graph = (html: string, url: string) => proposeSchema(pageFrom(html, { url }));
  const home = graph('<html lang="en"><meta property="og:site_name" content="Acme"><title>Home</title>', 'https://a.com/');
  expect(home.jsonLd['@graph']).toEqual([
    { '@type': 'Organization', '@id': 'https://a.com/#organization', url: 'https://a.com/', name: 'Acme' },
    { '@type': 'WebSite', '@id': 'https://a.com/#website', url: 'https://a.com/', name: 'Acme', inLanguage: 'en' },
  ]);
  expect(home.missing).toEqual(['Organization.logo', 'Organization.sameAs (your official profiles)']);
  const other = graph('<title>About us</title>', 'https://a.com/about').jsonLd['@graph'] as { '@type': string; name?: string }[];
  expect(other.map((i) => [i['@type'], i.name])).toEqual([['WebPage', 'About us'], ['BreadcrumbList', undefined]]);
});
