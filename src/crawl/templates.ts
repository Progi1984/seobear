import { createHash } from 'node:crypto';
import type { Finding } from '../core/types';
import { groupBy } from '../utils/group';

/** Beyond this number of different folders in one place, they are values (cities, dates...) rather than parts of the site. */
const MAX_FOLDERS = 10;
/** Fewer pages may have the same problem by chance. */
const MIN_PAGES = 5;
/** Some pages of a template may escape its problem, or have been fixed by hand. */
const MIN_SHARE = 0.8;

const segmentsOf = (url: string) => new URL(url).pathname.split('/').filter(Boolean);

/** Second page of a list and the next ones: they share its title, and nobody looks for them in a search engine. */
export const isNextPage = (url: string) => /\/page\/\d+\/?$|[?&]paged?=\d+(?:&|$)/.test(url);

/**
 * Tells which template a page probably comes from, by the shape of its address: "/france/*" for /france/brittany.
 * The more addresses are known, the better.
 */
export function templatesOf(urls: Iterable<string>): (url: string) => string {
  const paths = [...new Set(urls)].map(segmentsOf);
  /** Different folders found after each beginning. */
  const folders = new Map<string, Set<string>>();
  const shape = (segments: string[], depth: number) => {
    let start = '';
    for (const segment of segments.slice(0, depth)) {
      const isValue = /^\d+$/.test(segment) || (folders.get(start)?.size ?? 0) > MAX_FOLDERS;
      start += isValue ? '/*' : `/${segment}`;
    }
    return start;
  };
  // One level after the other: the shape of a level depends on all the folders of the previous ones.
  // Not Math.max(...): a large site has more paths than a function accepts arguments.
  const deepest = paths.reduce((max, p) => Math.max(max, p.length), 0);
  for (let depth = 1; depth < deepest; depth++) {
    for (const segments of paths) {
      if (segments.length <= depth) continue;
      const start = shape(segments, depth - 1);
      const known = folders.get(start);
      if (known) known.add(segments[depth - 1]!);
      else folders.set(start, new Set([segments[depth - 1]!]));
    }
  }
  return (url) => {
    const segments = segmentsOf(url);
    // The last part names the page itself.
    return segments.length ? `${shape(segments, segments.length - 1)}/*` : '/';
  };
}

/** The same pages from one crawl to the next, even when the site gets new ones. */
const drawn = (url: string) => createHash('sha1').update(url).digest('hex');

/** Takes as many pages of each template as possible. The templates with few pages leave their share to the others. */
export function sample(urls: Iterable<string>, limit: number): string[] {
  const all = [...new Set(urls)];
  if (all.length <= limit) return all;
  const piles = [...groupBy(all, templatesOf(all)).values()].map((pile) => {
    const order = new Map(pile.map((url) => [url, drawn(url)]));
    return pile.sort((a, b) => (order.get(a)! < order.get(b)! ? -1 : 1));
  });
  const chosen: string[] = [];
  for (let i = 0; chosen.length < limit; i++) {
    for (const pile of piles) {
      const url = pile[i];
      if (url !== undefined && chosen.length < limit) chosen.push(url);
    }
  }
  return chosen;
}

export interface TemplateProblem {
  rule: string;
  template: string;
  /** Pages of the template that have the problem, and those that were read. */
  pages: number;
  read: number;
}

/** Problems found on almost every page of a template: they are fixed once, there. The most widespread first. */
export function templateProblems(findings: Finding[], pages: string[], templateOf: (url: string) => string): TemplateProblem[] {
  const read = new Map([...groupBy(pages, templateOf)].map(([template, group]) => [template, group.length]));
  const known = new Set(pages);
  return [...groupBy(findings, (f) => f.rule)]
    .flatMap(([rule, group]) => {
      const urls = new Set(group.map((f) => f.url).filter((url) => known.has(url)));
      return [...groupBy(urls, templateOf)].map(([template, found]) => ({ rule, template, pages: found.length, read: read.get(template) ?? 0 }));
    })
    .filter((p) => p.pages >= MIN_PAGES && p.pages >= p.read * MIN_SHARE)
    .sort((a, b) => b.pages - a.pages || a.rule.localeCompare(b.rule));
}
