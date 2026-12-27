import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diff } from '../../src/commands/diff';
import { defaultConfig } from '../../src/core/config';
import { applyBaseline, readBaseline, readReport } from '../../src/core/baseline';
import type { Finding, Report } from '../../src/core/types';

const report = (origin: string, findings: Partial<Finding>[], pages: unknown[] = []): Report => ({
  tool: 'seobear', version: '1', command: 'crawl', target: `${origin}/`, generatedAt: '', stats: {},
  summary: { error: 0, warning: 0, info: 0 }, data: { pages },
  findings: findings.map((f) => ({ rule: 'r', severity: 'error', category: 'c', message: 'm', ...f, url: origin + f.url })),
});
const [prod, preview] = ['https://example.com', 'https://preview.example.com'];

test('known problems are dropped across hosts', () => {
  const result = applyBaseline(report(preview, [{ url: '/a' }, { url: '/b' }], [{ url: `${preview}/` }]), report(prod, [{ url: '/a' }, { url: '/c' }]), defaultConfig());
  expect(result.findings.map((f) => f.url)).toEqual([`${preview}/b`]);
  expect(result.summary.error).toBe(1);
  expect(result.stats).toMatchObject({ 'New since baseline': 1, 'Fixed since baseline': 1, 'Already known': 1 });
});

test('a new element in a known problem is a regression', () => {
  const before = report(prod, [{ url: '/a', details: [`404 ${prod}/x`] }]);
  const after = report(preview, [{ url: '/a', details: [`404 ${preview}/x`, `404 ${preview}/y`] }]);
  const [finding] = applyBaseline(after, before, defaultConfig()).findings;
  expect(finding.details).toEqual([`404 ${preview}/y`]);
  expect(finding.message).toContain('1 new');
  expect(applyBaseline(before, after, defaultConfig()).findings).toEqual([]);
});

test('diff lists page changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  const write = (name: string, value: unknown) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  const before = write('a.json', report(prod, [], [
    { url: `${prod}/`, title: 'Old', canonical: `${prod}/` }, { url: `${prod}/gone`, title: 'x' },
  ]));
  const after = write('b.json', report(preview, [], [
    { url: `${preview}/`, title: 'New', canonical: `${preview}/` }, { url: `${preview}/new`, title: 'x' },
  ]));
  expect(diff(before, after, defaultConfig()).data!.pages).toEqual({
    added: ['/new'],
    removed: ['/gone'],
    changed: [{ page: '/', field: 'title', before: 'Old', after: 'New' }],
  });
  expect(() => readReport(write('c.json', {}))).toThrow('not a seobear JSON report');
});

test('diff reports the tags that a page lost', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  const write = (name: string, pages: unknown[]) => {
    writeFileSync(join(dir, name), JSON.stringify(report(prod, [], pages)));
    return join(dir, name);
  };
  const full = { status: 200, structuredData: ['Offer', 'Product'], hreflang: ['en', 'fr'], openGraph: ['title'] };
  const before = write('a.json', [{ url: `${prod}/a`, ...full }, { url: `${prod}/b`, ...full }, { url: `${prod}/c`, ...full }, { url: `${prod}/old` }]);
  const after = write('b.json', [
    { url: `${prod}/a`, ...full, structuredData: ['Product'], hreflang: ['en'] },
    { url: `${prod}/b`, ...full, openGraph: ['image', 'title'] },
    { url: `${prod}/c`, status: 500, structuredData: [], hreflang: [], openGraph: [] },
    { url: `${prod}/old`, ...full },
  ]);
  const result = diff(before, after, defaultConfig());
  expect(result.findings).toMatchObject([{ rule: 'signal-lost', url: `${prod}/a`, details: ['structured data: Offer', 'hreflang: fr'] }]);
  expect(result.summary.warning).toBe(1);
  expect(diff(before, after, { ...defaultConfig(), rules: { 'signal-lost': 'off' } }).findings).toEqual([]);
});

test('tags that one of the runs could not see are not lost', () => {
  const tags = { status: 200, structuredData: ['Product'], hreflang: ['fr'], openGraph: ['title'] };
  const none = { status: 200, structuredData: [], hreflang: [], openGraph: [] };
  const lost = (before: Report, after: Report) => {
    const { findings, stats } = applyBaseline(after, before, defaultConfig());
    return [findings.map((f) => f.details), stats['Pages with tags that cannot be compared']];
  };
  const of = (page: object, data: object = {}, origin = prod): Report => {
    const made = report(origin, [], [{ url: `${origin}/a`, ...page }]);
    return { ...made, data: { ...made.data, ...data } };
  };
  const all = ['structured data: Product', 'hreflang: fr', 'Open Graph: title'];
  const withoutLanguages = all.filter((d) => !d.startsWith('hreflang'));
  expect(lost(of(tags), of(none))).toEqual([[all], undefined]);
  expect(lost(of({ ...tags, rendered: true }), of(none))).toEqual([[], 1]);
  // Only the languages of the sitemap depend on it.
  const down = { unreadSitemaps: [`${prod}/sitemap.xml`] };
  expect(lost(of(tags), of(none, down))).toEqual([[all], undefined]);
  expect(lost(of(tags, { sitemapLanguages: true }), of(none))).toEqual([[all], undefined]);
  expect(lost(of(tags, { sitemapLanguages: true }), of(none, down))).toEqual([[withoutLanguages], 1]);
  expect(lost(of(tags, { sitemapLanguages: true }), of(none, {}, preview))).toEqual([[withoutLanguages], 1]);
  expect(lost(of(tags, { sitemapLanguages: true }), { ...of(none), command: 'audit' })).toEqual([[withoutLanguages], 1]);
});

test('a baseline reports lost tags once, in order and with the configuration', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'seobear-')), 'b.json');
  const before = report(prod, [], [{ url: `${prod}/a`, structuredData: ['Product'] }]);
  const after = report(prod, [{ url: '/a', severity: 'info' }], [{ url: `${prod}/a`, structuredData: [] }]);
  const compared = applyBaseline(after, before, defaultConfig());
  expect(compared.findings.map((f) => f.rule)).toEqual(['signal-lost', 'r']);
  expect(compared.summary).toEqual({ error: 0, warning: 1, info: 1 });
  expect(applyBaseline(after, before, { ...defaultConfig(), ignore: [{ rule: 'signal-lost' }] }).findings.map((f) => f.rule)).toEqual(['r']);
  writeFileSync(file, JSON.stringify(compared));
  expect(applyBaseline(after, readBaseline(file), defaultConfig())).toMatchObject({ findings: [], stats: { 'Fixed since baseline': 0 } });
});
