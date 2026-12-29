import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command, Option } from 'commander';
import { buildProgram } from '../src/cli';
import { DEFAULT_THRESHOLDS } from '../src/core/config';
import { ADVICE } from '../src/core/advice';
import { ALL_RULES } from '../src/core/registry';
import type { NonEmpty } from '../src/utils/group';

/** Writes the reference pages from the code, so that they never get out of date. */
const FOLDER = join(__dirname, '..', 'docs', 'reference');

const GROUPS: [title: string, test: (name: string) => boolean][] = [
  ['Audit a site', (n) => ['report', 'crawl', 'audit', 'plan', 'links', 'schema', 'content', 'lighthouse', 'diff', 'rules'].includes(n)],
  ['Domain checks', (n) => n.startsWith('doctor:')],
  ['AI assistants', (n) => n.startsWith('ai:') || n === 'citability'],
  ['Search engines', (n) => /^(gsc|bing):/.test(n) || ['crux', 'indexnow', 'rank'].includes(n)],
  ['Open data', (n) => ['authority', 'backlinks', 'keywords', 'content-gap', 'logs'].includes(n)],
  ['Paid data', (n) => n.startsWith('paid:')],
];
/** An option found in this many commands is described once. */
const SHARED = 5;

const text = (value: string) => value.replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/\*/g, '\\*');
const code = (value: string) => `\`${value.replace(/\|/g, '\\|')}\``;

function describe(option: Option): string {
  const parts: NonEmpty<string> = [text(option.description)];
  if (option.argChoices) parts.push(`One of ${option.argChoices.map(code).join(', ')}.`);
  if (option.defaultValue !== undefined && typeof option.defaultValue !== 'boolean') parts.push(`Default: ${code(String(option.defaultValue))}.`);
  if (option.envVar) parts.push(`Also read from ${code(option.envVar)}.`);
  // Descriptions have no final dot, the other parts do.
  return parts.length > 1 ? `${parts[0]}. ${parts.slice(1).join(' ')}` : parts[0];
}

const optionTable = (options: Option[]) =>
  ['| Option | Description |', '|---|---|', ...options.map((o) => `| ${code(o.flags)} | ${describe(o)} |`), ''];

const front = (description: string) => ['---', `description: ${description}`, '---', ''];

/** The same option with another default is described apart. */
const idOf = (option: Option) => `${option.flags} ${option.description} ${option.defaultValue}`;

function commandsPage(commands: readonly Command[]): string {
  const uses = new Map<string, { option: Option; count: number }>();
  for (const option of commands.flatMap((c) => c.options)) {
    uses.set(idOf(option), { option, count: (uses.get(idOf(option))?.count ?? 0) + 1 });
  }
  const isShared = (option: Option) => uses.get(idOf(option))!.count >= SHARED;
  const lines = [
    ...front('Every seobear command with its arguments and options, generated from the code.'), '# Commands', '',
    'Generated from the code. `seobear <command> --help` gives the same information in the terminal.', '',
  ];
  const left = new Set(commands);
  for (const [title, test] of GROUPS) {
    lines.push(`## ${title}`, '');
    for (const command of commands.filter((c) => test(c.name()))) {
      left.delete(command);
      const args = command.registeredArguments.map((a) => {
        const name = a.variadic ? `${a.name()}...` : a.name();
        return a.required ? `<${name}>` : `[${name}]`;
      });
      const own = command.options.filter((o) => !isShared(o));
      const shared = command.options.filter(isShared);
      lines.push(`### ${command.name()}`, '', `${text(command.description())}.`, '', '```sh', ['seobear', command.name(), ...args].join(' '), '```', '');
      if (own.length) lines.push(...optionTable(own));
      if (shared.length) lines.push(`[Common options](#common-options): ${shared.map((o) => code(o.long ?? o.flags)).join(', ')}`, '');
    }
  }
  if (left.size) throw new Error(`Commands without a group in scripts/docs.ts: ${[...left].map((c) => c.name()).join(', ')}`);
  lines.push('## Common options', '', 'Each command lists the ones it accepts.', '', ...optionTable([...uses.values()].filter((u) => u.count >= SHARED).map((u) => u.option)));
  return lines.join('\n');
}

function rulesPage(): string {
  const lines = [
    ...front('Every SEO rule of seobear with its severity, what it checks and how to fix the problem.'), '# Rules', '',
    `Generated from the code: ${ALL_RULES.length} rules. The severity of each one can be changed in the [configuration](../configuration.md).`, '',
  ];
  for (const category of [...new Set(ALL_RULES.map((r) => r.category))].sort()) {
    lines.push(`## ${category}`, '', '| Rule | Severity | What it checks | How to fix |', '|---|---|---|---|');
    for (const r of ALL_RULES.filter((x) => x.category === category)) {
      lines.push(`| ${code(r.id)} | ${r.severity} | ${text(r.description)} | ${text(ADVICE[r.id]!.action)} |`);
    }
    lines.push('');
  }
  lines.push('## Thresholds', '', 'Limits used by the rules, with their default value.', '', '| Name | Default |', '|---|---|',
    ...Object.entries(DEFAULT_THRESHOLDS).map(([name, value]) => `| ${code(name)} | ${value} |`), '');
  return lines.join('\n');
}

mkdirSync(FOLDER, { recursive: true });
writeFileSync(join(FOLDER, 'commands.md'), commandsPage(buildProgram().commands));
writeFileSync(join(FOLDER, 'rules.md'), rulesPage());
