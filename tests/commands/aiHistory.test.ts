import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { aiVisibility } from '../../src/api/aiVisibility';
import { aiTrend, checkHistory, compareRuns, historyFindings, readRuns, recordRuns, runsOf, type AiRun } from '../../src/commands/aiHistory';
import { defaultConfig } from '../../src/core/config';
import type { Report } from '../../src/core/types';
import { appendJsonLines } from '../../src/utils/jsonLines';

const config = defaultConfig();
const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
const run = (mentioned: number, answers = 20, extra: Partial<AiRun> = {}): AiRun => {
  const count = { answers, mentioned, cited: 0 };
  return { date: day(1), brand: 'Acme', site: 'acme.com', assistant: 'a', ...count, questions: { q: count }, ...extra };
};
const tempFile = () => join(mkdtempSync(join(tmpdir(), 'seobear-')), 'ai.jsonl');
/** [assistant, question, mentioned, times] */
const report = (answers: [string, string, boolean, number?][], brand = 'Acme') => ({
  command: 'ai:visibility', target: 't', findings: [], stats: {}, failures: ['x'],
  data: { brand, site: 'acme.com', answers: answers.flatMap(([assistant, prompt, mentioned, times = 1]) => Array(times).fill({ assistant, prompt, mentioned, cited: false })) },
}) as unknown as Report;

test('tells a real drop from chance', () => {
  const verdict = (past: AiRun[], last: AiRun, tests = 1) => compareRuns(past, last, 'mentioned', tests).verdict;
  expect(verdict([], run(10))).toBe('first run');
  expect(verdict([run(16)], run(14))).toBe('stable');
  expect(verdict([run(16), run(15)], run(5))).toBe('down');
  expect(verdict([run(4)], run(18))).toBe('up');
  expect(verdict([run(1, 1)], run(0, 1))).toBe('too few answers');
  expect(verdict([run(0)], run(0))).toBe('stable');
  expect(verdict([run(16)], run(9))).toBe('down');
  expect(verdict([run(16)], run(9), 6)).toBe('stable');
  expect(verdict([run(16)], run(1, 20, { questions: { other: { answers: 20, mentioned: 1, cited: 0 } } }))).toBe('new questions');
});

test('chance alone rarely raises an alert', () => {
  let seed = 42;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const count = (rate: number) => {
    const hits = (share: number) => Array.from({ length: 5 }, random).filter((r) => r < share).length;
    return { answers: 5, mentioned: hits(rate), cited: hits(rate * 0.6) };
  };
  let alerts = 0;
  for (let i = 0; i < 600; i++) {
    const rates = Array.from({ length: 4 }, random);
    const runs = [1, 2, 3, 4, 5, 6].flatMap((n) => ['a', 'b', 'c'].map((assistant) =>
      run(10, 20, { date: day(n), assistant, questions: Object.fromEntries(rates.map((rate, q) => [`q${q}`, count(rate)])) })));
    if (historyFindings(runs, config).length) alerts++;
  }
  expect(alerts / 600).toBeLessThan(0.06);
});

test('a question without an answer is not a drop, nor another history', () => {
  const file = tempFile();
  const full: [string, string, boolean, number][] = [['a', 'good', true, 10], ['a', 'bad', false, 10], ['b', 'good', true, 10], ['b', 'bad', false, 10]];
  recordRuns(report(full), file, config, new Date(day(1)));
  const partial = recordRuns(report([['a', 'bad', false, 10], ...full.slice(2)], ' ACME '), file, config, new Date(day(2)));
  expect(partial.findings).toEqual([]);
  expect(partial.failures).toEqual(['x']);
  expect(aiTrend(file, config).table!.rows.map((r) => r[6])).toEqual(['first run', 'stable', 'first run', 'stable']);
  const dropped = recordRuns(report([['a', 'Good ', false, 10], ['a', 'bad', false, 10]]), file, config, new Date(day(3)));
  expect(dropped.findings.map((f) => [f.url, f.message])).toEqual([['a', 'Acme is mentioned in 0% of answers, 50% before to the same questions']]);
});

test('only reports the latest runs, whatever the order of the lines', () => {
  const file = tempFile();
  appendJsonLines(file, [run(2, 20, { date: day(9) }), run(18, 20, { date: day(2) }), run(18, 20, { assistant: 'b' })]);
  expect(aiTrend(file, config).findings.map((f) => f.url)).toEqual(['a']);
  appendJsonLines(file, [run(18, 20, { date: day(20), assistant: 'b' })]);
  expect(aiTrend(file, config).findings).toEqual([]);
});

test('keeps runs in a file, without the questions', () => {
  const file = tempFile();
  checkHistory(file);
  appendJsonLines(file, runsOf(report([['a', 'x', true], ['a', 'secret', true], ['a', 'x', true]]), new Date('2026-01-01T08:00:00Z')));
  writeFileSync(file, readFileSync(file, 'utf8').trimEnd());
  appendJsonLines(file, runsOf(report([['a', 'x', true]]), new Date('2026-01-01T09:00:00Z')));
  expect(readRuns(file).map((r) => [r.answers, Object.keys(r.questions).length])).toEqual([[3, 2], [1, 1]]);
  expect(aiTrend(file, config).stats).toEqual({ Runs: 2, 'First run': '2026-01-01 08:00', 'Last run': '2026-01-01 09:00' });
  expect(readFileSync(file, 'utf8')).not.toContain('secret');
});

test('shows the trend of citations too', () => {
  const file = tempFile();
  const cited = (n: number) => ({ answers: 20, mentioned: 10, cited: n });
  appendJsonLines(file, [run(10, 20, { ...cited(18), questions: { q: cited(18) } }), run(10, 20, { date: day(2), ...cited(1), questions: { q: cited(1) } })]);
  expect(aiTrend(file, config).table!.rows[1].slice(5)).toEqual(['50%', 'stable', '5%', 'down']);
});

test('refuses a broken history before asking anything', () => {
  const file = tempFile();
  for (const line of ['{"brand":1}', 'null', '<<<<<<< HEAD', JSON.stringify({ ...run(3), mentioned: undefined }), JSON.stringify({ ...run(3), date: 'x' })]) {
    writeFileSync(file, `${line}\n`);
    expect(() => checkHistory(file), line).toThrow('line 1');
  }
  expect(() => checkHistory('/nowhere/ai.jsonl')).toThrow('Cannot write');
  expect(() => checkHistory(tmpdir())).toThrow('Cannot read');
  expect(() => aiTrend(tempFile(), config)).toThrow('has no run');
});

test('--runs asks each question several times and reports it once', async () => {
  const asked: string[] = [];
  const ask = async (prompt: string) => {
    asked.push(prompt);
    if (asked.length === 6) throw new Error('refused');
    return { text: prompt === 'q1' ? 'Rival' : asked.length < 3 ? 'nothing' : 'Acme', sources: [] };
  };
  const options = { brand: 'Acme', site: 'acme.com', competitors: ['Rival'], runs: 3 };
  const result = await aiVisibility([{ name: 'a', ask }], ['q1', 'q2', 'q1 '], options, config);
  expect(asked).toEqual(['q1', 'q2', 'q1', 'q2', 'q1', 'q2']);
  expect(result.stats.Answers).toBe(5);
  expect(result.failures).toEqual(['a: q2 (3/3): refused']);
  expect(result.findings.map((f) => [f.rule, f.url, f.message])).toEqual([
    ['ai-competitors-only', 'a: q1', 'Acme is absent from 3 of 3 answers, unlike 1 competitor(s)'],
    ['ai-not-cited', 'a: q2', 'Acme is mentioned but acme.com is not cited'],
  ]);
});

test('answers are shown even when the history cannot keep them', () => {
  const asked = report([['a', 'x', true]]);
  const file = tempFile();
  writeFileSync(file, '\uFEFF' + JSON.stringify(run(3)));
  expect(recordRuns(asked, file, config).failures).toEqual(['x']);
  expect(readRuns(file)).toHaveLength(2);
  writeFileSync(file, 'damaged');
  expect(recordRuns(asked, file, config)).toMatchObject({ data: asked.data, failures: ['x', expect.stringContaining('line 1 is not a run')] });
  expect(readFileSync(file, 'utf8')).toBe('damaged');
  expect(recordRuns(asked, '/nowhere/ai.jsonl', config).failures).toEqual(['x', expect.stringContaining('ENOENT')]);
});
