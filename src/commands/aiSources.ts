import { mentions } from '../api/aiVisibility';
import { pageKey } from '../api/searchConsole';
import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import type { HttpClient } from '../http/client';
import { siteDomain } from '../utils/domain';
import { isNonEmpty } from '../utils/group';
import { UsageError } from '../utils/target';
import { readSourcePages } from './sourcePages';

interface Answer {
  assistant: string;
  prompt: string;
  mentioned: boolean;
  sources: string[];
}
interface VisibilityData {
  brand: string;
  site: string;
  answers: Answer[];
}

export interface SourcePage {
  url: string;
  /** Answers citing the page. */
  answers: number;
  /** Among them, answers that leave the brand out. */
  withoutBrand: number;
  /** Does the page name the brand? Undefined when it is not known. */
  mentionsBrand?: boolean;
  error?: string;
}
export interface SourceSite {
  /** Domain of the site, all its subdomains included. */
  host: string;
  own: boolean;
  answers: number;
  withoutBrand: number;
  assistants: string[];
  pages: SourcePage[];
}

/** Added by the assistants, Google and social networks. */
const TRACKING = /^(utm_\w+|srsltid|gclid|fbclid|msclkid|mc_cid|mc_eid)$/i;
const ASSISTANT = /^(https?:\/\/)?(www\.)?(chatgpt|openai|perplexity|claude|anthropic)(\.\w+)?\/?$/i;

/** Address of a page without tracking parameters: the same page must be counted once. */
export function cleanSource(source: unknown): URL | undefined {
  if (typeof source !== 'string' || !URL.canParse(source)) return undefined;
  const url = new URL(source);
  if (!/^https?:$/.test(url.protocol)) return undefined;
  url.hash = '';
  for (const [name, value] of [...url.searchParams]) {
    if (TRACKING.test(name) || (/^(ref|source)$/i.test(name) && ASSISTANT.test(value))) url.searchParams.delete(name);
  }
  return url;
}

const isAnswer = (value: unknown): value is Answer => {
  const answer = value as Partial<Answer> | null;
  return typeof answer === 'object' && answer !== null && typeof answer.assistant === 'string' && typeof answer.mentioned === 'boolean' && Array.isArray(answer.sources);
};

interface Visibility extends VisibilityData {
  /** What makes the figures incomplete. */
  notes: Record<string, string | number>;
}

export function readVisibility(reports: Report[]): Visibility {
  // "*.json" may list a file twice, or a copy of it.
  const unique = [...new Map(reports.map((report) => [JSON.stringify(report), report])).values()];
  const all = unique.map((report) => {
    if (report.command !== 'ai:visibility') throw new UsageError(`Expected JSON reports of the ai:visibility command, not of ${report.command}`);
    const data = report.data as Partial<VisibilityData> | undefined;
    if (!data?.brand || !data.site || !Array.isArray(data.answers)) {
      throw new UsageError('A report of ai:visibility was saved by an older version, without the brand: run ai:visibility again');
    }
    return data as VisibilityData;
  });
  if (!isNonEmpty(all)) throw new UsageError('No report to read');
  if (new Set(all.map((d) => `${d.brand.trim().toLowerCase()}\n${d.site}`)).size > 1) throw new UsageError('The reports are about different brands');
  const answers = all.flatMap((d) => d.answers);
  const readable = answers.filter(isAnswer);
  const partial = unique.filter((report) => report.failures?.length).length;
  return {
    brand: all[0].brand, site: all[0].site, answers: readable,
    notes: {
      ...(reports.length > unique.length ? { 'Identical reports left out': reports.length - unique.length } : {}),
      ...(partial ? { 'Partial reports': `${partial}, some questions have no answer` } : {}),
      ...(answers.length > readable.length ? { 'Unreadable answers left out': answers.length - readable.length } : {}),
    },
  };
}

/** Sites to work on first: those cited in most answers that leave the brand out. */
const byInterest = (a: { withoutBrand: number; answers: number }, b: typeof a) => b.withoutBrand - a.withoutBrand || b.answers - a.answers;

export function groupSources({ site, answers }: VisibilityData): SourceSite[] {
  type Entry = Omit<SourceSite, 'pages'> & { pages: Map<string, SourcePage> };
  const sites = new Map<string, Entry>();
  for (const answer of answers) {
    const pages = new Map<string, URL>();
    for (const url of answer.sources.map(cleanSource)) if (url && !pages.has(pageKey(url.href))) pages.set(pageKey(url.href), url);
    const cited = new Set<string>();
    for (const [key, { href, hostname }] of pages) {
      const own = hostname === site || hostname.endsWith(`.${site}`);
      const host = own ? site : siteDomain(hostname);
      const entry: Entry = sites.get(host) ?? { host, own, answers: 0, withoutBrand: 0, assistants: [], pages: new Map() };
      sites.set(host, entry);
      const page = entry.pages.get(key) ?? { url: href, answers: 0, withoutBrand: 0 };
      entry.pages.set(key, page);
      page.answers++;
      if (!answer.mentioned) page.withoutBrand++;
      if (cited.has(host)) continue;
      cited.add(host);
      entry.answers++;
      if (!answer.mentioned) entry.withoutBrand++;
      if (!entry.assistants.includes(answer.assistant)) entry.assistants.push(answer.assistant);
    }
  }
  return [...sites.values()]
    .map((entry) => ({ ...entry, pages: [...entry.pages.values()].sort(byInterest) }))
    .sort((a, b) => Number(a.own) - Number(b.own) || byInterest(a, b) || a.host.localeCompare(b.host));
}

export interface SourcesOptions {
  limit: number;
  /** Pages to read, to see whether they name the brand. */
  check?: { client: HttpClient; pages: number };
}

export async function aiSources(reports: Report[], options: SourcesOptions, config: Config): Promise<Report> {
  const { notes, ...data } = readVisibility(reports);
  const sites = groupSources(data);
  const checked: Record<string, number> = {};
  if (options.check) {
    const { client, pages } = options.check;
    const all = sites.filter((s) => !s.own).flatMap((s) => s.pages).sort(byInterest);
    const targets = all.slice(0, pages);
    await readSourcePages(client, targets, (content) => mentions(content, data.brand), (page, result) => {
      if ('error' in result) page.error = result.error;
      else page.mentionsBrand = result.found;
    });
    const failed = targets.filter((p) => p.error).length;
    checked['Pages read'] = targets.length - failed;
    if (failed) checked['Pages that could not be read'] = failed;
    if (all.length > targets.length) checked['Pages left out by --max-pages'] = all.length - targets.length;
  }

  const presence = (site: SourceSite) => {
    if (site.own) return 'your site';
    const known = site.pages.filter((p) => p.mentionsBrand !== undefined);
    if (known.length) return `${known.filter((p) => p.mentionsBrand).length}/${known.length} pages`;
    const error = site.pages.find((p) => p.error)?.error;
    return error ? `unknown: ${error}` : 'not read';
  };
  return createReport({
    command: 'ai:sources', target: `${data.brand} (${data.site})`, findings: [],
    stats: {
      Answers: data.answers.length,
      'Answers citing your site': sites.find((s) => s.own)?.answers ?? 0,
      'Other sites cited': sites.filter((s) => !s.own).length,
      ...(sites.length ? {} : { Sources: 'none, these answers cite no page' }),
      ...checked,
      ...notes,
    },
    table: {
      columns: ['site', 'without you', 'answers', 'assistants', ...(options.check ? ['names you'] : []), 'page to look at first'],
      rows: sites.slice(0, options.limit).map((s) => [
        s.host, s.withoutBrand, s.answers, s.assistants.length, ...(options.check ? [presence(s)] : []), s.pages[0]?.url ?? '-',
      ]),
    },
    data: { sites },
  }, config);
}
