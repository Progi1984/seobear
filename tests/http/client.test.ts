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

test('merges mixed-case Cookie and default headers without duplicating them', async () => {
  const seenHeaders: Record<string, string>[] = [];
  const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
    seenHeaders.push(init.headers);
    if (seenHeaders.length === 1) {
      return new Response('', { status: 302, headers: { location: url, 'set-cookie': 'seen=1; Path=/' } });
    }
    return new Response('ok');
  }) as unknown as typeof fetch;

  const client = new HttpClient({
    fetchImpl,
    headers: { Cookie: 'mine=2', Authorization: 'Basic old' },
    headersFor: credentialScope(new URL('https://a.com')),
  });
  await client.request('https://a.com/start', { headers: { 'User-Agent': 'custom-bot', Accept: 'text/html', authorization: 'Bearer new' } });

  expect(seenHeaders).toHaveLength(2);
  expect(seenHeaders[1]).toMatchObject({
    cookie: 'mine=2; seen=1',
    'user-agent': 'custom-bot',
    accept: 'text/html',
    authorization: 'Bearer new',
  });
  const keys = Object.keys(seenHeaders[1]);
  expect(keys).not.toContain('Cookie');
  expect(keys).not.toContain('User-Agent');
  expect(keys).not.toContain('Accept');
  expect(keys).not.toContain('Authorization');

  // Verify on the real wire over undici + local HTTP server (including concurrent requests).
  const live = new HttpClient({
    headers: { Cookie: 'mine=2' },
    headersFor: credentialScope(new URL(server.url)),
  });
  const [r1, r2] = await Promise.all([
    live.request(`${server.url}/cookie`, { headers: { 'User-Agent': 'custom-bot', Accept: 'text/html' } }),
    live.request(`${server.url}/cookie`, { headers: { 'User-Agent': 'other-bot', Accept: 'application/json' } }),
  ]);
  expect(r1.body.toString()).toBe('mine=2; seen=1');
  expect(r2.body.toString()).toBe('mine=2; seen=1');
  const recent = server.requests.slice(-4);
  expect(recent.some((req) => req.headers['user-agent'] === 'custom-bot' && req.headers.accept === 'text/html')).toBe(true);
  expect(recent.some((req) => req.headers['user-agent'] === 'other-bot' && req.headers.accept === 'application/json')).toBe(true);
});

test('honours Retry-After 0 and HTTP-date, and ignores invalid values', async () => {
  const retryOnce = async (retryAfter: string | null, retryDelayMs: number) => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) {
        const headers: Record<string, string> = retryAfter === null ? {} : { 'retry-after': retryAfter };
        return new Response('', { status: 429, headers });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const started = Date.now();
    const res = await new HttpClient({ retries: 1, retryDelayMs, fetchImpl }).request('https://a.com/');
    return { status: res.status, calls, elapsed: Date.now() - started };
  };

  // Explicit 0 seconds (even padded with whitespace) must retry immediately instead of falling back to retryDelayMs.
  for (const zeroHeader of ['0', ' 0 ']) {
    const zero = await retryOnce(zeroHeader, 2_000);
    expect(zero, zeroHeader).toMatchObject({ status: 200, calls: 2 });
    expect(zero.elapsed, zeroHeader).toBeLessThan(500);
  }

  // Past HTTP-date (IMF-fixdate, rfc850-date, asctime-date in UTC) retries immediately.
  const asctimeUtc = (d: Date) => {
    const [day, date, month, year, time] = d.toUTCString().replace(',', '').split(' ');
    return `${day} ${month} ${String(Number(date)).padStart(2, ' ')} ${time} ${year}`;
  };
  for (const pastDate of [
    new Date(Date.now() - 60_000).toUTCString(),
    'Sunday, 06-Nov-94 08:49:37 GMT',
    asctimeUtc(new Date(Date.now() - 60_000)),
  ]) {
    const past = await retryOnce(pastDate, 2_000);
    expect(past, pastDate).toMatchObject({ status: 200, calls: 2 });
    expect(past.elapsed, pastDate).toBeLessThan(500);
  }

  // Future HTTP-date (IMF-fixdate and UTC asctime-date) is respected even when retryDelayMs is small.
  // +2_000ms leaves >= 1_001ms after 1-second HTTP-date truncation so high-load runs do not flake.
  for (const makeFutureDate of [
    () => new Date(Date.now() + 2_000).toUTCString(),
    () => asctimeUtc(new Date(Date.now() + 2_000)),
  ]) {
    const futureDate = makeFutureDate();
    const future = await retryOnce(futureDate, 1);
    expect(future, futureDate).toMatchObject({ status: 200, calls: 2 });
    expect(future.elapsed, futureDate).toBeGreaterThanOrEqual(800);
  }

  // Missing, negative, non-finite, malformed, or impossible-calendar values fall back to retryDelayMs.
  for (const fallback of [
    null,
    '-5',
    'Infinity',
    'a 1',
    'May 1',
    'May 2030',
    'foo May 1',
    'Sun, 30 Feb 2026 00:00:00 GMT',
    'Sun, 06 Nov 1994 25:00:00 GMT',
    'not-a-date',
    '',
  ]) {
    const result = await retryOnce(fallback, 60);
    expect(result, String(fallback)).toMatchObject({ status: 200, calls: 2 });
    expect(result.elapsed, String(fallback)).toBeGreaterThanOrEqual(45);
    expect(result.elapsed, String(fallback)).toBeLessThan(500);
  }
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
