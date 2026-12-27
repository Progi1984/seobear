import { VERSION } from '../utils/version';
import { matchesPattern, type Config } from './config';
import { SEVERITIES, type FailOn, type Finding, type Issue, type Report, type RuleMeta, type RuleOutput } from './types';

/** Turns the output of a rule into findings, applying the configured severity. */
export function toFindings(rule: RuleMeta, output: RuleOutput, url: string, config: Config): Finding[] {
  const level = config.rules[rule.id] ?? rule.severity;
  if (!output || level === 'off') return [];
  const issues: Issue[] = typeof output === 'string' ? [{ message: output }] : Array.isArray(output) ? output : [output];
  return issues.map((issue) => ({
    rule: rule.id,
    severity: level,
    category: rule.category,
    url: issue.url ?? url,
    message: issue.message,
    ...(issue.details?.length ? { details: issue.details } : {}),
  }));
}

export const isIgnored = (finding: Finding, config: Config): boolean =>
  config.ignore.some(
    (entry) =>
      (entry.rule === undefined || entry.rule === finding.rule) &&
      (entry.url === undefined || matchesPattern(entry.url, finding.url)),
  );

/** The most serious first. */
export const byImportance = (a: Finding, b: Finding): number =>
  SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
  a.rule.localeCompare(b.rule) ||
  a.url.localeCompare(b.url);

export function createReport(
  input: Pick<Report, 'command' | 'target' | 'findings' | 'stats' | 'data' | 'table' | 'sections' | 'failures'>,
  config: Config,
): Report {
  const findings = input.findings
    .filter((f) => !isIgnored(f, config))
    .sort(byImportance);
  const count = (severity: string) => findings.filter((f) => f.severity === severity).length;
  return {
    tool: 'seobear',
    version: VERSION,
    command: input.command,
    target: input.target,
    generatedAt: new Date().toISOString(),
    summary: { error: count('error'), warning: count('warning'), info: count('info') },
    stats: input.stats,
    findings,
    ...(input.table ? { table: input.table } : {}),
    ...(input.failures?.length ? { failures: input.failures } : {}),
    ...(input.sections ? { sections: input.sections } : {}),
    ...(input.data ? { data: input.data } : {}),
  };
}

export function shouldFail(findings: Finding[], failOn: FailOn): boolean {
  if (failOn === 'never') return false;
  const limit = SEVERITIES.indexOf(failOn);
  return findings.some((f) => SEVERITIES.indexOf(f.severity) <= limit);
}
