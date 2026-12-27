import type { Site } from '../../src/crawl/crawler';
import { pageFrom } from './page';

/** Site made of in-memory pages; the first one is the start page. */
export function siteFrom(pages: Record<string, string>, origin = 'https://example.com'): Site {
  const list = Object.entries(pages).map(([path, html]) => pageFrom(html, { url: origin + path }));
  const inlinks = new Map<string, Set<string>>();
  for (const page of list) {
    for (const { url } of page.links) if (url !== page.url) inlinks.set(url, (inlinks.get(url) ?? new Set()).add(page.url));
  }
  return {
    startUrl: list[0].url, origin, inlinks,
    pages: new Map(list.map((p) => [p.url, p])),
    visits: new Map(list.map((p) => [p.url, { finalUrl: p.url, status: p.status, redirected: false }])),
    depth: new Map(), blocked: new Set(), robots: { groups: [], sitemaps: [] }, robotsStatus: 200,
    sitemap: { files: [], urls: [], errors: [], unread: [], hreflangsOf: () => new Map(), lastmod: { dated: 0, days: new Set(), invalid: [] } }, external: new Map(), resources: new Map(), trackers: new Set(), targets: new Map(), llmsTxt: false, truncated: false,
  };
}
