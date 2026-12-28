import { test, expect } from '@playwright/test';
import { aiSources, cleanSource } from '../../src/commands/aiSources';
import { defaultConfig } from '../../src/core/config';
import type { Report } from '../../src/core/types';
import { HttpClient } from '../../src/http/client';
import { isPublicUrl } from '../../src/utils/publicUrl';
import { fakeFetch, type Route } from '../helpers/server';

const answer = (assistant: string, mentioned: boolean, ...sources: string[]) => ({ assistant, prompt: 'p', mentioned, sources });
const report = (answers: unknown[], brand = 'Acme', extra: Partial<Report> = {}) =>
  ({ tool: 'seobear', command: 'ai:visibility', findings: [], data: { brand, site: 'acme.com', answers }, ...extra }) as unknown as Report;
const run = (reports: Report[], options: { limit?: number; client?: HttpClient; pages?: number } = {}) =>
  aiSources(reports, { limit: options.limit ?? 10, ...(options.client ? { check: { client: options.client, pages: options.pages ?? 50 } } : {}) }, defaultConfig());

const text = 'word '.repeat(40);
const html = (body: string, more: Partial<Route> = {}): Route => ({ headers: { 'content-type': 'text/html' }, body, ...more });
/** Sites without robots.txt, unless given. */
function clientFor(routes: Record<string, Route>) {
  const requested: string[] = [];
  const all: Record<string, Route> = { ...Object.fromEntries(Object.keys(routes).map((url) => [`${new URL(url).origin}/robots.txt`, { status: 404 }])), ...routes };
  const fetchImpl = fakeFetch(all);
  const client = new HttpClient({ retries: 0, fetchImpl: ((url: string, init: RequestInit) => (requested.push(String(url)), fetchImpl(url, init))) as typeof fetch });
  return { client, requested };
}

test('ranks the cited sites and reads their pages', async () => {
  const { client } = clientFor({
    'https://www.review.com/best': html(`<p>We like Rival and ACME. ${text}</p>`),
    'https://review.com/other': html(`<p>Only Rival, or Acmeology. ${text}</p>`),
    'https://closed.com/': html('', { status: 403 }),
  });
  const result = await run([
    report([answer('a', false, 'https://www.review.com/best?utm_source=openai', 'https://review.com/other', 'not a url')]),
    report([answer('b', true, 'https://www.review.com/best#top', 'https://blog.acme.com/x', 'https://closed.com/')]),
  ], { client });
  expect(result.table!.rows).toEqual([
    ['review.com', 1, 2, 2, '1/2 pages', 'https://www.review.com/best'],
    ['closed.com', 0, 1, 1, 'unknown: HTTP 403', 'https://closed.com/'],
    ['acme.com', 0, 1, 1, 'your site', 'https://blog.acme.com/x'],
  ]);
  expect(result.stats).toEqual({ Answers: 2, 'Answers citing your site': 1, 'Other sites cited': 2, 'Pages read': 2, 'Pages that could not be read': 1 });
});

test('counts a page, a site and a report once', async () => {
  const same = report([answer('a', false, 'https://www.x.com/a', 'https://x.com/a/', 'http://x.com/a', 'https://x.com/a?srsltid=AB', 'https://x.com/a?ref=chatgpt.com', 'https://x.com/a?id=2')]);
  const { data, stats } = await run([same, structuredClone(same)]);
  expect(data!.sites).toMatchObject([{ host: 'x.com', answers: 1, pages: [{ answers: 1 }, { url: 'https://x.com/a?id=2' }] }]);
  expect(stats).toMatchObject({ Answers: 1, 'Identical reports left out': 1 });

  const wiki = await run([report(['en.', 'fr.', 'en.m.'].map((sub) => answer('a', false, `https://${sub}wikipedia.org/wiki/A`)))]);
  expect(wiki.table!.rows.map((r) => r.slice(0, 3))).toEqual([['wikipedia.org', 3, 3]]);
  const blogs = await run([report([answer('a', false, 'https://one.github.io/', 'https://two.github.io/')])]);
  expect(blogs.table!.rows).toHaveLength(2);
  expect(cleanSource('javascript:alert(1)')).toBeUndefined();
  expect(cleanSource('https://a.com/?ref=menu&q=1')!.href).toBe('https://a.com/?ref=menu&q=1');
});

test('sites that leave the brand out come first', async () => {
  const known = answer('a', true, 'https://knows.com/');
  const result = await run([report([known, known, known, answer('a', false, 'https://ignores.com/')])]);
  expect(result.table!.rows.map((r) => r[0])).toEqual(['ignores.com', 'knows.com']);
});

test('--check respects robots.txt and never reads private addresses', async () => {
  const { client, requested } = clientFor({
    'https://no.com/robots.txt': { status: 200, body: 'User-agent: *\nDisallow: /private' },
    'https://no.com/private': html(text),
    'https://down.com/robots.txt': { status: 503 },
    'https://moved.com/': { location: 'https://no.com/private' },
    'https://trap.com/': { location: 'http://127.0.0.1/admin' },
  });
  const urls = ['https://no.com/private', 'https://down.com/', 'https://moved.com/', 'https://trap.com/', 'http://localhost:8080/', 'http://192.168.1.1/'];
  const { data } = await run([report(urls.map((url) => answer('a', false, url)))], { client });
  const errors = Object.fromEntries((data!.sites as { pages: { url: string; error: string }[] }[]).flatMap((s) => s.pages.map((p) => [p.url, p.error])));
  expect(errors).toEqual({
    'https://no.com/private': 'blocked by robots.txt', 'https://down.com/': 'robots.txt answers 503', 'https://moved.com/': 'blocked by robots.txt',
    'https://trap.com/': 'not a public address', 'http://localhost:8080/': 'not a public address', 'http://192.168.1.1/': 'not a public address',
  });
  expect(requested.filter((url) => /private|127|localhost|192/.test(url))).toEqual([]);
  expect(['http://[::1]/', 'http://printer.local/', 'http://2130706433/'].filter(isPublicUrl)).toEqual([]);
});

test('--check does not conclude from a page without content', async () => {
  const { client } = clientFor({
    'https://js.com/': html('<div id="root"></div>'),
    'https://wait.com/': html(`<title>Just a moment...</title><p>${text}</p>`),
    'https://logo.com/': html('<img alt="Acme logo" src="x.png">'),
    'https://moved.com/': { location: 'https://www.moved.com/' },
    'https://www.moved.com/': html(`<p>Acme ${text}</p>`),
  });
  const cited = report([answer('a', false, 'https://js.com/', 'https://wait.com/', 'https://logo.com/', 'https://moved.com/')]);
  const { table } = await run([cited], { client });
  expect(Object.fromEntries(table!.rows.map((r) => [r[0], r[4]]))).toEqual({
    'js.com': 'unknown: almost no text without JavaScript', 'wait.com': 'unknown: refuses robots', 'logo.com': '1/1 pages', 'moved.com': '1/1 pages',
  });
  const first = await run([cited], { client, pages: 1 });
  expect(first.stats).toMatchObject({ 'Pages read': 0, 'Pages that could not be read': 1, 'Pages left out by --max-pages': 3 });
  expect(first.table!.rows[1][4]).toBe('not read');
});

test('says what is wrong or missing in the reports', async () => {
  await expect(run([report([], 'Acme', { command: 'crawl' })])).rejects.toThrow('not of crawl');
  await expect(run([report([], 'Acme', { data: { answers: [] } })])).rejects.toThrow('run ai:visibility again');
  await expect(run([report([]), report([], 'Other')])).rejects.toThrow('different brands');
  const { stats } = await run([report([answer('a', false)], 'Acme', { failures: ['x'] }), report([null, { assistant: 'a', mentioned: true }], 'ACME')]);
  expect(stats).toMatchObject({ Answers: 1, Sources: 'none, these answers cite no page', 'Partial reports': '1, some questions have no answer', 'Unreadable answers left out': 2 });
});
