import { test, expect } from '@playwright/test';
import { checkHttpsRedirect } from '../../src/commands/doctorHttps';
import { HttpClient } from '../../src/http/client';
import { fakeFetch } from '../helpers/server';

const check = (domain: string, routes: Parameters<typeof fakeFetch>[0]) =>
  checkHttpsRedirect(domain, new HttpClient({ fetchImpl: fakeFetch(routes), retries: 0 }));

test.describe('checkHttpsRedirect', () => {
  test('succeeds when HTTP redirects to HTTPS', async () => {
    const routes = { 'http://example.com/': { location: 'https://example.com/' }, 'https://example.com/': {} };
    expect(await check('example.com', routes)).toMatchObject({
      success: true,
      finalUrl: 'https://example.com/',
      status: 200,
    });
  });

  test('always starts from the http:// version, even with a full URL', async () => {
    const routes = { 'http://example.com/a': { location: 'https://example.com/a' }, 'https://example.com/a': {} };
    expect((await check('https://example.com/a', routes)).success).toBe(true);
  });

  test('accepts a redirect that also adds www', async () => {
    const routes = { 'http://example.com/': { location: 'https://www.example.com/' }, 'https://www.example.com/': {} };
    expect((await check('example.com', routes)).success).toBe(true);
  });

  test('fails without redirect', async () => {
    expect((await check('example.com', { 'http://example.com/': {} })).success).toBe(false);
  });

  test('fails when the HTTPS page is broken', async () => {
    const routes = {
      'http://example.com/': { location: 'https://example.com/' },
      'https://example.com/': { status: 404 },
    };
    const result = await check('example.com', routes);
    expect(result.success).toBe(false);
    expect(result.message).toContain('404');
  });

  test('fails when redirected to another domain', async () => {
    const routes = { 'http://example.com/': { location: 'https://other.com/' }, 'https://other.com/': {} };
    const result = await check('example.com', routes);
    expect(result.success).toBe(false);
    expect(result.message).toContain('another domain');
  });

  test('fails on an invalid certificate', async () => {
    const routes = {
      'http://example.com/': { location: 'https://example.com/' },
      'https://example.com/': { error: 'CERT_HAS_EXPIRED' },
    };
    expect((await check('example.com', routes)).success).toBe(false);
  });

  test('throws when the host does not exist', async () => {
    await expect(check('example.com', {})).rejects.toThrow('Host not found');
  });
});
