import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiVisibility, createAssistant } from '../../src/api/aiVisibility';
import { DataForSeo, keywordMetrics, paidBacklinks } from '../../src/api/dataForSeo';
import { SearchConsole } from '../../src/api/searchConsole';
import { searchConsoleRanks, serpRanks, trackRanks, type RankOptions } from '../../src/commands/rank';
import { defaultConfig } from '../../src/core/config';
import { fakeApi, withEnv, type ApiCall } from '../helpers/api';
import { runCli } from '../helpers/cli';

const config = defaultConfig();
const market = { location: 'France', lang: 'fr' };
const paid = (handler: (call: ApiCall) => unknown) => {
  const { calls, fetchImpl } = fakeApi(handler);
  return withEnv({ DATAFORSEO_LOGIN: 'a', DATAFORSEO_PASSWORD: 'b' }, async () => ({ calls, api: new DataForSeo({ fetchImpl }) }));
};
const answer = (status_code: number, ...result: unknown[]) =>
  ({ status_code: 20000, status_message: 'Ok.', cost: 0.01, tasks: [{ status_code, status_message: `status ${status_code}`, result }] });
const newFile = () => join(mkdtempSync(join(tmpdir(), 'seobear-')), 'ranks.jsonl');
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const track = (positions: Record<string, number>, options: Partial<RankOptions> = {}, keywords = ['k']) =>
  trackRanks(async () => ({ found: new Map(Object.entries(positions).map(([k, position]) => [k, { position, url: null }])) }), keywords, { site: 'a.com', series: 's', drop: 3, ...options }, config);

test('rank keeps the answers already billed when a keyword fails', async () => {
  const history = newFile();
  const run = async (failing: string) => {
    const { api } = await paid(({ body }) => {
      const { keyword } = body[0];
      if (keyword === failing) return answer(40202);
      return keyword === 'nothing' ? answer(40102) : answer(20000, { items: [{ type: 'organic', rank_group: 4, domain: 'a.com', url: 'https://a.com/' }] });
    });
    return trackRanks(serpRanks(api, 'a.com', market, 10), ['one', 'two', 'nothing'], { site: 'a.com', series: 's', history, drop: 3 }, config);
  };
  await run('');
  const report = await run('two');
  expect(report.failures).toEqual(['two: DataForSEO: status 40202']);
  expect(report.findings).toEqual([]);
  expect(report.table!.rows.map((r) => [r[0], r[1]])).toEqual([['one', 4], ['two', 'unknown'], ['nothing', '-']]);
  expect(report.stats).toMatchObject({ 'Not found': 1 });
  expect(readFileSync(history, 'utf8').trim().split('\n')).toHaveLength(5);
});

test('rank sees slow falls, over 30 days', async () => {
  const history = newFile();
  const line = (days: number, position: number) => `${JSON.stringify({ date: daysAgo(days), series: 's', keyword: 'k', position, url: null })}\n`;
  writeFileSync(history, line(60, 1) + line(20, 4) + line(10, 6));
  expect((await track({ k: 6.5 }, { history })).findings).toEqual([]);
  const { findings } = await track({ k: 8 }, { history });
  expect(findings.map((f) => f.message)).toEqual([`"k" fell from position 4 on ${daysAgo(20)} to 8`]);
});

test('a site further than the results that were read is not lost', async () => {
  const history = newFile();
  await track({ k: 45 }, { history, depth: 50 });
  expect((await track({}, { history, depth: 10 })).findings).toEqual([]);
  expect((await track({}, { history, depth: 50 })).findings.map((f) => f.rule)).toEqual(['rank-lost']);
});

test('the history stays readable when its last line break was removed', async () => {
  const history = newFile();
  await track({ k: 5 }, { history });
  writeFileSync(history, readFileSync(history, 'utf8').trimEnd());
  await track({ k: 5 }, { history });
  expect((await track({ k: 9 }, { history })).findings.map((f) => f.rule)).toEqual(['rank-drop']);
  expect(readFileSync(history, 'utf8').split('\n')).toHaveLength(4);
});

test('the history is read by date, with or without a byte order mark', async () => {
  const history = newFile();
  const line = (days: number, position: number) => `${JSON.stringify({ date: daysAgo(days), series: 's', keyword: 'k', position, url: null })}\n`;
  // A Git merge may put older lines last.
  writeFileSync(history, `\uFEFF${line(1, 20)}${line(40, 2)}`);
  const report = await track({ k: 20 }, { history });
  expect(report.findings).toEqual([]);
  expect(report.table!.rows[0].slice(1, 4)).toEqual([20, '0', 2]);
});

test('results are shown even when the history cannot keep them', async () => {
  const history = newFile();
  const source = async () => {
    rmSync(history);
    mkdirSync(history);
    return { found: new Map([['k', { position: 5, url: null }]]), failures: ['x: refused'] };
  };
  const report = await trackRanks(source, ['k'], { site: 'a.com', series: 's', drop: 3, history }, config);
  expect(report.table!.rows[0].slice(0, 2)).toEqual(['k', 5]);
  expect(report.failures).toEqual(['x: refused', expect.stringContaining('These results are not in the history')]);
});

test('the history is checked before the requests', async () => {
  let asked = 0;
  const run = (history: string) =>
    trackRanks(async () => ({ found: new Map(), asked: asked++ }), ['k'], { site: 'a.com', series: 's', drop: 3, history }, config);
  await expect(run('/does/not/exist/ranks.jsonl')).rejects.toThrow('Cannot use the history');
  const history = newFile();
  writeFileSync(history, 'null\n');
  await expect(run(history)).rejects.toThrow('line 1 is not a position');
  expect(asked).toBe(0);
});

test('keywords are the same whatever their accents and spaces', async () => {
  const { fetchImpl } = fakeApi(() => ({ rows: [{ keys: ['référencement seo', '/a'], impressions: 9, position: 4, clicks: 0, ctr: 0 }] }));
  const report = await withEnv({ GSC_ACCESS_TOKEN: 't' }, () =>
    trackRanks(searchConsoleRanks(new SearchConsole({ fetchImpl }), 'a.com'), ['Référencement  SEO'.normalize('NFD'), 'référencement seo'], { site: 'a.com', series: 's', drop: 3 }, config));
  expect(report.table!.rows).toEqual([['référencement seo', 4, '0', 4, '/a']]);
});

test('rank refuses options that would be ignored', async () => {
  const gsc = await runCli(['rank', 'a.com', 'k', '--location', 'France', '--lang', 'fr']);
  expect(gsc.code).toBe(2);
  expect(gsc.stderr).toContain('--location, --lang: only with --source dataforseo');
  const deep = await runCli(['rank', 'a.com', 'k', '--source', 'dataforseo', '--depth', '201']);
  expect(deep.code).toBe(2);
  expect(deep.stderr).toContain('200 results at most');
});

test('paid reports keep what was billed when the second request fails', async () => {
  const keywords = await paid(({ url }) => (url.pathname.includes('search_volume') ? answer(20000, { keyword: 'seo', search_volume: 9, cpc: 1, competition: 'LOW' }) : answer(40202)));
  const report = await keywordMetrics(keywords.api, ['SEO', 'seo '], market, config);
  expect(keywords.calls[0].body[0].keywords).toEqual(['seo']);
  expect(report.table!.rows).toEqual([['seo', 9, 'n/a', 1, 'LOW']]);
  expect(report.failures).toEqual(['Difficulty: DataForSEO: status 40202']);

  const links = await paid(({ url }) => (url.pathname.includes('summary') ? answer(20000, { rank: 50, backlinks: 7 }) : answer(40202)));
  const backlinks = await paidBacklinks(links.api, 'a.com', 5, config);
  expect(backlinks.stats).toMatchObject({ Backlinks: 7 });
  expect(backlinks.failures).toHaveLength(1);
});

const ask = (specs: string[], prompts: string[], handler: (call: ApiCall) => unknown) => {
  const { calls, fetchImpl } = fakeApi(handler);
  return withEnv({ OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', PERPLEXITY_API_KEY: 'k' }, async () => ({
    calls, report: await aiVisibility(specs.map((s) => createAssistant(s, { fetchImpl })), prompts, { brand: 'Acme', site: 'acme.com', competitors: ['Rival'] }, config),
  }));
};
const openai = (text: string) => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });

test('AI visibility keeps the other answers, and asks nothing twice', async () => {
  const { calls, report } = await ask(['openai:m', 'openai:m', 'anthropic:m'], ['a', 'a ', 'b'], ({ url, body }) => {
    if (url.host === 'api.anthropic.com') return new Response('{"error":{"message":"invalid key"}}', { status: 401 });
    return body.input === 'b' ? new Response('{}', { status: 429 }) : openai('Acme');
  });
  expect(calls).toHaveLength(4);
  expect(report.stats).toMatchObject({ Answers: 1, 'Brand mentioned': '100%' });
  expect(report.table!.rows).toEqual([['openai:m', '100%', '0%', 1], ['anthropic:m', 'n/a', 'n/a', 0]]);
  expect(report.failures!.sort()).toEqual(['anthropic:m: no answer, Anthropic answers 401: invalid key', 'openai:m: b: OpenAI answers 429: no detail']);
});

test('an unusable answer does not mean that the brand is absent', async () => {
  const cases: [string, unknown, string][] = [
    ['openai:m', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }, 'answer incomplete (max_output_tokens)'],
    ['openai:m', { status: 'failed', error: { message: 'server_error' }, output: [] }, 'answer failed (server_error)'],
    ['openai:m', { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }, 'refused to answer'],
    ['openai:m', openai(' '), 'empty answer'],
    ['anthropic:m', { stop_reason: 'max_tokens', content: [{ type: 'text', text: 'Rival is' }] }, 'incomplete answer (max_tokens)'],
    ['anthropic:m', { stop_reason: 'pause_turn', content: [] }, 'incomplete answer (pause_turn)'],
    ['perplexity:low', { status: 'cancelled', output: [] }, 'answer cancelled'],
  ];
  for (const [spec, body, message] of cases) await expect(ask([spec], ['q'], () => body), message).rejects.toThrow(message);
});

test('Perplexity: only the pages used in the answer are cited', async () => {
  const run = async (text: string) => {
    const { calls, report } = await ask(['perplexity:low'], ['q'], () => ({
      status: 'completed',
      output: [{ type: 'search_results', results: [{ id: 1, url: 'https://other.com/' }, { id: 2, url: 'https://acme.com/x' }] }, { type: 'message', content: [{ type: 'output_text', text }] }],
    }));
    expect(calls[0].body.input).toContain('bracketed markers');
    return report.stats['Site cited'];
  };
  expect(await run('Rival is best [1]')).toBe('0%');
  expect(await run('Acme is best [1][2]')).toBe('100%');
  expect(await run('Acme, see https://acme.com/x')).toBe('100%');
});
