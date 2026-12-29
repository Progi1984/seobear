export const SEVERITIES = ['error', 'warning', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];
export type FailOn = Severity | 'never';

export interface RuleMeta {
  id: string;
  severity: Severity;
  category: string;
  description: string;
}

export interface Finding {
  rule: string;
  severity: Severity;
  category: string;
  url: string;
  message: string;
  /** Offending elements: URLs, texts, values. */
  details?: string[];
}

export interface Table {
  columns: string[];
  rows: (string | number)[][];
}

/** Part of a report made of several ones. */
export interface Section {
  title: string;
  intro: string;
  stats: Record<string, string | number>;
  table?: Table;
  /** Rows left out of the table. */
  hidden?: number;
  /** Why the part is missing. */
  error?: string;
}

export interface Report {
  tool: 'seobear';
  version: string;
  command: string;
  target: string;
  generatedAt: string;
  summary: Record<Severity, number>;
  stats: Record<string, string | number>;
  findings: Finding[];
  /** Main result of the commands that list data. */
  table?: Table;
  /** What could not be read: the rest of the report is valid, but incomplete. */
  failures?: string[];
  /** Parts of the `report` command. */
  sections?: Section[];
  /** Extra machine readable output of the command. */
  data?: Record<string, unknown>;
}

/** Result of `diff`, in `data.pages`. */
export interface PageChanges {
  added: string[];
  removed: string[];
  changed: { page: string; field: string; before: string; after: string }[];
  /** Pages that a partial crawl did not reach. */
  notRead?: string[];
}

/** What a rule returns: nothing when the page passes. */
export type Issue = { message: string; url?: string; details?: string[] };
export type RuleOutput = Issue | Issue[] | string | undefined;
