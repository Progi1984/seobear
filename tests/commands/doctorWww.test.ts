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

  test('throws when no host exists', async () => {
    await expect(check('example.com', {})).rejects.toThrow('Host not found');
  });
});
