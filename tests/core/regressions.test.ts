import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diff } from '../../src/commands/diff';
import { siteReport } from '../../src/commands/crawl';
import { applyBaseline, readBaseline, readReport } from '../../src/core/baseline';
import { defaultConfig } from '../../src/core/config';
import type { Finding, PageChanges, Report } from '../../src/core/types';
import { crawl, DEFAULT_CRAWL_OPTIONS } from '../../src/crawl/crawler';
import { HttpClient } from '../../src/http/client';
import { render } from '../../src/report/render';
import { runCli } from '../helpers/cli';

const [prod, preview] = ['https://example.com', 'https://preview.example.com'];
const finding = (rule: string, url: string, message = 'm', details?: string[]): Finding =>
  ({ rule, url, message, severity: 'error', category: 'c', ...(details ? { details } : {}) });
const report = (findings: Finding[], pages: Record<string, unknown>[] = [{ url: `${prod}/` }], changes: Partial<Report> = {}): Report => ({
  tool: 'seobear', version: '1', command: 'crawl', target: `${prod}/`, generatedAt: '', stats: {},
  summary: { error: findings.length, warning: 0, info: 0 }, findings, data: { pages }, ...changes,
});
const compare = (before: Report, after: Report) => {
  const { findings, stats } = applyBaseline(after, before, defaultConfig());
  return { added: findings.map((f) => [f.message, ...(f.details ?? [])].join(' | ')), fixed: stats['Fixed since baseline'], unread: stats['Known, but not checked this time'] };
};
const compareOne = (rule: string, before: [string, string[]?], after: [string, string[]?]) =>
  compare(report([finding(rule, `${prod}/a`, ...before)]), report([finding(rule, `${prod}/a`, ...after)])).added;

const folder = mkdtempSync(join(tmpdir(), 'seobear-'));
const save = (name: string, value: Report | string | Buffer) => {
  const file = join(folder, name);
  writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  return file;
};

test('a problem that changes is new', () => {
  expect(compareOne('http-status', ['The page answers 404'], ['The page answers 500'])).toEqual(['The page answers 500']);
  expect(compareOne('canonical-elsewhere', [`Canonical points to ${prod}/b`], ['Canonical points to https://other.net/'])).toHaveLength(1);
  expect(compareOne('open-graph', ['Missing: og:image'], ['Missing: og:image, og:title'])).toHaveLength(1);
  const [first, second] = [finding('sitemap-invalid', `${prod}/s.xml`, 'Invalid URL in sitemap: /x'), finding('sitemap-invalid', `${prod}/s.xml`, 'The sitemap answers 500')];
  expect(compare(report([first]), report([first, second])).added).toEqual(['The sitemap answers 500']);
});

test('a measure that moves is not new', () => {
  expect(compareOne('slow-response', ['Downloaded in 2100 ms (limit 2000 ms)'], ['Downloaded in 2300 ms (limit 2000 ms)'])).toEqual([]);
  expect(compareOne('image-weight', ['1 heavy image(s)', [`900 KB ${prod}/i.png`]], ['1 heavy image(s)', [`901 KB ${prod}/i.png`]])).toEqual([]);
  // The number of a page is not a measure.
  expect(compareOne('image-weight', ['1 heavy image(s)', [`900 KB ${prod}/1.png`]], ['1 heavy image(s)', [`900 KB ${prod}/2.png`]])).toHaveLength(1);
  expect(compareOne('broken-link', ['1 broken', [`503 ${prod}/x "Old text"`]], ['1 broken', [`Redirect loop on ${prod}/y ${prod}/x "New text"`]])).toEqual([]);
  expect(compareOne('broken-link', ['1 broken', [`404 ${prod}/x "a"`]], ['1 broken', [`404 ${prod}/y "a"`]])).toHaveLength(1);
});

test('more identical elements are new', () => {
  expect(compareOne('image-alt', ['1 image(s) without alt', ['(inline image)']], ['6 image(s) without alt', ['(inline image)']]))
    .toEqual(['6 image(s) without alt, 5 new | (inline image)']);
  expect(compareOne('image-alt', ['6 image(s) without alt', ['(inline image)']], ['1 image(s) without alt', ['(inline image)']])).toEqual([]);
});

test('groups of duplicates do not depend on the order of the pages', () => {
  const group = (...paths: string[]) => finding('duplicate-title', `${prod}${paths[0]}`, `${paths.length} pages`, paths.map((p) => prod + p));
  expect(compare(report([group('/a', '/b')]), report([group('/b', '/a')]))).toMatchObject({ added: [], fixed: 0 });
  expect(compare(report([group('/a', '/b')]), report([group('/0', '/b', '/a')])).added).toEqual([`3 pages, 1 new | ${prod}/0`]);
  // One page in common: this is another title.
  expect(compare(report([group('/a', '/b')]), report([group('/a', '/c')]))).toMatchObject({ added: [`2 pages | ${prod}/a | ${prod}/c`], fixed: 1 });
});

test('almost identical pages are compared as groups', () => {
  const group = (path: string, ...others: string[]) => finding('near-duplicate', prod + path, `${others.length} page(s)`, others.map((o) => prod + o));
  expect(compare(report([group('/a', '/b (87%)')]), report([group('/b', '/a (89%)')]))).toMatchObject({ added: [], fixed: 0 });
  expect(compare(report([group('/a', '/b (87%)')]), report([group('/0', '/a (88%)', '/b (87%)')])).added).toHaveLength(1);
});

test('finds the host of the site behind a redirect, and only this one', () => {
  const site = (origin: string, extra: Partial<Report> = {}) => report(
    [finding('r', `${origin}/a`, 'm', ['404 https://example.com.au/x', `http://${new URL(origin).host}/y`])], [{ url: `${origin}/` }], extra,
  );
  const www = site('https://www.example.com', { data: { origin: 'https://www.example.com', pages: [{ url: 'https://www.example.com/' }] } });
  expect(compare(www, site(preview, { target: `${preview}/` }))).toMatchObject({ added: [], fixed: 0 });
  expect(compare(site(prod), site('http://localhost:3000', { target: 'http://localhost:3000/' })).added).toHaveLength(1);
  const link = (url: string) => report([finding('r', `${prod}/`, 'm', [url])]);
  expect(compare(link(`${prod}:8080/x`), link(':8080/x')).added).toHaveLength(1);
});

test('only counts as fixed what was checked again', () => {
  const before = report([finding('title-missing', `${prod}/a`), finding('robots-txt', `${prod}/robots.txt`), finding('orphan-page', `${prod}/b`)]);
  const page = (path: string, status = 200) => ({ url: prod + path, status });
  const after = (pages: Record<string, unknown>[], truncated: boolean, command = 'crawl') => compare(before, report([], pages, { command, data: { pages, truncated } }));
  expect(after([page('/')], false)).toMatchObject({ fixed: 3, unread: undefined });
  expect(after([page('/'), page('/b')], true)).toMatchObject({ fixed: 1, unread: 2 });
  expect(after([page('/'), page('/a', 503)], false)).toMatchObject({ fixed: 2, unread: 1 });
  expect(after([page('/a')], false, 'audit')).toMatchObject({ fixed: 1, unread: 2 });
  expect(after([], true)).toMatchObject({ fixed: 0, unread: 3 });
  expect(after([page('/a')], false, 'lighthouse')).toMatchObject({ fixed: 1, unread: 2 });
  // Commands without pages.
  expect(compare(report([finding('r', 'keyword')], [], { data: {} }), report([], [], { data: {} }))).toMatchObject({ fixed: 1 });
});

test('a report made with a baseline can be the next baseline', () => {
  const broken = (...paths: string[]) => finding('broken-link', `${prod}/`, `${paths.length} broken`, paths.map((p) => `404 ${prod}${p} "x"`));
  const unread = finding('title-missing', `${prod}/unread`);
  const second = report([broken('/1', '/2'), finding('h1-missing', `${prod}/`)], undefined, { data: { pages: [{ url: `${prod}/` }], truncated: true } });
  const filtered = applyBaseline(second, report([broken('/1'), finding('h1-missing', `${prod}/`), unread]), defaultConfig());
  expect(filtered.findings.map((f) => f.details)).toEqual([[`404 ${prod}/2 "x"`]]);
  const file = save('rolling.json', filtered);
  expect(readReport(file)).toMatchObject({ summary: { error: 2 } });
  expect(readReport(file).findings).toEqual(expect.arrayContaining(second.findings));
  expect(applyBaseline(report([...second.findings, unread]), readBaseline(file), defaultConfig()).findings).toEqual([]);
});

/** A site where a slow page changes the order of the crawl. */
async function crawlSite(origin: string, slow: string): Promise<Report> {
  const fetchImpl = (async (input: string, init: { method: string }) => {
    const path = new URL(input).pathname;
    if (path === slow) await new Promise((resolve) => setTimeout(resolve, 40));
    const canonical = `<link rel="canonical" href="${prod}${path}">`;
    const body = path === '/' ? `${canonical}<title>Home</title><a href="/a">a</a><a href="/b">b</a>`
      : path === '/a' || path === '/b' ? `<title>Same</title><h1>${path}</h1><a href="/">home</a>`
      : path === '/sitemap.xml' ? `<urlset><url><loc>${prod}/a</loc></url></urlset>` : undefined;
    return new Response(init.method === 'HEAD' ? null : (body ?? ''), { status: body ? 200 : 404, headers: { 'content-type': 'text/html' } });
  }) as unknown as typeof fetch;
  const site = await crawl(`${origin}/`, DEFAULT_CRAWL_OPTIONS, { client: new HttpClient({ fetchImpl, retries: 0 }) });
  return siteReport(site, `${origin}/`, defaultConfig());
}

test('a site that did not change has no new problem, even on a preview', async () => {
  const first = await crawlSite(prod, '/a');
  expect(first.findings.map((f) => f.rule)).toContain('duplicate-title');
  expect(applyBaseline(await crawlSite(prod, '/b'), first, defaultConfig()).findings).toEqual([]);
  const other = applyBaseline(await crawlSite(preview, '/b'), first, defaultConfig());
  expect(other.findings).toEqual([]);
  expect(other.stats['Left out, only due to the other host']).toBeGreaterThan(1);
  const { changed } = diff(save('prod.json', first), save('preview.json', await crawlSite(preview, '/b')), defaultConfig()).data!.pages as PageChanges;
  expect(changed).toEqual([]);
});

test('diff compares the pages of several hosts, and audits with crawls', () => {
  const pages = (title: string) => [{ url: `${prod}/`, title, h1: ['Hi', 'Two'] }, { url: 'https://b.com/', title: 'B' }, { title: 'no address' }];
  const several = { command: 'audit', target: `${prod}/, https://b.com/` };
  const [before, after] = [save('a.json', report([], pages('Old'), several)), save('b.json', report([], pages('New'), several))];
  expect(diff(before, after, defaultConfig()).data!.pages).toMatchObject({ changed: [{ page: '/', field: 'title', before: 'Old', after: 'New' }] });
  const crawled = save('c.json', report([], [{ url: `${prod}/`, title: 'New', h1: 'Hi' }], { data: { truncated: true, pages: [{ url: `${prod}/`, title: 'New', h1: 'Hi' }] } }));
  expect(diff(after, crawled, defaultConfig()).data!.pages).toEqual({ added: [], removed: [], changed: [], notRead: ['https://b.com/'] });
});

test('diff follows the configuration and shows changes in every readable format', () => {
  const before = save('old.json', report([], [{ url: `${prod}/`, title: 'Old' }, { url: `${prod}/gone` }]));
  const after = save('new.json', report([finding('h1-missing', `${prod}/`), finding('csp', `${prod}/`)], [{ url: `${prod}/`, title: '<b>New' }]));
  const result = diff(before, after, { ...defaultConfig(), rules: { 'h1-missing': 'off', csp: 'info' } });
  expect(result.summary).toEqual({ error: 0, warning: 0, info: 1 });
  expect(render(result, 'console', [])).toContain('/ title: Old -> <b>New');
  expect(render(result, 'markdown', [])).toContain('### Pages removed\n\n- /gone');
  expect(render(result, 'html', [])).toContain('<h2>SEO tags changed</h2><ul><li>/ title: Old -&gt; &lt;b&gt;New</li></ul>');
});

test('reads the files of PowerShell and explains the others', async () => {
  const text = JSON.stringify(report([finding('r', `${prod}/é`)]));
  const files = [`\uFEFF${text}`, Buffer.from(`\uFEFF${text}`, 'utf16le'), Buffer.from(`\uFEFF${text}`, 'utf16le').swap16()];
  for (const file of files) expect(readReport(save('encoded.json', file)).findings[0].url).toBe(`${prod}/é`);
  for (const findings of [[null], ['x'], [{ rule: 'r' }], [{ ...finding('r', 'u'), details: 'x' }]]) {
    expect(() => readReport(save('damaged.json', JSON.stringify({ ...report([]), findings })))).toThrow('is not a seobear JSON report');
  }
  const good = save('good.json', report([]));
  const compared = save('diff.json', diff(good, good, defaultConfig()));
  expect(() => readBaseline(compared)).toThrow('is the result of a comparison');
  const wrong = await runCli(['diff', good, good, '--report', 'jsn=x']);
  expect(wrong.code).toBe(2);
  expect(wrong.stdout).toBe('');
});
