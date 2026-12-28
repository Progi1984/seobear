import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { UsageError } from '../utils/target';

export const LIGHTHOUSE_RULES: RuleMeta[] = [
  { id: 'lighthouse-score', severity: 'error', category: 'performance', description: 'Lighthouse scores must reach the minimum requested' },
  { id: 'lighthouse-vitals', severity: 'warning', category: 'performance', description: 'Lab metrics should be in the "good" range' },
  { id: 'lighthouse-audit', severity: 'info', category: 'performance', description: 'Improvements suggested by Lighthouse' },
];

const CATEGORIES = ['performance', 'accessibility', 'best-practices', 'seo'] as const;
export type Category = (typeof CATEGORIES)[number];

/** "Good" limits for lab data. TBT stands in for INP, which needs real users. */
const VITALS: Record<string, { label: string; good: number; unit: string }> = {
  'largest-contentful-paint': { label: 'LCP', good: 2500, unit: ' ms' },
  'cumulative-layout-shift': { label: 'CLS', good: 0.1, unit: '' },
  'total-blocking-time': { label: 'TBT', good: 200, unit: ' ms' },
};

interface LighthouseResult {
  finalDisplayedUrl?: string;
  runtimeError?: { code: string; message: string };
  categories: Partial<Record<Category, { score: number | null; auditRefs: { id: string; weight: number }[] }>>;
  audits: Record<string, { id: string; title: string; score: number | null; numericValue?: number; displayValue?: string }>;
}

export interface LighthouseOptions {
  runs: number;
  desktop: boolean;
  minimum: Partial<Record<Category, number>>;
}

function findLighthouse(): string {
  const name = process.platform === 'win32' ? 'lighthouse.cmd' : 'lighthouse';
  const candidates: string[] = [];
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    candidates.push(join(dir, 'node_modules', '.bin', name));
    if (dir === dirname(dir)) break;
  }
  candidates.push(...(process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, name)));
  const found = candidates.find(existsSync);
  if (!found) throw new UsageError('Lighthouse is not installed: npm install lighthouse');
  return found;
}

async function chromePath(): Promise<string | undefined> {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  try {
    const path = (await import('playwright')).chromium.executablePath();
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

async function runOnce(binary: string, url: string, desktop: boolean, chrome?: string): Promise<LighthouseResult> {
  const args = [
    url, '--output=json', '--output-path=stdout', '--quiet', `--only-categories=${CATEGORIES.join(',')}`,
    `--chrome-flags=--headless=new${process.env.CI ? ' --no-sandbox' : ''}`,
    ...(desktop ? ['--preset=desktop'] : []),
  ];
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(binary, args, {
      env: { ...process.env, ...(chrome ? { CHROME_PATH: chrome } : {}) },
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  let result: LighthouseResult;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error(`Lighthouse failed on ${url} (exit code ${code}): ${stderr.trim().split('\n').pop() ?? ''}`);
  }
  if (result.runtimeError && result.runtimeError.code !== 'NO_ERROR') {
    throw new Error(`Lighthouse failed on ${url}: ${result.runtimeError.message}`);
  }
  return result;
}

const score = (result: LighthouseResult, category: Category) => Math.round((result.categories[category]?.score ?? 0) * 100);

/** Lab results vary: keep the run with the median performance score. */
export const medianRun = (runs: LighthouseResult[]) =>
  [...runs].sort((a, b) => score(a, 'performance') - score(b, 'performance'))[Math.floor((runs.length - 1) / 2)];

export async function lighthouse(urls: URL[], options: LighthouseOptions, config: Config): Promise<Report> {
  const binary = findLighthouse();
  const chrome = await chromePath();
  const [scoreRule, vitalsRule, auditRule] = LIGHTHOUSE_RULES;
  const findings: Finding[] = [];
  const pages: Record<string, unknown>[] = [];

  for (const { href: url } of urls) {
    const runs: LighthouseResult[] = [];
    // One at a time: parallel runs would distort each other.
    for (let i = 0; i < options.runs; i++) runs.push(await runOnce(binary, url, options.desktop, chrome));
    const result = medianRun(runs);

    const scores = Object.fromEntries(CATEGORIES.map((c) => [c, score(result, c)])) as Record<Category, number>;
    for (const category of CATEGORIES) {
      const minimum = options.minimum[category];
      if (minimum !== undefined && scores[category] < minimum) {
        findings.push(...toFindings(scoreRule, `${category} score is ${scores[category]} (minimum ${minimum})`, url, config));
      }
    }
    const vitals: Record<string, number> = {};
    for (const [id, { label, good, unit }] of Object.entries(VITALS)) {
      const value = result.audits[id]?.numericValue;
      if (value === undefined) continue;
      vitals[label] = Math.round(value * 1000) / 1000;
      if (value > good) {
        const shown = unit ? Math.round(value) : vitals[label];
        findings.push(...toFindings(vitalsRule, `${label} is ${shown}${unit} (good: ${good}${unit} or less)`, url, config));
      }
    }
    const improvements = CATEGORIES.flatMap((c) =>
      (result.categories[c]?.auditRefs ?? []).flatMap(({ id }) => {
        const audit = result.audits[id];
        const failed = audit && !VITALS[id] && audit.score !== null && audit.score < 0.9;
        return failed ? [`${c}: ${audit.title}${audit.displayValue ? ` (${audit.displayValue})` : ''}`] : [];
      }));
    if (improvements.length) {
      const details = [...new Set(improvements)];
      findings.push(...toFindings(auditRule, { message: `${details.length} possible improvement(s)`, details }, url, config));
    }
    pages.push({ url, scores, vitals, runs: runs.length });
  }

  const stats = Object.fromEntries(
    pages.map(({ url, scores }) => [
      String(url),
      CATEGORIES.map((c) => `${c} ${(scores as Record<Category, number>)[c]}`).join(', '),
    ]),
  );
  return createReport({ command: 'lighthouse', target: urls.map((u) => u.href).join(', '), findings, stats, data: { pages } }, config);
}
