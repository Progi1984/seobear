import { test, expect } from '@playwright/test';
import { HttpClient, type HttpError } from '../../src/http/client';
import { CookieJar } from '../../src/http/cookies';
import { credentialScope } from '../../src/utils/target';
import { fakeFetch, startServer, type TestServer } from '../helpers/server';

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
      case '/cookie':
        if (req.headers.cookie?.includes('seen=1')) return res.end(req.headers.cookie);
        return res.writeHead(302, { location: '/cookie', 'set-cookie': 'seen=1; Path=/' }).end();
      case '/robots':
        return res.setHeader('X-Robots-Tag', ['otherbot: nofollow', 'noindex']).end();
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
  const client = new HttpClient({ headers: { authorization: 'Basic secret' }, headersFor: credentialScope(new URL(server.url)) });
  await client.request(`${server.url}/out`);
  expect(server.requests.at(-1)?.headers.authorization).toBe('Basic secret');
  expect(other.requests.at(-1)?.headers.authorization).toBeUndefined();
});

test('keeps the headers of a request on their origin', async () => {
  const headers = { authorization: 'Bearer secret', 'x-api-key': 'secret', 'user-agent': 'robot' };
  await new HttpClient().request(`${server.url}/out`, { headers });
  expect(server.requests.at(-1)?.headers).toMatchObject(headers);
  expect(other.requests.at(-1)?.headers).toMatchObject({ 'user-agent': 'robot' });
  expect(JSON.stringify(other.requests.at(-1)?.headers)).not.toContain('secret');
});

test('sends back cookies set before a redirect to the same page', async () => {
  const client = new HttpClient({ headers: { cookie: 'mine=2' }, headersFor: credentialScope(new URL(server.url)) });
  const result = await client.request(`${server.url}/cookie`);
  expect(result.body.toString()).toBe('mine=2; seen=1');
  expect(result.redirects).toHaveLength(1);
});

test('only sends cookies where they belong', () => {
  const jar = new CookieJar();
  jar.store('https://www.a.com/', ['own=1', 'all=2; Domain=.a.com', 'safe=3; Secure', 'other=4; Domain=b.com', 'broken']);
  expect(jar.header('https://www.a.com/')).toBe('own=1; all=2; safe=3');
  expect(jar.header('http://www.a.com/')).toBe('own=1; all=2');
  expect(jar.header('https://a.com/')).toBe('all=2');
  expect(jar.header('https://b.com/')).toBe('');
  jar.store('https://www.a.com/', ['own=; Max-Age=0', 'all=; Domain=a.com; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
  expect(jar.header('https://www.a.com/')).toBe('safe=3');
});

test('retries a DNS outage but not an unknown host', async () => {
  const failing = async (code: string) => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
    }) as unknown as typeof fetch;
    const error: unknown = await new HttpClient({ retries: 1, retryDelayMs: 1, fetchImpl }).request('https://a.com/').catch((e: unknown) => e);
    return { calls, error };
  };
  expect(await failing('EAI_AGAIN')).toMatchObject({ calls: 2, error: { kind: 'network' } });
  expect(await failing('ENOTFOUND')).toMatchObject({ calls: 1, error: { kind: 'dns' } });
});

test('reports a slow connection as a timeout', async () => {
  const fetchImpl = fakeFetch({ 'https://a.com/': { error: 'UND_ERR_CONNECT_TIMEOUT' } });
  const client = new HttpClient({ retries: 0, timeoutMs: 20_000, fetchImpl });
  await expect(client.request('https://a.com/')).rejects.toMatchObject({ kind: 'timeout', message: 'No response within 20000 ms' });
});

test('keeps several robots headers apart', async () => {
  expect((await new HttpClient().request(`${server.url}/robots`)).headers['x-robots-tag']).toBe('otherbot: nofollow\nnoindex');
});

test('never sends credentials in clear, unless the target is typed with http://', async () => {
  const sentTo = async (target: string, options = {}) => {
    const found: string[] = [];
    const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
      if (init.headers.authorization) found.push(url);
      return new Response('');
    }) as unknown as typeof fetch;
    const client = new HttpClient({ fetchImpl, headers: { authorization: 'x' }, headersFor: credentialScope(new URL(target), options) });
    for (const url of ['http://a.com/', 'https://a.com/', 'https://www.a.com/', 'https://b.com/', 'https://a.com:8443/']) await client.request(url);
    return found;
  };
  expect(await sentTo('https://a.com')).toEqual(['https://a.com/']);
  expect(await sentTo('http://a.com')).toEqual(['http://a.com/', 'https://a.com/']);
  expect(await sentTo('https://www.a.com', { withWww: true })).toEqual(['https://a.com/', 'https://www.a.com/']);
  expect(await sentTo('https://a.com:8443', { withWww: true })).toEqual(['https://a.com/', 'https://www.a.com/', 'https://a.com:8443/']);
});

test('refuses redirects that lead nowhere', async () => {
  const request = (location: string, maxRedirects?: number) =>
    new HttpClient({ maxRedirects, fetchImpl: fakeFetch({ 'https://a.com/': { location }, 'https://a.com/b': { location: '/c' } }) }).request('https://a.com/');
  await expect(request('http://[')).rejects.toThrow('Invalid redirect target');
  await expect(request('mailto:a@a.com')).rejects.toThrow('Unsupported redirect target');
  await expect(request('/b', 1)).rejects.toThrow('More than 1 redirects');
});

test('names the cause of a failure, and only retries what may pass', async () => {
  const failure = async (code: string) => {
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts++;
      throw Object.assign(new TypeError('fetch failed'), { cause: { code, message: `cause ${code}` } });
    }) as unknown as typeof fetch;
    const error = await new HttpClient({ retries: 1, retryDelayMs: 1, fetchImpl }).request('https://a.com/').catch((e: unknown) => e);
    return [(error as HttpError).kind, (error as HttpError).message, attempts];
  };
  expect(await failure('ENOTFOUND')).toEqual(['dns', 'Host not found: a.com', 1]);
  expect(await failure('CERT_HAS_EXPIRED')).toEqual(['tls', 'Invalid TLS certificate or handshake for a.com (CERT_HAS_EXPIRED)', 1]);
  expect(await failure('ECONNREFUSED')).toEqual(['connection', 'Connection to a.com failed (ECONNREFUSED)', 2]);
  expect(await failure('EOTHER')).toEqual(['network', 'cause EOTHER', 2]);
});
