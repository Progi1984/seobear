import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { siteDomain } from '../utils/domain';
import { isNonEmpty, type NonEmpty } from '../utils/group';
import { UsageError } from '../utils/target';
import { findPlaywright } from './playwright';

export const LIGHTHOUSE_RULES = [
  { id: 'lighthouse-score', severity: 'error', category: 'performance', description: 'Lighthouse scores must reach the minimum requested' },
  { id: 'lighthouse-vitals', severity: 'warning', category: 'performance', description: 'Lab metrics should be in the "good" range' },
  { id: 'lighthouse-redirect', severity: 'warning', category: 'performance', description: 'Lighthouse must measure the page requested, not another one' },
  { id: 'lighthouse-js-budget', severity: 'error', category: 'performance', description: 'JavaScript must stay within the budget requested' },
  { id: 'lighthouse-audit', severity: 'info', category: 'performance', description: 'Improvements suggested by Lighthouse' },
] as const satisfies readonly RuleMeta[];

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
  audits: Record<string, { id: string; title: string; score: number | null; numericValue?: number; displayValue?: string; details?: { items?: Record<string, unknown>[] } }>;
}

export const LIGHTHOUSE_TIMEOUT_MS = 180_000;

export interface LighthouseOptions {
  runs: number;
  /** For each run. */
  timeoutMs: number;
  desktop: boolean;
  /** Largest weight of JavaScript, in KB. */
  maxJsKb?: number;
  /** URL patterns that Chrome must not load. */
  blocked: string[];
  minimum: Partial<Record<Category, number>>;
}

/** Program and first arguments. On Windows, commands only run through a shell, which would interpret the "&" of URLs. */
function findLighthouse(): NonEmpty<string> {
  const script = join('node_modules', 'lighthouse', 'cli', 'index.js');
  const parents: string[] = [];
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    parents.push(dir);
    if (dir === dirname(dir)) break;
  }
  const folders = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const candidates: NonEmpty<string>[] = [
    ...parents.flatMap((dir): NonEmpty<string>[] => [[process.execPath, join(dir, script)], [join(dir, 'node_modules', '.bin', 'lighthouse')]]),
    // On Windows, global packages are next to their commands.
    ...folders.flatMap((dir): NonEmpty<string>[] => [[process.execPath, join(dir, script)], [join(dir, 'lighthouse')]]),
  ].filter((command) => command.length > 1 || process.platform !== 'win32');
  const found = candidates.find((command) => existsSync(command.at(-1) ?? ''));
  if (!found) throw new UsageError('Lighthouse is not installed: npm install lighthouse');
  return found;
}

async function chromePath(): Promise<string | undefined> {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  try {
    const path = (await findPlaywright())?.chromium.executablePath();
    return path && existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

async function runOnce(
  [program, ...first]: NonEmpty<string>, url: string, { desktop, timeoutMs, blocked }: LighthouseOptions, chrome?: string,
): Promise<LighthouseResult> {
  const args = [
    ...first, url, '--output=json', '--output-path=stdout', '--quiet', `--only-categories=${CATEGORIES.join(',')}`,
    `--chrome-flags=--headless=new${process.env.CI ? ' --no-sandbox' : ''}`,
    ...(desktop ? ['--preset=desktop'] : []),
    ...blocked.map((pattern) => `--blocked-url-patterns=${pattern}`),
  ];
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(program, args, {
      env: { ...process.env, ...(chrome ? { CHROME_PATH: chrome } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    // Lighthouse closes Chrome when it is interrupted, not when it is killed.
    let kill: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      stderr += `\nNo result after ${timeoutMs} ms`;
      child.kill('SIGINT');
      kill = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const stopTimers = () => [timer, kill].forEach(clearTimeout);
    child.on('error', (error) => {
      stopTimers();
      reject(error);
    });
    child.on('close', (code) => {
      stopTimers();
      resolve({ code, stdout, stderr });
    });
  });
  let result: LighthouseResult;
  try {
    result = JSON.parse(stdout) as LighthouseResult;
  } catch {
    throw new Error(`Lighthouse failed on ${url} (exit code ${code}): ${stderr.trim().split('\n').pop() ?? ''}`);
  }
  if (result.runtimeError && result.runtimeError.code !== 'NO_ERROR') {
    throw new Error(`Lighthouse failed on ${url}: ${result.runtimeError.message}`);
  }
  return result;
}

/** Null when Lighthouse could not compute it: this is not a zero. */
function score(result: LighthouseResult, category: Category): number | null {
  const value = result.categories[category]?.score;
  return typeof value === 'number' ? Math.round(value * 100) : null;
}

/** Lab results vary: keep the run with the median performance score. */
export function medianRun(runs: NonEmpty<LighthouseResult>): LighthouseResult {
  const scored = runs.filter((run) => score(run, 'performance') !== null);
  const usable = isNonEmpty(scored) ? scored : runs;
  return [...usable].sort((a, b) => (score(a, 'performance') ?? 0) - (score(b, 'performance') ?? 0))[Math.floor((usable.length - 1) / 2)] ?? usable[0];
}

export interface Script {
  url: string;
  bytes: number;
  /** Main thread time. Lighthouse leaves out the scripts that cost almost nothing. */
  cpuMs: number;
  thirdParty: boolean;
}

/** Every script loaded by the page, trackers included, heaviest first. */
export function loadedScripts(result: LighthouseResult, pageUrl: string): Script[] {
  const items = (id: string) => result.audits[id]?.details?.items ?? [];
  const cpu = new Map(items('bootup-time').map((i) => [String(i.url), Number(i.total) || 0]));
  const site = siteDomain(new URL(result.finalDisplayedUrl ?? pageUrl).hostname);
  const scripts = new Map<string, Script>();
  for (const item of items('network-requests')) {
    const url = String(item.url);
    if (item.resourceType !== 'Script' || !/^https?:/.test(url)) continue;
    scripts.set(url, {
      url,
      bytes: (scripts.get(url)?.bytes ?? 0) + (Number(item.transferSize) || 0),
      cpuMs: Math.round(cpu.get(url) ?? 0),
      thirdParty: siteDomain(new URL(url).hostname) !== site,
    });
  }
  return [...scripts.values()].sort((a, b) => b.bytes - a.bytes);
}

/** Address without its host: going to HTTPS or to www is not another page. */
const pathOf = (url: string) => (URL.canParse(url) ? new URL(url).pathname.replace(/\/$/, '') + new URL(url).search : url);

export interface LighthouseOutcome {
  report: Report;
  /** Pages that could not be measured. */
  failures: string[];
}

export async function lighthouse(urls: URL[], options: LighthouseOptions, config: Config): Promise<LighthouseOutcome> {
  const command = findLighthouse();
  const chrome = await chromePath();
  const [scoreRule, vitalsRule, redirectRule, budgetRule, auditRule] = LIGHTHOUSE_RULES;
  const findings: Finding[] = [];
  const pages: Record<string, unknown>[] = [];
  const rows: (string | number)[][] = [];
  const failures: string[] = [];

  for (const { href: url } of urls) {
    const runs: LighthouseResult[] = [];
    // One at a time: parallel runs would distort each other.
    let problem = '';
    for (let i = 0; i < options.runs; i++) {
      try {
        runs.push(await runOnce(command, url, options, chrome));
      } catch (error) {
        problem = (error as Error).message;
        // A page that never works would take the time of every run.
        if (!runs.length) break;
      }
    }
    if (!isNonEmpty(runs)) {
      failures.push(problem);
      continue;
    }
    const result = medianRun(runs);

    const scores = Object.fromEntries(CATEGORIES.map((c) => [c, score(result, c)])) as Record<Category, number | null>;
    for (const category of CATEGORIES) {
      const minimum = options.minimum[category];
      const value = scores[category];
      if (minimum === undefined) continue;
      if (value === null) failures.push(`Lighthouse could not compute the ${category} score of ${url}`);
      else if (value < minimum) findings.push(...toFindings(scoreRule, `${category} score is ${value} (minimum ${minimum})`, url, config));
    }
    const measured = result.finalDisplayedUrl ?? url;
    if (pathOf(measured) !== pathOf(url)) findings.push(...toFindings(redirectRule, `Lighthouse measured another page: ${measured}`, url, config));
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
    const scripts = loadedScripts(result, url);
    const sum = (list: Script[]) => Math.round(list.reduce((total, s) => total + s.bytes, 0) / 1024);
    const javascript = { files: scripts.length, kb: sum(scripts), thirdPartyKb: sum(scripts.filter((s) => s.thirdParty)) };
    const exactKb = scripts.reduce((total, s) => total + s.bytes, 0) / 1024;
    if (options.maxJsKb !== undefined && exactKb > options.maxJsKb) {
      const details = scripts.map((s) => `${Math.round(s.bytes / 1024)} KB ${s.url}`);
      findings.push(...toFindings(budgetRule, { message: `${Math.ceil(exactKb * 10) / 10} KB of JavaScript (budget ${options.maxJsKb} KB)`, details }, url, config));
    }
    for (const s of scripts) rows.push([Math.round(s.bytes / 1024), s.cpuMs, s.thirdParty ? 'yes' : 'no', s.url, ...(urls.length > 1 ? [url] : [])]);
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
    pages.push({ url, measured, scores, vitals, javascript, scripts, runs: runs.length });
  }

  const stats = Object.fromEntries(
    pages.map(({ url, scores, javascript }) => [
      String(url),
      [
        ...CATEGORIES.map((c) => `${c} ${(scores as Record<Category, number | null>)[c] ?? 'not computed'}`),
        `${(javascript as { kb: number }).kb} KB of JavaScript (${(javascript as { thirdPartyKb: number }).thirdPartyKb} KB from third parties)`,
      ].join(', '),
    ]),
  );
  const table = { columns: ['KB', 'CPU ms', 'third party', 'script', ...(urls.length > 1 ? ['page'] : [])], rows };
  const report = createReport({ command: 'lighthouse', target: urls.map((u) => u.href).join(', '), findings, stats, table, data: { pages } }, config);
  return { report, failures };
}
