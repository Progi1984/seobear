import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import type { Site } from '../crawl/crawler';
import { internalPageRank } from '../crawl/pagerank';
import { STOP_WORDS } from '../page/keyword';
import type { Page } from '../page/parse';
import { topicKey } from './contentGap';

export interface Suggestion {
  source: string;
  target: string;
  anchor: string;
  /** Pages already linking to the target. */
  inlinks: number;
  score: number;
}

interface Word {
  /** Same for a singular and a plural, with or without accents. */
  key: string;
  start: number;
  end: number;
}

const wordsOf = (text: string): Word[] =>
  [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map((m) => ({ key: topicKey(m[0].toLowerCase()), start: m.index, end: m.index + m[0].length }));

/** A phrase does not cross the end of a sentence, a comma or a bracket. */
const PUNCTUATION = /[|!?;()[\]{}«»"“”…•·]|[.,:](?=\s|$)|\s[–—-]+\s/;
const sentences = (text: string) => text.normalize('NFC').split(PUNCTUATION).map((s) => s.trim()).filter(Boolean);

const MAX_WORDS = 8;
const STOP_KEYS = new Set([...STOP_WORDS].map(topicKey));
/** "December 2026" names a date, not a page. */
const DATE = new Set(`january february march april may june july august september october november december
  janvier fevrier mars avril mai juin juillet aout septembre octobre novembre decembre`.split(/\s+/).map(topicKey));
const isDate = (keys: string[]) => keys.every((key) => DATE.has(key) || /^\d+$/.test(key));
const meaning = (keys: string[]) => keys.filter((key) => !STOP_KEYS.has(key));

const h1Of = (page: Page) => page.headings.filter((h) => h.level === 1).flatMap((h) => sentences(h.text));
const keyOf = (text: string) => wordsOf(text).map((w) => w.key).join(' ');

/** What a page is about: its h1 and title, whole, or their main words when the address or the h1 confirms them. */
function subjects(page: Page, home: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const h1 = h1Of(page);
  const inH1 = new Set(h1.map(keyOf));
  const titles = sentences(page.titles[0] ?? '');
  // "Contact | Brand": the part shared with the home page is not the subject.
  const parts = [...h1, ...titles.filter((part) => titles.length === 1 || inH1.has(keyOf(part)) || !home.has(keyOf(part)))];

  const slug = URL.canParse(page.url) ? new URL(page.url).pathname.split('/').filter(Boolean).at(-1) ?? '' : '';
  const references = [...h1.map(keyOf), keyOf(slug.replace(/\.\w+$/, ''))].map((text) => meaning(text.split(' '))).filter((r) => r.length);
  for (const part of parts) {
    const keys = wordsOf(part).map((w) => w.key);
    if (keys.length >= 2 && keys.length <= MAX_WORDS && !isDate(keys) && meaning(keys).length) found.add(keys.join(' '));
    for (let size = 2; size <= 3; size++) {
      for (let i = 0; i + size <= keys.length; i++) {
        const phrase = keys.slice(i, i + size);
        if (STOP_KEYS.has(phrase[0]!) || STOP_KEYS.has(phrase[size - 1]!) || isDate(phrase)) continue;
        // "better results" is a detail of "Shopify SEO: get better results".
        const important = meaning(phrase);
        if (references.some((r) => important.length > r.length / 2 && important.every((key) => r.includes(key)))) found.add(phrase.join(' '));
      }
    }
  }
  return found;
}

const isLive = (page: Page) => page.isHtml && page.status < 300;
const languageOf = (page: Page) => page.lang?.toLowerCase().split(/[-_]/)[0];
/** On small sites, a page linked from everywhere may simply be useful. */
const MIN_PAGES_FOR_MENU = 5;

export function suggestLinks(site: Site, perPage: number): Suggestion[] {
  const pages = [...site.pages.values()].filter((p) => isLive(p) && !p.noindex && (!p.canonical || p.canonical === p.url));
  const ranks = internalPageRank(site);
  /** Page that a link leads to, after redirects and canonicals. */
  const resolve = (url: string): string => {
    const final = site.visits.get(url)?.finalUrl ?? url;
    return site.pages.get(final)?.canonical ?? final;
  };

  const start = site.pages.get(site.startUrl);
  const home = new Set(start ? [...sentences(start.titles[0] ?? ''), ...h1Of(start)].map(keyOf) : []);
  /** Page of each subject; null when several pages share it, as it does not say which one to link to. */
  const targets = new Map<string, Page | null>();
  const sizes = new Set<number>();
  for (const page of pages) {
    if (page.url === site.startUrl) continue;
    for (const subject of subjects(page, home)) {
      targets.set(subject, targets.has(subject) ? null : page);
      sizes.add(subject.split(' ').length);
    }
  }

  const linksOf = new Map(pages.map((page) => {
    const urls = (list: Page['links']) => new Set(list.map((l) => resolve(l.url)));
    return [page.url, { all: urls(page.links), inContent: urls(page.links.filter((l) => l.inContent)) }];
  }));
  const inlinks = new Map<string, Set<string>>();
  for (const page of site.pages.values()) {
    const source = resolve(page.url);
    for (const { url } of page.links) {
      const target = resolve(url);
      if (target === source) continue;
      const known = inlinks.get(target);
      if (known) known.add(source);
      else inlinks.set(target, new Set([source]));
    }
  }
  // Many sites do not mark their menus: a link found on most pages is part of one.
  const uses = new Map<string, number>();
  for (const { inContent } of linksOf.values()) for (const url of inContent) uses.set(url, (uses.get(url) ?? 0) + 1);
  const isMenu = (url: string) => pages.length >= MIN_PAGES_FOR_MENU && (uses.get(url) ?? 0) > pages.length / 2;

  const best = new Map<string, Suggestion>();
  for (const source of pages) {
    const { all, inContent } = linksOf.get(source.url)!;
    const language = languageOf(source);
    for (const sentence of sentences(source.linkableText)) {
      const words = wordsOf(sentence);
      for (const size of sizes) {
        for (let i = 0; i + size <= words.length; i++) {
          const target = targets.get(words.slice(i, i + size).map((w) => w.key).join(' '));
          if (!target || target.url === source.url || (inContent.has(target.url) && !isMenu(target.url))) continue;
          const targetLanguage = languageOf(target);
          if (language && targetLanguage && language !== targetLanguage) continue;
          const count = inlinks.get(target.url)?.size ?? 0;
          // Strong page to weak page, with a precise text. A menu link already helps a little.
          const score = ((ranks.get(source.url) ?? 0) * size * (all.has(target.url) ? 0.3 : 1)) / (1 + count);
          const key = `${source.url} ${target.url}`;
          if (score <= (best.get(key)?.score ?? -1)) continue;
          const anchor = sentence.slice(words[i]!.start, words[i + size - 1]!.end);
          best.set(key, { source: source.url, target: target.url, anchor, inlinks: count, score });
        }
      }
    }
  }
  const count = new Map<string, number>();
  return [...best.values()]
    .sort((a, b) => b.score - a.score || a.target.localeCompare(b.target))
    .filter((s) => {
      const used = count.get(s.target) ?? 0;
      count.set(s.target, used + 1);
      return used < perPage;
    });
}

export function linkSuggestions(site: Site, options: { perPage: number; limit: number }, config: Config): Report {
  const pages = [...site.pages.values()].filter(isLive);
  if (!pages.length) throw new Error(`No page of ${site.origin} could be read`);
  const suggestions = suggestLinks(site, options.perPage);
  return createReport({
    command: 'links', target: site.origin, findings: [],
    stats: {
      'Pages read': pages.length,
      Suggestions: suggestions.length,
      'Pages to strengthen': new Set(suggestions.map((s) => s.target)).size,
      ...(site.truncated ? { Crawl: 'partial, some links and pages are unknown (--max-pages)' } : {}),
    },
    table: {
      columns: ['from', 'link text', 'to', 'links today'],
      rows: suggestions.slice(0, options.limit).map((s) => [s.source, s.anchor, s.target, s.inlinks]),
    },
    data: { suggestions },
  }, config);
}
