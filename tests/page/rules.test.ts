import { test, expect } from '@playwright/test';
import { defaultConfig } from '../../src/core/config';
import { auditPage, isValidHreflang, PAGE_RULES } from '../../src/page/rules';
import { GOOD_HEAD, GOOD_HEADERS, GOOD_PAGE, pageFrom } from '../helpers/page';

const rulesFor = (html: string, overrides: Parameters<typeof pageFrom>[1] = {}) =>
  auditPage(pageFrom(html, overrides), defaultConfig()).map((f) => f.rule);

test('a good page has no finding', () => {
  expect(rulesFor(GOOD_PAGE, { headers: GOOD_HEADERS })).toEqual([]);
});

test('rule ids are unique', () => {
  expect(new Set(PAGE_RULES.map((r) => r.id)).size).toBe(PAGE_RULES.length);
});

const cases: [string, string, Parameters<typeof pageFrom>[1]?][] = [
  ['http-status', '', { status: 404 }],
  ['noindex', '<meta name="robots" content="noindex">'],
  ['nofollow-page', '<meta name="robots" content="nofollow">'],
  ['canonical-missing', '<p>x</p>'],
  ['canonical-multiple', '<link rel="canonical" href="https://a.com/1"><link rel="canonical" href="https://a.com/2">'],
  ['canonical-invalid', '<link rel="canonical" href="/relative">'],
  ['canonical-elsewhere', '<link rel="canonical" href="https://example.com/other">'],
  ['meta-refresh', '<meta http-equiv="refresh" content="0; url=/x">'],
  ['url-format', '<p>x</p>', { url: 'https://example.com/Some_Page' }],
  ['title-missing', '<p>x</p>'],
  ['title-multiple', '<title>One</title><title>Two</title>'],
  ['title-length', '<title>Short</title>'],
  ['description-missing', '<p>x</p>'],
  ['description-multiple', '<meta name="description" content="a"><meta name="description" content="b">'],
  ['description-length', '<meta name="description" content="short">'],
  ['h1-missing', '<h1> </h1>'],
  ['h1-multiple', '<h1>a</h1><h1>b</h1>'],
  ['heading-order', '<h1>a</h1><h3>b</h3>'],
  ['thin-content', '<p>few words</p>'],
  ['lang-missing', '<p>x</p>'],
  ['hreflang-invalid', '<link rel="alternate" hreflang="en-UK" href="https://example.com/">'],
  ['hreflang-self', '<link rel="alternate" hreflang="fr" href="https://example.com/fr">'],
  ['hreflang-conflict', '<link rel="alternate" hreflang="fr" href="/1"><link rel="alternate" hreflang="fr" href="/2">'],
  ['viewport-missing', '<p>x</p>'],
  ['link-text-missing', '<a href="/x"></a>'],
  ['link-text-generic', '<a href="/x">En savoir plus →</a>'],
  ['link-insecure', '<a href="http://example.com/x">x</a>'],
  ['image-alt', '<img src="/x.png">'],
  ['image-size', '<img src="/x.png" alt="">'],
  ['jsonld-invalid', '<script type="application/ld+json">{</script>'],
  ['jsonld-properties', '<script type="application/ld+json">{"@type":"Product","name":"x"}</script>'],
  ['jsonld-missing', '<p>x</p>'],
  ['open-graph', '<p>x</p>'],
  ['twitter-card', '<p>x</p>'],
  ['compression', 'x'.repeat(3000)],
  ['https', '<p>x</p>', { url: 'http://example.com/' }],
  ['mixed-content', '<script src="http://cdn.example.com/x.js"></script>'],
  ['hsts', '<p>x</p>'],
  ['content-type-options', '<p>x</p>'],
  ['csp', '<p>x</p>'],
];
for (const [rule, html, overrides] of cases) {
  test(`${rule} is reported`, () => {
    expect(rulesFor(html, overrides)).toContain(rule);
  });
}

test('content rules are skipped on error pages', () => {
  expect(rulesFor('', { status: 500 })).toEqual(['http-status']);
});

test('an empty alt is accepted', () => {
  expect(rulesFor(`<head>${GOOD_HEAD}</head><img src="/x.png" alt="" width="1" height="1">`)).not.toContain('image-alt');
});

test('hreflang codes', () => {
  for (const code of ['fr', 'en-GB', 'x-default', 'zh-Hant-TW', 'pt-br']) expect(isValidHreflang(code), code).toBe(true);
  for (const code of ['en-UK', 'fr_FR', 'xx', 'en-ZZZ', '']) expect(isValidHreflang(code), code).toBe(false);
});

test('equivalent canonical URLs are not a conflict', () => {
  const headers = { link: '<https://example.com/>; rel="canonical"' };
  expect(rulesFor('<link rel="canonical" href="https://example.com">', { headers })).not.toContain('canonical-multiple');
  expect(rulesFor('<link rel="canonical" href="https://example.com/a">', { headers })).toContain('canonical-multiple');
});

test('the first canonical URL is the one that counts', () => {
  const page = pageFrom('<link rel="canonical" href="/a"><link rel="canonical" href="/b"><link rel="canonical" href="https://example.com/a">');
  expect(page.canonicals).toEqual(['/a', '/b']);
});

test('mixed content is found wherever a browser loads it', () => {
  for (const html of ['<img src="/a" alt="" srcset="http://x.com/a 2x">', '<object data="http://x.com/a"></object>', '<embed src="http://x.com/a">', '<video poster="http://x.com/a"></video>']) {
    expect(rulesFor(html), html).toContain('mixed-content');
  }
});

test('hreflang without address is invalid', () => {
  expect(rulesFor('<link rel="alternate" hreflang="fr">')).toEqual(expect.arrayContaining(['hreflang-invalid', 'hreflang-self']));
});

test('structured data types cannot be names of JavaScript', () => {
  expect(rulesFor('<script type="application/ld+json">{"@type":"constructor"}</script>')).not.toContain('jsonld-properties');
});
