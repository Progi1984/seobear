import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import type { Site } from '../crawl/crawler';
import type { Page } from '../page/parse';

export const STOP_WORDS = new Set(
  `a an and are as at be but by can do for from has have how i if in is it its more my new no not of on or our out so than that the
  their there they this to up us was we what when which who why will with you your all about get one other over any use using
  au aux avec ce ces cet cette comme comment dans de des du elle en est et eux il ils je la le les leur leurs lui ma mais mes moi mon
  ne nos notre nous on ou où par pas plus pour pourquoi qu que quel quelle quels qui sa sans se ses si son sont sur ta te tes toi ton tous tout toute
  toutes tu un une vos votre vous y à été être c d j l m n s t`.split(/\s+/),
);

/** Accents may be separate characters, that some alphabets always need. */
const words = (text: string) => text.normalize('NFC').toLowerCase().replace(/[’']/g, ' ').match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];

/** Same for "audit" and "audits", "référencement" and "referencement". */
export const topicKey = (phrase: string) =>
  phrase.normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(' ').map((word) => (/[^s]s$|[^x]x$/.test(word) && word.length > 3 ? word.slice(0, -1) : word)).join(' ');

/** Phrases of one to three words that do not start or end with a stop word. */
export function phrases(text: string): Set<string> {
  const list = words(text);
  const found = new Set<string>();
  for (let size = 1; size <= 3; size++) {
    for (let i = 0; i + size <= list.length; i++) {
      const slice = list.slice(i, i + size);
      if (STOP_WORDS.has(slice[0]) || STOP_WORDS.has(slice[size - 1])) continue;
      if (size === 1 && (slice[0].length < 4 || /^\d+$/.test(slice[0]))) continue;
      found.add(slice.join(' '));
    }
  }
  return found;
}

const livePages = (site: Site) => [...site.pages.values()].filter((p) => p.isHtml && p.status < 300 && !p.noindex);
/** Titles and headings say what a page is about; menus and body text are noise. Keys, with the words of the page. */
const topicsOf = (page: Page) =>
  new Map([page.titles[0] ?? '', ...page.headings.filter((h) => h.level <= 3).map((h) => h.text)].flatMap((t) => [...phrases(t)].map((phrase) => [topicKey(phrase), phrase] as const)));

interface Topic {
  label: string;
  urls: string[];
}

function topics(site: Site): Map<string, Topic> {
  const pages = livePages(site);
  const map = new Map<string, Topic>();
  for (const page of pages) {
    for (const [key, label] of topicsOf(page)) {
      const topic = map.get(key) ?? { label, urls: [] };
      topic.urls.push(page.url);
      map.set(key, topic);
    }
  }
  // A brand or a footer heading is on most pages: it is not a topic.
  if (pages.length >= 5) for (const [topic, { urls }] of map) if (urls.length > pages.length * 0.6) map.delete(topic);
  return map;
}

/** Topics that competitors cover in titles and headings, and that the site never mentions. */
export function contentGap(own: Site, competitors: Site[], options: { limit: number; minCompetitors: number }, config: Config): Report {
  if (!livePages(own).length) throw new Error(`No page of ${own.origin} could be read: every topic would seem to be missing`);
  const mentioned = new Set<string>();
  for (const page of livePages(own)) for (const phrase of phrases(`${page.titles[0] ?? ''} ${page.text}`)) mentioned.add(topicKey(phrase));
  const gap = new Map<string, { label: string; hosts: Set<string>; urls: string[] }>();
  for (const site of competitors) {
    for (const [topic, { label, urls }] of topics(site)) {
      if (mentioned.has(topic)) continue;
      const entry = gap.get(topic) ?? { label, hosts: new Set<string>(), urls: [] };
      entry.hosts.add(new URL(site.origin).host);
      entry.urls.push(...urls);
      gap.set(topic, entry);
    }
  }
  const sorted = [...gap]
    .filter(([, g]) => g.hosts.size >= options.minCompetitors)
    .sort(([a, x], [b, y]) => y.hosts.size - x.hosts.size || y.urls.length - x.urls.length || b.split(' ').length - a.split(' ').length || a.localeCompare(b));
  // "running shoes" makes "running" and "shoes" redundant when they come from the same pages.
  const kept: typeof sorted = [];
  for (const [topic, g] of sorted) {
    if (kept.length >= options.limit) break;
    const redundant = kept.some(([k, other]) => other.urls.length === g.urls.length && (` ${k} `.includes(` ${topic} `) || ` ${topic} `.includes(` ${k} `)));
    if (!redundant) kept.push([topic, g]);
  }
  return createReport({
    command: 'content-gap', target: own.origin, findings: [],
    failures: competitors.filter((c) => !livePages(c).length).map((c) => `No page of ${c.origin} could be read`),
    stats: {
      'Pages read': livePages(own).length,
      ...(own.truncated ? { 'To check': 'your site was only partly read, some of these topics may be on it (--max-pages)' } : {}),
      ...Object.fromEntries(competitors.map((c) => [`Pages read on ${new URL(c.origin).host}`, livePages(c).length])),
    },
    table: { columns: ['topic', 'competitors', 'pages', 'example'], rows: kept.map(([, g]) => [g.label, g.hosts.size, g.urls.length, g.urls[0]]) },
  }, config);
}
