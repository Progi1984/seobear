import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { DataForSeo, Market } from '../api/dataForSeo';
import { periods, siteProperty, type SearchConsole } from '../api/searchConsole';
import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { forEachLimit } from '../crawl/pool';
import { parseTarget, UsageError } from '../utils/target';

export const RANK_RULES: RuleMeta[] = [
  { id: 'rank-lost', severity: 'error', category: 'ranking', description: 'The site must not disappear from the results of a tracked keyword' },
  { id: 'rank-drop', severity: 'warning', category: 'ranking', description: 'Tracked keywords should keep their position' },
];

export interface Position {
  position: number | null;
  url: string | null;
}
export type RankSource = (keywords: string[]) => Promise<Map<string, Position>>;

/** Average position over a week, free, for keywords that already bring impressions. */
export const searchConsoleRanks = (gsc: SearchConsole, site: string): RankSource => async (keywords) => {
  const wanted = new Set(keywords);
  const rows = await gsc.query(siteProperty(site), periods(7).current, ['query', 'page']);
  const found = new Map<string, Position & { impressions: number }>();
  for (const { keys: [query, url], position, impressions } of rows) {
    if (!wanted.has(query) || (found.get(query)?.impressions ?? 0) >= impressions) continue;
    found.set(query, { position: Math.round(position * 10) / 10, url, impressions });
  }
  return found;
};

/** Position in live Google results. Each keyword is billed. */
export const serpRanks = (api: DataForSeo, site: string, market: Market, depth: number): RankSource => async (keywords) => {
  const host = parseTarget(site).hostname.replace(/^www\./, '');
  const found = new Map<string, Position>();
  await forEachLimit(keywords, 5, async (keyword) => {
    const result = (await api.serp(keyword, market, depth)).find((r) => r.domain === host || r.domain.endsWith(`.${host}`));
    if (result) found.set(keyword, { position: result.position, url: result.url });
  });
  return found;
};

interface HistoryLine extends Position {
  date: string;
  /** Site, source and market: positions from different ones cannot be compared. */
  series: string;
  keyword: string;
}

function readHistory(file: string, series: string): Map<string, HistoryLine[]> {
  const history = new Map<string, HistoryLine[]>();
  if (!existsSync(file)) return history;
  for (const [i, text] of readFileSync(file, 'utf8').split('\n').entries()) {
    if (!text.trim()) continue;
    let line: HistoryLine;
    try {
      line = JSON.parse(text);
    } catch {
      throw new UsageError(`${file}: line ${i + 1} is not valid JSON`);
    }
    if (line.series === series) history.set(line.keyword, [...(history.get(line.keyword) ?? []), line]);
  }
  return history;
}

export interface RankOptions {
  site: string;
  series: string;
  history?: string;
  /** Lost positions above which a keyword is reported. */
  drop: number;
}

export async function trackRanks(source: RankSource, inputs: string[], options: RankOptions, config: Config, extra: () => Report['stats'] = () => ({})): Promise<Report> {
  const keywords = [...new Set(inputs.map((k) => k.trim().toLowerCase()).filter(Boolean))];
  if (!keywords.length) throw new UsageError('No keyword: give some as arguments, or use --file');
  const history = options.history ? readHistory(options.history, options.series) : new Map<string, HistoryLine[]>();
  const current = await source(keywords);

  const findings: Finding[] = [];
  const rows: (string | number)[][] = [];
  const lines: HistoryLine[] = [];
  for (const keyword of keywords) {
    const { position, url } = current.get(keyword) ?? { position: null, url: null };
    const past = history.get(keyword) ?? [];
    const before = past.at(-1)?.position ?? null;
    const best = Math.min(...[...past.map((l) => l.position), position].filter((p): p is number => p !== null));
    const where = url ?? past.at(-1)?.url ?? options.site;
    if (before !== null && position === null) {
      findings.push(...toFindings(RANK_RULES[0], `"${keyword}" was at position ${before} and is no longer found`, where, config));
    } else if (before !== null && position !== null && position - before >= options.drop) {
      findings.push(...toFindings(RANK_RULES[1], `"${keyword}" fell from position ${before} to ${position}`, where, config));
    }
    const delta = before !== null && position !== null ? Math.round((before - position) * 10) / 10 : 0;
    rows.push([keyword, position ?? '-', delta > 0 ? `+${delta}` : String(delta), Number.isFinite(best) ? best : '-', url ?? '-']);
    lines.push({ date: new Date().toISOString().slice(0, 10), series: options.series, keyword, position, url });
  }
  if (options.history) appendFileSync(options.history, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));

  const top = (n: number) => [...current.values()].filter((c) => c.position !== null && c.position <= n).length;
  return createReport({
    command: 'rank', target: options.site, findings,
    stats: { Keywords: keywords.length, 'Top 3': top(3), 'Top 10': top(10), 'Not found': keywords.length - current.size, ...extra() },
    table: { columns: ['keyword', 'position', 'change', 'best', 'url'], rows },
  }, config);
}
