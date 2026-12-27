import { test, expect } from '@playwright/test';
import { countWords, parsePage, robotsDirectives } from '../../src/page/parse';
import { pageFrom } from '../helpers/page';

test('extracts links relative to <base> and drops non-HTTP ones', () => {
  const page = pageFrom(`<base href="https://example.com/dir/"><a href="a#x"> A <b>b</b></a><a href="mailto:x@y.z">m</a>
    <a href="/c" rel="nofollow noopener"><img src="i.png" alt="Alt"></a>`);
  expect(page.links).toEqual([
    { url: 'https://example.com/dir/a', text: 'A b', rel: [], inContent: true },
    { url: 'https://example.com/c', text: 'Alt', rel: ['nofollow', 'noopener'], inContent: true },
  ]);
});

test('ignores scripts and separates blocks when counting words', () => {
  const page = pageFrom('<body><p>one</p><p>two</p><script>three four</script></body>');
  expect(page.text).toBe('one two');
  expect(page.wordCount).toBe(2);
  expect(countWords('東京は日本の首都です')).toBeGreaterThan(2);
});

test('does not mistake an SVG title for the page title', () => {
  expect(pageFrom('<head><title>Page</title></head><svg><title>Icon</title></svg>').titles).toEqual(['Page']);
});

test('reads robots directives by agent', () => {
  expect(robotsDirectives('none').has('noindex')).toBe(true);
  expect(robotsDirectives('googlebot: noindex').has('noindex')).toBe(true);
  expect(robotsDirectives('otherbot: noindex, nofollow').size).toBe(0);
  expect(robotsDirectives('max-image-preview: large, noindex').has('noindex')).toBe(true);
  expect(pageFrom('', { headers: { 'x-robots-tag': 'noindex' } }).noindex).toBe(true);
  // One header per line.
  expect(pageFrom('', { headers: { 'x-robots-tag': 'otherbot: nofollow\nnoindex' } }).noindex).toBe(true);
  expect(pageFrom('', { headers: { 'x-robots-tag': 'otherbot: nofollow, noindex' } }).noindex).toBe(false);
});

test('flattens JSON-LD graphs and reports syntax errors', () => {
  const page = pageFrom(`<script type="application/ld+json">{"@graph":[{"@type":"A"},{"@type":"B"}]}</script>
    <script type="application/ld+json">{oops}</script>`);
  expect(page.jsonLd[0].items).toHaveLength(2);
  expect(page.jsonLd[1].error).toBeTruthy();
});

test('decodes legacy encodings', () => {
  const page = parsePage({
    requestedUrl: 'https://example.com/', url: 'https://example.com/', status: 200,
    headers: { 'content-type': 'text/html; charset=iso-8859-1' },
    body: Buffer.from('<title>Été</title>', 'latin1'), truncated: false, redirects: [], timeMs: 1,
  });
  expect(page.titles).toEqual(['Été']);
});

test('survives deeply nested documents', () => {
  const page = pageFrom(`${'<div>'.repeat(50_000)}deep`);
  expect(page.text).toBe('deep');
});

test('reads the name of icon links', () => {
  const page = pageFrom(`<span id="cart">Your cart</span>
    <a href="/1"><svg><title>Home</title><path/></svg></a><a href="/2"><svg aria-label="Search"></svg></a>
    <a href="/3" aria-labelledby="cart"><i></i></a><a href="/4"><svg></svg></a>`);
  expect(page.links.map((l) => l.text)).toEqual(['Home', 'Search', 'Your cart', '']);
});

test('does not read a missing address as the page itself', () => {
  const page = pageFrom('<link rel="alternate" hreflang="fr"><link rel="alternate" hreflang="de" href=" "><img alt="">');
  expect(page.hreflangs.map((h) => h.url)).toEqual(['', '']);
  expect(page.images[0].src).toBe('');
});

test('lists the images of srcset', () => {
  const page = pageFrom('<img src="/a" srcset="/b 1x, https://x.com/c,w_2.png 2x,/d"><picture><source srcset="/e"></picture>');
  expect(page.imageCandidates).toEqual(['https://example.com/b', 'https://x.com/c,w_2.png', 'https://example.com/d', 'https://example.com/e']);
});

test('separates the content from menus and links', () => {
  const page = pageFrom('<body><nav><a href="/m">Menu</a></nav><main><h1>Title</h1><p>Some <a href="/x">linked words</a> here</p></main><footer>Foot</footer></body>');
  expect(page.links.map((l) => l.inContent)).toEqual([false, true]);
  expect(page.mainText.replace(/[| ]+/g, ' ')).toBe('Title Some linked words here');
  expect(page.linkableText.split('|').map((part) => part.trim()).filter(Boolean)).toEqual(['Some', 'here']);
});
