import { test, expect } from '@playwright/test';
import { HttpClient } from '../../src/http/client';
import { startServer, type TestServer } from '../helpers/server';

let server: TestServer;
let other: TestServer;
let flaky = 0;

test.beforeAll(async () => {
  other = await startServer((_req, res) => res.end('other'));
  server = await startServer((req, res) => {
    const redirect = (location: string, status = 301) => res.writeHead(status, { location }).end();
    switch (req.url) {
      case '/a':
        return redirect('/b');
      case '/b':
        return redirect('/c', 302);
      case '/loop':
        return redirect('/loop');
      case '/out':
        return redirect(other.url);
      case '/hang':
        return undefined;
      case '/flaky':
        return res.writeHead(flaky++ ? 200 : 503).end();
      case '/big':
        return res.end('x'.repeat(5000));
      case '/500':
        return res.writeHead(500).end();
      default:
        return res.end('ok');
    }
  });
});

test.afterAll(async () => {
  await server.close();
  await other.close();
});

test('records every redirect hop', async () => {
  const result = await new HttpClient().request(`${server.url}/a`);
  expect(result.url).toBe(`${server.url}/c`);
  expect(result.redirects.map((h) => h.status)).toEqual([301, 302]);
  expect(result.body.toString()).toBe('ok');
});

test('detects redirect loops', async () => {
  await expect(new HttpClient().request(`${server.url}/loop`)).rejects.toMatchObject({ kind: 'redirect' });
});

test('honours the timeout', async () => {
  const client = new HttpClient({ timeoutMs: 100, retries: 0 });
  await expect(client.request(`${server.url}/hang`)).rejects.toMatchObject({ kind: 'timeout' });
});

test('retries temporary failures but not plain 500s', async () => {
  const client = new HttpClient({ retries: 1, retryDelayMs: 1 });
  expect((await client.request(`${server.url}/flaky`)).status).toBe(200);
  const before = server.requests.length;
  expect((await client.request(`${server.url}/500`)).status).toBe(500);
  expect(server.requests.length - before).toBe(1);
});

test('cuts oversized bodies', async () => {
  const result = await new HttpClient({ maxBytes: 100 }).request(`${server.url}/big`);
  expect(result.truncated).toBe(true);
  expect(result.body.length).toBe(100);
});

test('never sends custom headers to another host', async () => {
  const client = new HttpClient({ headers: { authorization: 'Basic secret' }, headersHost: server.host });
  await client.request(`${server.url}/out`);
  expect(server.requests.at(-1)?.headers.authorization).toBe('Basic secret');
  expect(other.requests.at(-1)?.headers.authorization).toBeUndefined();
});
