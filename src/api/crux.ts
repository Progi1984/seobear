import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta, Severity } from '../core/types';
import { ApiClient, forEachTolerant, requireEnv, type ApiOptions } from './request';

export const CRUX_RULES = [
  { id: 'crux-poor', severity: 'error', category: 'performance', description: 'Core Web Vitals of real users must not be "poor"' },
  { id: 'crux-needs-improvement', severity: 'warning', category: 'performance', description: 'Core Web Vitals of real users should be "good"' },
  { id: 'crux-no-data', severity: 'info', category: 'performance', description: 'Not enough Chrome visitors to publish field data' },
  { id: 'crux-regression', severity: 'warning', category: 'performance', description: 'Core Web Vitals must not get worse over time' },
] as const satisfies readonly RuleMeta[];
const rule = (id: (typeof CRUX_RULES)[number]['id']) => CRUX_RULES.find((r) => r.id === id)!;

interface Metric {
  label: string;
  good: number;
  poor: number;
  unit: string;
  core: boolean;
}
/** Limits published by Google, for the 75th percentile. */
const METRICS: Record<string, Metric> = {
  largest_contentful_paint: { label: 'LCP', good: 2500, poor: 4000, unit: ' ms', core: true },
  interaction_to_next_paint: { label: 'INP', good: 200, poor: 500, unit: ' ms', core: true },
  cumulative_layout_shift: { label: 'CLS', good: 0.1, poor: 0.25, unit: '', core: true },
  first_contentful_paint: { label: 'FCP', good: 1800, poor: 3000, unit: ' ms', core: false },
  experimental_time_to_first_byte: { label: 'TTFB', good: 800, poor: 1800, unit: ' ms', core: false },
};

export const FORM_FACTORS = ['PHONE', 'DESKTOP', 'TABLET'] as const;
export type FormFactor = (typeof FORM_FACTORS)[number];

export interface CruxOptions {
  origin: boolean;
  formFactor?: FormFactor;
  history: boolean;
}

type Percentile = number | string | null;
interface CruxRecord {
  metrics: Record<string, { percentiles?: { p75: Percentile }; percentilesTimeseries?: { p75s: Percentile[] } }>;
}

/** CLS is sent as a string; missing periods as null or "NaN". */
const toNumber = (value: Percentile | undefined): number | undefined => {
  const n = value === null || value === undefined ? NaN : Number(value);
  return Number.isNaN(n) ? undefined : n;
};
const rate = (value: number, m: Metric) => (value <= m.good ? 'good' : value <= m.poor ? 'needs improvement' : 'poor');

export class Crux {
  private readonly api: ApiClient;
  private readonly key: string;

  constructor(options: ApiOptions = {}) {
    this.key = requireEnv('CRUX_API_KEY', 'Create a free key with the "Chrome UX Report API" in the Google Cloud console.');
    this.api = new ApiClient(options);
  }

  /** Returns undefined when Chrome has too few visitors to publish data. */
  async record(target: { url: string } | { origin: string }, options: CruxOptions): Promise<CruxRecord | undefined> {
    const { status, data } = await this.api.call<{ record: CruxRecord }>({
      service: 'CrUX',
      url: `https://chromeuxreport.googleapis.com/v1/records:${options.history ? 'queryHistoryRecord' : 'queryRecord'}`,
      headers: { 'x-goog-api-key': this.key },
      json: { ...target, ...(options.formFactor ? { formFactor: options.formFactor } : {}), metrics: Object.keys(METRICS) },
      accept: [404],
    });
    return status === 404 ? undefined : data.record;
  }
}

export async function cruxReport(crux: Crux, urls: URL[], options: CruxOptions, config: Config): Promise<Report> {
  const findings: Finding[] = [];
  const rows: (string | number)[][] = [];

  const names = [...new Set(urls.map((url) => (options.origin ? url.origin : url.href)))];
  const read: string[] = [];

  const failures = await forEachTolerant(names, 1, (name) => name, async (name) => {
    const record = await crux.record(options.origin ? { origin: name } : { url: name }, options);
    read.push(name);
    if (!record) {
      const hint = options.origin ? '' : ', try --origin for the whole site';
      findings.push(...toFindings(rule('crux-no-data'), `No field data${hint}`, name, config));
      return;
    }
    const outdated: string[] = [];
    for (const [id, metric] of Object.entries(METRICS)) {
      const data = record.metrics[id];
      const periods = (data?.percentilesTimeseries?.p75s ?? [data?.percentiles?.p75]).map(toNumber);
      const series = periods.filter((v) => v !== undefined);
      const value = periods.at(-1);
      if (value === undefined) {
        // An old value says nothing about the page of today.
        if (series.length) outdated.push(metric.label);
        continue;
      }
      const rating = rate(value, metric);
      const show = (v: number) => `${v}${metric.unit}`;
      if (rating !== 'good') {
        // FCP and TTFB explain problems but are not Core Web Vitals.
        const severity: Severity | undefined = metric.core ? undefined : 'info';
        const found = toFindings(
          rule(rating === 'poor' ? 'crux-poor' : 'crux-needs-improvement'),
          `${metric.label} is ${show(value)} for 75% of visits (good: ${show(metric.good)} or less)`, name, config,
        );
        findings.push(...found.map((f) => (severity ? { ...f, severity } : f)));
      }
      const first = series[0] ?? value;
      if (options.history && metric.core && value > first * 1.2 && value - first > metric.good * 0.1) {
        findings.push(...toFindings(rule('crux-regression'), `${metric.label} went from ${show(first)} to ${show(value)}`, name, config));
      }
      rows.push([name, metric.label, show(value), rating, ...(options.history ? [series.join(' ')] : [])]);
    }
    if (outdated.length) findings.push(...toFindings(rule('crux-no-data'), `No recent field data for ${outdated.join(', ')}`, name, config));
  });
  return createReport({
    command: 'crux',
    target: names.join(', '),
    findings,
    stats: { Device: options.formFactor ?? 'all', Period: options.history ? 'last 25 collection periods' : 'last 28 days' },
    table: { columns: ['page', 'metric', 'p75', 'rating', ...(options.history ? ['history'] : [])], rows },
    failures,
    data: { pages: read.map((url) => ({ url })) },
  }, config);
}
