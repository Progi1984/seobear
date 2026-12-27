import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { forEachTolerant } from './request';
import { byPage, siteProperty, type Row, type SearchConsole } from './searchConsole';

export const DECAY_RULES = [
  { id: 'content-decay', severity: 'warning', category: 'search', description: 'Pages that keep losing clicks need an update' },
] as const satisfies readonly RuleMeta[];

/** Search Console keeps 16 months, so the first of 16 complete ones would be partly erased. */
export const MAX_MONTHS = 15;
const WINDOW = 3;

export interface DecayOptions {
  months: number;
  /** Loss of clicks, in percent, compared with the best period. */
  dropPercent: number;
  /** Monthly clicks that a page had to reach at its best. */
  minClicks: number;
  /** Rows to display. */
  limit: number;
}

/** Last complete calendar months, oldest first. */
export function lastMonths(count: number, now = new Date()): { startDate: string; endDate: string }[] {
  // Data of the last days of a month arrives about three days later.
  const reference = new Date(now.getTime() - 3 * 86_400_000);
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  return Array.from({ length: count }, (_, i) => {
    const offset = count - i;
    return {
      startDate: iso(new Date(Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth() - offset, 1))),
      endDate: iso(new Date(Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth() - offset + 1, 0))),
    };
  });
}

interface Period {
  clicks: number;
  impressions: number;
  position: number;
}

function average(months: (Row | undefined)[]): Period {
  const sum = (pick: (r: Row) => number) => months.reduce((total, r) => total + (r ? pick(r) : 0), 0);
  const impressions = sum((r) => r.impressions);
  return {
    clicks: sum((r) => r.clicks) / (months.length || 1),
    impressions: impressions / (months.length || 1),
    position: impressions ? sum((r) => r.position * r.impressions) / impressions : 0,
  };
}

/** Why clicks fell, from what weighs the most in the loss: positions, impressions, or what is left. */
export function diagnose(before: Period, now: Period): string {
  if (!now.impressions) return 'no longer shown in Google, check that the page was not moved or removed';
  // Clicks are roughly the impressions divided by the position: the logarithms of each change add up.
  const total = Math.log(before.clicks / Math.max(now.clicks, 0.1));
  const position = Math.log(Math.max(now.position, 1) / Math.max(before.position, 1));
  const impressions = Math.log(before.impressions / now.impressions);
  const others = total - position - impressions;
  if (position >= impressions && position >= others) return `position went from ${before.position.toFixed(1)} to ${now.position.toFixed(1)}: update the content`;
  if (impressions >= others) return `shown ${Math.round((1 - now.impressions / before.impressions) * 100)}% less, by fewer searches or for fewer queries: check the topic`;
  return 'fewer clicks for a similar position: check the title and what Google shows above';
}

type Status = 'declining' | 'same as last year' | 'recovering';

interface Decay {
  url: string;
  status: Status;
  best: Period;
  /** Same months of the previous year, when the page was already shown. */
  lastYear?: Period;
  recent: Period;
  /** Loss since the best period, in percent. */
  loss: number;
  /** Clicks of each month, oldest first; null when it is not known. */
  clicks: (number | null)[];
}

/** A page a little below last year has the same season, not a decline. */
const SAME_YEAR = 0.9;

const lossOf = (before: Period, now: Period) => (before.clicks ? (1 - now.clicks / before.clicks) * 100 : 0);

/** `known` tells the months that could be read: a page missing from the others had no visitor. */
function analyse(rows: (Row | undefined)[], known: boolean[], options: DecayOptions): Decay | undefined {
  const period = (start: number) => {
    const read = rows.slice(start, start + WINDOW).filter((_, i) => known[start + i]);
    return read.length ? average(read) : undefined;
  };
  const last = rows.length - WINDOW;
  const recent = period(last);
  if (!recent) return undefined;
  let best = recent;
  for (let start = 0; start + WINDOW <= last; start++) {
    const candidate = period(start);
    if (candidate && candidate.clicks > best.clicks) best = candidate;
  }
  const loss = lossOf(best, recent);
  if (best.clicks < options.minClicks || loss <= 0 || loss < options.dropPercent) return undefined;

  // A page published since then has no season to compare with.
  const yearAgo = last - 12;
  const wasShown = yearAgo >= 0 && rows.slice(yearAgo, yearAgo + WINDOW).every((r) => r?.impressions);
  const lastYear = wasShown ? period(yearAgo) : undefined;

  // The average is still low while the clicks come back.
  const clicksOf = (i: number) => rows[i]?.clicks ?? 0;
  const latest = clicksOf(rows.length - 1);
  const isRising = clicksOf(last) < clicksOf(last + 1) && clicksOf(last + 1) < latest && latest >= best.clicks / 2;
  const isBack = latest > recent.clicks && latest >= best.clicks * (1 - options.dropPercent / 100);
  const status = known.slice(last).every(Boolean) && (isRising || isBack) ? 'recovering'
    : lastYear && recent.clicks >= lastYear.clicks * SAME_YEAR ? 'same as last year' : 'declining';
  const url = rows.filter((r) => r).at(-1)!.keys[0]!;
  return { url, status, best, lastYear, recent, loss: Math.round(loss), clicks: rows.map((r, i) => (known[i] ? (r?.clicks ?? 0) : null)) };
}

function describe({ best, lastYear, recent, loss }: Decay): string {
  const count = (period: Period) => Math.round(period.clicks);
  if (!lastYear) return `${count(recent)} clicks a month, ${count(best)} at best (-${loss}%, no previous year to rule out a season): ${diagnose(best, recent)}`;
  return `${count(recent)} clicks a month, ${count(lastYear)} a year earlier (-${Math.round(lossOf(lastYear, recent))}%) and ${count(best)} at best: ${diagnose(lastYear, recent)}`;
}

export async function contentDecay(gsc: SearchConsole, input: string, options: DecayOptions, config: Config, now = new Date()): Promise<Report> {
  const property = siteProperty(input);
  const months = lastMonths(options.months, now);
  const known = months.map(() => false);
  const history = new Map<string, (Row | undefined)[]>();
  // One month at a time: the API has a limit on parallel requests for each site. The last ones matter most.
  const failures = await forEachTolerant([...months.entries()].reverse(), 1, ([, month]) => month.startDate.slice(0, 7), async ([i, month]) => {
    for (const [key, row] of byPage(await gsc.query(property, month, ['page']))) {
      const rows = history.get(key) ?? Array<Row | undefined>(months.length).fill(undefined);
      rows[i] = row;
      history.set(key, rows);
    }
    known[i] = true;
  });
  if (!history.size) throw new Error(`Search Console has no data for ${property} from ${months[0]!.startDate} to ${months.at(-1)!.endDate}`);
  if (!known.slice(-WINDOW).some(Boolean)) throw new Error(`The last ${WINDOW} months could not be read: ${failures[0]}`);
  // Before the first data, the property did not exist: these are not months without visitors.
  const first = months.findIndex((_, i) => [...history.values()].some((rows) => rows[i]));
  known.fill(false, 0, first);

  const lost = (page: Decay) => (page.lastYear ?? page.best).clicks - page.recent.clicks;
  const pages = [...history.values()].flatMap((rows) => analyse(rows, known, options) ?? []).sort((a, b) => lost(b) - lost(a));
  const withStatus = (status: Status) => pages.filter((p) => p.status === status);
  const sorted = [...withStatus('declining'), ...withStatus('recovering'), ...withStatus('same as last year')];
  return createReport({
    command: 'gsc:decay', target: property,
    findings: withStatus('declining').flatMap((page): Finding[] => toFindings(DECAY_RULES[0], describe(page), page.url, config)),
    stats: {
      Period: `${months[first]!.startDate} to ${months.at(-1)!.endDate}`,
      'Pages analysed': history.size,
      'Declining pages': withStatus('declining').length,
      Recovering: withStatus('recovering').length,
      'Same as last year': withStatus('same as last year').length,
      ...(months.length - first < WINDOW + 12 ? { Seasons: `unknown, less than ${WINDOW + 12} months of data` } : {}),
    },
    table: {
      columns: ['page', 'status', 'best', 'last year', 'now', 'loss', 'clicks by month'],
      rows: sorted.slice(0, options.limit).map((p) => [
        p.url, p.status, Math.round(p.best.clicks), p.lastYear ? Math.round(p.lastYear.clicks) : '?', Math.round(p.recent.clicks), `-${p.loss}%`,
        p.clicks.map((c) => c ?? '?').join(' '),
      ]),
    },
    failures,
    data: { months: months.map((m) => m.startDate.slice(0, 7)), declining: sorted },
  }, config);
}
