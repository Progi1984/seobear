import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { siteReport } from '../../src/commands/crawl';
import { defaultConfig } from '../../src/core/config';
import { crawl, DEFAULT_CRAWL_OPTIONS } from '../../src/crawl/crawler';
import { PageStore } from '../../src/crawl/store';
import { HttpClient } from '../../src/http/client';
import { runCli } from '../helpers/cli';
import { pageFrom } from '../helpers/page';
import { startServer } from '../helpers/server';

const tempFile = () => join(mkdtempSync(join(tmpdir(), 'seobear-')), 'crawl.jsonl');
const html = '<title>Été</title><script type="application/ld+json">{"@type":"Person"}</script><main><h1>Titre</h1><p>Voilà du texte.</p></main>';

test('pages read from the disk are the same as in memory', () => {
  const original = pageFrom(html);
  const store = PageStore.temporary();
  const pages = [1, 2, 3].map((i) => store.add(`https://a.com/${i}`, pageFrom(html.replace('Titre', `Titre ${i}`))));
  expect(pages[1].mainText).toContain('Titre 2');
  expect(pages[0].mainText).toContain('Titre 1');
  expect({ ...store.add('https://a.com/', original), headers: {} }).toEqual({ ...original, headers: {} });
  store.close(true);
  expect(existsSync(store.file)).toBe(false);
});

test('continues after a crash, even in the middle of a line', () => {
  const file = tempFile();
  const first = PageStore.resumable(file, 'k');
  first.add('https://a.com/ok', pageFrom(html, { headers: { 'content-type': 'text/html', 'set-cookie': 'session=secret' } }));
  first.add('https://a.com/down', pageFrom(html, { status: 503 }));
  first.addCheck('https://b.com/', { status: 404 });
  first.addCheck('https://c.com/', { error: 'timeout' });
  first.close(false);
  expect(statSync(file).mode & 0o077).toBe(0);
  expect(readFileSync(file, 'utf8')).not.toContain('secret');
  appendFileSync(file, '{"type":"page","url":"https://a.com/cut');

  const second = PageStore.resumable(file, 'k');
  expect(second.resumed).toBe(1);
  expect(second.get('https://a.com/ok')?.mainText).toContain('Voilà du texte.');
  // Failures that may not last are tried again.
  expect(second.has('https://a.com/down')).toBe(false);
  expect(second.getCheck('https://b.com/')).toEqual({ status: 404 });
  expect(second.getCheck('https://c.com/')).toBeUndefined();
  second.add('https://a.com/next', pageFrom(html));
  second.close(false);

  const third = PageStore.resumable(file, 'k');
  expect(third.resumed).toBe(2);
  third.close(true);
  expect(existsSync(file)).toBe(false);
});

test('never touches a file that is something else', () => {
  const file = tempFile();
  for (const content of ['my notes', 'my notes\nmore\n', '{"type":"other"}\n']) {
    writeFileSync(file, content);
    expect(() => PageStore.resumable(file, 'k')).toThrow('not a crawl in progress');
    expect(readFileSync(file, 'utf8')).toBe(content);
  }
  const store = PageStore.resumable(tempFile(), 'k');
  store.close(false);
  expect(() => PageStore.resumable(store.file, 'other')).toThrow('another site');
});

test('refuses damaged lines, and leaves the file as it is', () => {
  const store = PageStore.resumable(tempFile(), 'k');
  store.add('https://a.com/', pageFrom(html));
  store.addCheck('https://b.com/', { status: 404 });
  store.close(false);
  const [first, content, page, check] = readFileSync(store.file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const damaged: unknown[][] = [
    [null], [5], [[]], [{}], [{ type: 'other' }], [{ ...content, value: 5 }], [{ ...check, url: undefined }],
    // A page without its content, without address, or with a value cut short.
    [page], [content, check, page], [content, { ...page, url: undefined }], [content, { ...page, length: 5 }], [content, { ...page, value: {} }],
  ];
  for (const lines of damaged) {
    const text = [first, ...lines].map((line) => `${JSON.stringify(line)}\n`).join('');
    writeFileSync(store.file, text);
    expect(() => PageStore.resumable(store.file, 'k'), text).toThrow('is damaged. Use another file');
    expect(readFileSync(store.file, 'utf8')).toBe(text);
  }
  writeFileSync(store.file, `${JSON.stringify(first)}\n{"type":\n`);
  expect(() => PageStore.resumable(store.file, 'k')).toThrow('is damaged');
});

test('a page that cannot be written stays in memory', () => {
  const store = PageStore.temporary();
  const page = pageFrom(html);
  let item: Record<string, unknown> = {};
  for (let i = 0; i < 50_000; i++) item = { item };
  page.jsonLd = [{ items: [item] }];
  expect(store.add('https://a.com/', page)).toBe(page);
  store.close(true);
});

test('a resumed crawl gives the same report without asking twice', async () => {
  let down = true;
  const server = await startServer((req, res) => {
    const n = Number(/^\/p(\d+)$/.exec(req.url!)?.[1] ?? (req.url === '/' ? 0 : NaN));
    if (Number.isNaN(n) || n > 20) return void res.writeHead(404).end();
    if (n >= 10 && down) return void res.writeHead(503).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>Page ${n}</title><main><p>Text ${n}</p><a href="/p${n + 1}">next</a><a href="/p${n + 5}">jump</a></main>`);
  });
  const file = tempFile();
  const run = async (store?: PageStore) => {
    const site = await crawl(server.url, { ...DEFAULT_CRAWL_OPTIONS, checkExternal: false }, { client: new HttpClient({ retries: 0 }), store });
    const { findings, data } = siteReport(site, server.url, defaultConfig());
    return { findings, pages: (data!.pages as { url: string; timeMs: number }[]).map((p) => ({ ...p, timeMs: 0 })).sort((a, b) => a.url.localeCompare(b.url)) };
  };
  try {
    const first = PageStore.resumable(file, 'k');
    await run(first);
    first.close(false);
    down = false;
    server.requests.length = 0;
    const second = PageStore.resumable(file, 'k');
    const resumed = await run(second);
    second.close(true);
    const asked = server.requests.map((r) => r.url);
    expect(asked).not.toContain('/p1');
    expect(asked).toContain('/p10');
    expect(resumed).toEqual(await run());
  } finally {
    await server.close();
  }
});

test('--resume keeps the file on failure only', async () => {
  const file = tempFile();
  const failed = await runCli(['crawl', 'http://127.0.0.1:1/', '--resume', file]);
  expect(failed.code).toBe(2);
  expect(failed.stderr).toContain('run the same command to continue');
  expect(existsSync(file)).toBe(true);
  const server = await startServer((_, res) => void res.writeHead(200, { 'content-type': 'text/html' }).end('<p>x</p>'));
  try {
    const other = await runCli(['crawl', server.url, '--resume', file]);
    expect(other.code).toBe(2);
    expect(other.stderr).toContain('another site');
    const done = tempFile();
    await runCli(['crawl', server.url, '--resume', done, '--fail-on', 'never']);
    expect(existsSync(done)).toBe(false);
  } finally {
    await server.close();
  }
});

test('two crawls cannot use the same file, a killed one does not block it', async () => {
  const file = tempFile();
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  try {
    writeFileSync(`${file}.lock`, String(other.pid));
    expect(() => PageStore.resumable(file, 'k')).toThrow('used by another crawl');
    expect(existsSync(`${file}.lock`)).toBe(true);
  } finally {
    const gone = new Promise((resolve) => other.once('exit', resolve));
    other.kill('SIGKILL');
    await gone;
  }
  PageStore.resumable(file, 'k').close(false);
  expect(existsSync(`${file}.lock`)).toBe(false);
});

test('a page that the browser could not render is tried again', () => {
  const file = tempFile();
  const first = PageStore.resumable(file, 'k');
  first.add('https://a.com/', { ...pageFrom(html), renderError: 'timeout' });
  first.close(false);
  const second = PageStore.resumable(file, 'k');
  expect(second.has('https://a.com/')).toBe(false);
  second.close(true);
});

test('--resume keeps the file when the site goes down, and not for lasting failures', async () => {
  let broken = 30;
  const server = await startServer((req, res) => {
    const n = Number(/^\/p(\d+)$/.exec(req.url!)?.[1] ?? (req.url === '/' ? 0 : NaN));
    if (Number.isNaN(n)) return void res.writeHead(404).end();
    if (n > 40 - broken) return void res.writeHead(503).end();
    const links = n ? '' : Array.from({ length: 40 }, (_, i) => `<a href="/p${i + 1}">p</a>`).join(' ');
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>Page ${n}</title><p>Text</p>${links}`);
  });
  const file = tempFile();
  const run = () => runCli(['crawl', server.url, '--resume', file, '--fail-on', 'never']);
  try {
    expect((await run()).stderr).toContain('run the same command to continue');
    expect(existsSync(file)).toBe(true);
    broken = 12;
    expect((await run()).stdout).toContain('Pages from an earlier run');
    expect(existsSync(file)).toBe(true);
    // Nothing more can be read: the next crawl must not use old pages.
    await run();
    expect(existsSync(file)).toBe(false);
  } finally {
    await server.close();
  }
});

test('--resume refuses other credentials and does not write them', async () => {
  let robots = 503;
  const server = await startServer((req, res) =>
    void (req.url === '/robots.txt' ? res.writeHead(robots).end() : res.writeHead(200, { 'content-type': 'text/html' }).end('<p>x</p>')));
  const file = tempFile();
  const config = join(mkdtempSync(join(tmpdir(), 'seobear-')), 'config.json');
  writeFileSync(config, '{"headers":{"x-user":"carol"}}');
  const run = (...args: string[]) => runCli(['crawl', server.url, '--resume', file, '--fail-on', 'never', ...args]);
  try {
    expect((await run('--header', 'x-user: alice')).code).toBe(2);
    expect(readFileSync(file, 'utf8')).not.toContain('alice');
    robots = 404;
    for (const args of [['--header', 'x-user: bob'], ['--config', config], ['--auth', 'a:b'], []]) {
      const other = await run(...args);
      expect(other.code).toBe(2);
      expect(other.stderr).toContain('other options');
    }
    expect((await run('--header', 'x-user: alice')).code).toBe(0);
    expect(existsSync(file)).toBe(false);
  } finally {
    await server.close();
  }
});

test('--resume keeps the file until the report is written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  const target = join(dir, 'out.json');
  // The report was writable before the crawl, no longer after.
  const server = await startServer((_, res) => {
    if (!existsSync(target)) mkdirSync(target);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<p>x</p>');
  });
  const file = tempFile();
  try {
    const failed = await runCli(['crawl', server.url, '--resume', file, '--fail-on', 'never', '--report', `json=${target}`]);
    expect(failed.code).toBe(2);
    expect(failed.stderr).toContain('run the same command to continue');
    expect(existsSync(file)).toBe(true);
  } finally {
    await server.close();
  }
});
