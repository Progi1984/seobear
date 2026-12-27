import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import type { HttpClient } from '../http/client';
import { parsePage } from '../page/parse';
import { auditPage } from '../page/rules';

/** Audits individual pages, without crawling. */
export async function audit(urls: URL[], config: Config, clientFor: (url: URL) => HttpClient): Promise<Report> {
  const pages = [];
  for (const url of urls) pages.push(parsePage(await clientFor(url).request(url.href)));
  return createReport(
    {
      command: 'audit',
      target: urls.map((u) => u.href).join(', '),
      stats: { Pages: pages.length },
      findings: pages.flatMap((page) => auditPage(page, config)),
      data: {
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
}
