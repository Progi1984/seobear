import { ApiClient, type ApiOptions } from '../api/request';
import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import { authorityScore, registeredDomain, type Missing, type Referrers, type WebGraph } from '../data/commonCrawl';
import { UsageError } from '../utils/target';

const isMissing = (value: object): value is Missing => 'missing' in value;
const explain = ({ domain, parent }: Missing) =>
  parent ? `${domain} is a subdomain in the Common Crawl graph: use ${parent}` : `${domain} is not in the Common Crawl graph`;

export async function authority(graph: WebGraph, inputs: string[], config: Config): Promise<Report> {
  const domains = [...new Set(inputs.map(registeredDomain))];
  const ranks = await graph.ranks(domains);
  const failures: string[] = [];
  const rows = domains.map((domain): (string | number)[] => {
    const rank = ranks.get(domain)!;
    if (!isMissing(rank)) return [domain, authorityScore(rank.harmonicRank), rank.harmonicRank, rank.pageRank, rank.hosts];
    // Asking again with the right name gives an answer. A domain nobody links to has none.
    if (rank.parent) failures.push(explain(rank));
    return [domain, rank.parent ? 'unknown' : 0, 'unknown', 'unknown', 0];
  });
  return createReport({
    command: 'authority', target: inputs.join(', '), findings: [], failures,
    stats: { Source: `Common Crawl ${await graph.latestRelease()}` },
    table: { columns: ['domain', 'authority', 'centrality rank', 'PageRank rank', 'hosts'], rows },
  }, config);
}

export async function referringDomains(graph: WebGraph, input: string, options: { limit: number; compare?: string[] }, config: Config): Promise<Report> {
  const domain = registeredDomain(input);
  const others = [...new Set((options.compare ?? []).map(registeredDomain))].filter((other) => other !== domain);
  const results = await graph.referrers([domain, ...others]);
  const failures: string[] = [];
  const competitors = others.flatMap((other): Referrers[] => {
    const result = results.get(other)!;
    if (!isMissing(result)) return [result];
    failures.push(explain(result));
    return [];
  });
  const found = results.get(domain)!;
  // Nobody links to a new site yet: its competitors are all the more useful. A subdomain is a mistake.
  if (isMissing(found) && (found.parent || !competitors.length)) throw new UsageError([explain(found), ...failures].join('; '));
  if (others.length && !competitors.length) throw new UsageError(failures.join('; '));
  const own: Referrers = isMissing(found) ? { domain, release: await graph.latestRelease(), total: 0, referrers: [] } : found;

  let rows: (string | number)[][];
  let columns: string[];
  if (competitors.length) {
    // Link gap: who links to competitors and not to this site.
    const known = new Set([own.domain, ...own.referrers.map((r) => r.domain)]);
    const gap = new Map<string, { rank?: number; targets: string[] }>();
    for (const { domain, referrers } of competitors) {
      for (const r of referrers) {
        if (known.has(r.domain)) continue;
        gap.set(r.domain, { rank: r.rank, targets: [...(gap.get(r.domain)?.targets ?? []), domain] });
      }
    }
    columns = ['referring domain', 'authority', 'links to'];
    rows = [...gap]
      .sort(([, a], [, b]) => b.targets.length - a.targets.length || (a.rank ?? Infinity) - (b.rank ?? Infinity))
      .map(([domain, g]) => [domain, g.rank ? authorityScore(g.rank) : '<25', g.targets.join(' ')]);
  } else {
    columns = ['referring domain', 'authority'];
    rows = own.referrers.map((r) => [r.domain, r.rank ? authorityScore(r.rank) : '<25']);
  }
  return createReport({
    command: 'backlinks', target: own.domain, findings: [], failures,
    stats: {
      'Referring domains': isMissing(found) ? '0, not in the graph yet' : own.total,
      ...Object.fromEntries(competitors.map((c) => [`Referring domains of ${c.domain}`, c.total])),
      ...(competitors.length ? { 'Link gap': rows.length } : {}),
      Source: `Common Crawl ${own.release}`,
    },
    table: { columns, rows: rows.slice(0, options.limit) },
  }, config);
}

const QUESTIONS: Record<string, string[]> = {
  fr: ['comment', 'pourquoi', 'quel', 'quand', 'combien', 'où', 'qui'],
  en: ['how', 'why', 'what', 'when', 'which', 'where', 'who'],
};

/** An engine that keeps failing is refusing robots. */
const MAX_ERRORS_IN_A_ROW = 3;

export interface KeywordOptions {
  lang: string;
  country: string;
  /** Also tries the seed followed by each letter. */
  deep: boolean;
  delayMs?: number;
}

/** Keyword ideas from the public autocompletion of Google and Bing. */
export async function keywordIdeas(seeds: string[], options: KeywordOptions, config: Config, apiOptions: ApiOptions = {}): Promise<Report> {
  const api = new ApiClient({ retries: 1, ...apiOptions });
  const { lang, country } = options;
  const engines = [
    { name: 'google', url: (q: string) => `https://suggestqueries.google.com/complete/search?${new URLSearchParams({ client: 'firefox', ie: 'utf8', oe: 'utf8', hl: lang, gl: country, q }).toString()}` },
    { name: 'bing', url: (q: string) => `https://api.bing.com/osjson.aspx?${new URLSearchParams({ mkt: `${lang}-${country.toUpperCase()}`, query: q }).toString()}` },
  ];
  const ideas = new Map<string, { seed: string; engines: Set<string>; count: number }>();
  const status = new Map(engines.map(({ name }) => [name, { answers: 0, errors: 0, inARow: 0, last: '' }]));

  for (const seed of seeds) {
    const queries = [seed, ...(QUESTIONS[lang] ?? []).map((q) => `${q} ${seed}`)];
    if (options.deep) queries.push(...[...'abcdefghijklmnopqrstuvwxyz'].map((letter) => `${seed} ${letter}`));
    for (const query of queries) {
      await Promise.all(engines.map(async ({ name, url }) => {
        const state = status.get(name)!;
        if (state.inARow >= MAX_ERRORS_IN_A_ROW) return;
        try {
          const { data } = await api.call<[string, string[]?] | undefined>({ service: `${name} autocompletion`, url: url(query) });
          state.answers++;
          state.inARow = 0;
          for (const suggestion of new Set((data?.[1] ?? []).map((text) => text.trim().toLowerCase().normalize('NFC')))) {
            const idea = ideas.get(suggestion) ?? { seed, engines: new Set<string>(), count: 0 };
            idea.engines.add(name);
            idea.count++;
            ideas.set(suggestion, idea);
          }
        } catch (error) {
          // One engine may refuse robots: keep the other.
          state.errors++;
          state.inARow++;
          state.last = (error as Error).message;
        }
      }));
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
  }
  const states = [...status.values()];
  if (states.every((s) => !s.answers)) throw new Error(states.map((s) => s.last).join('; '));
  const describe = (list: typeof states) => list.map((s) => s.last).join('; ');
  const unavailable = states.filter((s) => !s.answers);
  const incomplete = states.filter((s) => s.answers && s.errors);
  const rows = [...ideas]
    .sort(([a, x], [b, y]) => y.engines.size - x.engines.size || y.count - x.count || a.localeCompare(b))
    .map(([keyword, i]) => [keyword, keyword.split(/\s+/).length, i.count, [...i.engines].sort().join(' '), i.seed]);
  return createReport({
    command: 'keywords', target: seeds.join(', '), findings: [],
    stats: { Ideas: rows.length, ...(unavailable.length ? { Unavailable: describe(unavailable) } : {}), ...(incomplete.length ? { Incomplete: describe(incomplete) } : {}) },
    table: { columns: ['keyword', 'words', 'suggested', 'engines', 'seed'], rows },
  }, config);
}
