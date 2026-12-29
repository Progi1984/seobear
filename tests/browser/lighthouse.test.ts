import { test, expect } from '@playwright/test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { medianRun } from '../../src/browser/lighthouse';
import { runCli } from '../helpers/cli';

test.skip(process.platform === 'win32', 'uses a shell script');

/** Directory whose node_modules contains a fake lighthouse. */
function project(script: string): string {
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  const bin = join(cwd, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'lighthouse'), `#!/usr/bin/env node\n${script}`);
  chmodSync(join(bin, 'lighthouse'), 0o755);
  return cwd;
}

const result = {
  categories: { performance: { score: 0.5, auditRefs: [{ id: 'unused-javascript' }] }, seo: { score: 1, auditRefs: [] } },
  audits: {
    'unused-javascript': { title: 'Reduce unused JavaScript', score: 0, displayValue: '90 KiB' },
    'largest-contentful-paint': { numericValue: 4000.4 },
    'network-requests': { details: { items: [
      { url: 'https://example.com/app.js', resourceType: 'Script', transferSize: 10240 },
      { url: 'https://www.googletagmanager.com/gtag/js?id=G-1', resourceType: 'Script', transferSize: 102400 },
      { url: 'https://example.com/a.css', resourceType: 'Stylesheet', transferSize: 999999 },
    ] } },
    'bootup-time': { details: { items: [{ url: 'https://www.googletagmanager.com/gtag/js?id=G-1', total: 120.4 }] } },
    'cumulative-layout-shift': { numericValue: 0.01 },
  },
};

test('fails below the minimum score and reports slow metrics', async () => {
  const cwd = project(`console.log(${JSON.stringify(JSON.stringify(result))})`);
  const args = ['lighthouse', 'https://example.com', '--runs', '1', '--format', 'json'];
  const failing = await runCli([...args, '--min-performance', '90'], { cwd });
  expect(failing.code).toBe(1);
  const findings = JSON.parse(failing.stdout).findings;
  expect(findings.map((f: { rule: string }) => f.rule)).toEqual(['lighthouse-score', 'lighthouse-vitals', 'lighthouse-audit']);
  expect(findings[1].message).toBe('LCP is 4000 ms (good: 2500 ms or less)');
  expect((await runCli([...args, '--min-performance', '50'], { cwd })).code).toBe(0);
});

test('lists every script and enforces the budget', async () => {
  const cwd = project(`console.log(${JSON.stringify(JSON.stringify(result))})`);
  const args = ['lighthouse', 'https://example.com', '--runs', '1', '--format', 'json', '--max-js'];
  const report = await runCli([...args, '100'], { cwd });
  expect(report.code).toBe(1);
  expect(JSON.parse(report.stdout).table.rows).toEqual([
    [100, 120, 'yes', 'https://www.googletagmanager.com/gtag/js?id=G-1'], [10, 0, 'no', 'https://example.com/app.js'],
  ]);
  expect((await runCli([...args, '110'], { cwd })).code).toBe(0);
});

test('the budget is not rounded, and subdomains are not third parties', async () => {
  const items = [['https://static.example.com/a.js', 102800], ['https://cdn.other.com/b.js', 0]].map(([url, transferSize]) => ({ url, transferSize, resourceType: 'Script' }));
  const page = { ...result, finalDisplayedUrl: 'https://blog.example.com/', audits: { 'network-requests': { details: { items } } } };
  const cwd = project(`console.log(${JSON.stringify(JSON.stringify(page))}); if (process.argv.some((a) => a.includes('extra-headers'))) process.exit(1)`);
  const { stdout } = await runCli(['lighthouse', 'https://blog.example.com', '--runs', '1', '--format', 'json', '--max-js', '100'], { cwd });
  const report = JSON.parse(stdout);
  expect(report.findings.map((f: { message: string }) => f.message)).toContain('100.4 KB of JavaScript (budget 100 KB)');
  expect(report.table.rows.map((r: string[]) => r[2])).toEqual(['no', 'yes']);
});

test('explains a crash with exit code 2', async () => {
  const cwd = project(`console.error('Unable to connect to Chrome'); process.exit(1)`);
  const { code, stderr } = await runCli(['lighthouse', 'https://example.com', '--runs', '1'], { cwd });
  expect(code).toBe(2);
  expect(stderr).toContain('Unable to connect to Chrome');
});

const page = (changes: object = {}) => ({ categories: { performance: { score: 0.9, auditRefs: [] } }, audits: {}, ...changes });
const measure = async (script: string, ...args: string[]) => {
  const { code, stdout, stderr } = await runCli(['lighthouse', ...args, '--format', 'json'], { cwd: project(script) });
  return { code, stderr, report: stdout ? JSON.parse(stdout) : undefined };
};
const print = (value: unknown) => `process.stdout.write(${JSON.stringify(JSON.stringify(value))})`;

test('a page that cannot be measured does not lose the others', async () => {
  const { code, stderr, report } = await measure(
    `if (process.argv[2].includes('bad')) { console.error('No answer'); process.exit(1); } ${print(page())}`,
    'https://a.com/', 'https://a.com/bad', '--runs', '1',
  );
  expect(code).toBe(2);
  expect(stderr).toContain('Lighthouse failed on https://a.com/bad (exit code 1): No answer');
  expect(report.data.pages.map((p: { url: string }) => p.url)).toEqual(['https://a.com/']);
});

test('a score that was not computed is not a zero', async () => {
  const unknown = print(page({ categories: { performance: { score: null, auditRefs: [] } } }));
  const { code, stderr, report } = await measure(unknown, 'https://a.com/', '--runs', '1', '--min-performance', '50');
  expect(code).toBe(2);
  expect(stderr).toContain('could not compute the performance score');
  expect(report.findings).toEqual([]);
  expect(report.stats['https://a.com/']).toContain('performance not computed');
  expect((await measure(unknown, 'https://a.com/', '--runs', '1')).code).toBe(0);
  const [none, low, high] = [null, 0.2, 0.8].map((score) => ({ categories: { performance: { score, auditRefs: [] } }, audits: {} }));
  expect(medianRun([none, high, none, low, high])).toBe(high);
});

test('stops a run that never ends', async () => {
  const { code, stderr } = await measure('setInterval(() => {}, 1000)', 'https://a.com/', '--timeout', '700');
  expect(code).toBe(2);
  expect(stderr).toContain('No result after 700 ms');
});

test('reads accents cut between two chunks, and says when another page was measured', async () => {
  const value = page({ finalDisplayedUrl: 'https://www.a.com/login', categories: { performance: { score: 0.5, auditRefs: [{ id: 'x' }] } }, audits: { x: { title: 'Réduire', score: 0 } } });
  const script = `const b = Buffer.from(${JSON.stringify(JSON.stringify(value))}); const cut = b.indexOf(0xc3) + 1;
    process.stdout.write(b.subarray(0, cut)); setTimeout(() => process.stdout.write(b.subarray(cut)), 100);`;
  const { report } = await measure(script, 'https://a.com/', '--runs', '1');
  expect(report.findings).toMatchObject([
    { rule: 'lighthouse-redirect', message: 'Lighthouse measured another page: https://www.a.com/login' },
    { rule: 'lighthouse-audit', details: ['performance: Réduire'] },
  ]);
  const same = await measure(print(page({ finalDisplayedUrl: 'https://www.a.com/' })), 'http://a.com', '--runs', '1');
  expect(same.report.findings).toEqual([]);
});

test('runs the script of Lighthouse without a shell', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  const cli = join(cwd, 'node_modules', 'lighthouse', 'cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'index.js'), `${print(page())}; console.error(JSON.stringify(process.argv.slice(2))); require('fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));`);
  const url = 'https://a.com/?a=1&b=$(id)|x';
  expect((await runCli(['lighthouse', url, '--runs', '1'], { cwd })).code).toBe(0);
  expect(JSON.parse(readFileSync(join(cwd, 'args.json'), 'utf8'))[0]).toBe(new URL(url).href);
});

test('refuses impossible scores and warns about credentials', async () => {
  const wrong = await measure(print(page()), 'https://a.com/', '--min-seo', '101');
  expect(wrong.code).toBe(2);
  expect(wrong.stderr).toContain('from 0 to 100');
  const { stderr } = await runCli(['lighthouse', 'https://a.com/', '--runs', '1'], { cwd: project(print(page())), env: { SEOBEAR_AUTH: 'user:secret' } });
  expect(stderr).toContain('does not receive SEOBEAR_AUTH');
  expect(stderr).not.toContain('secret');
});

test('passes the options on, and explains why Lighthouse gave up', async () => {
  const cwd = project(`require('fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
    console.log(JSON.stringify({ categories: {}, audits: {}, runtimeError: { code: 'NO_FCP', message: 'The page did not paint any content' } }))`);
  const { code, stderr } = await runCli(['lighthouse', 'https://example.com', '--runs', '1', '--desktop', '--allow-trackers'], { cwd });
  expect([code, stderr.trim()]).toEqual([2, '[ERROR] Lighthouse failed on https://example.com/: The page did not paint any content']);
  const args = JSON.parse(readFileSync(join(cwd, 'args.json'), 'utf8')) as string[];
  expect(args).toContain('--preset=desktop');
  expect(args.filter((a) => /blocked-url|extra-headers/.test(a))).toEqual([]);
});

test('says how to install Lighthouse', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  const { code, stderr } = await runCli(['lighthouse', 'https://example.com'], { cwd, env: { PATH: '' } });
  expect([code, stderr]).toEqual([2, expect.stringContaining('npm install lighthouse')]);
});
