import { test, expect } from '@playwright/test';
import { defaultConfig } from '../../src/core/config';
import { createReport } from '../../src/core/report';
import { SITE_RULES } from '../../src/crawl/rules';
import { render } from '../../src/report/render';
import { siteFrom } from '../helpers/site';
import { atMost } from '../helpers/project';

const COUNT = 40_000;
const url = (i: number) => `https://example.com/${i}`;
/** Time of a task, in milliseconds. */
function timeOf(task: () => void): number {
  const start = performance.now();
  task();
  return performance.now() - start;
}

test('a problem found on every page is displayed quickly', () => {
  const findings = Array.from({ length: COUNT }, (_, i) => ({ rule: 'title-missing', severity: 'error' as const, category: 'content', url: url(i), message: 'No title' }));
  const report = createReport({ command: 'crawl', target: url(0), findings, stats: {} }, defaultConfig());
  let text = '';
  expect(timeOf(() => (text = render(report, 'console', [])))).toBeLessThan(atMost(2000));
  expect(text).toMatch(new RegExp(`title-missing.*\\(${COUNT}\\)`));
});

test('a title shared by every page is found quickly', () => {
  const site = siteFrom({ '/': '<title>Same</title>' });
  const [page] = site.pages.values();
  site.pages = new Map(Array.from({ length: COUNT }, (_, i) => [url(i), { ...page, url: url(i) }]));
  const rule = SITE_RULES.find((r) => r.id === 'duplicate-title')!;
  let issues: unknown;
  expect(timeOf(() => (issues = rule.check(site, defaultConfig().thresholds)))).toBeLessThan(atMost(2000));
  expect(issues).toMatchObject([{ message: `${COUNT} pages share the same title` }]);
});
