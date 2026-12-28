import { closeSync, openSync } from 'node:fs';
import type { DataForSeo, Market } from '../api/dataForSeo';
import { forEachTolerant } from '../api/request';
import { periods, siteProperty, type SearchConsole } from '../api/searchConsole';
import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { readLines, saveResults } from '../utils/jsonLines';
import { normalizeKeyword, uniqueKeywords } from '../utils/keywords';
import { parseTarget, UsageError } from '../utils/target';

export const RANK_RULES = [
  { id: 'rank-lost', severity: 'error', category: 'ranking', description: 'The site must not disappear from the results of a tracked keyword' },
  { id: 'rank-drop', severity: 'warning', category: 'ranking', description: 'Tracked keywords should keep their position' },
] as const satisfies readonly RuleMeta[];

export interface Position {
  position: number | null;
  url: string | null;
}
export interface Ranks {
  /** Keywords for which the site was found. */
  found: Map<string, Position>;
  /** Keywords that could not be checked: nothing is known of their position. */
  unchecked?: Set<string>;
  failures?: string[];
}
export type RankSource = (keywords: string[]) => Promise<Ranks>;

/** Average position over a week, free, for keywords that already bring impressions. */
export const searchConsoleRanks = (gsc: SearchConsole, site: string): RankSource => async (keywords) => {
  const wanted = new Set(keywords);
  const rows = await gsc.query(siteProperty(site), periods(7).current, ['query', 'page']);
  const found = new Map<string, Position & { impressions: number }>();
  for (const { keys: [text = '', url = null], position, impressions } of rows) {
    const query = normalizeKeyword(text);
    if (!wanted.has(query) || (found.get(query)?.impressions ?? 0) >= impressions) continue;
    found.set(query, { position: Math.round(position * 10) / 10, url, impressions });
  }
  return { found };
};

/** Position in live Google results. Each keyword is billed. */
export const serpRanks = (api: DataForSeo, site: string, market: Market, depth: number): RankSource => async (keywords) => {
  const host = parseTarget(site).hostname.replace(/^www\./, '');
  const found = new Map<string, Position>();
  const unchecked = new Set(keywords);
  const failures = await forEachTolerant(keywords, 5, (keyword) => keyword, async (keyword) => {
    const result = (await api.serp(keyword, market, depth)).find((r) => r.domain === host || r.domain.endsWith(`.${host}`));
    unchecked.delete(keyword);
    if (result) found.set(keyword, { position: result.position, url: result.url });
  });
  return { found, unchecked, failures };
};

interface HistoryLine extends Position {
  date: string;
  /** Site, source and market: positions from different ones cannot be compared. */
  series: string;
  keyword: string;
}

function isHistoryLine(value: unknown): value is HistoryLine {
  const line = value as Partial<HistoryLine> | null;
  return typeof line?.keyword === 'string' && typeof line.series === 'string' && typeof line.date === 'string'
    && (line.position === null || typeof line.position === 'number');
}

/** Oldest first, whatever the order of the lines: Git merges may change it. */
function readHistory(file: string, series: string): Map<string, HistoryLine[]> {
  const history = new Map<string, HistoryLine[]>();
  let content: string[];
  try {
    // Before the requests, that may be billed: their results must have a place.
    closeSync(openSync(file, 'a'));
    content = readLines(file);
  } catch (error) {
    throw new UsageError(`Cannot use the history ${file}: ${(error as Error).message}`);
  }
  for (const [i, text] of content.entries()) {
    if (!text.trim()) continue;
    let line: unknown;
    try {
      line = JSON.parse(text);
    } catch {
      throw new UsageError(`${file}: line ${i + 1} is not valid JSON`);
    }
    if (!isHistoryLine(line)) throw new UsageError(`${file}: line ${i + 1} is not a position`);
    if (line.series !== series) continue;
    const keyword = normalizeKeyword(line.keyword);
    history.set(keyword, [...(history.get(keyword) ?? []), line]);
  }
  // Lines of the same day stay in the order of the file.
  for (const lines of history.values()) lines.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return history;
}

export interface RankOptions {
  site: string;
  series: string;
  history?: string;
  /** Lost positions above which a keyword is reported. */
  drop: number;
  /** Results that were read: a site that was further is not lost. */
  depth?: number;
}

/** A slow fall is only visible over several runs. */
const RECENT_DAYS = 30;
const dayOf = (date: Date) => date.toISOString().slice(0, 10);

export async function trackRanks(source: RankSource, inputs: string[], options: RankOptions, config: Config, extra: () => Report['stats'] = () => ({})): Promise<Report> {
  const keywords = uniqueKeywords(inputs);
  if (!keywords.length) throw new UsageError('No keyword: give some as arguments, or use --file');
  const history = options.history ? readHistory(options.history, options.series) : new Map<string, HistoryLine[]>();
  const { found: current, unchecked, failures } = await source(keywords);
  const now = new Date();
  const oldest = dayOf(new Date(now.getTime() - RECENT_DAYS * 86_400_000));
  let notFound = 0;

  const findings: Finding[] = [];
  const rows: (string | number)[][] = [];
  const lines: HistoryLine[] = [];
  for (const keyword of keywords) {
    if (unchecked?.has(keyword)) {
      rows.push([keyword, 'unknown', '0', '-', '-']);
      continue;
    }
    const { position, url } = current.get(keyword) ?? { position: null, url: null };
    const past = history.get(keyword) ?? [];
    const before = past.at(-1)?.position ?? null;
    const best = Math.min(...[...past.map((l) => l.position), position].filter((p): p is number => p !== null));
    const where = url ?? past.at(-1)?.url ?? options.site;
    const recent = past.filter((l): l is HistoryLine & { position: number } => l.position !== null && l.date >= oldest)
      .reduce<{ position: number; date: string } | undefined>((top, l) => (top && top.position <= l.position ? top : l), undefined);
    const isTooFar = position === null && before !== null && before > (options.depth ?? Infinity);
    if (position === null) notFound++;
    if (isTooFar) {
      // Fewer results were read than last time: this says nothing.
    } else if (before !== null && position === null) {
      findings.push(...toFindings(RANK_RULES[0], `"${keyword}" was at position ${before} and is no longer found`, where, config));
    } else if (before !== null && position !== null && position - before >= options.drop) {
      findings.push(...toFindings(RANK_RULES[1], `"${keyword}" fell from position ${before} to ${position}`, where, config));
    } else if (recent && position !== null && position - recent.position >= options.drop) {
      findings.push(...toFindings(RANK_RULES[1], `"${keyword}" fell from position ${recent.position} on ${recent.date} to ${position}`, where, config));
    }
    const delta = before !== null && position !== null ? Math.round((before - position) * 10) / 10 : 0;
    rows.push([keyword, position ?? '-', delta > 0 ? `+${delta}` : String(delta), Number.isFinite(best) ? best : '-', url ?? '-']);
    // Kept as it was, for the next run that reads enough results.
    if (!isTooFar) lines.push({ date: dayOf(now), series: options.series, keyword, position, url });
  }
  const notSaved = options.history ? saveResults(options.history, lines) : [];

  const top = (n: number) => [...current.values()].filter((c) => c.position !== null && c.position <= n).length;
  return createReport({
    command: 'rank', target: options.site, findings, failures: [...(failures ?? []), ...notSaved],
    stats: { Keywords: keywords.length, 'Top 3': top(3), 'Top 10': top(10), 'Not found': notFound, ...extra() },
    table: { columns: ['keyword', 'position', 'change', 'best', 'url'], rows },
  }, config);
}
