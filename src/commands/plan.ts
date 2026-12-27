import type { Row } from '../api/searchConsole';
import { adviceFor } from '../core/advice';
import { pageRows } from '../core/baseline';
import type { Config } from '../core/config';
import { ALL_RULES } from '../core/registry';
import { createReport, isIgnored } from '../core/report';
import type { Finding, Report, Severity } from '../core/types';
import { bareHost, UsageError } from '../utils/target';

export interface PlanInput {
  /** Report of the `crawl` command. */
  crawl: Report;
  /** Search Console rows, by page. */
  traffic?: Row[];
  /** Field data findings about the whole site. */
  vitals?: Finding[];
  /** What is known of the field data, for the report. */
  vitalsStatus?: string;
  /** Data that could not be read. */
  failures?: string[];
}

export interface Action {
  action: string;
  rule: string;
  severity: Severity | 'opportunity';
  effort: number;
  score: number;
  pages: string[];
  /** Impressions of these pages in the period. */
  impressions: number;
  /** Estimated clicks to win, for ranking opportunities only. */
  gain?: number;
}

/** Wide gaps: a detail found on every page must not hide a real error on a few. */
const WEIGHT: Record<Severity, number> = { error: 30, warning: 6, info: 0.5 };
const EFFORT = ['', 'low', 'medium', 'high'];
/** A problem of the whole site weighs as much as pages gathering a third of it. */
const SITE_WIDE = 33;
const SITE_WIDE_RULES = new Set([
  'soft-404', 'robots-txt', 'robots-blocked', 'sitemap-missing', 'sitemap-undeclared', 'sitemap-invalid', 'sitemap-incomplete', 'ai-crawlers', 'llms-txt',
]);
/** Google shows these pages less, or not at all: their impressions hide what they are worth. */
const HIDING_RULES = new Set(['noindex', 'http-status', 'unreachable', 'canonical-broken', 'canonical-elsewhere', 'robots-googlebot', 'meta-refresh']);

/** Rough click-through rates by position, only used to rank opportunities. */
const CTR = [0.28, 0.15, 0.1, 0.07, 0.05, 0.04, 0.03, 0.025, 0.02, 0.018];
export const expectedCtr = (position: number) => CTR[Math.round(position) - 1] ?? 0.01;

/** Same page with or without a final slash, a section, HTTPS or www. */
const pageKey = (url: string): string => {
  if (!URL.canParse(url)) return url;
  const { host, pathname, search } = new URL(url);
  return `${bareHost(host)}${pathname.replace(/\/$/, '')}${search}`;
};
const hostOf = (url: string) => (URL.canParse(url) ? bareHost(new URL(url).host) : '');

/** Adds up the addresses of each page. Google also counts links to a section, for the same searches as their page. */
function byPage(rows: Row[]): Map<string, Row> {
  const pages = new Map<string, Row[]>();
  for (const row of rows) {
    const key = pageKey(row.keys[0]);
    const same = pages.get(key);
    if (same) same.push(row);
    else pages.set(key, [row]);
  }
  return new Map([...pages].map(([key, list]) => {
    const isSection = (r: Row) => r.keys[0].includes('#');
    const whole = list.filter((r) => !isSection(r));
    const main = whole.length ? whole : list;
    const shown = main.reduce((sum, r) => sum + r.impressions, 0);
    const impressions = Math.max(shown, ...list.filter(isSection).map((r) => r.impressions));
    const clicks = list.reduce((sum, r) => sum + r.clicks, 0);
    const best = main.reduce((a, b) => (b.impressions > a.impressions ? b : a));
    return [key, {
      keys: [best.keys[0].replace(/#.*$/s, '')], clicks, impressions, ctr: clicks / (impressions || 1),
      position: main.reduce((sum, r) => sum + r.position * r.impressions, 0) / (shown || 1),
    }];
  }));
}

/** Rows of the crawled site: of production when a preview was crawled. None when no page is in both. */
function trafficOf(crawl: Report, traffic: Row[]): { rows: Map<string, Row>; host: string } {
  const pages = pageRows(crawl);
  const own = hostOf(pages[0]?.url ?? crawl.target);
  const hosts = new Map<string, number>();
  for (const { keys, impressions } of traffic) hosts.set(hostOf(keys[0]), (hosts.get(hostOf(keys[0])) ?? 0) + impressions);
  const host = hosts.has(own) ? own : ([...hosts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? own);
  const found = byPage(traffic.filter((r) => hostOf(r.keys[0]) === host));
  const rows = new Map([...found].map(([key, row]) => [own + key.slice(host.length), row]));
  return { rows: pages.some((p) => rows.has(pageKey(p.url))) ? rows : new Map(), host };
}

/** Findings that the configuration keeps: it may have changed since the crawl. */
const kept = (crawl: Report, config: Config): Finding[] =>
  crawl.findings.flatMap((finding) => {
    const level = config.rules[finding.rule] ?? finding.severity;
    return level === 'off' || isIgnored(finding, config) ? [] : [{ ...finding, severity: level }];
  });

export function buildPlan({ crawl, traffic, vitals = [] }: PlanInput): Action[] {
  const pages = pageRows(crawl);
  if (crawl.command !== 'crawl' || !Array.isArray(crawl.data?.pages)) throw new UsageError('The plan needs the JSON report of the crawl command');
  const { rows } = trafficOf(crawl, traffic ?? []);
  const total = [...rows.values()].reduce((sum, r) => sum + r.impressions, 0);
  const ranks = new Map(pages.map((p) => [pageKey(p.url), Number(p.pageRank) || 0]));
  const start = pageKey(crawl.target);

  /** Share of the site, in percent: visibility in Google when known, internal PageRank otherwise. */
  const importance = (url: string, rule: string): number => {
    const key = pageKey(url);
    // Not a page of the crawl, such as a dead URL of the sitemap: like an average page.
    const rank = ranks.get(key) ?? Math.min(SITE_WIDE, 100 / (ranks.size || 1));
    if (!total) return rank;
    const visibility = ((rows.get(key)?.impressions ?? 0) / total) * 100 + 0.1;
    return HIDING_RULES.has(rule) ? Math.max(visibility, rank) : visibility;
  };

  const groups = new Map<string, Finding[]>();
  for (const finding of [...crawl.findings, ...vitals]) {
    const group = groups.get(finding.rule);
    if (group) group.push(finding);
    else groups.set(finding.rule, [finding]);
  }
  const vitalRules = new Set(vitals.map((v) => v.rule));

  const actions: Action[] = [...groups].map(([rule, findings]) => {
    const { action, effort } = adviceFor(rule, ALL_RULES.find((r) => r.id === rule)?.description ?? rule);
    // Duplicates name one page and list the others.
    const urls = [...new Set(findings.flatMap((f) => [f.url, ...(rule.startsWith('duplicate-') ? (f.details ?? []) : [])]))];
    const weights = new Map(urls.map((u) => [u, importance(u, rule)]));
    // Without its start page, the whole site suffers.
    const isHidden = HIDING_RULES.has(rule) && rule !== 'canonical-elsewhere' && urls.some((u) => pageKey(u) === start);
    const isSiteWide = vitalRules.has(rule) || SITE_WIDE_RULES.has(rule);
    const weight = isHidden ? 100 : isSiteWide ? SITE_WIDE : Math.min(100, [...weights.values()].reduce((sum, w) => sum + w, 0));
    return {
      action, rule, effort, severity: findings[0].severity,
      score: ((isHidden ? WEIGHT.error : WEIGHT[findings[0].severity]) * weight) / effort,
      pages: urls.sort((a, b) => weights.get(b)! - weights.get(a)!),
      impressions: urls.reduce((sum, u) => sum + (rows.get(pageKey(u))?.impressions ?? 0), 0),
    };
  });

  const clicks = [...rows.values()].reduce((sum, r) => sum + r.clicks, 0) || 1;
  const opportunity = (rule: string, action: string, effort: number, gains: { row: Row; gain: number }[]) => {
    const best = gains.filter((g) => g.gain >= 1).sort((a, b) => b.gain - a.gain).slice(0, 20);
    if (!best.length) return;
    const gain = Math.round(best.reduce((sum, g) => sum + g.gain, 0));
    actions.push({
      action, rule, effort, severity: 'opportunity', gain,
      // Doubling the clicks of the site weighs as much as an error on all of it.
      score: (WEIGHT.error * Math.min(100, (gain / clicks) * 100)) / effort,
      pages: best.map((g) => g.row.keys[0]),
      impressions: best.reduce((sum, g) => sum + g.row.impressions, 0),
    });
  };
  const visible = [...rows.values()].filter((r) => r.impressions >= 100);
  opportunity('low-ctr', 'Rewrite titles and descriptions that get few clicks for their position', 1,
    visible.filter((r) => r.position <= 10 && r.ctr < expectedCtr(r.position) / 2)
      .map((row) => ({ row, gain: row.impressions * (expectedCtr(row.position) - row.ctr) })));
  opportunity('near-top', 'Improve pages close to the first results', 2,
    visible.filter((r) => r.position > 3.5 && r.position <= 20)
      .map((row) => ({ row, gain: row.impressions * (expectedCtr(Math.max(1, row.position / 2)) - expectedCtr(row.position)) })));

  const top = Math.max(...actions.map((a) => a.score), Number.MIN_VALUE);
  return actions
    .map((a) => ({ ...a, score: Math.max(1, Math.round((a.score / top) * 100)) }))
    .sort((a, b) => b.score - a.score || a.effort - b.effort || a.rule.localeCompare(b.rule));
}

function weightedBy({ crawl, traffic }: PlanInput): string {
  if (!traffic) return 'internal PageRank (use --gsc for real traffic)';
  if (!traffic.length) return 'internal PageRank, Search Console has no data';
  const { rows, host } = trafficOf(crawl, traffic);
  if (!rows.size) return 'internal PageRank, no crawled page is in this Search Console property';
  return `Search Console impressions of ${host}`;
}

export function planReport(input: PlanInput, limit: number, config: Config): Report {
  const crawl = { ...input.crawl, findings: kept(input.crawl, config) };
  const actions = buildPlan({ ...input, crawl });
  const count = (severity: Severity) => crawl.findings.filter((f) => f.severity === severity).length;
  return createReport({
    command: 'plan', target: crawl.target,
    // One for each action, so that --fail-on and the formats of CI tools work.
    findings: actions.flatMap((a): Finding[] => a.severity === 'opportunity' ? [] : [{
      rule: a.rule, severity: a.severity, category: ALL_RULES.find((r) => r.id === a.rule)?.category ?? 'plan',
      url: a.pages[0], message: a.action, ...(a.pages.length > 1 ? { details: a.pages } : {}),
    }]),
    failures: [...(crawl.failures ?? []), ...(input.failures ?? [])],
    stats: {
      Actions: actions.length,
      'Problems in the crawl': `${count('error')} error(s), ${count('warning')} warning(s), ${count('info')} info`,
      ...(crawl.data?.truncated ? { Crawl: 'partial, other pages may have problems too' } : {}),
      'Pages weighted by': weightedBy(input),
      ...(input.vitalsStatus ? { 'Core Web Vitals': input.vitalsStatus } : {}),
    },
    table: {
      columns: ['priority', 'action', 'effort', 'pages', 'impressions', 'possible clicks', 'start with'],
      rows: actions.slice(0, limit).map((a) => [
        a.score, a.action, EFFORT[a.effort], a.pages.length, a.impressions, a.gain ? `+${a.gain}` : '', a.pages[0],
      ]),
    },
    data: { actions },
  }, config);
}
