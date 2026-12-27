import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Report, RuleMeta } from '../core/types';
import type { PageLoader } from '../crawl/crawler';
import { readPages } from '../crawl/readPages';
import { auditCitability, countChecks, MIN_WORDS } from '../page/citability';
import type { Page } from '../page/parse';

export const CITABILITY_SCORE_RULES = [
  { id: 'cite-score', severity: 'error', category: 'ai', description: 'The citability score must reach the minimum requested' },
] as const satisfies readonly RuleMeta[];

export interface CitabilityOptions {
  /** Pages below fail. */
  minScore?: number;
  /** Rows to display. */
  limit: number;
  /** The crawl stopped before the end of the site. */
  truncated?: boolean;
  /** Pages that could not be read. */
  failures?: string[];
}

export function citabilityReport(pages: Page[], target: string, options: CitabilityOptions, config: Config): Report {
  const { minScore, limit, truncated = false } = options;
  const results = pages.map((page) => ({ url: page.url, ...auditCitability(page, config) }));
  const scored = results.filter((r) => r.score !== undefined).sort((a, b) => a.score! - b.score! || b.words - a.words);
  const findings = results.flatMap((r) => r.findings);
  const failures = [...(options.failures ?? [])];
  if (minScore !== undefined && !scored.length) failures.push(`--min-score checked nothing: no page has ${MIN_WORDS} words of text`);
  for (const { url, score } of scored) {
    if (minScore !== undefined && score! < minScore) {
      findings.push(...toFindings(CITABILITY_SCORE_RULES[0], `Citability score ${score}, below ${minScore}`, url, config));
    }
  }
  return createReport({
    command: 'citability', target, findings,
    stats: {
      'Pages scored': scored.length,
      [`Pages under ${MIN_WORDS} words of text, not scored`]: results.length - scored.length,
      ...(scored.length ? { 'Average score': Math.round(scored.reduce((sum, r) => sum + r.score!, 0) / scored.length) } : {}),
      ...(truncated ? { Crawl: 'partial, other pages are not scored (--max-pages)' } : {}),
    },
    table: {
      columns: ['score', 'checks passed', 'words', 'page'],
      rows: scored.slice(0, limit).map((r) => {
        const { passed, relevant } = countChecks(r.checks);
        return [r.score!, `${passed} of ${relevant}`, r.words, r.url];
      }),
    },
    failures,
    data: { truncated, pages: results.map(({ url, score, words, checks }) => ({ url, score: score ?? null, words, checks })) },
  }, config);
}

/** Scores pages one by one: a page that cannot be read does not lose the others. */
export async function citabilityOf(urls: string[], loadPage: PageLoader, options: CitabilityOptions, config: Config): Promise<Report> {
  const { pages, failures } = await readPages(urls, loadPage);
  return citabilityReport(pages, urls.join(', '), { ...options, failures }, config);
}
