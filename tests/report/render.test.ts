import { test, expect } from '@playwright/test';
import { parseHtml } from '../../src/page/dom';
import type { Report } from '../../src/core/types';
import { csvCell, FORMATS, render } from '../../src/report/render';

const evil = '<script>alert(1)</script> \x1b]0;pwned\x07 | "q" & ]]>';
const report: Report = {
  tool: 'seobear', version: '1', command: 'audit', target: 'https://example.com/', generatedAt: '2026-01-01T00:00:00Z',
  summary: { error: 1, warning: 0, info: 1 }, stats: { Pages: 1 },
  findings: [
    { rule: 'title-length', severity: 'error', category: 'content', url: 'https://example.com/a?b=1', message: evil, details: [evil] },
    { rule: 'csp', severity: 'info', category: 'security', url: 'https://example.com/', message: 'm' },
  ],
};
const rules = [{ id: 'title-length', severity: 'error' as const, category: 'content', description: 'd' }];

test('page content cannot inject markup or control characters', () => {
  for (const format of FORMATS.filter((f) => f !== 'json' && f !== 'csv')) {
    expect(render(report, format, rules), format).not.toContain('\x1b]0;');
  }
  expect(parseHtml(render(report, 'html', rules)).elements.filter((e) => e.tagName === 'script')).toHaveLength(0);
  expect(render(report, 'markdown', rules)).not.toContain('<script>');
});

test('JUnit is well formed and only counts errors and warnings as failures', () => {
  const xml = render(report, 'junit', rules);
  expect(xml.match(/<testcase /g)).toHaveLength(2);
  expect(xml.match(/<failure /g)).toHaveLength(1);
  expect(xml).toContain('message="&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(xml).not.toContain(' & ');
});

test('SARIF uses relative locations and valid levels', () => {
  const [run] = JSON.parse(render(report, 'sarif', rules)).runs;
  expect(run.results.map((r: { level: string }) => r.level)).toEqual(['error', 'note']);
  expect(run.results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('a?b=1');
});

test('CSV cells cannot be formulas', () => {
  expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
  expect(csvCell(-3)).toBe('-3');
});

test('an empty report is valid in every format', () => {
  const empty = { ...report, findings: [] };
  for (const format of FORMATS) expect(render(empty, format, rules).length).toBeGreaterThan(0);
  expect(render(empty, 'junit', rules)).toContain('failures="0"');
});
