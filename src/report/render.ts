import { createHash } from 'node:crypto';
import type { Finding, PageChanges, Report, RuleMeta, Severity, Table } from '../core/types';
import { paint, stripControl as safe, type Color } from '../utils/output';
import { bareHost } from '../utils/target';

export const FORMATS = ['console', 'json', 'junit', 'sarif', 'markdown', 'html', 'csv'] as const;
export type Format = (typeof FORMATS)[number];

const MAX_DETAILS = 10;
const MAX_URLS = 5;

const xml = (text: string) =>
  safe(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const stats = (report: Report) => Object.entries(report.stats).map(([k, v]) => `${k}: ${v}`);
const totals = ({ summary: s }: Report) => `${s.error} error(s), ${s.warning} warning(s), ${s.info} info`;

function shorten(values: string[], max: number): string[] {
  return values.length > max ? [...values.slice(0, max), `... and ${values.length - max} more`] : values;
}

const MAX_CHANGES = 50;

/** Changes of pages found by `diff`, by kind. */
function changes(report: Report): { title: string; lines: string[] }[] {
  if (report.command !== 'diff') return [];
  const { added, removed, changed, notRead = [] } = report.data?.pages as PageChanges;
  return [
    { title: 'Pages added', lines: added },
    { title: 'Pages removed', lines: removed },
    { title: 'Pages not read this time', lines: notRead },
    { title: 'SEO tags changed', lines: changed.map((c) => `${c.page} ${c.field}: ${c.before} -> ${c.after}`) },
  ].flatMap(({ title, lines }) => (lines.length ? [{ title, lines: shorten(lines, MAX_CHANGES) }] : []));
}

/** Groups identical problems so that a template issue is reported once. */
function group(findings: Finding[]) {
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    const key = `${finding.severity} ${finding.rule}`;
    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }
  return [...groups.values()];
}

const MAX_CELL = 80;

function renderTable({ columns, rows }: Table): string[] {
  const cells = rows.map((row) => row.map((cell) => {
    const text = safe(String(cell));
    return text.length > MAX_CELL ? `${text.slice(0, MAX_CELL - 1)}…` : text;
  }));
  const widths = columns.map((c, i) => Math.max(c.length, ...cells.map((row) => row[i].length)));
  const numeric = columns.map((_, i) => rows.length > 0 && rows.every((row) => typeof row[i] === 'number'));
  const line = (row: string[]) => row.map((cell, i) => (numeric[i] ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))).join('  ').trimEnd();
  return [paint('bold', line(columns)), ...cells.map(line)];
}

function renderConsole(report: Report): string {
  const colors: Record<Severity, Color> = { error: 'red', warning: 'yellow', info: 'cyan' };
  const lines = [paint('bold', safe(`seobear ${report.command} - ${report.target}`)), ''];
  if (report.table?.rows.length) lines.push(...renderTable(report.table), '');
  for (const findings of group(report.findings)) {
    const { severity, rule } = findings[0];
    const count = findings.length > 1 ? ` (${findings.length})` : '';
    lines.push(`${paint(colors[severity], severity.toUpperCase().padEnd(7))} ${paint('bold', rule)}${count}`);
    for (const finding of findings.slice(0, MAX_URLS)) {
      lines.push(`  ${safe(finding.message)}  ${paint('dim', safe(finding.url))}`);
      const max = findings.length > 1 ? 3 : MAX_DETAILS;
      for (const detail of shorten(finding.details ?? [], max)) lines.push(paint('dim', `    - ${safe(detail)}`));
    }
    if (findings.length > MAX_URLS) lines.push(paint('dim', `  ... and ${findings.length - MAX_URLS} more`));
  }
  if (report.findings.length) lines.push('');
  lines.push(...stats(report).map(safe), totals(report));
  for (const { title, lines: list } of changes(report)) lines.push('', paint('bold', title), ...list.map((line) => `  ${safe(line)}`));
  return lines.join('\n') + '\n';
}

function renderJunit(report: Report): string {
  const suites = group(report.findings).map((findings) => {
    const { rule, severity } = findings[0];
    const failures = severity === 'info' ? 0 : findings.length;
    const cases = findings.map((f) => {
      const text = [f.message, ...shorten(f.details ?? [], MAX_DETAILS)].map(xml).join('\n');
      const body =
        severity === 'info'
          ? `<system-out>${text}</system-out>`
          : `<failure type="${severity}" message="${xml(f.message)}">${text}</failure>`;
      return `    <testcase classname="${xml(rule)}" name="${xml(f.url)}">${body}</testcase>`;
    });
    return `  <testsuite name="${xml(rule)}" tests="${findings.length}" failures="${failures}">\n${cases.join('\n')}\n  </testsuite>`;
  });
  if (!suites.length) {
    suites.push(`  <testsuite name="seobear" tests="1" failures="0">\n    <testcase classname="seobear" name="${xml(report.target)}"/>\n  </testsuite>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="seobear">\n${suites.join('\n')}\n</testsuites>\n`;
}

function renderSarif(report: Report, rules: RuleMeta[]): string {
  const used = rules.filter((rule) => report.findings.some((f) => f.rule === rule.id));
  // Code scanning only accepts relative paths, so pages are located by their path.
  // The main site keeps no host, to compare a preview with production.
  const main = URL.canParse(report.target.split(', ')[0]) ? bareHost(new URL(report.target.split(', ')[0]).host) : '';
  const path = (url: string) => {
    try {
      const { host, pathname, search } = new URL(url);
      const local = `${pathname}${search}`.replace(/^\/+/, '') || 'index';
      return bareHost(host) === main ? local : `${host.replace(':', '_')}/${local}`;
    } catch {
      return 'index';
    }
  };
  return JSON.stringify(
    {
      $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'seobear',
              version: report.version,
              informationUri: 'https://github.com/Progi1984/seobear',
              rules: used.map((rule) => ({
                id: rule.id,
                shortDescription: { text: rule.description },
                properties: { tags: [rule.category] },
              })),
            },
          },
          results: report.findings.map((f) => ({
            ruleId: f.rule,
            level: f.severity === 'info' ? 'note' : f.severity,
            message: { text: safe([f.message, ...shorten(f.details ?? [], MAX_DETAILS), f.url].join(' | ')) },
            locations: [{ physicalLocation: { artifactLocation: { uri: path(f.url) }, region: { startLine: 1 } } }],
            partialFingerprints: { seobear: createHash('sha1').update(`${f.rule} ${path(f.url)}`).digest('hex') },
          })),
        },
      ],
    },
    null,
    2,
  );
}

function renderMarkdown(report: Report): string {
  const md = (text: string) => safe(text).replace(/[\\`*_[\]<>|]/g, '\\$&').replace(/@/g, '@\u200b');
  const lines = [`## seobear ${report.command}: ${md(report.target)}`, '', `**${totals(report)}**`, ''];
  lines.push(...stats(report).map((s) => `- ${md(s)}`), '');
  if (report.findings.length) {
    lines.push('| Severity | Rule | Pages | Example |', '|---|---|---|---|');
    for (const findings of group(report.findings)) {
      const [f] = findings;
      const pages = new Set(findings.map((x) => x.url)).size;
      lines.push(`| ${f.severity} | \`${f.rule}\` | ${pages} | ${md(f.message)} (${md(f.url)}) |`);
    }
    lines.push('');
  }
  if (report.table) {
    const row = (cells: (string | number)[]) => `| ${cells.map((c) => md(String(c))).join(' | ')} |`;
    lines.push(row(report.table.columns), `|${'---|'.repeat(report.table.columns.length)}`, ...report.table.rows.map(row));
  }
  for (const { title, lines: list } of changes(report)) lines.push(`### ${title}`, '', ...list.map((line) => `- ${md(line)}`), '');
  return lines.join('\n') + '\n';
}

function htmlTable({ columns, rows }: Table): string {
  const row = (tag: string, cells: (string | number)[]) => `<tr>${cells.map((c) => `<${tag}>${xml(String(c))}</${tag}>`).join('')}</tr>`;
  return `<div class="scroll"><table>${row('th', columns)}${rows.map((r) => row('td', r)).join('')}</table></div>`;
}

function renderHtml(report: Report): string {
  const sections = group(report.findings).map((findings) => {
    const [{ severity, rule, category }] = findings;
    const rows = findings.map((f) => {
      const details = f.details ? `<ul>${shorten(f.details, 50).map((d) => `<li>${xml(d)}</li>`).join('')}</ul>` : '';
      const url = /^https?:/.test(f.url) ? `<a href="${xml(f.url)}" rel="noreferrer">${xml(f.url)}</a>` : xml(f.url);
      return `<tr><td>${url}</td><td>${xml(f.message)}${details}</td></tr>`;
    });
    return `<details${severity === 'error' ? ' open' : ''}><summary><b class="${severity}">${severity}</b> ${xml(rule)} <small>${xml(category)}, ${findings.length}</small></summary><div class="scroll"><table><tr><th>Page</th><th>Problem</th></tr>${rows.join('')}</table></div></details>`;
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex">
<title>SEO audit - ${xml(report.target)}</title>
<style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:70rem;margin:2rem auto;padding:0 1rem}
details{border-top:1px solid #8886;padding:.6rem 0}summary{cursor:pointer}.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%}td,th{text-align:left;vertical-align:top;padding:.4rem;border-top:1px solid #8883;overflow-wrap:anywhere}
td:first-child{width:40%}ul{margin:.3rem 0;padding-left:1.2rem}small{opacity:.7}
.error{color:light-dark(#b3261e,#ff8a80)}.warning{color:light-dark(#8a5300,#ffc163)}.info{color:light-dark(#0b57a4,#8ec7ff)}
</style></head><body>
<h1>SEO audit</h1><p>${xml(report.target)}<br><small>${xml(report.generatedAt)}, seobear ${xml(report.version)}</small></p>
<p><strong>${totals(report)}</strong></p><ul>${stats(report).map((s) => `<li>${xml(s)}</li>`).join('')}</ul>
${sections.join('\n') || (report.table ? '' : '<p>No problem found.</p>')}
${report.table ? htmlTable(report.table) : ''}
${changes(report).map(({ title, lines }) => `<h2>${title}</h2><ul>${lines.map((line) => `<li>${xml(line)}</li>`).join('')}</ul>`).join('\n')}
</body></html>
`;
}

/** CSV cell, protected against formula injection in spreadsheets. */
export function csvCell(value: string | number): string {
  const text = String(value);
  const guarded = typeof value === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

function renderCsv(report: Report): string {
  // The data is what matters for the commands that have some.
  if (report.table) {
    const cells = [report.table.columns, ...report.table.rows].map((r) => r.map((v) => csvCell(typeof v === 'string' ? safe(v) : v)));
    return cells.map((r) => r.join(',')).join('\n') + '\n';
  }
  const rows = report.findings.map((f) => [f.severity, f.category, f.rule, f.url, f.message, f.details ?? []].map((v) => [v].flat().map(safe).join('\n')));
  return [['severity', 'category', 'rule', 'url', 'message', 'details'], ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

/** JSON.stringify leaves some control characters as they are: terminals would obey them. */
const toJson = (value: unknown) =>
  JSON.stringify(value, null, 2).replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) + '\n';

export function render(full: Report, format: Format, rules: RuleMeta[]): string {
  // The table of a plan already lists its findings, in a better order.
  const report = full.command === 'plan' && ['console', 'markdown', 'html'].includes(format) ? { ...full, findings: [] } : full;
  switch (format) {
    case 'console': return renderConsole(report);
    case 'json': return toJson(report);
    case 'junit': return renderJunit(report);
    case 'sarif': return renderSarif(report, rules) + '\n';
    case 'markdown': return renderMarkdown(report);
    case 'html': return renderHtml(report);
    case 'csv': return renderCsv(report);
  }
}
