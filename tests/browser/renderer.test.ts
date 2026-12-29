import { test, expect } from '@playwright/test';
import { Renderer } from '../../src/browser/renderer';
import { defaultConfig } from '../../src/core/config';
import { HttpClient } from '../../src/http/client';
import { auditPage } from '../../src/page/rules';
import { credentialScope } from '../../src/utils/target';
import { startServer } from '../helpers/server';

test('reads content added by JavaScript without leaking headers', async () => {
  const other = await startServer((_req, res) => res.writeHead(200, { 'content-type': 'text/javascript' }).end(''));
  const server = await startServer((_req, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<body><div id="app"></div><script src="${other.url}/x.js"></script>
      <script>document.title = 'Rendered'; app.innerHTML = '<a href="/next">' + 'word '.repeat(80) + '</a>'</script></body>`));
  const headers = { authorization: 'Basic secret' };
  const client = new HttpClient({ headers, headersFor: credentialScope(new URL(server.url)) });
  const renderer = await Renderer.create(client, { timeoutMs: 10_000, headers, headersFor: credentialScope(new URL(server.url)) });
  try {
    const page = await renderer.load(server.url);
    expect(page.titles).toEqual(['Rendered']);
    expect(page.links[0].url).toBe(`${server.url}/next`);
    expect(page.server!.words).toBe(0);
    expect(auditPage(page, defaultConfig()).map((f) => f.rule)).toContain('js-content');
    expect(server.requests.every((r) => r.headers.authorization === 'Basic secret')).toBe(true);
    expect(other.requests.length).toBeGreaterThan(0);
    expect(other.requests.some((r) => r.headers.authorization)).toBe(false);
  } finally {
    await renderer.close();
    await server.close();
    await other.close();
  }
});

test('does not open a page that redirects where robots may not go', async () => {
  const server = await startServer((req, res) =>
    req.url === '/' ? res.writeHead(302, { location: '/private' }).end() : res.writeHead(200, { 'content-type': 'text/html' }).end('secret'));
  const renderer = await Renderer.create(new HttpClient(), { timeoutMs: 10_000, headers: {}, headersFor: () => false });
  try {
    const page = await renderer.load(`${server.url}/`, () => false);
    expect(page).toMatchObject({ status: 302, refusedRedirect: `${server.url}/private` });
    expect(server.requests.map((r) => r.url)).toEqual(['/']);
  } finally {
    await renderer.close();
    await server.close();
  }
});
