import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { parseHtml } from '../../src/page/dom';
import { runCli } from '../helpers/cli';
import { startServer, type TestServer } from '../helpers/server';

let server: TestServer;
const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));

test.beforeAll(async () => {
  server = await startServer((req, res) => {
    const pages: Record<string, string> = {
      '/': '<title>Home of the site</title><a href="/guide">x</a><a href="/lost">y</a><p>Read about keyword research here.</p>',
      '/guide': '<title>Keyword research</title><h1>Keyword research</h1><img src="/a.png"><script>evil()</script><p><b>&lt;script&gt;alert(1)</b></p>',
    };
    const page = pages[req.url!];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' }).end(page);
  });
});
test.afterAll(() => server.close());

test('writes one page with every part, from a single crawl', async () => {
  const saved = join(cwd, 'keywords.json');
  writeFileSync(saved, JSON.stringify({
    tool: 'seobear', command: 'keywords', target: '<script>x</script>', generatedAt: '2026-01-02T00:00:00Z',
    findings: [], table: { columns: ['keyword'], rows: [['seo tool']] },
  }));
  const { code, stdout, stderr } = await runCli(['report', server.url, '--output', 'audit.html', '--add', saved, '--format', 'json'], { cwd });
  expect(stderr).toContain('Report written to audit.html');
  expect(code).toBe(1);
  const report = JSON.parse(stdout);
  expect(report.sections.map((s: { title: string }) => s.title)).toEqual([
    'What to fix first', 'Strongest pages', 'Internal links to add', 'Access of AI robots', 'Ease of quoting for AI assistants', 'keywords: <script>x</script>',
  ]);
  expect(report.findings.some((f: { rule: string }) => f.rule === 'broken-link')).toBe(true);

  const html = readFileSync(join(cwd, 'audit.html'), 'utf8');
  const { elements } = parseHtml(html);
  expect(elements.filter((e) => e.tagName === 'script')).toHaveLength(0);
  const ids = new Set(elements.flatMap((e) => e.attrs.filter((a) => a.name === 'id').map((a) => a.value)));
  const targets = elements.flatMap((e) => e.attrs.filter((a) => a.name === 'href' && a.value.startsWith('#')).map((a) => a.value.slice(1)));
  expect(targets).toHaveLength(7);
  expect(targets.every((t) => ids.has(t))).toBe(true);
  expect(html).toContain('Fix or remove broken internal links');
  expect(html).toContain('seo tool');
  // The start page is requested once by the crawl; the others are the AI robots and their control.
  expect(server.requests.filter((r) => r.url === '/guide')).toHaveLength(1);
});

test('gives the same parts in the terminal and in Markdown', async () => {
  const { stdout, stderr } = await runCli(['report', server.url, '--output', 'a.md', '--output', 'b.html'], { cwd });
  expect(stderr).toContain('Report written to a.md, b.html');
  const markdown = readFileSync(join(cwd, 'a.md'), 'utf8');
  for (const title of ['What to fix first', 'Problems found', 'Strongest pages', 'Internal links to add', 'Access of AI robots', 'Ease of quoting for AI assistants']) {
    expect(stdout).toContain(`== ${title} ==`);
    expect(markdown).toContain(`### ${title}\n`);
  }
  expect(stdout).toContain('broken-link');
  expect(markdown).toContain('| Fix or remove broken internal links |');
  expect(readFileSync(join(cwd, 'b.html'), 'utf8')).toMatch(/^<!doctype html>/);
});

test('fails before the crawl when a part cannot be done', async () => {
  const before = server.requests.length;
  for (const args of [['--gsc', 'example.com'], ['--crux'], ['--add', 'missing.json'], ['--output', 'nowhere/audit.html'], ['--output', 'audit.pdf']]) {
    const result = await runCli(['report', server.url, '--output', 'none.html', ...args], { cwd });
    expect(result.code, args.join(' ')).toBe(2);
  }
  expect(server.requests.length).toBe(before);
  expect(existsSync(join(cwd, 'none.html'))).toBe(false);
});

const read = (file: string) => JSON.parse(readFileSync(join(cwd, file), 'utf8'));
const save = (file: string, report: object) => {
  writeFileSync(join(cwd, file), JSON.stringify({ tool: 'seobear', command: 'rank', target: 'x', generatedAt: '2026-01-01', findings: [], stats: {}, ...report }));
  return file;
};
const titles = (report: { sections: { title: string }[] }) => report.sections.map((s) => s.title);

test('a site that is down still has a report', async () => {
  const down = await startServer((req, res) => res.writeHead(req.url === '/' ? 500 : 404, { 'content-type': 'text/html' }).end('down'));
  try {
    const error = await runCli(['report', down.url, '--output', 'down.html', '--format', 'json'], { cwd });
    expect(error.code).toBe(1);
    expect(titles(JSON.parse(error.stdout))).toEqual(['What to fix first']);
    expect(readFileSync(join(cwd, 'down.html'), 'utf8')).toContain('http-status');
    // This server does not speak HTTPS.
    const tls = await runCli(['report', down.url.replace('http:', 'https:'), '--format', 'json'], { cwd });
    expect(tls.code).toBe(1);
    expect(JSON.parse(tls.stdout).findings).toHaveLength(1);
  } finally {
    await down.close();
  }
});

test('says when a part is missing or incomplete', async () => {
  const partial = save('partial.json', { failures: ['2 keywords failed'], table: { columns: ['a'], rows: [] } });
  const added = await runCli(['report', server.url, '--add', partial, '--output', 'p.html', '--fail-on', 'never'], { cwd });
  expect(added.code).toBe(2);
  expect(added.stderr).toContain('rank x: 2 keywords failed');
  expect(readFileSync(join(cwd, 'p.html'), 'utf8')).toContain('Incomplete: 2 keywords failed.');

  const strict = await startServer((req, res) => {
    const isKnown = /seobear/.test(req.headers['user-agent'] ?? '');
    res.writeHead(isKnown ? 200 : 403, { 'content-type': 'text/html' }).end('<title>Home</title>');
  });
  try {
    const run = (...args: string[]) => runCli(['report', strict.url, '--format', 'json', '--fail-on', 'never', ...args], { cwd });
    const refused = await run();
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stdout).failures[0]).toContain('Access of AI robots: ');
    const without = await run('--no-ai-access');
    expect(without.code).toBe(0);
    expect(titles(JSON.parse(without.stdout))).not.toContain('Access of AI robots');
  } finally {
    await strict.close();
  }
});

test('refuses damaged and repeated reports before the crawl', async () => {
  const before = server.requests.length;
  for (const [i, report] of [{ table: { columns: ['a'] } }, { table: { columns: ['a'], rows: [[{}]] } }, { stats: null }, { target: 5 }, { command: 'crawl' }].entries()) {
    const { code, stderr } = await runCli(['report', server.url, '--add', save(`bad${i}.json`, report)], { cwd });
    expect(code, stderr).toBe(2);
    expect(stderr).toMatch(/is damaged|already in the complete report/);
  }
  expect(server.requests.length).toBe(before);
});

test('counts once a problem that a saved report repeats', async () => {
  const problem = { rule: 'broken-link', severity: 'error', category: 'links', url: `${server.url}/`, message: '1 broken internal link(s)' };
  const { stdout } = await runCli(['report', server.url, '--format', 'json', '--add', save('audit.json', { command: 'audit', findings: [problem, { ...problem, rule: 'other' }] })], { cwd });
  expect(JSON.parse(stdout).findings.filter((f: { rule: string }) => ['broken-link', 'other'].includes(f.rule))).toHaveLength(2);
});

test('with a baseline, plans only what is new and does not call fixed what was not measured', async () => {
  const run = async (file: string, ...args: string[]) => {
    const { stdout } = await runCli(['report', server.url, '--format', 'json', ...args], { cwd });
    writeFileSync(join(cwd, file), stdout);
    return read(file);
  };
  const slow = { rule: 'lighthouse-score', severity: 'error', category: 'performance', url: `${server.url}/`, message: 'Performance score 40, below 50' };
  const first = await run('first.json', '--add', save('lighthouse.json', { command: 'lighthouse', findings: [slow] }));
  writeFileSync(join(cwd, 'first.json'), JSON.stringify({ ...first, findings: first.findings.filter((f: { rule: string }) => f.rule !== 'broken-link') }));

  const second = await run('second.json', '--baseline', 'first.json');
  expect(second.findings.map((f: { rule: string }) => f.rule)).toEqual(['broken-link']);
  expect(second.sections[0].table.rows.map((r: string[]) => r[1])).toEqual(['Fix or remove broken internal links']);
  expect(second.stats).toMatchObject({ 'Fixed since baseline': 0, 'Known, but not checked this time': 1 });
  // Still true when the second report becomes the baseline.
  const third = await run('third.json', '--baseline', 'second.json');
  expect(third.sections[0].table.rows).toEqual([]);
  expect(third.stats).toMatchObject({ 'New since baseline': 0, 'Fixed since baseline': 0, 'Known, but not checked this time': 1 });
  const fourth = await run('fourth.json', '--baseline', 'third.json', '--add', save('lighthouse.json', { command: 'lighthouse' }));
  expect(fourth.stats).toMatchObject({ 'Fixed since baseline': 1 });
});

test('tells how many rows are left out, and writes no file that was not asked for', async () => {
  const many = await startServer((req, res) => {
    const id = Number(/^\/p(\d+)$/.exec(req.url!)?.[1] ?? -1);
    const links = Array.from({ length: 30 }, (_, i) => `<a href="/p${i}">p${i}</a>`).join('');
    res.writeHead(id >= 0 || req.url === '/' ? 200 : 404, { 'content-type': 'text/html' })
      .end(id < 0 ? `<title>Home page</title><nav>${links}</nav>` : `<title>Subject${id} guide${id}</title><p>Read about subject${(id + 1) % 30} guide${(id + 1) % 30}.</p>`);
  });
  const folder = mkdtempSync(join(tmpdir(), 'seobear-'));
  try {
    const { stdout } = await runCli(['report', many.url, '--report', 'json=r.json', '--no-ai-access'], { cwd: folder });
    const report = JSON.parse(readFileSync(join(folder, 'r.json'), 'utf8'));
    expect(report.sections.find((s: { title: string }) => s.title === 'Internal links to add')).toMatchObject({ hidden: 10 });
    expect(stdout).toContain('... and 10 more');
    expect(report.sections[0].hidden).toBe(report.sections[0].stats.Actions - 15);
    expect(existsSync(join(folder, 'seobear-report.html'))).toBe(false);
    await runCli(['report', many.url, '--max-pages', '1', '--no-ai-access'], { cwd: folder });
    expect(existsSync(join(folder, 'seobear-report.html'))).toBe(true);
  } finally {
    await many.close();
  }
});
