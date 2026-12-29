import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { withStore } from '../../src/cli/options';
import { defaultConfig } from '../../src/core/config';
import { crawl, DEFAULT_CRAWL_OPTIONS } from '../../src/crawl/crawler';
import { HttpClient } from '../../src/http/client';
import { startApis } from '../helpers/apis';
import { runCli } from '../helpers/cli';
import { startServer, type TestServer } from '../helpers/server';

let server: TestServer;
let rival: TestServer;
let cwd: string;

const pages: Record<string, string> = {
  '/': '<html lang="en"><title>Home</title><h1>Home</h1><a href="/guide">Guide</a><p>Welcome.</p>',
  '/guide': `<html lang="en"><title>SEO guide</title><h1>SEO guide</h1><a href="/">Home</a><p>${'Some words about pages. '.repeat(80)}</p>`,
  '/app': '<title>Empty</title><script>document.title = "Rendered " + navigator.doNotTrack</script>',
  '/evil': '<title>\x1b]0;pwned\x07Evil</title><h1>Evil</h1>',
};
const site = (content: Record<string, string>) =>
  startServer((req, res) => {
    const page = content[req.url!];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' }).end(page);
  });

test.beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  server = await site(pages);
  rival = await site({ '/': '<title>Broken links checker</title><h1>Broken links</h1><a href="/b">b</a>', '/b': '<title>Broken links report</title>' });
});
test.afterAll(async () => {
  await server.close();
  await rival.close();
});
test.beforeEach(() => void (server.requests.length = 0));

const cli = (...args: string[]) => runCli(args, { cwd });
const json = async (...args: string[]) => JSON.parse((await cli(...args, '--format', 'json')).stdout);
/** Usage mistakes: exit code 2, a clear message, and no request. */
async function refuses(message: string, ...args: string[]) {
  const { code, stderr } = await cli(...args);
  expect([code, stderr], args.join(' ')).toEqual([2, expect.stringContaining(message)]);
  expect(server.requests).toHaveLength(0);
}

test('schema prints scripts to paste, without control characters', async () => {
  const { code, stdout } = await cli('schema', `${server.url}/guide`, `${server.url}/evil`);
  expect(code).toBe(0);
  expect(stdout).toContain(`<!-- ${server.url}/guide -->\n<script type="application/ld+json">`);
  expect(stdout).toContain('"@type": "WebPage"');
  expect(stdout).not.toContain('\x1b]0;');
  const lost = await cli('schema', `${server.url}/lost`);
  expect([lost.code, lost.stderr]).toEqual([2, expect.stringContaining('/lost answers 404')]);
});

test('citability scores pages or a whole site', async () => {
  expect((await json('citability', `${server.url}/guide`)).table.rows).toHaveLength(1);
  const whole = await cli('citability', server.url, '--site', '--min-score', '100', '--format', 'json');
  expect(whole.code).toBe(1);
  // The start page has too little text for a score.
  expect(JSON.parse(whole.stdout).table.rows).toHaveLength(1);
});

test('content reads published pages next to drafts', async () => {
  writeFileSync(join(cwd, 'draft.md'), '# Draft\n\nText.');
  const report = await json('content', `${server.url}/guide`, 'draft.md', '--keyword', 'SEO guide');
  expect(report.table.rows.map((r: string[]) => r.join(' '))).toEqual([expect.stringContaining('draft.md'), expect.stringContaining('/guide')]);
});

test('content-gap keeps the credentials for the own site', async () => {
  const report = await json('content-gap', server.url, rival.url, '--header', 'x-key: secret');
  expect(report.table.rows[0].slice(0, 3)).toEqual(['broken links', 1, 2]);
  expect(server.requests.every((r) => r.headers['x-key'] === 'secret')).toBe(true);
  expect(rival.requests.length).toBeGreaterThan(0);
  expect(rival.requests.some((r) => r.headers['x-key'])).toBe(false);
});

test('ai:access compares robots with a visitor', async () => {
  expect((await json('ai:access', `${server.url}/guide`)).stats['Robots that can read the page']).toBe('11/11');
});

test('plan reuses a saved crawl', async () => {
  writeFileSync(join(cwd, 'crawl.json'), (await cli('crawl', server.url, '--format', 'json')).stdout);
  server.requests.length = 0;
  expect((await json('plan', server.url, '--crawl', 'crawl.json')).table.rows.length).toBeGreaterThan(0);
  expect(server.requests).toHaveLength(0);
});

test('--render reads the page after JavaScript, privacy signals included', async () => {
  const { stdout } = await cli('schema', `${server.url}/app`, '--render');
  expect(stdout).toContain('"name": "Rendered 1"');
  const broken = await runCli(['schema', `${server.url}/app`, '--render'], { cwd, env: { CHROME_PATH: '/lost/chrome' } });
  expect([broken.code, broken.stderr]).toEqual([2, expect.stringContaining('Chromium cannot start')]);
});

test('--resume continues an interrupted crawl, and says so', async () => {
  const file = join(cwd, 'crawl.jsonl');
  const client = new HttpClient();
  const interrupted = withStore({ resume: file, timeout: 1000 }, `${server.url}/`, defaultConfig(), async (store) => {
    await crawl(`${server.url}/`, { ...DEFAULT_CRAWL_OPTIONS, checkExternal: false, checkResources: false }, { client, store });
    throw new Error('stopped');
  });
  await expect(interrupted).rejects.toThrow('stopped');
  server.requests.length = 0;
  const { stderr } = await cli('crawl', server.url, '--resume', file, '--fail-on', 'never');
  expect(stderr).toBe('Resuming: 2 page(s) already read\n');
  expect(server.requests.map((r) => r.url)).not.toContain('/guide');
});

test('diff lists the pages and tags that changed', async () => {
  const save = (file: string, rows: object[]) =>
    writeFileSync(join(cwd, file), JSON.stringify({ tool: 'seobear', command: 'crawl', target: 'https://a.com/', findings: [], stats: {}, data: { pages: rows } }));
  const row = (path: string, title = 't') => ({ url: `https://a.com${path}`, status: 200, title });
  save('before.json', [row('/'), row('/gone')]);
  save('after.json', [row('/', 'new \x1b]0;pwned\x07'), ...Array.from({ length: 52 }, (_, i) => row(`/p${i}`))]);
  const { code, stdout } = await cli('diff', 'before.json', 'after.json');
  expect(code).toBe(0);
  expect(stdout).toContain('Pages added\n  /p0\n');
  expect(stdout).toContain('... and 2 more');
  expect(stdout).toContain('Pages removed\n  /gone');
  expect(stdout).toMatch(/SEO tags changed\n {2}\/ title: t -> new/);
  expect(stdout).not.toContain('\x1b]0;');
});

test('rules lists every rule, as text or JSON', async () => {
  const rules = JSON.parse((await cli('rules', '--json')).stdout);
  expect(rules.find((r: { id: string }) => r.id === 'title-missing')).toMatchObject({ severity: 'error', category: 'content' });
  const text = (await cli('rules')).stdout.trim().split('\n');
  expect(text).toHaveLength(rules.length);
  expect(text[0]).toMatch(/^[\w-]+ +(error|warning|info) /);
});

test('doctor:www accepts a single canonical host', async () => {
  const web = await startServer((req, res) =>
    req.url === '/example.com/' ? res.writeHead(301, { location: 'http://www.example.com/' }).end() : res.end('ok'));
  try {
    const { code, stdout } = await runCli(['doctor:www', 'example.com', '--prefer', 'www'], { apis: web.url });
    expect([code, stdout]).toEqual([0, expect.stringContaining('example.com - single canonical host: www.example.com')]);
  } finally {
    await web.close();
  }
});

test('refuses mistakes before any request', async () => {
  await refuses('expected "Name: value"', 'audit', server.url, '--header', 'nope');
  await refuses('need all URLs to be on the same host', 'audit', server.url, rival.url, '--auth', 'a:b');
  await refuses('All URLs must be on the same host', 'schema', server.url, rival.url);
  await refuses('--site takes a single URL', 'citability', server.url, `${server.url}/guide`, '--site');
  await refuses('--resume needs --site', 'citability', server.url, '--resume', 'x.jsonl');
  await refuses('--keyword needs at least one word', 'content', server.url, '--keyword', '?!');
  await refuses('--user-agent does not apply', 'ai:access', server.url, '--user-agent', 'x');
  await refuses('expected a positive integer', 'audit', server.url, '--timeout', '0');
  await refuses('expected zero or a positive integer', 'crawl', server.url, '--max-depth', '-1');
  await refuses('Credentials in the URL are not supported', 'audit', 'https://a:b@example.com');
});

test('report adds Search Console, CrUX and Lighthouse', async () => {
  test.skip(process.platform === 'win32', 'uses a shell script');
  const bin = join(cwd, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  const result = { categories: { performance: { score: 1 } }, audits: { 'network-requests': { details: { items: [{ url: `${server.url}/app.js`, resourceType: 'Script', transferSize: 2048 }] } } } };
  writeFileSync(join(bin, 'lighthouse'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify(result))})`);
  chmodSync(join(bin, 'lighthouse'), 0o755);
  const apis = await startApis(({ host, body }) =>
    host === 'chromeuxreport.googleapis.com'
      ? { record: { metrics: { largest_contentful_paint: { percentiles: { p75: 4500 } } } } }
      : { rows: [{ keys: body.dimensions.map((d: string) => (d === 'page' ? `${server.url}/guide` : 'seo guide')), clicks: 10, impressions: 5000, ctr: 0.002, position: 2 }] });
  const options = { cwd, apis: apis.url, env: { GSC_ACCESS_TOKEN: 't', CRUX_API_KEY: 'k' } };
  try {
    const { stdout, stderr } = await runCli(['report', server.url, '--output', 'full.html', '--gsc', 'a.com', '--crux', '--lighthouse', '--format', 'json'], options);
    expect(stderr).toContain('Report written to full.html');
    const report = JSON.parse(stdout);
    expect(report.sections.map((s: { title: string }) => s.title).slice(0, 5)).toEqual([
      'What to fix first', 'Google Search', 'Declining pages', 'Speed for real visitors', 'Lighthouse',
    ]);
    expect(report.table.columns).toContain('impressions');
    expect(readFileSync(join(cwd, 'full.html'), 'utf8')).toContain('Speed for real visitors');

    const plan = await runCli(['plan', server.url, '--gsc', 'a.com', '--crux', '--format', 'json'], options);
    const rules = JSON.parse(plan.stdout).data.actions.map((a: { rule: string }) => a.rule);
    expect(rules).toEqual(expect.arrayContaining(['crux-poor', 'low-ctr']));
  } finally {
    await apis.close();
  }
});
