import { appendFileSync, closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { UsageError } from '../utils/target';

export const AI_HISTORY_RULES: RuleMeta[] = [
  { id: 'ai-visibility-drop', severity: 'warning', category: 'ai', description: 'An AI assistant mentions or cites the brand clearly less often than before' },
];

interface Count {
  answers: number;
  mentioned: number;
  cited: number;
}
/** One assistant in one run. */
export interface AiRun extends Count {
  /** Date and time: several runs may take place on the same day. */
  date: string;
  brand: string;
  site: string;
  assistant: string;
  /** Results by question, under a code: only the questions asked both times can be compared. */
  questions: Record<string, Count>;
}

interface Detail {
  assistant: string;
  prompt: string;
  mentioned: boolean;
  cited: boolean;
}

/** Previous runs merged to form the reference. */
const REFERENCE_RUNS = 5;
/** Risk that a run reports a change due to chance, all assistants included. */
const RISK = 0.05;
const MIN_ANSWERS = 10;
const DAY_MS = 86_400_000;
const MEASURES = ['mentioned', 'cited'] as const;
type Measure = (typeof MEASURES)[number];

const same = (text: string) => text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const questionId = (prompt: string) => createHash('sha1').update(same(prompt)).digest('hex').slice(0, 12);
const subjectOf = (run: AiRun) => `${same(run.brand)}\n${run.site}`;

const isCount = (value: unknown): value is Count => {
  const count = value as Partial<Count> | null;
  return typeof count === 'object' && count !== null && Number.isInteger(count.answers) && count.answers! > 0 &&
    MEASURES.every((m) => Number.isInteger(count[m]) && count[m]! >= 0 && count[m]! <= count.answers!);
};
const isRun = (value: unknown): value is AiRun => {
  if (!isCount(value)) return false;
  const run = value as Partial<AiRun>;
  return [run.brand, run.site, run.assistant].every((text) => typeof text === 'string') && typeof run.date === 'string' && !Number.isNaN(Date.parse(run.date)) &&
    typeof run.questions === 'object' && run.questions !== null && Object.values(run.questions).every(isCount);
};

const contentOf = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '');

/** Oldest first, whatever the order of the lines: Git merges may change it. */
export function readRuns(file: string): AiRun[] {
  let content: string;
  try {
    content = contentOf(file);
  } catch (error) {
    throw new UsageError(`Cannot read ${file}: ${(error as Error).message}`);
  }
  return content.split('\n').flatMap((text, i) => {
    if (!text.trim()) return [];
    try {
      const run: unknown = JSON.parse(text);
      if (isRun(run)) return [run];
    } catch {
      // Reported below.
    }
    throw new UsageError(`${file}: line ${i + 1} is not a run of ai:visibility`);
  }).sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
}

/** Fails before any billed question when the history cannot be read or written. */
export function checkHistory(file: string): void {
  readRuns(file);
  try {
    closeSync(openSync(file, 'a'));
  } catch (error) {
    throw new UsageError(`Cannot write ${file}: ${(error as Error).message}`);
  }
}

const countOf = (details: Detail[]): Count =>
  ({ answers: details.length, mentioned: details.filter((d) => d.mentioned).length, cited: details.filter((d) => d.cited).length });

export function runsOf(report: Report, now = new Date()): AiRun[] {
  const { brand, site, answers } = report.data as { brand: string; site: string; answers: Detail[] };
  return [...new Set(answers.map((a) => a.assistant))].map((assistant) => {
    const own = answers.filter((a) => a.assistant === assistant);
    const ids = [...new Set(own.map((a) => questionId(a.prompt)))].sort();
    return {
      date: now.toISOString(), brand: brand.trim(), site, assistant, ...countOf(own),
      questions: Object.fromEntries(ids.map((id) => [id, countOf(own.filter((a) => questionId(a.prompt) === id))])),
    };
  });
}

export function saveRuns(file: string, runs: AiRun[]): void {
  const content = contentOf(file);
  // An editor may have removed the last line break.
  appendFileSync(file, (content && !content.endsWith('\n') ? '\n' : '') + runs.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

export type Verdict = 'up' | 'down' | 'stable' | 'too few answers' | 'new questions' | 'first run';

/** Chance of a value above z, in a normal distribution (Abramowitz and Stegun, 26.2.17). */
function tail(z: number): number {
  const t = 1 / (1 + 0.2316419 * z);
  const sum = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) * sum;
}

/**
 * Compares a run with the previous ones: the answers of assistants vary from one time to the next.
 * Cochran-Mantel-Haenszel test: each question is only compared with itself, so a question
 * that has no answer this time changes nothing. `tests` is the number of comparisons made together.
 */
export function compareRuns(past: AiRun[], last: AiRun, measure: Measure, tests = 1): { verdict: Verdict; before?: number; now?: number } {
  if (!past.length) return { verdict: 'first run' };
  const reference = past.slice(-REFERENCE_RUNS);
  let answersNow = 0;
  let answersBefore = 0;
  let found = 0;
  let expected = 0;
  let foundBefore = 0;
  let variance = 0;
  for (const [id, current] of Object.entries(last.questions)) {
    const counts = reference.flatMap((r) => (Object.hasOwn(r.questions, id) ? [r.questions[id]] : []));
    if (!counts.length) continue;
    const n1 = current.answers;
    const n0 = counts.reduce((sum, c) => sum + c.answers, 0);
    const x0 = counts.reduce((sum, c) => sum + c[measure], 0);
    const total = n0 + n1;
    const hits = x0 + current[measure];
    answersNow += n1;
    answersBefore += n0;
    found += current[measure];
    // As if each question had been asked as often as this time.
    foundBefore += (n1 * x0) / n0;
    expected += (n1 * hits) / total;
    variance += (n1 * n0 * hits * (total - hits)) / (total * total * (total - 1));
  }
  if (!answersNow) return { verdict: 'new questions' };
  const shares = { before: foundBefore / answersNow, now: found / answersNow };
  if (Math.min(answersNow, answersBefore) < MIN_ANSWERS) return { verdict: 'too few answers', ...shares };
  const gap = found - expected;
  // Half an answer less: answers are counted one by one.
  const z = variance ? Math.max(0, Math.abs(gap) - 0.5) / Math.sqrt(variance) : 0;
  return { verdict: z > 0 && tail(z) < RISK / tests ? (gap < 0 ? 'down' : 'up') : 'stable', ...shares };
}

const percent = (share: number) => `${Math.round(share * 100)}%`;

interface Compared {
  run: AiRun;
  results: Record<Measure, ReturnType<typeof compareRuns>>;
}
/** Runs of each assistant, oldest first, each one compared with those before it. */
function compareAll(runs: AiRun[]): Compared[][] {
  const groups = new Map<string, AiRun[]>();
  for (const run of runs) {
    const key = `${subjectOf(run)}\n${run.assistant}`;
    const list = groups.get(key);
    if (list) list.push(run);
    else groups.set(key, [run]);
  }
  /** The more comparisons in a run, the more often chance alone would raise an alert. */
  const testsWith = (run: AiRun) =>
    MEASURES.length * new Set(runs.filter((r) => subjectOf(r) === subjectOf(run) && isSameTime(r, run)).map((r) => r.assistant)).size;
  return [...groups.values()].map((list) => list.map((run, i) => {
    const tests = testsWith(run);
    const past = list.slice(0, i);
    return { run, results: { mentioned: compareRuns(past, run, 'mentioned', tests), cited: compareRuns(past, run, 'cited', tests) } };
  }));
}
/** Assistants may be asked by separate jobs. */
const isSameTime = (a: AiRun, b: AiRun) => Math.abs(Date.parse(a.date) - Date.parse(b.date)) < DAY_MS;

function dropsIn(groups: Compared[][], config: Config): Finding[] {
  const lasts = groups.map((list) => list.at(-1)!);
  return lasts
    // An assistant that is no longer asked would keep its last alert forever.
    .filter(({ run }) => lasts.every((other) => subjectOf(other.run) !== subjectOf(run) || other.run.date <= run.date || isSameTime(other.run, run)))
    .flatMap(({ run, results }) => MEASURES.flatMap((measure) => {
      const { verdict, before, now } = results[measure];
      if (verdict !== 'down') return [];
      const subject = measure === 'mentioned' ? run.brand : run.site;
      return toFindings(AI_HISTORY_RULES[0], `${subject} is ${measure} in ${percent(now!)} of answers, ${percent(before!)} before to the same questions`, run.assistant, config);
    }));
}

/** Findings of the last run of each assistant, given all its runs, oldest first. */
export const historyFindings = (runs: AiRun[], config: Config): Finding[] => dropsIn(compareAll(runs), config);

/** Adds a report of ai:visibility to the history, and the drops since the previous runs to the report. */
export function recordRuns(report: Report, file: string, config: Config, now = new Date()): Report {
  const latest = runsOf(report, now);
  const past = readRuns(file).filter((r) => latest.some((l) => subjectOf(l) === subjectOf(r) && l.assistant === r.assistant));
  saveRuns(file, latest);
  return createReport({ ...report, findings: [...report.findings, ...historyFindings([...past, ...latest], config)] }, config);
}

export function aiTrend(file: string, config: Config): Report {
  const runs = readRuns(file);
  if (!runs.length) throw new UsageError(`${file} has no run: create it with ai:visibility --history ${file}`);
  const groups = compareAll(runs);
  const minute = (date: string) => new Date(date).toISOString().slice(0, 16).replace('T', ' ');
  return createReport({
    command: 'ai:trend', target: file, findings: dropsIn(groups, config),
    stats: { Runs: new Set(runs.map((r) => `${subjectOf(r)}\n${r.date}`)).size, 'First run': minute(runs[0].date), 'Last run': minute(runs.at(-1)!.date) },
    table: {
      columns: ['brand', 'assistant', 'date (UTC)', 'questions', 'answers', 'mentioned', 'trend', 'cited', 'trend of citations'],
      rows: groups.flatMap((list) => list.map(({ run, results }) => [
        run.brand, run.assistant, minute(run.date), Object.keys(run.questions).length, run.answers,
        percent(run.mentioned / run.answers), results.mentioned.verdict, percent(run.cited / run.answers), results.cited.verdict,
      ])),
    },
    data: { runs },
  }, config);
}
