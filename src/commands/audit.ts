import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report } from '../core/types';
import { HttpError, type HttpClient } from '../http/client';
import { parsePage } from '../page/parse';
import { auditPage, UNREACHABLE } from '../page/rules';
import { siteDefect } from './doctorHttps';

export interface AuditResult {
  report: Report;
  /** Pages that could not be checked, for a reason that is not a fault of the site. */
  failures: string[];
}

/** Audits individual pages, without crawling. */
export async function audit(urls: URL[], config: Config, clientFor: (url: URL) => HttpClient): Promise<AuditResult> {
  const pages = [];
  const unreachable: Finding[] = [];
  const failures: string[] = [];
  /** Of the first URL, which may redirect to another host. */
  let origin: string | undefined;
  for (const url of urls) {
    try {
      const page = parsePage(await clientFor(url).request(url.href));
      pages.push(page);
      if (url === urls[0]) origin = new URL(page.url).origin;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const defect = siteDefect(error, url);
      if (!defect) failures.push(error.message);
      unreachable.push(...toFindings(UNREACHABLE, defect ?? error.message, url.href, config));
    }
  }
  const report = createReport(
    {
      command: 'audit',
      target: urls.map((u) => u.href).join(', '),
      stats: { Pages: pages.length },
      findings: [...unreachable, ...pages.flatMap((page) => auditPage(page, config))],
      data: {
        ...(origin ? { origin } : {}),
        pages: pages.map((p) => ({
          url: p.url,
          status: p.status,
          title: p.titles[0] ?? null,
          description: p.descriptions[0] ?? null,
          canonical: p.canonical ?? null,
          h1: p.headings.filter((h) => h.level === 1).map((h) => h.text),
          words: p.wordCount,
          links: p.links.length,
          timeMs: p.timeMs,
          structuredData: p.jsonLd.flatMap((j) => j.items.map((i) => i['@type'] ?? null)),
        })),
      },
    },
    config,
  );
  return { report, failures };
}
