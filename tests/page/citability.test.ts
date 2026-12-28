import { test, expect } from '@playwright/test';
import { defaultConfig } from '../../src/core/config';
import { auditCitability } from '../../src/page/citability';
import { citabilityOf, citabilityReport } from '../../src/commands/citability';
import { HttpError } from '../../src/http/client';
import { runCli } from '../helpers/cli';
import { pageFrom } from '../helpers/page';

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${'abcdefghij'[i % 10]}`).join(' ');
const rules = (html: string, config = defaultConfig()) => auditCitability(pageFrom(html), config).findings.map((f) => f.rule);

const good = `<nav><p>${words(500)}</p></nav><main><h1>Crawl budget</h1><p>${words(40)}.</p>
  <h2>What is a crawl budget?</h2><p>A crawl budget covers 200 pages a day. ${words(250)}</p>
  <h2>Limits</h2><p>Il est possible de mesurer. ${words(200)} <a href="https://source.org/study">study</a></p>
  <h2>Steps</h2><ul><li><p>${words(150)}</p></li></ul></main>`;

test('a clear page gets the full score, menus ignored', () => {
  const result = auditCitability(pageFrom(good), defaultConfig());
  expect(result.findings).toEqual([]);
  expect(result.score).toBe(100);
  expect(result.words).toBeLessThan(700);
});

test('reports what makes a page hard to quote', () => {
  const bad = `<main><h1>Topic</h1><h2>First</h2><p>This is why. ${words(400)}</p><h2>Second</h2><p>Cela dépend. ${words(150)}</p><h2>Third</h2><p>${words(100)}</p></main>`;
  expect(rules(bad)).toEqual([
    'cite-answer-first', 'cite-question-headings', 'cite-long-section', 'cite-standalone', 'cite-figures', 'cite-sources', 'cite-structure',
  ]);
  expect(auditCitability(pageFrom(bad), defaultConfig()).score).toBe(0);
});

test('does not judge short pages, nor rules turned off', () => {
  expect(auditCitability(pageFrom('<main><p>Short.</p></main>'), defaultConfig()).score).toBeUndefined();
  const config = { ...defaultConfig(), rules: { 'cite-answer-first': 'off' as const } };
  const page = pageFrom(`<main><h2>A</h2><p>${words(200)}</p></main>`);
  expect(auditCitability(page, config).score).toBe(100);
  expect(citabilityReport([page], 'x', { minScore: 80, limit: 9 }, defaultConfig()).summary.error).toBe(1);
  expect(citabilityReport([page], 'x', { limit: 9 }, defaultConfig()).summary.error).toBe(0);
});

const check = (rule: string, html: string) => auditCitability(pageFrom(html), defaultConfig()).checks[rule];

test('reads text outside of paragraphs, and sections in lists or layout tables', () => {
  const blocks = (html: string) => pageFrom(`<main>${html}</main>`).blocks.map((b) => `${b.type}: ${b.text}`);
  expect(blocks('<div>One <b>two</b> three.</div><div>12 May</div>Loose text.<pre>code.</pre>')).toEqual(['paragraph: One two three.', 'paragraph: Loose text.']);
  expect(blocks('<div>First line.<br>Same.<br> <br>Second.</div>')).toEqual(['paragraph: First line. Same.', 'paragraph: Second.']);
  expect(blocks('<ol><li><h2>A</h2><p>Text</p><ul><li>x</li></ul></li></ol>')).toEqual(['heading: A', 'paragraph: Text', 'list: x']);
  expect(blocks('<table><tr><td><h1>A</h1><p>Text</p></td></tr></table><table><tr><td>1</td></tr></table>')).toEqual(['heading: A', 'paragraph: Text', 'table: 1']);
  expect(blocks('<div role="navigation">Not this one.</div><p>Text</p>')).toEqual(['paragraph: Text']);
  expect(auditCitability(pageFrom(`<body><div>${words(400)}</div></body>`), defaultConfig()).words).toBe(400);
});

test('tells questions from other headings', () => {
  const result = (heading: string, lang = 'en') =>
    check('cite-question-headings', `<html lang="${lang}"><main><p>${words(150)}</p><h2>${heading}</h2><p>x</p><h2>A</h2><h2>B</h2></main>`);
  for (const heading of ['What is SEO', 'How to start', 'How much does it cost', 'Is it free', 'Really?', 'Est-ce utile', 'À quoi sert un sitemap', 'Qu’est-ce que le SEO', 'Comment faire', 'Faut-il payer']) {
    expect(result(heading), heading).toBe('passed');
  }
  for (const heading of ['Who we are', 'What’s new', 'How we work', 'Do not disturb', 'Issues', 'Qui sommes-nous', 'Quelque chose']) expect(result(heading), heading).toBe('to improve');
  expect(result('Wie geht das', 'de')).toBe('not relevant');
  expect(result('Wie geht das?', 'de')).toBe('passed');
});

test('only vague openings are reported', () => {
  const result = (opening: string) => check('cite-standalone', `<main><p>${words(150)}</p><h2>A</h2><p>${opening} ${words(20)}</p></main>`);
  for (const opening of ['This guide explains', "It's important to", 'It is possible', 'Il ne faut pas', 'Il vaut mieux', 'Il y a', 'Il n’existe pas', 'These three tools', 'Italy']) expect(result(opening), opening).toBe('passed');
  for (const opening of ['This is why', 'That’s good', 'They', 'Cela dépend', 'Il a créé', 'Elle', 'It does']) expect(result(opening), opening).toBe('to improve');
});

test('only precise figures and real sources count', () => {
  const figure = (text: string) => check('cite-figures', `<main><p>${words(320)}</p><p>${text}.</p></main>`);
  for (const text of ['about 12 sites', '3.5 points', '5 %', '$9', '1 200 users', '8 ms']) expect(figure(text), text).toBe('passed');
  for (const text of ['HTML5', 'in 2026', 'step 2', 'version 1.4.2', 'A4']) expect(figure(text), text).toBe('to improve');
  const source = (href: string) => check('cite-sources', `<main><p>${words(700)} <a href="${href}">x</a></p></main>`);
  expect(source('https://study.org/a')).toBe('passed');
  for (const href of ['https://www.facebook.com/sharer?u=x', 'https://x.com/share', 'https://wa.me/?text=x', 'https://blog.example.com/']) expect(source(href), href).toBe('to improve');
});

test('the report is complete, and says what was not checked', async () => {
  const load = async (url: string) => {
    if (url.endsWith('slow')) throw new HttpError('timeout', `${url}: timeout`, url);
    return pageFrom(url.endsWith('short') ? '<p>Short.</p>' : good, { url, status: url.endsWith('gone') ? 404 : 200, headers: url.endsWith('pdf') ? { 'content-type': 'application/pdf' } : {} });
  };
  const urls = ['a', 'b', 'short', 'gone', 'slow', 'pdf'].map((p) => `https://a.com/${p}`);
  const report = await citabilityOf(urls, load, { limit: 1, truncated: true }, defaultConfig());
  expect(report.table!.rows).toEqual([[100, '7 of 7', expect.any(Number), 'https://a.com/a']]);
  expect(report.failures).toEqual(['https://a.com/gone answers 404', 'https://a.com/slow: timeout', 'https://a.com/pdf is not an HTML page']);
  expect(report.data!.pages).toMatchObject([{ checks: { 'cite-figures': 'passed' } }, { score: 100 }, { score: null }]);
  expect(report.stats.Crawl).toContain('partial');
  expect((await citabilityOf(urls.slice(2, 3), load, { limit: 9, minScore: 50 }, defaultConfig())).failures).toEqual([expect.stringContaining('checked nothing')]);
  expect((await runCli(['citability', 'https://a.invalid', '--min-score', '150'])).code).toBe(2);
});
