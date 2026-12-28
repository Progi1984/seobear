import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import type { PageLoader } from '../crawl/crawler';
import { HttpError } from '../http/client';
import { proposeSchema, toScript, typesOf } from '../page/schema';

export async function schemaReport(urls: string[], loadPage: PageLoader, config: Config): Promise<Report> {
  const proposals = [];
  const failures: string[] = [];
  for (const url of urls) {
    try {
      const page = await loadPage(url);
      if (page.status >= 300) {
        failures.push(`${url} answers ${page.status}`);
        continue;
      }
      const { jsonLd, missing, skipped } = proposeSchema(page);
      const types = (jsonLd['@graph'] as Record<string, unknown>[]).flatMap(typesOf);
      proposals.push({ url: page.url, types, missing, ...(skipped ? { skipped } : {}), jsonLd, script: types.length ? toScript(jsonLd) : null });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      failures.push(error.message);
    }
  }
  return createReport({
    command: 'schema', target: urls.join(', '), findings: [], stats: { Pages: proposals.length },
    table: {
      columns: ['page', 'to add', 'to complete'],
      rows: proposals.map((p) => [p.url, p.types.join(', ') || 'nothing', p.skipped ?? p.missing.join(', ')]),
    },
    failures,
    data: { proposals },
  }, config);
}
