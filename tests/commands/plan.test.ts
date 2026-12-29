import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPlan, planReport } from '../../src/commands/plan';
import { SITE_RULES } from '../../src/crawl/rules';
import { ADVICE } from '../../src/core/advice';
import { defaultConfig } from '../../src/core/config';
import { PAGE_RULES } from '../../src/page/rules';
import { render } from '../../src/report/render';
import { Crux } from '../../src/api/crux';
import { fieldData } from '../../src/cli/insight';
import { fakeApi, withEnv } from '../helpers/api';
import { runCli } from '../helpers/cli';
import { ALL_RULES, RULE_IDS } from '../../src/core/registry';
import type { Finding, Report } from '../../src/core/types';
import { atMost } from '../helpers/project';

const u = (path: string) => `https://a.com${path}`;
const finding = (rule: string, severity: Finding['severity'], url: string): Finding => ({ rule, severity, url, category: 'c', message: 'm' });
const crawl = (findings: Finding[]) =>
  ({ tool: 'seobear', command: 'crawl', target: u('/'), findings, data: { pages: [{ url: u('/'), pageRank: 60 }, { url: u('/popular'), pageRank: 5 }, { url: u('/quiet'), pageRank: 35 }] } }) as unknown as Report;
const row = (path: string, impressions: number, position: number, ctr: number) => ({ keys: [u(path)], impressions, position, ctr, clicks: impressions * ctr });

test('advice only names existing rules', () => {
  expect(Object.keys(ADVICE).filter((id) => !RULE_IDS.has(id))).toEqual([]);
  expect([...PAGE_RULES, ...SITE_RULES].map((r) => r.id).filter((id) => !ADVICE[id])).toEqual([]);
});

test('traffic changes the priorities', () => {
  const report = crawl([finding('title-missing', 'error', u('/quiet')), finding('h1-missing', 'warning', u('/popular'))]);
  expect(buildPlan({ crawl: report }).map((a) => a.rule)).toEqual(['title-missing', 'h1-missing']);
  const traffic = [row('/popular', 10_000, 1, 0.28), row('/quiet', 10, 50, 0)];
  expect(buildPlan({ crawl: report, traffic }).map((a) => a.rule)).toEqual(['h1-missing', 'title-missing']);
});

test('adds opportunities with an estimated gain', () => {
  const actions = buildPlan({ crawl: crawl([]), traffic: [row('/popular', 1000, 2, 0.02), row('/quiet', 1000, 8, 0.03)] });
  expect(actions.map((a) => [a.rule, a.pages[0], a.gain])).toEqual([['low-ctr', u('/popular'), 130], ['near-top', u('/quiet'), 45]]);
});

test('a site-wide problem outweighs a minor page, and other reports are refused', () => {
  const actions = buildPlan({ crawl: crawl([finding('soft-404', 'error', 'https://a.com'), finding('h1-missing', 'warning', u('/popular'))]) });
  expect(actions[0].rule).toBe('soft-404');
  expect(() => buildPlan({ crawl: { ...crawl([]), command: 'audit' } })).toThrow('crawl command');
});

test('pages that left Google are not forgotten', () => {
  const report = crawl([finding('noindex', 'warning', u('/')), finding('h1-missing', 'warning', u('/popular'))]);
  expect(buildPlan({ crawl: report, traffic: [row('/popular', 5000, 30, 0)] }).map((a) => a.rule)).toEqual(['noindex', 'h1-missing']);
});

test('a dead URL weighs as much as a page, not as the whole site', () => {
  const pages = Array.from({ length: 50 }, (_, i) => ({ url: u(`/${i}`), pageRank: 2 }));
  const report = { ...crawl([finding('sitemap-url', 'warning', u('/gone')), ...pages.slice(0, 20).map((p) => finding('description-missing', 'warning', p.url))]), data: { pages: [...pages, null] } } as unknown as Report;
  expect(buildPlan({ crawl: report }).map((a) => a.rule)).toEqual(['description-missing', 'sitemap-url']);
});

test('the addresses of a page are added up', () => {
  const report = crawl([finding('h1-missing', 'warning', u('/popular'))]);
  const traffic = [row('/popular/', 900, 5, 0), row('/popular', 1, 9, 0), row('/popular#part', 500, 5, 0)];
  const plan = planReport({ crawl: report, traffic }, 9, defaultConfig());
  expect((plan.data!.actions as { rule: string; impressions: number }[]).find((a) => a.rule === 'h1-missing')!.impressions).toBe(901);
  expect(plan.stats['Pages weighted by']).toBe('Search Console impressions of a.com');
});

test('compares a preview or www with production, and says when nothing matches', () => {
  const report = crawl([finding('h1-missing', 'warning', u('/popular'))]);
  const from = (origin: string, path = '/popular') => {
    const { stats, table } = planReport({ crawl: report, traffic: [{ ...row('/', 50, 30, 0), keys: [origin + path] }] }, 9, defaultConfig());
    return [stats['Pages weighted by'], table!.rows[0][4]];
  };
  expect(from('https://www.a.com')).toEqual(['Search Console impressions of a.com', 50]);
  expect(from('https://production.com')).toEqual(['Search Console impressions of production.com', 50]);
  expect(from('https://other.com', '/x')).toEqual(['internal PageRank, no crawled page is in this Search Console property', 0]);
});

test('the plan follows the configuration, and fails like the crawl', () => {
  const report = { ...crawl([finding('title-missing', 'error', u('/')), finding('title-missing', 'error', u('/quiet')), finding('csp', 'info', u('/')), finding('h1-missing', 'warning', u('/quiet'))]), stats: {} };
  report.data!.truncated = true;
  const plan = planReport({ crawl: report }, 9, { ...defaultConfig(), rules: { csp: 'off' }, ignore: [{ rule: 'h1-missing' }] });
  expect(plan.findings).toMatchObject([{ rule: 'title-missing', severity: 'error', url: u('/'), message: 'Write a title', details: [u('/'), u('/quiet')] }]);
  expect(plan.stats).toMatchObject({ 'Problems in the crawl': '2 error(s), 0 warning(s), 0 info', Crawl: 'partial, other pages may have problems too' });
  expect(render(plan, 'junit', ALL_RULES)).toContain('<failure type="error"');
  expect(render(plan, 'console', ALL_RULES).match(/Write a title/g)).toHaveLength(1);
});

test('plan checks its files before anything else', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  writeFileSync(join(cwd, 'crawl.json'), JSON.stringify(crawl([finding('title-missing', 'error', u('/'))])));
  const run = (...args: string[]) => runCli(['plan', ...args], { cwd, env: { CRUX_API_KEY: 'x' } });
  expect((await run('https://a.com', '--crawl', 'nope.json', '--crux')).stderr).toContain('Cannot read nope.json');
  const other = await run('https://b.com', '--crawl', 'crawl.json');
  expect([other.code, other.stderr]).toEqual([2, expect.stringContaining('is the crawl of https://a.com/, not of b.com')]);
  expect((await run('https://www.a.com', '--crawl', 'crawl.json')).code).toBe(1);
  expect((await run('a.com', '--crawl', 'crawl.json', '--fail-on', 'never')).code).toBe(0);
});

test('a large crawl is planned quickly', () => {
  const startedAt = Date.now();
  buildPlan({ crawl: crawl(Array.from({ length: 40_000 }, (_, i) => finding('image-alt', 'warning', u(`/${i}`)))) });
  expect(Date.now() - startedAt).toBeLessThan(atMost(3000));
});

test('field data: its absence is said, and an error does not lose the plan', async () => {
  const read = async (answer: unknown) => {
    const { calls, fetchImpl } = fakeApi(() => answer);
    const result = await withEnv({ CRUX_API_KEY: 'k' }, async () => fieldData(new Crux({ fetchImpl, retries: 0 }), 'https://www.a.com', defaultConfig()));
    expect(calls[0].body.origin).toBe('https://www.a.com');
    return result;
  };
  const metrics = (p75: number) => ({ record: { metrics: { largest_contentful_paint: { percentiles: { p75 } } } } });
  expect(await read(new Response('{}', { status: 404 }))).toMatchObject({ vitals: [], vitalsStatus: 'not enough visitors to have data (https://www.a.com)' });
  expect(await read(metrics(1000))).toMatchObject({ vitals: [], vitalsStatus: 'good (https://www.a.com)' });
  expect(await read(metrics(5000))).toMatchObject({ vitals: [{ rule: 'crux-poor' }], vitalsStatus: '1 to improve (https://www.a.com)' });
  expect((await read(new Response('{}', { status: 403 }))).failures).toEqual([expect.stringContaining('403')]);
});
