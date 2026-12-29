import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import { auditContent } from '../page/content';
import type { Page } from '../page/parse';

export interface Article {
  page: Page;
  keyword?: string;
}

export function contentReport(articles: Article[], target: string, options: { lang?: string; failures?: string[] }, config: Config): Report {
  const results = articles.map(({ page, keyword }) => ({ url: page.url, keyword, ...auditContent(page, { keyword, lang: options.lang }, config) }));
  const withoutKeyword = results.filter((r) => !r.keyword).length;
  const withText = results.filter((r) => r.words).length;
  const failures = [...(options.failures ?? [])];
  if (results.length && !withText) failures.push(`No text to check in ${results.map((r) => r.url).join(', ')}`);
  return createReport({
    command: 'content', target,
    findings: results.flatMap((r) => r.findings),
    failures,
    stats: {
      Articles: results.length,
      Words: results.reduce((sum, r) => sum + r.words, 0),
      ...(withText < results.length ? { 'Without any text': results.length - withText } : {}),
      ...(withoutKeyword ? { 'Without a keyword, topic not checked': withoutKeyword } : {}),
    },
    table: {
      columns: ['keyword', 'uses', 'words', 'words per sentence', 'article'],
      rows: results.map((r) => [r.keyword ?? '-', r.keyword ? r.uses : '-', r.words, r.sentences ? Math.round(r.sentenceWords / r.sentences) : '-', r.url]),
    },
  }, config);
}
