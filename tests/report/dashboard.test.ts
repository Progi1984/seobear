import { test, expect } from '@playwright/test';
import { planReport } from '../../src/commands/plan';
import { fullReport } from '../../src/commands/siteReport';
import { applyBaseline } from '../../src/core/baseline';
import { defaultConfig } from '../../src/core/config';
import { ALL_RULES } from '../../src/core/registry';
import type { Finding, Report } from '../../src/core/types';
import { HttpClient } from '../../src/http/client';
import { toDashboard } from '../../src/report/dashboard';

const site = 'https://example.com';
const finding = (rule: string, severity: Finding['severity'], path: string): Finding => ({ rule, severity, category: 'c', url: site + path, message: `${rule} on ${path}` });
const crawl = (findings: Finding[], data: Record<string, unknown> = {}): Report => ({
  tool: 'seobear', version: '1', command: 'crawl', target: `${site}/`, generatedAt: '2026-01-02T23:00:00.000Z', stats: {},
  summary: { error: findings.filter((f) => f.severity === 'error').length, warning: 0, info: 0 }, findings,
  data: { healthScore: 90, truncated: false, pages: [{ url: `${site}/a`, pageRank: 60 }, { url: `${site}/b`, pageRank: 40 }], ...data },
});
const dashboard = (report: Report) => toDashboard(report, ALL_RULES);

test('gives whole numbers and things to do, most urgent first', () => {
  expect(dashboard(crawl([finding('h1-missing', 'warning', '/a'), finding('title-missing', 'error', '/a'), finding('title-missing', 'error', '/b')]))).toEqual({
    schema: 1, tool: 'seobear', version: '1', command: 'crawl', site: 'example.com', date: '2026-01-02', generatedAt: '2026-01-02T23:00:00.000Z', partial: false,
    metrics: { errors: 2, warnings: 0, infos: 0, pages: 2, health_score: 90 },
    todos: [
      { key: 'example.com:title-missing', rule: 'title-missing', severity: 'error', priority: 100, effort: 1, title: 'Write a title', details: 'title-missing on /a', pages: 2, examples: [`${site}/a`, `${site}/b`], possible_clicks: null },
      { key: 'example.com:h1-missing', rule: 'h1-missing', severity: 'warning', priority: expect.any(Number), effort: 1, title: 'Add an h1', details: 'h1-missing on /a', pages: 1, examples: [`${site}/a`], possible_clicks: null },
    ],
    hidden_todos: 0,
  });
});

test('stays short on large sites, and says when the crawl is partial', () => {
  const many = Array.from({ length: 30 }, (_, i) => Array.from({ length: 50 }, (_, p) => finding(`rule-${i}`, 'warning', `/${p}`))).flat();
  const result = dashboard(crawl(many, { truncated: true }));
  expect(result).toMatchObject({ partial: true, hidden_todos: 10 });
  expect(result.todos).toHaveLength(20);
  expect(result.todos[0]).toMatchObject({ pages: 50 });
  expect(result.todos[0].examples).toHaveLength(5);
});

test('keys are stable and never too long', () => {
  const long = { ...crawl([finding('title-missing', 'error', '/a')]), target: `https://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.example.com/` };
  const [{ key }] = dashboard(long).todos;
  expect(key.length).toBeLessThanOrEqual(190);
  expect(dashboard({ ...long, generatedAt: '2027-01-01T00:00:00.000Z' }).todos[0].key).toBe(key);
});

test('without a crawl there is no priority, and plan has no counts', () => {
  const audit = { ...crawl([finding('csp', 'info', '/a'), finding('title-missing', 'error', '/a')]), command: 'audit', data: undefined };
  expect(dashboard(audit).todos.map((t) => [t.rule, t.priority])).toEqual([['title-missing', null], ['csp', null]]);
  const action = { action: 'Rewrite', rule: 'low-ctr', severity: 'opportunity', effort: 1, score: 80, pages: [`${site}/a`], impressions: 9, gain: 12 };
  const plan = dashboard({ ...crawl([]), command: 'plan', data: { actions: [action] } });
  expect(plan.metrics).toEqual({});
  expect(plan.todos[0]).toMatchObject({ key: 'example.com:low-ctr', possible_clicks: 12, details: null });
});

test('a baseline leaves known problems out of the things to do', () => {
  const before = crawl([finding('h1-missing', 'warning', '/a')]);
  const now = crawl([finding('h1-missing', 'warning', '/a'), finding('title-missing', 'error', '/b')]);
  expect(dashboard(applyBaseline(now, before, defaultConfig())).todos.map((t) => t.rule)).toEqual(['title-missing']);
});

test('commands that list pages without a crawl put errors first', () => {
  const audit = { ...crawl([finding('csp', 'info', '/a'), finding('http-status', 'error', '/b')]), command: 'audit' };
  expect(dashboard(audit).todos.map((t) => [t.rule, t.priority])).toEqual([['http-status', null], ['csp', null]]);
});

test('a plan tells that its crawl is partial', () => {
  const plan = (truncated: boolean) => dashboard(planReport({ crawl: crawl([finding('h1-missing', 'warning', '/a')], { truncated }) }, 20, defaultConfig()));
  expect(plan(true)).toMatchObject({ command: 'plan', partial: true, todos: [{ rule: 'h1-missing' }] });
  expect(plan(false).partial).toBe(false);
});

test('a report puts every part in its things to do, and keeps the clicks to win with a baseline', async () => {
  const known = finding('h1-missing', 'warning', '/a');
  const lighthouse = { ...crawl([finding('lighthouse-score', 'error', '/a'), finding('lighthouse-audit', 'info', '/a')]), command: 'lighthouse', data: undefined };
  const traffic = [{ keys: [`${site}/a`], clicks: 5, impressions: 5000, ctr: 0.001, position: 2 }];
  const reportOf = async (baseline?: Report) => {
    const crawled = { report: crawl([known, finding('title-missing', 'error', '/b')]) };
    const report = await fullReport(crawled, new HttpClient(), { added: [], failures: [], lighthouse, traffic }, { baseline, testRobots: false }, defaultConfig());
    return { report, todos: dashboard(baseline ? applyBaseline(report, baseline, defaultConfig()) : report).todos };
  };
  const { report, todos } = await reportOf();
  expect(todos.map((t) => t.rule).sort()).toEqual(['h1-missing', 'lighthouse-audit', 'lighthouse-score', 'low-ctr', 'title-missing']);
  expect(todos.find((t) => t.rule === 'lighthouse-score')!.priority).toBeGreaterThan(todos.find((t) => t.rule === 'h1-missing')!.priority!);
  // The plan that people read keeps to the crawl: the other parts have their own section.
  expect(JSON.stringify(report.table)).not.toContain('Lighthouse');

  const later = await reportOf({ ...crawl([known]), command: 'report' });
  expect(later.todos.map((t) => t.rule).sort()).toEqual(['lighthouse-audit', 'lighthouse-score', 'low-ctr', 'title-missing']);
});
