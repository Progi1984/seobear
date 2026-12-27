import { applyBaseline, isComplete, NOT_COMPARED, originStripper, pageRows, readBaseline, sameLanguages, type PageRow } from '../core/baseline';
import type { Config } from '../core/config';
import { createReport, isIgnored } from '../core/report';
import { isComparable, SIGNAL_FIELDS, SIGNAL_RULES } from '../core/signals';
import type { PageChanges, Report } from '../core/types';

const WATCHED = ['status', 'title', 'description', 'h1', 'canonical', 'noindex', ...SIGNAL_FIELDS];

/** Lists pages that appeared, disappeared or whose main SEO tags changed. */
export function pageChanges(before: Report, after: Report): PageChanges {
  const strip = originStripper(before, after);
  const rows = (report: Report) => new Map(pageRows(report).map((page) => [strip(page.url), page]));
  const [old, current] = [rows(before), rows(after)];
  const show = (value: unknown): string =>
    Array.isArray(value) ? value.map(show).join(', ') : typeof value === 'string' ? strip(value) : JSON.stringify(value);
  /** `audit` keeps every h1, `crawl` the first one. */
  const read = (page: PageRow, other: PageRow, field: string) => {
    const value = page[field];
    return show(Array.isArray(value) && !Array.isArray(other[field]) ? (value[0] ?? null) : value);
  };
  const hasSameLanguages = sameLanguages(before, after);
  const changed = [...current].flatMap(([key, page]) => {
    const previous = old.get(key);
    if (!previous) return [];
    return WATCHED.filter((field) => field in page && field in previous && isComparable(field, previous, page, hasSameLanguages))
      .map((field) => ({ page: key, field, before: read(previous, page, field), after: read(page, previous, field) }))
      .filter((change) => change.before !== change.after);
  });
  const missing = [...old.keys()].filter((key) => !current.has(key));
  return {
    added: [...current.keys()].filter((key) => !old.has(key)),
    removed: isComplete(after) ? missing : [],
    changed,
    ...(isComplete(after) ? {} : { notRead: missing }),
  };
}

export function diff(beforeFile: string, afterFile: string, config: Config): Report {
  /** The reports may have been made with another configuration. */
  const read = (file: string): Report => {
    const report = readBaseline(file);
    const findings = report.findings.flatMap((finding) => {
      const severity = config.rules[finding.rule] ?? finding.severity;
      return severity === 'off' || isIgnored(finding, config) ? [] : [{ ...finding, severity }];
    });
    return { ...report, findings };
  };
  const [before, after] = [read(beforeFile), read(afterFile)];
  const pages = pageChanges(before, after);
  const compared = applyBaseline(after, before, config);
  const lost = compared.findings.filter((f) => f.rule === SIGNAL_RULES[0].id).length;
  const { fixed, notChecked } = compared.data as Record<'fixed' | 'notChecked', unknown[]>;
  return createReport(
    {
      command: 'diff',
      target: compared.target,
      findings: compared.findings,
      stats: {
        'New problems': compared.findings.length - lost,
        'Pages that lost tags': lost,
        ...(compared.stats[NOT_COMPARED] ? { [NOT_COMPARED]: compared.stats[NOT_COMPARED] } : {}),
        'Fixed problems': fixed.length,
        ...(notChecked.length ? { 'Problems not checked this time': notChecked.length } : {}),
        'Pages added': pages.added.length,
        'Pages removed': pages.removed.length,
        ...(pages.notRead?.length ? { 'Pages not read this time': pages.notRead.length } : {}),
        'SEO tags changed': pages.changed.length,
      },
      data: { fixed, notChecked, pages },
    },
    config,
  );
}
