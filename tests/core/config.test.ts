import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, matchesPattern } from '../../src/core/config';
import { RULE_IDS } from '../../src/core/registry';
import { createReport, shouldFail, toFindings } from '../../src/core/report';

const load = (config: unknown) => {
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  writeFileSync(join(cwd, 'seobear.config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return loadConfig(undefined, RULE_IDS, cwd);
};

test('uses defaults without a file', () => {
  expect(loadConfig(undefined, RULE_IDS, tmpdir()).failOn).toBe('error');
});

test('rejects mistakes with a clear message', () => {
  expect(() => load('{')).toThrow('invalid JSON');
  expect(() => load({ rule: {} })).toThrow('unknown option "rule"');
  expect(() => load({ rules: { titel: 'off' } })).toThrow('unknown rule "titel"');
  expect(() => load({ rules: { csp: 'fatal' } })).toThrow('off, error, warning or info');
  expect(() => load({ thresholds: { titleMax: '3' } })).toThrow('positive number');
  expect(() => load({ thresholds: { constructor: 3 } })).toThrow('unknown threshold');
  for (const entry of [{}, 'csp', { rule: 'csp', urls: 'https://a.com/*' }, { rule: 'csp', url: 5 }]) {
    expect(() => load({ ignore: [entry] })).toThrow('each ignore entry needs');
  }
  expect(() => load({ ignore: [{ rule: 'cps' }] })).toThrow('unknown rule "cps"');
  expect(() => load({ headers: { a: '${SEOBEAR_UNSET}' } })).toThrow('SEOBEAR_UNSET is not set');
  expect(() => loadConfig('nope.json', RULE_IDS)).toThrow('not found');
});

test('applies severities, ignores and the failure threshold', () => {
  const config = load({ rules: { csp: 'error', hsts: 'off' }, ignore: [{ url: 'https://a.com/old/*' }] });
  const rule = (id: string) => ({ id, severity: 'info' as const, category: 'c', description: '' });
  const findings = [
    ...toFindings(rule('csp'), 'x', 'https://a.com/', config),
    ...toFindings(rule('csp'), 'x', 'https://a.com/old/1', config),
    ...toFindings(rule('hsts'), 'x', 'https://a.com/', config),
  ];
  const report = createReport({ command: 'audit', target: 't', stats: {}, findings }, config);
  expect(report.summary).toEqual({ error: 1, warning: 0, info: 0 });
  expect(shouldFail(report.findings, 'error')).toBe(true);
  expect(shouldFail(report.findings, 'never')).toBe(false);
  expect(shouldFail([], 'info')).toBe(false);
});

test('patterns are literal except for *', () => {
  expect(matchesPattern('https://a.com/*?x=1', 'https://a.com/b?x=1')).toBe(true);
  expect(matchesPattern('https://a.com/', 'https://aXcom/')).toBe(false);
});

test('accepts a complete file', () => {
  const file = {
    failOn: 'warning', thresholds: { titleMax: 70 }, headers: { Authorization: 'Bearer ${SEOBEAR_TEST_TOKEN}' },
    blockTrackers: ['https://stats.a.com/*'], crawl: { maxPages: 10, exclude: ['*/tag/*'] },
  };
  process.env.SEOBEAR_TEST_TOKEN = 'secret';
  try {
    expect(load(file)).toMatchObject({ ...file, headers: { Authorization: 'Bearer secret' } });
  } finally {
    delete process.env.SEOBEAR_TEST_TOKEN;
  }
});

test('checks the type of every option', () => {
  const mistakes: [config: unknown, message: string][] = [
    [[], 'expected an object'], [{ failOn: 'fatal' }, 'failOn must be one of'], [{ rules: [] }, 'rules must be an object'],
    [{ thresholds: 3 }, 'thresholds must be an object'], [{ thresholds: { titel: 3 } }, 'unknown threshold "titel"'], [{ thresholds: { titleMax: -1 } }, 'positive number'],
    [{ ignore: {} }, 'ignore must be an array'], [{ ignore: [{ page: 'x' }] }, 'needs a "rule" and/or a "url"'],
    [{ headers: 'x' }, 'headers must be an object'], [{ headers: { a: 1 } }, 'header "a" must be a string'], [{ blockTrackers: 'x' }, 'blockTrackers must be a list'],
    [{ crawl: 3 }, 'crawl must be an object'], [{ crawl: { maxPages: 1.5 } }, 'crawl.maxPages must be a positive integer'],
    [{ crawl: { include: '/blog' } }, 'crawl.include must be a list'], [{ crawl: { pages: 3 } }, 'unknown option "crawl.pages"'],
    [{ crawl: { sample: 'yes' } }, 'crawl.sample must be true or false'],
  ];
  for (const [config, message] of mistakes) expect(() => load(config), JSON.stringify(config)).toThrow(message);
});
