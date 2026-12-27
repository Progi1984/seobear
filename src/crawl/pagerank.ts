import type { Site } from './crawler';

/** Internal PageRank: how link equity flows between pages, as a share of 100. */
export function internalPageRank(site: Site, iterations = 30, damping = 0.85): Map<string, number> {
  const urls = [...site.pages.keys()];
  const targets = new Map(
    urls.map((url) => {
      const page = site.pages.get(url)!;
      const links = page.nofollow || page.status >= 300 ? [] : page.links.filter((l) => !l.rel.includes('nofollow'));
      const finals = links.map((l) => site.visits.get(l.url)?.finalUrl ?? l.url);
      return [url, [...new Set(finals)].filter((t) => t !== url && site.pages.has(t))];
    }),
  );
  let ranks = new Map(urls.map((url) => [url, 1 / urls.length]));
  for (let i = 0; i < iterations; i++) {
    const dangling = urls.reduce((sum, url) => sum + (targets.get(url)!.length ? 0 : ranks.get(url)!), 0);
    const next = new Map(urls.map((url) => [url, (1 - damping + damping * dangling) / urls.length]));
    for (const url of urls) {
      const out = targets.get(url)!;
      for (const target of out) next.set(target, next.get(target)! + (damping * ranks.get(url)!) / out.length);
    }
    ranks = next;
  }
  return new Map([...ranks].map(([url, rank]) => [url, Math.round(rank * 10_000) / 100]));
}
