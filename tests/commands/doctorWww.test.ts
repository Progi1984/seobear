import { test, expect } from '@playwright/test';
import { checkWwwRedirect, type WwwPreference } from '../../src/commands/doctorWww';
import { HttpClient } from '../../src/http/client';
import { fakeFetch } from '../helpers/server';

const check = (domain: string, routes: Parameters<typeof fakeFetch>[0], prefer?: WwwPreference) =>
  checkWwwRedirect(domain, prefer, new HttpClient({ fetchImpl: fakeFetch(routes), retries: 0 }));

const toWww = { 'http://example.com/': { location: 'http://www.example.com/' }, 'http://www.example.com/': {} };
const toApex = { 'http://www.example.com/': { location: 'http://example.com/' }, 'http://example.com/': {} };

test.describe('checkWwwRedirect', () => {
  test('accepts either host as canonical by default', async () => {
    expect((await check('example.com', toWww)).success).toBe(true);
    expect((await check('example.com', toApex)).success).toBe(true);
  });

  test('accepts www.<domain> as input', async () => {
    expect((await check('www.example.com', toWww)).success).toBe(true);
  });

  test('enforces the preferred host', async () => {
    expect((await check('example.com', toWww, 'www')).success).toBe(true);
    expect((await check('example.com', toApex, 'www')).success).toBe(false);
    expect((await check('example.com', toApex, 'apex')).success).toBe(true);
    expect((await check('example.com', toWww, 'apex')).success).toBe(false);
  });

  test('fails when both hosts serve the site', async () => {
    const result = await check('example.com', { 'http://example.com/': {}, 'http://www.example.com/': {} });
    expect(result.success).toBe(false);
    expect(result.message).toContain('both served');
  });

  test('accepts a host without www counterpart', async () => {
    const result = await check('blog.example.com', { 'http://blog.example.com/': {} });
    expect(result.success).toBe(true);
    expect(result.message).toContain('www.blog.example.com does not resolve');
  });

  test('fails when redirected to another domain', async () => {
    const routes = {
      'http://example.com/': { location: 'https://www.other.com/' },
      'http://www.example.com/': { location: 'https://www.other.com/' },
      'https://www.other.com/': {},
    };
    expect((await check('example.com', routes)).success).toBe(false);
  });

  test('fails when a host redirects to one that does not exist', async () => {
    const routes = { 'http://example.com/': {}, 'http://www.example.com/': { location: 'https://old.example.net/' } };
    const result = await check('example.com', routes);
    expect(result).toEqual({ success: false, message: 'http://www.example.com/ redirects to old.example.net, which does not exist' });
  });

  test('fails on an invalid certificate or a redirect loop', async () => {
    const www = { location: 'https://www.example.com/' };
    for (const secure of [{ error: 'ERR_TLS_CERT_ALTNAME_INVALID' }, { location: 'http://www.example.com/' }]) {
      const routes = { 'http://example.com/': {}, 'http://www.example.com/': www, 'https://www.example.com/': secure };
      expect((await check('example.com', routes)).success).toBe(false);
    }
  });

  test('does not take a DNS outage for a missing host', async () => {
    const routes = { 'http://example.com/': {}, 'http://www.example.com/': { error: 'EAI_AGAIN' } };
    await expect(check('example.com', routes)).rejects.toThrow('DNS lookup of www.example.com failed temporarily');
  });

  test('stops the other visit when the check cannot run', async () => {
    let stopped = false;
    const fetchImpl = ((url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        if (url === 'http://example.com/') reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
        else signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        signal.addEventListener('abort', () => (stopped = true), { once: true });
      })) as unknown as typeof fetch;
    const client = new HttpClient({ fetchImpl, retries: 1, retryDelayMs: 1 });
    await expect(checkWwwRedirect('example.com', 'any', client)).rejects.toThrow('Connection to example.com failed');
    expect(stopped).toBe(true);
  });

  test('throws when no host exists', async () => {
    await expect(check('example.com', {})).rejects.toThrow('Host not found');
  });
});
