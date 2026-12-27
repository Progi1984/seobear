import { test, expect } from '@playwright/test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('explains a crash with exit code 2', async () => {
  const cwd = project(`console.error('Unable to connect to Chrome'); process.exit(1)`);
  const { code, stderr } = await runCli(['lighthouse', 'https://example.com', '--runs', '1'], { cwd });
  expect(code).toBe(2);
  expect(stderr).toContain('Unable to connect to Chrome');
});
