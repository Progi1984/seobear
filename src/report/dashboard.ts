import { createHash } from 'node:crypto';
import { buildPlan, type Action } from '../commands/plan';
import { adviceFor } from '../core/advice';
import { SEVERITIES, type Report, type RuleMeta } from '../core/types';
import { groupBy } from '../utils/group';

/**
 * Short JSON for dashboards that read it every day: whole numbers to draw, and
 * things to do. Unlike the `json` format, its size does not grow with the site.
 * Fields may be added; removing or changing one needs a new `schema` number.
 */
export interface Dashboard {
  schema: 1;
  tool: 'seobear';
  version: string;
  command: string;
  /** Host, or the target as typed when it is not a URL. */
  site: string;
  /** Day of the figures, in UTC. */
  date: string;
  generatedAt: string;
  /** The crawl stopped before the end, or a part could not be read: figures cannot be compared with those of a complete one. */
  partial: boolean;
  /** With a baseline, counts of new problems only. Counts are missing for `plan`, which only has actions: a zero would be wrong. */
  metrics: { errors?: number; warnings?: number; infos?: number; pages?: number; health_score?: number };
  todos: Todo[];
  /** Things to do left out of the list. */
  hidden_todos: number;
}

export interface Todo {
  /** The same every day as long as the problem lasts, 190 characters at most. */
  key: string;
  rule: string;
  severity: Action['severity'];
  /** From 1 to 100. Null without a crawl, which tells how much of the site is concerned. */
  priority: number | null;
  /** 1: minutes, 2: hours, 3: days. */
  effort: number;
  title: string;
  /** Message of the first problem, as an example. */
  details: string | null;
  pages: number;
  examples: string[];
  /** Estimate of the clicks to win in four weeks, for opportunities of Search Console. */
  possible_clicks: number | null;
}

const MAX_TODOS = 20;
const MAX_EXAMPLES = 5;
const MAX_KEY = 190;

function siteOf(target: string): string {
  try {
    return new URL(target).host || target;
  } catch {
    return target;
  }
}

function keyOf(site: string, rule: string): string {
  const key = `${site}:${rule}`;
  return key.length <= MAX_KEY ? key : `${createHash('sha1').update(site).digest('hex')}:${rule}`;
}

/** Actions of the report, most urgent first. Without a crawl, there is no priority. */
function actionsOf(report: Report, rules: RuleMeta[]): (Omit<Action, 'score'> & { score: number | null })[] {
  if (Array.isArray(report.data?.actions)) return report.data.actions as Action[];
  // Other commands may list their pages too, but not how much each one weighs.
  if (report.command === 'crawl' && Array.isArray(report.data?.pages)) return buildPlan({ crawl: report });
  return [...groupBy(report.findings, (f) => f.rule)]
    .map(([rule, findings]) => ({
      ...adviceFor(rule, rules.find((r) => r.id === rule)?.description ?? rule),
      rule, severity: findings[0].severity, score: null, pages: [...new Set(findings.map((f) => f.url))], impressions: 0,
    }))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.pages.length - a.pages.length || a.rule.localeCompare(b.rule));
}

export function toDashboard(report: Report, rules: RuleMeta[]): Dashboard {
  const site = siteOf(report.target);
  const actions = actionsOf(report, rules);
  const { healthScore, pages, truncated } = report.data ?? {};
  return {
    schema: 1, tool: 'seobear', version: report.version, command: report.command,
    site, date: report.generatedAt.slice(0, 10), generatedAt: report.generatedAt,
    partial: truncated === true || Boolean(report.failures?.length),
    metrics: {
      ...(report.command === 'plan' ? {} : { errors: report.summary.error, warnings: report.summary.warning, infos: report.summary.info }),
      ...(Array.isArray(pages) ? { pages: pages.length } : {}),
      ...(typeof healthScore === 'number' ? { health_score: healthScore } : {}),
    },
    todos: actions.slice(0, MAX_TODOS).map((a) => ({
      key: keyOf(site, a.rule), rule: a.rule, severity: a.severity, priority: a.score, effort: a.effort, title: a.action,
      details: report.findings.find((f) => f.rule === a.rule)?.message ?? null,
      pages: a.pages.length, examples: a.pages.slice(0, MAX_EXAMPLES), possible_clicks: a.gain ?? null,
    })),
    hidden_todos: Math.max(0, actions.length - MAX_TODOS),
  };
}
