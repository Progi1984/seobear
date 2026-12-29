import { readFileSync } from 'node:fs';
import { UsageError } from '../utils/target';
import type { Config } from './config';
import { byImportance } from './report';
import { lostSignals, SIGNAL_RULES } from './signals';
import { SEVERITIES, type Finding, type Report } from './types';

export interface Comparison {
  added: Finding[];
  fixed: Finding[];
  /** Known problems, complete, even when one of their elements is new. */
  known: Finding[];
  unchanged: number;
  /** Problems that only come from the comparison of two hosts. */
  hostOnly: Finding[];
  /** Problems of the baseline whose page was not read this time: nobody knows whether they are fixed. */
  notChecked: Finding[];
}

export interface PageRow {
  url: string;
  [field: string]: unknown;
}

/** PowerShell writes UTF-16 or a byte order mark with ">". */
function decode(buffer: Buffer): string {
  if (buffer[0] === 0xfe && buffer[1] === 0xff) buffer = Buffer.from(buffer.subarray(0, buffer.length & ~1)).swap16();
  return buffer.toString(buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
}

const isFinding = (value: unknown): value is Finding => {
  const finding = value as Finding | null;
  return (
    typeof finding === 'object' && finding !== null &&
    [finding.rule, finding.url, finding.message].every((field) => typeof field === 'string') &&
    SEVERITIES.includes(finding.severity) &&
    (finding.details === undefined || (Array.isArray(finding.details) && finding.details.every((d) => typeof d === 'string')))
  );
};
const findingsIn = (value: unknown): Finding[] => (Array.isArray(value) ? value.filter(isFinding) : []);
const countBySeverity = (findings: Finding[]): Report['summary'] => {
  const count = (severity: string) => findings.filter((f) => f.severity === severity).length;
  return { error: count('error'), warning: count('warning'), info: count('info') };
};
const place = (f: Finding) => `${f.rule} ${f.url}`;

/** Adds findings back; the complete version of a problem replaces its new part. */
function restore(report: Report, findings: Finding[]): Report {
  if (!findings.length) return report;
  const complete = new Set(findings.filter((f) => f.details).map(place));
  const all = [...findings, ...report.findings.filter((f) => !f.details || !complete.has(place(f)))];
  return { ...report, findings: all, summary: countBySeverity(all) };
}

/** Reads a saved report. One made with `--baseline` gets its known problems back. */
export function readReport(file: string): Report {
  let data: unknown;
  try {
    data = JSON.parse(decode(readFileSync(file)));
  } catch (error) {
    throw new UsageError(`Cannot read ${file}: ${(error as Error).message}`);
  }
  const report = data as Report | null;
  if (report?.tool !== 'seobear' || !Array.isArray(report.findings) || !report.findings.every(isFinding)) {
    throw new UsageError(`${file} is not a seobear JSON report`);
  }
  return restore(report, findingsIn(report.data?.known));
}

/** Reads a report to compare another one with. */
export function readBaseline(file: string): Report {
  const report = readReport(file);
  if (report.command === 'diff') {
    throw new UsageError(`${file} is the result of a comparison: use the JSON report of the audit or of the crawl`);
  }
  // Pages that the last run could not read keep their problems.
  const restored = restore(report, findingsIn(report.data?.notChecked));
  // Lost tags are the result of a comparison, not a problem that the next run could find again.
  const findings = restored.findings.filter((f) => f.rule !== SIGNAL_RULES[0].id);
  return { ...restored, findings, summary: countBySeverity(findings) };
}

export const pageRows = (report: Report): PageRow[] =>
  Array.isArray(report.data?.pages) ? (report.data.pages as (PageRow | null)[]).filter((page) => typeof page?.url === 'string') as PageRow[] : [];

/** They only read the pages they are given: a missing one was not asked for. */
const readsList = (report: Report) => ['audit', 'lighthouse', 'crux', 'gsc:inspect'].includes(report.command);

/** Every page of the site was read: a missing one no longer exists. */
export const isComplete = (report: Report) => !readsList(report) && report.data?.truncated !== true;

/** Origin of the site: `example.com` may redirect to `www.example.com`. */
function originOf(report: Report): string | undefined {
  const url = typeof report.data?.origin === 'string' ? report.data.origin : report.target.split(', ', 1).join('');
  return /^https?:/i.test(url) && URL.canParse(url) ? new URL(url).origin : undefined;
}

/**
 * Languages given by the sitemap can only be compared when both runs read it:
 * `audit` does not, it may be down, and that of a preview often lists the pages of production.
 */
export function sameLanguages(before: Report, after: Report): boolean {
  const isMissing = (from: Report, to: Report) =>
    from.data?.sitemapLanguages === true && (readsList(to) || Boolean(to.data?.unreadSitemaps) || originOf(from) !== originOf(to));
  return !isMissing(before, after) && !isMissing(after, before);
}

/** Leaves the hosts of both sites out of a text, so that a preview deployment can be compared with production. */
export function originStripper(...reports: Report[]): (text: string) => string {
  const protocols = new Map(reports.flatMap((report) => {
    const origin = originOf(report);
    return origin ? [[new URL(origin).host, new URL(origin).protocol] as const] : [];
  }));
  if (!protocols.size) return (text) => text;
  const hosts = [...protocols.keys()].map((host) => host.replace(/[^\w-]/g, '\\$&')).join('|');
  // example.com is neither example.com.au nor example.com:8080.
  const pattern = new RegExp(`(https?:)//(${hosts})(?![\\w@-]|:\\d|\\.\\w)`, 'g');
  return (text) => text.replace(pattern, (_, protocol: string, host: string) => (protocols.get(host) === protocol ? '' : protocol));
}

/** Sizes, times and counts move at each run. HTTP statuses matter. */
const withoutMeasures = (text: string) =>
  text
    .replace(/(?<![^\s(])\d{4}-\d{2}-\d{2}(?![^\s),:;])/g, '#')
    .replace(/(?<![^\s(])(?<!answer(?:s|ing) )\d+(?:[.,]\d+)*%?(?![^\s),:;])/g, '#');

/** What matters is the broken element, not how it fails today: "503 <url>", then "timeout <url>". */
const BROKEN_RULES = new Set(['broken-link', 'broken-external-link', 'broken-resource']);
const brokenUrl = (detail: string) => /(https?:\/\/\S+)(?: "[^]*")?$/.exec(detail)?.[1] ?? detail;

/** "Product.offers[2].price: "12,50", expected...": places in lists move, and another wrong value is the same problem. */
const SCHEMA_RULES = new Set(['jsonld-properties', 'jsonld-values']);
const schemaProblem = (detail: string) => detail.replace(/\[\d+\]/g, '').replace(/"[^]*"/, '""');

/** Their findings are groups of pages, in the order in which the server answered. */
const GROUP_RULES = new Set(['duplicate-title', 'duplicate-description', 'duplicate-content', 'near-duplicate']);

/** "6 image(s) without alt": identical elements are only listed once. */
const countIn = (finding: Finding) => (finding.details ? Number(/^\d+(?= )/.exec(finding.message)?.[0] ?? 0) : 0);

/** Parts of the `report` command, with the rules that found a problem in each one. */
type Parts = Record<string, string[]>;
const partsIn = (value: unknown): Parts =>
  Object.fromEntries(Object.entries((value ?? {}) as Parts).filter(([, rules]) => Array.isArray(rules)));
const partsOf = ({ data }: Report): Parts => ({ ...partsIn(data?.missingParts), ...partsIn(data?.parts) });
/** Parts of the first report that the second one does not have, such as `--lighthouse`. */
function missingParts(before: Report, after: Report): Parts {
  const done = new Set(Object.keys(after.data?.parts ?? { [after.command]: [] }));
  return Object.fromEntries(Object.entries(partsOf(before)).filter(([part]) => !done.has(part)));
}

/** Compares two reports. Details count: a second broken link on a page that already had one is a regression. */
export function compareReports(before: Report, after: Report): Comparison {
  const strip = originStripper(before, after);
  const keysOf = (f: Finding): string[] => {
    const base = `${f.rule} ${strip(f.url)}`;
    if (!f.details?.length) return [`${base} ${withoutMeasures(strip(f.message))}`];
    const problem = BROKEN_RULES.has(f.rule) ? brokenUrl : SCHEMA_RULES.has(f.rule) ? schemaProblem : (d: string) => d;
    return f.details.map((d) => `${base} ${withoutMeasures(strip(problem(d)))}`);
  };
  const isGroup = (f: Finding) => GROUP_RULES.has(f.rule) && Boolean(f.details?.length);
  // near-duplicate: "/page (87%)" or "/page (87% of the shorter one)".
  const memberOf = (detail: string) => strip(detail).replace(/ \(\d+%[^)]*\)$/, '');
  const membersOf = (f: Finding) => new Set([f.url, ...(f.details ?? [])].map(memberOf));

  /** Finds the group that shares the most pages with another one: two at least. */
  const groupFinder = (report: Report) => {
    const byMember = new Map<string, Set<string>[]>();
    for (const finding of report.findings.filter(isGroup)) {
      const members = membersOf(finding);
      for (const member of members) {
        const key = `${finding.rule} ${member}`;
        byMember.set(key, [...(byMember.get(key) ?? []), members]);
      }
    }
    return (finding: Finding): Set<string> | undefined => {
      const shared = new Map<Set<string>, number>();
      for (const member of membersOf(finding)) {
        for (const members of byMember.get(`${finding.rule} ${member}`) ?? []) shared.set(members, (shared.get(members) ?? 0) + 1);
      }
      const [best] = [...shared].sort((a, b) => b[1] - a[1]);
      return best && best[1] > 1 ? best[0] : undefined;
    };
  };

  const oldGroup = groupFinder(before);
  const newGroup = groupFinder(after);
  const knownKeys = new Set(before.findings.flatMap(keysOf));
  const currentKeys = new Set(after.findings.flatMap(keysOf));
  const placeOf = (f: Finding) => `${f.rule} ${strip(f.url)}`;
  const counts = new Map<string, number>();
  for (const f of before.findings) counts.set(placeOf(f), Math.max(counts.get(placeOf(f)) ?? 0, countIn(f)));

  // A preview often keeps the canonicals and the sitemap of production.
  const [oldOrigin, newOrigin] = [originOf(before), originOf(after)];
  const otherHost = oldOrigin && newOrigin && oldOrigin !== newOrigin ? `${oldOrigin}/` : undefined;
  const isListedElsewhere = (f: Finding) => f.rule === 'sitemap-url' && f.url.startsWith(otherHost ?? '\0');
  const listed = new Set(after.findings.filter(isListedElsewhere).map((f) => strip(f.url)));
  const isHostOnly = (f: Finding) =>
    otherHost !== undefined &&
    (isListedElsewhere(f) ||
      (f.rule === 'canonical-elsewhere' && f.message.includes(otherHost) && strip(f.message).endsWith(` ${strip(f.url)}`)) ||
      (f.rule === 'sitemap-incomplete' && listed.size > 0 &&
        keysOf(f).every((key, i) => knownKeys.has(key) || listed.has(strip(f.details?.[i] ?? '')))));

  const result: Comparison = { added: [], fixed: [], known: [], unchanged: 0, hostOnly: [], notChecked: [] };
  for (const finding of after.findings) {
    const { details = [] } = finding;
    let fresh: string[];
    let isKnown: boolean;
    let more: number;
    if (isGroup(finding)) {
      const group = oldGroup(finding);
      isKnown = group !== undefined;
      fresh = details.filter((d) => !group?.has(memberOf(d)));
      more = group?.has(memberOf(finding.url)) ? 0 : 1;
    } else {
      const keys = keysOf(finding);
      isKnown = keys.some((key) => knownKeys.has(key));
      fresh = details.filter((_, i) => !knownKeys.has(keys[i] ?? ''));
      more = Math.max(0, countIn(finding) - (counts.get(placeOf(finding)) ?? 0));
    }
    if (isHostOnly(finding)) {
      result.hostOnly.push(finding);
    } else if (!isKnown) {
      result.added.push(finding);
    } else {
      result.known.push(finding);
      const count = Math.max(fresh.length, more);
      if (count) result.added.push({ ...finding, details: fresh.length ? fresh : details, message: `${finding.message}, ${count} new` });
      else result.unchanged++;
    }
  }

  const pages = new Map(pageRows(after).map((page) => [strip(page.url), page]));
  const wasChecked = (f: Finding): boolean => {
    // Not every command reads pages.
    if (!Array.isArray(after.data?.pages)) return true;
    const url = strip(f.url);
    const page = pages.get(url);
    if (page) {
      const status = Number(page.status ?? 200);
      if (f.rule !== 'http-status' && (status >= 500 || [401, 403, 429].includes(status))) return false;
      return f.rule !== 'orphan-page' || isComplete(after);
    }
    if (!pages.size || readsList(after)) return false;
    return isComplete(after) || ['', '/', '/robots.txt', '/llms.txt'].includes(url);
  };
  const missing = missingParts(before, after);
  const rulesOf = (parts: Parts) => new Set(Object.values(parts).flat());
  const [notRun, stillRun] = [rulesOf(missing), rulesOf(Object.fromEntries(Object.entries(partsOf(before)).filter(([part]) => !(part in missing))))];
  for (const finding of before.findings) {
    if (isGroup(finding) ? newGroup(finding) : keysOf(finding).some((key) => currentKeys.has(key))) continue;
    result[wasChecked(finding) && (!notRun.has(finding.rule) || stillRun.has(finding.rule)) ? 'fixed' : 'notChecked'].push(finding);
  }
  return result;
}

export const NOT_COMPARED = 'Pages with tags that cannot be compared';

/** Keeps only what is new since the baseline. The rest stays in the data, so that the JSON report can be the next baseline. */
export function applyBaseline(report: Report, baseline: Report, config: Config): Report {
  const { added: problems, fixed, known, unchanged, hostOnly, notChecked } = compareReports(baseline, report);
  const missing = missingParts(baseline, report);
  const strip = originStripper(baseline, report);
  const old = new Map(pageRows(baseline).map((page) => [strip(page.url), page]));
  const pairs = pageRows(report).flatMap((page) => {
    const previous = old.get(strip(page.url));
    return previous ? [[previous, page] as const] : [];
  });
  const lost = lostSignals(pairs, sameLanguages(baseline, report), config);
  const added = [...problems, ...lost.findings].sort(byImportance);
  return {
    ...report,
    findings: added,
    summary: countBySeverity(added),
    stats: {
      ...report.stats,
      'New since baseline': added.length,
      'Fixed since baseline': fixed.length,
      'Already known': unchanged,
      ...(notChecked.length ? { 'Known, but not checked this time': notChecked.length } : {}),
      ...(lost.notCompared ? { [NOT_COMPARED]: lost.notCompared } : {}),
      ...(hostOnly.length ? { 'Left out, only due to the other host': hostOnly.length } : {}),
    },
    data: { ...report.data, fixed, known: [...known, ...hostOnly], notChecked, ...(Object.keys(missing).length ? { missingParts: missing } : {}) },
  };
}
