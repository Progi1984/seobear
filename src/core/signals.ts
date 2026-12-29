import type { PageRow } from './baseline';
import type { Config } from './config';
import { isIgnored, toFindings } from './report';
import type { Finding, RuleMeta } from './types';

export const SIGNAL_RULES = [
  {
    id: 'signal-lost', severity: 'warning', category: 'changes',
    description: 'A page must not lose structured data, hreflang or Open Graph tags by accident (diff and --baseline)',
  },
] as const satisfies readonly RuleMeta[];

/** Lists of tags in the pages of a report, compared from one report to the next. */
const SIGNALS = { structuredData: 'structured data', hreflang: 'hreflang', openGraph: 'Open Graph' };
export const SIGNAL_FIELDS = Object.keys(SIGNALS);

/** Whether both lists were read in the same way: otherwise, a difference proves nothing. */
export function isComparable(field: string, previous: PageRow, page: PageRow, sameLanguages: boolean): boolean {
  // Tags added by JavaScript are only seen by a browser.
  return !SIGNAL_FIELDS.includes(field) || (previous.rendered === page.rendered && (field !== 'hreflang' || sameLanguages));
}

export interface LostSignals {
  findings: Finding[];
  /** Pages with tags that could not be compared. */
  notCompared: number;
}

export function lostSignals(pairs: (readonly [previous: PageRow, page: PageRow])[], sameLanguages: boolean, config: Config): LostSignals {
  const result: LostSignals = { findings: [], notCompared: 0 };
  for (const [previous, page] of pairs) {
    // An error page has lost everything: its status is the problem.
    if (Number(page.status) >= 400) continue;
    let isPartial = false;
    const lost = Object.entries(SIGNALS).flatMap(([field, name]) => {
      const [was, is] = [previous[field], page[field]];
      if (!Array.isArray(was) || !Array.isArray(is)) return [];
      const gone = was.filter((value) => !is.includes(value));
      if (!gone.length) return [];
      if (isComparable(field, previous, page, sameLanguages)) return [`${name}: ${gone.join(', ')}`];
      isPartial = true;
      return [];
    });
    if (isPartial) result.notCompared++;
    const output = lost.length ? { message: 'The page lost tags', details: lost } : undefined;
    result.findings.push(...toFindings(SIGNAL_RULES[0], output, page.url, config).filter((f) => !isIgnored(f, config)));
  }
  return result;
}
