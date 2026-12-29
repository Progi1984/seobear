import { test, expect } from '@playwright/test';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import type { RequestListener, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Renderer, type RendererOptions } from '../../src/browser/renderer';
import { defaultConfig } from '../../src/core/config';
import { HttpClient } from '../../src/http/client';
import type { Page } from '../../src/page/parse';
import { auditPage } from '../../src/page/rules';
import { isLocalHost } from '../../src/utils/network';
import { credentialScope } from '../../src/utils/target';
import { runCli } from '../helpers/cli';
import { startServer, type TestServer } from '../helpers/server';
import { PROJECT } from '../helpers/project';

const TEXT = 'word '.repeat(60);
const send = (res: ServerResponse, body: string, headers: Record<string, string> = {}, status = 200) =>
  void res.writeHead(status, { 'content-type': 'text/html', ...headers }).end(body);

const PAGES: Record<string, string> = {
  '/ok': `<title>Fine</title>${TEXT}<a href="/next">next</a>`,
  '/hanging': `<title>Hanging</title>${TEXT}<img src="/never">`,
  '/endless': `<title>Endless</title>${TEXT}<script>addEventListener('load', () => setTimeout(() => { while (true); }, 20))</script>`,
  '/moved': `<title>Moved</title><script>location.replace('/ok#part')</script>`,
  '/refresh': `<title>Refresh</title><meta http-equiv="refresh" content="0;url=/ok">`,
  '/ping': `<title>Ping</title><script>location.href = '/pong'</script>`,
  '/pong': `<title>Pong</title><script>location.href = '/ping'</script>`,
  '/challenge': `<title>Wait</title><script>if (document.cookie.includes('pass=1')) document.title = 'Passed'; else { document.cookie = 'pass=1'; location.reload(); }</script>`,
  '/hidden': `<title>Hidden</title><meta name="robots" content="noindex, nofollow">${TEXT}<script>document.querySelector('meta').remove()</script>`,
  '/files': `<title>Files</title>${TEXT}<script src="/secret/app.js"></script><script src="/app.js"></script>`,
  '/popup': `<title>Popup</title>${TEXT}<script>window.open('/other'); alert(1)</script>`,
};
const site: RequestListener = (req, res) => {
  const url = req.url!;
  if (url === '/never') return;
  if (url === '/cookie') return send(res, `<title>${req.headers.cookie ?? 'none'}</title><script>document.title += ' | ' + document.cookie</script>`, { 'set-cookie': 'seen=1' });
  if (url === '/download') return send(res, PAGES['/ok'], { 'content-disposition': 'attachment' });
  if (url === '/robots.txt') return send(res, 'User-agent: *\nDisallow: /secret');
  send(res, PAGES[url] ?? '', {}, PAGES[url] ? 200 : 404);
};

let server: TestServer;
test.beforeAll(async () => {
  server = await startServer(site);
});
test.afterAll(() => server.close());
test.beforeEach(() => void (server.requests.length = 0));

const requested = () => server.requests.map((r) => r.url);

async function withRenderer<T>(options: Partial<RendererOptions>, task: (load: (path: string) => Promise<Page>, renderer: Renderer) => Promise<T>): Promise<T> {
  const settings = { timeoutMs: 1500, headers: {}, headersFor: credentialScope(new URL(server.url)), ...options };
  const renderer = await Renderer.create(new HttpClient({ retries: 0, headers: settings.headers, headersFor: settings.headersFor }), settings);
  try {
    return await task((path) => renderer.load(server.url + path), renderer);
  } finally {
    await renderer.close();
  }
}
const rules = (page: Page) => auditPage(page, defaultConfig()).map((f) => f.rule);

test('a page that never finishes does not stop the audit', async () => {
  await withRenderer({}, async (load) => {
    expect(await load('/hanging')).toMatchObject({ titles: ['Hanging'], server: { words: 60 } });
    const endless = await load('/endless');
    expect(endless).toMatchObject({ titles: ['Endless'], renderError: 'the JavaScript of the page never stops' });
    expect(rules(endless)).toContain('render-failed');
    expect(await load('/download')).toMatchObject({ titles: ['Fine'], server: { words: 61 } });
    expect((await load('/popup')).titles).toEqual(['Popup']);
  });
});

test('a redirect made by the page is a redirect', async () => {
  await withRenderer({}, async (load, renderer) => {
    for (const path of ['/moved', '/refresh']) {
      const page = await load(path);
      expect(page).toMatchObject({ requestedUrl: server.url + path, url: `${server.url}/ok`, titles: ['Fine'] });
      expect(page.redirects).toEqual([{ url: server.url + path, status: 200, location: `${server.url}/ok` }]);
      expect(rules(page)).toContain('meta-refresh');
    }
    server.requests.length = 0;
    const refused = await renderer.load(`${server.url}/moved`, () => false);
    expect(refused).toMatchObject({ url: `${server.url}/moved`, refusedRedirect: `${server.url}/ok` });
    expect(requested()).toEqual(['/moved']);
    await expect(load('/ping')).rejects.toThrow('Redirect loop');
    expect((await load('/challenge')).titles).toEqual(['Passed']);
  });
});

test('each page is requested once, as seobear, without the cookies of the others', async () => {
  await withRenderer({}, async (load) => {
    expect((await load('/cookie')).titles).toEqual(['none | seen=1']);
    expect((await load('/cookie')).titles).toEqual(['none | seen=1']);
  });
  expect(requested()).toEqual(['/cookie', '/cookie']);
  server.requests.length = 0;
  await withRenderer({}, (load) => load('/files'));
  expect(requested()).toEqual(expect.arrayContaining(['/files', '/app.js']));
  expect(server.requests.every((r) => r.headers['user-agent']?.includes('seobear'))).toBe(true);
});

test('reports the noindex and keeps the nofollow that JavaScript removes', async () => {
  const page = await withRenderer({}, (load) => load('/hidden'));
  expect(page).toMatchObject({ server: { noindex: true }, nofollow: true });
  expect(rules(page)).toContain('js-noindex');
});

test('credentials do not follow a redirect to another host', async () => {
  const other = await startServer((_req, res) => send(res, ''));
  const own = await startServer((req, res) => {
    if (req.url === '/') return send(res, `<title>x</title><script src="/out.js"></script><script src="/in.js"></script>`);
    if (req.url === '/end.js') return send(res, 'document.title = "loaded"', { 'content-type': 'text/javascript' });
    res.writeHead(302, { location: req.url === '/in.js' ? '/end.js' : `${other.url}/leak.js` }).end();
  });
  const headers = { authorization: 'Basic secret', 'x-key': 'secret', cookie: 'session=abc; theme=dark' };
  try {
    const page = await withRenderer({ headers, headersFor: credentialScope(new URL(own.url)) }, (_, renderer) => renderer.load(own.url));
    expect(page.titles).toEqual(['loaded']);
    expect(own.requests.map((r) => r.url).sort()).toEqual(['/', '/end.js', '/in.js', '/out.js']);
    for (const { headers: sent } of own.requests) expect(sent).toMatchObject(headers);
    expect(other.requests.map((r) => r.url)).toEqual(['/leak.js']);
    expect(other.requests[0].headers).not.toMatchObject({ authorization: expect.anything() });
    expect(other.requests[0].headers['x-key']).toBeUndefined();
    // Both servers have the same host name, on another port: browsers share cookies between ports.
  } finally {
    await own.close();
    await other.close();
  }
});

test('crawl --render respects robots.txt for files and redirects', async () => {
  const pages: Record<string, string> = {
    '/': `<title>Home</title>${TEXT}<script src="/secret/app.js"></script><a href="/jump">jump</a>`,
    '/jump': '<title>Jump</title><script>location.href = "/secret/page"</script>',
  };
  const own = await startServer((req, res) => (pages[req.url!] ? send(res, pages[req.url!]) : site(req, res)));
  try {
    const { stdout } = await runCli(['crawl', own.url, '--render', '--format', 'json']);
    const paths = own.requests.map((r) => r.url!);
    expect(paths.filter((path) => path.startsWith('/secret'))).toEqual([]);
    expect(paths.filter((path) => path === '/' || path === '/jump' || path === '/robots.txt').sort()).toEqual(['/', '/jump', '/robots.txt']);
    expect(JSON.parse(stdout).data.pages.map((p: { title: string }) => p.title)).toEqual(['Home']);
  } finally {
    await own.close();
  }
});

test('refuses to audit several hosts with the headers of the configuration', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  writeFileSync(join(cwd, 'seobear.config.json'), JSON.stringify({ headers: { 'X-Preview': 'token' } }));
  const { code, stderr } = await runCli(['audit', `${server.url}/ok`, `${server.url.replace('127.0.0.1', 'localhost')}/ok`], { cwd });
  expect(code).toBe(2);
  expect(stderr).toContain('need all URLs to be on the same host');
});

test('finds the Playwright of the project when seobear is installed elsewhere', async () => {
  test.skip(process.platform === 'win32', 'needs symbolic links');
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'seobear-')));
  const [tool, project] = [join(folder, 'tool'), join(folder, 'project')];
  for (const dir of [tool, project]) mkdirSync(join(dir, 'node_modules'), { recursive: true });
  for (const name of ['src', 'package.json', 'tsconfig.json']) cpSync(join(PROJECT, name), join(tool, name), { recursive: true });
  for (const name of readdirSync(join(PROJECT, 'node_modules'))) {
    const isPlaywright = /^playwright/.test(name);
    symlinkSync(join(PROJECT, 'node_modules', name), join(isPlaywright ? project : tool, 'node_modules', name));
  }
  const script = join(tool, 'find.ts');
  writeFileSync(script, `import { findPlaywright } from './src/browser/playwright'; findPlaywright().then((p) => console.log(typeof p?.chromium));`);
  const { execFileSync } = await import('node:child_process');
  const find = (cwd: string) =>
    execFileSync(process.execPath, ['-r', join(PROJECT, 'node_modules/ts-node/register/transpile-only.js'), script], { cwd, env: { ...process.env, TS_NODE_PROJECT: join(tool, 'tsconfig.json') } }).toString().trim();
  expect(find(project)).toBe('object');
  expect(find(folder)).toBe('undefined');
});

test('recognises the local network', async () => {
  for (const host of ['127.0.0.1', '192.168.1.4', '10.1.2.3', '[::1]', '[fd00::1]']) expect(await isLocalHost(host), host).toBe(true);
  for (const host of ['8.8.8.8', '172.32.0.1', '[2606:4700::1111]']) expect(await isLocalHost(host), host).toBe(false);
});
