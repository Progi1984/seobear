import { test, expect } from '@playwright/test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiVisibility, createAssistant, mentions } from '../../src/api/aiVisibility';
import { DataForSeo, keywordMetrics } from '../../src/api/dataForSeo';
import { SearchConsole } from '../../src/api/searchConsole';
import { searchConsoleRanks, serpRanks, trackRanks, type Position } from '../../src/commands/rank';
import { defaultConfig } from '../../src/core/config';
import { fakeApi, withEnv } from '../helpers/api';

const config = defaultConfig();
const market = { location: 'France', lang: 'fr' };
const paid = (fetchImpl: typeof fetch) =>
  withEnv({ DATAFORSEO_LOGIN: 'a', DATAFORSEO_PASSWORD: 'b' }, async () => new DataForSeo({ fetchImpl }));
const answer = (...result: unknown[]) => ({ status_code: 20000, status_message: 'Ok.', cost: 0.01, tasks: [{ status_code: 20000, status_message: 'Ok.', result }] });

test('rank keeps a history and reports losses', async () => {
  const history = join(mkdtempSync(join(tmpdir(), 'seobear-')), 'ranks.jsonl');
  const run = (positions: Record<string, number>, series = 's') =>
    trackRanks(async () => ({ found: new Map(Object.entries(positions).map(([k, position]): [string, Position] => [k, { position, url: `https://a.com/${k}` }])) }),
      ['Stable', 'falling', 'lost', 'stable'], { site: 'a.com', series, history, drop: 3 }, config);

  expect((await run({ stable: 2, falling: 4, lost: 8 })).findings).toEqual([]);
  const report = await run({ stable: 3, falling: 9 });
  expect(report.findings.map((f) => f.rule)).toEqual(['rank-lost', 'rank-drop']);
  expect(report.table!.rows).toEqual([
    ['stable', 3, '-1', 2, 'https://a.com/stable'], ['falling', 9, '-5', 4, 'https://a.com/falling'], ['lost', '-', '0', 8, '-'],
  ]);
  expect(readFileSync(history, 'utf8').trim().split('\n')).toHaveLength(6);
  // Positions of another market or source are never compared.
  expect((await run({}, 'other')).findings).toEqual([]);
});

test('Search Console ranks use the page with most impressions', async () => {
  const row = (keys: string[], impressions: number, position: number) => ({ keys, impressions, position, clicks: 0, ctr: 0 });
  const { fetchImpl } = fakeApi(() => ({ rows: [row(['seo', '/a'], 10, 2), row(['seo', '/b'], 90, 7.26), row(['other', '/c'], 9, 1)] }));
  const ranks = await withEnv({ GSC_ACCESS_TOKEN: 't' }, () => searchConsoleRanks(new SearchConsole({ fetchImpl }), 'a.com')(['seo']));
  expect([...ranks.found]).toMatchObject([['seo', { position: 7.3, url: '/b' }]]);
});

test('live ranks match the domain and its subdomains only', async () => {
  const item = (domain: string, rank_group: number, type = 'organic') => ({ type, domain, rank_group, url: `https://${domain}/`, title: '' });
  const { calls, fetchImpl } = fakeApi(() => answer({ items: [item('a.com', 1, 'paid'), item('nota.com', 1), item('www.a.com', 2)] }));
  const ranks = await serpRanks(await paid(fetchImpl), 'https://a.com', market, 20)(['seo']);
  expect(ranks.found.get('seo')).toEqual({ position: 2, url: 'https://www.a.com/' });
  expect(calls[0].body).toEqual([{ keyword: 'seo', location_name: 'France', language_code: 'fr', depth: 20 }]);
});

test('paid keywords merge volume and difficulty, with the cost', async () => {
  const { fetchImpl } = fakeApi(({ url }) =>
    url.pathname.includes('search_volume')
      ? answer({ keyword: 'low', search_volume: null, cpc: null, competition: null }, { keyword: 'high', search_volume: 900, cpc: 1.5, competition: 'LOW' })
      : answer({ items: [{ keyword: 'high', keyword_difficulty: 42 }] }));
  const report = await keywordMetrics(await paid(fetchImpl), ['low', 'high'], market, config);
  expect(report.table!.rows).toEqual([['high', 900, 42, 1.5, 'LOW'], ['low', 0, 'n/a', 0, 'n/a']]);
  expect(report.stats.Cost).toBe('$0.0200');
});

test('paid errors are explained and never retried', async () => {
  const task = fakeApi(() => ({ status_code: 20000, status_message: 'Ok.', tasks: [{ status_code: 40501, status_message: 'Invalid Field', result: null }] }));
  await expect(keywordMetrics(await paid(task.fetchImpl), ['x'], market, config)).rejects.toThrow('Invalid Field');
  const down = fakeApi(() => new Response('{}', { status: 503 }));
  await expect(keywordMetrics(await paid(down.fetchImpl), ['x'], market, config)).rejects.toThrow('503');
  expect(down.calls).toHaveLength(1);
});

test('brands are searched as whole words', () => {
  expect(mentions('Try ACME, it works', 'Acme')).toBe(true);
  expect(mentions('acmeology', 'Acme')).toBe(false);
  expect(mentions('Use C++ today', 'C++')).toBe(true);
  expect(mentions('J’aime L’Oréal', "L'Oréal")).toBe(true);
  expect(mentions('La Citroën C3'.normalize('NFD'), 'Citroën')).toBe(true);
  expect(mentions('Le\u00a0Monde et Coca\u2011Cola', 'Le Monde') && mentions('Coca\u2011Cola', 'Coca-Cola')).toBe(true);
});

test('AI visibility reads each provider and compares with competitors', async () => {
  const { calls, fetchImpl } = fakeApi(({ url, body }) => {
    switch (url.host) {
      case 'api.openai.com':
        return { output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: 'Acme is good', annotations: [{ type: 'url_citation', url: 'https://www.acme.com/x' }] }] }] };
      case 'api.anthropic.com':
        return body.messages.length === 1
          ? { stop_reason: 'pause_turn', content: [{ type: 'server_tool_use' }] }
          : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Rival wins', citations: [{ url: 'https://rival.com' }] }] };
      default:
        return { output: [{ type: 'search_results', results: [{ id: 1, url: 'https://other.com' }, { id: 2, url: 'https://acme.com' }] }, { type: 'message', content: [{ type: 'output_text', text: 'Acme[1]' }] }] };
    }
  });
  const report = await withEnv({ OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', PERPLEXITY_API_KEY: 'k' }, () =>
    aiVisibility(['openai:m', 'anthropic:m', 'perplexity:low'].map((s) => createAssistant(s, { fetchImpl })), ['best?'],
      { brand: 'Acme', site: 'acme.com', competitors: ['Rival'] }, config));
  expect(calls).toHaveLength(4);
  expect(report.stats).toEqual({ Answers: 3, 'Brand mentioned': '67%', 'Site cited': '33%', 'Rival mentioned': '33%' });
  expect(report.findings.map((f) => [f.rule, f.url])).toEqual([['ai-competitors-only', 'anthropic:m: best?'], ['ai-not-cited', 'perplexity:low: best?']]);
  expect(() => createAssistant('constructor:x')).toThrow('Invalid assistant');
  expect(() => createAssistant('openai')).toThrow('Invalid assistant');
});

test('a damaged rank history is explained', async () => {
  const history = join(mkdtempSync(join(tmpdir(), 'seobear-')), 'ranks.jsonl');
  for (const line of ['null', '[]', '{"series":"s"}', '{"series":"s","keyword":"k","position":"3","url":null}']) {
    writeFileSync(history, `${line}\n`);
    await expect(trackRanks(async () => ({ found: new Map() }), ['k'], { site: 'a.com', series: 's', history, drop: 3 }, config)).rejects.toThrow('line 1 is not a position');
  }
});
