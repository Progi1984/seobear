import { test, expect } from '@playwright/test';
import { parseHtml } from '../../src/page/dom';
import type { Report } from '../../src/core/types';
import { csvCell, FORMATS, render } from '../../src/report/render';

const evil = '<script>alert(1)</script> \x1b]0;pwned\x07\u009b\uffff\ud800 | "q" & ]]>';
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
  for (const format of FORMATS) {
    for (const control of ['\x1b]', '\x07', '\u009b']) expect(render(report, format, rules), format).not.toContain(control);
  }
  expect(JSON.parse(render(report, 'json', rules)).findings[0].message).toBe(evil);
  expect(render(report, 'junit', rules)).not.toMatch(/[\uffff\p{Cs}]/u);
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

test('SARIF tells sites apart, but not a preview from production', () => {
  const results = (target: string, ...urls: string[]) =>
    JSON.parse(render({ ...report, target, findings: urls.map((url) => ({ ...report.findings[1], url })) }, 'sarif', rules)).runs[0].results
      .map((r: { locations: { physicalLocation: { artifactLocation: { uri: string } } }[]; partialFingerprints: { seobear: string } }) =>
        [r.locations[0].physicalLocation.artifactLocation.uri, r.partialFingerprints.seobear]);
  const [a, b] = results('https://a.com/, https://b.com:81/', 'https://www.a.com/', 'https://b.com:81/');
  expect([a[0], b[0]]).toEqual(['index', 'b.com_81/index']);
  expect(a[1]).not.toBe(b[1]);
  expect(results('https://preview.a.com/', 'https://preview.a.com/')).toEqual([a]);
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

test('long lists are cut, and say how much is left', () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ rule: 'csp', severity: 'info' as const, category: 'security', url: `https://example.com/${i}`, message: 'm' }));
  const part = { title: 'Part', intro: 'Intro.', stats: { Rows: 1 }, hidden: 7, table: { columns: ['page'], rows: [['x'.repeat(100)]] } };
  const long: Report = { ...report, findings: many, sections: [part, { title: 'Empty', intro: '', stats: {} }, { title: 'Failed', intro: '', stats: {}, error: 'Refused' }] };
  const text = render(long, 'console', rules);
  expect(text).toContain('... and 115 more');
  expect(text).toContain('... and 7 more');
  expect(text).toContain(`${'x'.repeat(79)}…`);
  expect(text).toContain('Nothing to report.');
  expect(render(long, 'markdown', rules)).toContain('... and 7 more.');
  const html = render(long, 'html', rules);
  expect(html).toContain('... and 20 more, listed in the JSON report.');
  expect(html).toContain('<p>... and 7 more.</p>');
  expect(html).toContain('Refused');
  expect(render({ ...long, findings: [] }, 'markdown', rules)).toContain('No problem found.');
});

test('CSV gives the table of a report, SARIF a place to findings without URL', () => {
  expect(render({ ...report, table: { columns: ['keyword', 'clicks'], rows: [['a, b', 3]] } }, 'csv', rules)).toBe('keyword,clicks\n"a, b",3\n');
  const sarif = JSON.parse(render({ ...report, findings: [{ ...report.findings[0], url: 'Googlebot' }] }, 'sarif', rules));
  expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('index');
});
