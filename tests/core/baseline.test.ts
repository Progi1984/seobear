import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diff } from '../../src/commands/diff';
import { defaultConfig } from '../../src/core/config';
import { applyBaseline, readReport } from '../../src/core/baseline';
import type { Finding, Report } from '../../src/core/types';

const report = (origin: string, findings: Partial<Finding>[], pages: unknown[] = []): Report => ({
  tool: 'seobear', version: '1', command: 'crawl', target: `${origin}/`, generatedAt: '', stats: {},
  summary: { error: 0, warning: 0, info: 0 }, data: { pages },
  findings: findings.map((f) => ({ rule: 'r', severity: 'error', category: 'c', message: 'm', ...f, url: origin + f.url })),
});
const [prod, preview] = ['https://example.com', 'https://preview.example.com'];

test('known problems are dropped across hosts', () => {
  const result = applyBaseline(report(preview, [{ url: '/a' }, { url: '/b' }], [{ url: `${preview}/` }]), report(prod, [{ url: '/a' }, { url: '/c' }]));
  expect(result.findings.map((f) => f.url)).toEqual([`${preview}/b`]);
  expect(result.summary.error).toBe(1);
  expect(result.stats).toMatchObject({ 'New since baseline': 1, 'Fixed since baseline': 1, 'Already known': 1 });
});

test('a new element in a known problem is a regression', () => {
  const before = report(prod, [{ url: '/a', details: [`404 ${prod}/x`] }]);
  const after = report(preview, [{ url: '/a', details: [`404 ${preview}/x`, `404 ${preview}/y`] }]);
  const [finding] = applyBaseline(after, before).findings;
  expect(finding.details).toEqual([`404 ${preview}/y`]);
  expect(finding.message).toContain('1 new');
  expect(applyBaseline(before, after).findings).toEqual([]);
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
