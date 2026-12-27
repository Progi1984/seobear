import { test, expect } from '@playwright/test';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { gscInspect, gscPerformance, periods, SearchConsole, siteProperty } from '../../src/api/searchConsole';
import { defaultConfig } from '../../src/core/config';
import { fakeApi, withEnv } from '../helpers/api';

const NO_GOOGLE = { GSC_ACCESS_TOKEN: undefined, GSC_CREDENTIALS_JSON: undefined, GOOGLE_APPLICATION_CREDENTIALS: undefined };
const token = <T>(task: () => Promise<T>) => withEnv({ ...NO_GOOGLE, GSC_ACCESS_TOKEN: 'token' }, task);
const row = (keys: string[], clicks: number, impressions: number, position: number) => ({ keys, clicks, impressions, ctr: clicks / impressions, position });

test('names properties like Search Console', () => {
  expect(siteProperty('example.com')).toBe('sc-domain:example.com');
  expect(siteProperty('sc-domain:example.com')).toBe('sc-domain:example.com');
  expect(siteProperty('https://example.com')).toBe('https://example.com/');
  expect(siteProperty('https://example.com/blog')).toBe('https://example.com/blog/');
});

test('compares two adjacent periods of the same length', () => {
  expect(periods(7, new Date('2026-01-20T12:00:00Z'))).toEqual({
    current: { startDate: '2026-01-11', endDate: '2026-01-17' },
    previous: { startDate: '2026-01-04', endDate: '2026-01-10' },
  });
});

test('signs a service account assertion and uses the token', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credentials = JSON.stringify({ client_email: 'bot@x.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const { calls, fetchImpl } = fakeApi(({ url }) =>
    url.host === 'oauth2.googleapis.com' ? { access_token: 'abc' } : { siteEntry: [{ siteUrl: 'sc-domain:a.com', permissionLevel: 'siteOwner' }] });
  const sites = await withEnv({ ...NO_GOOGLE, GSC_CREDENTIALS_JSON: credentials }, () => new SearchConsole({ fetchImpl }).sites());
  expect(sites).toHaveLength(1);
  const [header, claims, signature] = new URLSearchParams(calls[0].body).get('assertion')!.split('.');
  expect(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, signature, 'base64url')).toBe(true);
  expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
    iss: 'bot@x.iam', aud: 'https://oauth2.googleapis.com/token', scope: 'https://www.googleapis.com/auth/webmasters.readonly',
  });
  expect(calls[1].headers.authorization).toBe('Bearer abc');
});

test('never prints invalid credentials', async () => {
  await withEnv({ ...NO_GOOGLE, GSC_CREDENTIALS_JSON: 'secret-value' }, async () => {
    const error = await new SearchConsole().sites().catch((e: Error) => e);
    expect((error as Error).message).toContain('not valid JSON');
    expect((error as Error).message).not.toContain('secret');
  });
});

test('reports drops, opportunities and cannibalization', async () => {
  const { current } = periods(28);
  const { calls, fetchImpl } = fakeApi(({ body }) => {
    const isCurrent = body.startDate === current.startDate;
    switch (body.dimensions.join()) {
      case 'query': return { rows: isCurrent ? [row(['seo'], 40, 1000, 5)] : [row(['seo'], 100, 1000, 3), row(['rare'], 2, 10, 3)] };
      case 'query,page': return { rows: [row(['seo', 'https://a.com/1'], 30, 600, 5), row(['seo', 'https://a.com/2'], 10, 400, 9)] };
      default: return { rows: [row([], isCurrent ? 50 : 100, 1000, 5)] };
    }
  });
  const report = await token(() =>
    gscPerformance(new SearchConsole({ fetchImpl }), 'a.com', { days: 28, dimensions: ['query'], limit: 10, dropPercent: 30, minClicks: 10 }, defaultConfig()));
  expect(calls[0].url.href).toBe('https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aa.com/searchAnalytics/query');
  expect(report.findings.map((f) => f.rule)).toEqual(['gsc-clicks-drop', 'gsc-cannibalization', 'gsc-opportunity']);
  expect(report.findings[0].message).toContain('from 100 to 40 (-60%)');
  expect(report.stats.Clicks).toBe('50 (-50%)');
  expect(report.table!.rows).toEqual([['seo', 40, '-60%', 1000, '4.0%', 5]]);
});

test('reads every page of results', async () => {
  const { calls, fetchImpl } = fakeApi(({ body }) => ({ rows: Array(body.startRow === 0 ? 25_000 : 5).fill(row(['q'], 1, 1, 1)) }));
  const rows = await token(() => new SearchConsole({ fetchImpl }).query('sc-domain:a.com', { startDate: 'a', endDate: 'b' }, ['query']));
  expect(rows).toHaveLength(25_005);
  expect(calls.map((c) => c.body.startRow)).toEqual([0, 25_000]);
});

test('reports pages that Google did not index', async () => {
  const { fetchImpl } = fakeApi(({ body }) => ({
    inspectionResult: {
      indexStatusResult: body.inspectionUrl.endsWith('/ok')
        ? { verdict: 'PASS', coverageState: 'Submitted and indexed', googleCanonical: 'https://a.com/x', userCanonical: 'https://a.com/ok' }
        : { verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed', robotsTxtState: 'ALLOWED', pageFetchState: 'SOFT_404' },
    },
  }));
  const report = await token(() => gscInspect(new SearchConsole({ fetchImpl }), 'a.com', ['https://a.com/ok', 'https://a.com/no'], defaultConfig()));
  expect(report.findings).toMatchObject([
    { rule: 'gsc-not-indexed', url: 'https://a.com/no', details: ['SOFT_404'] },
    { rule: 'gsc-canonical', url: 'https://a.com/ok' },
  ]);
  expect(report.stats.Indexed).toBe(1);
});

test('accepts a refresh token, and explains credentials it cannot use', async () => {
  const sites = (credentials: object, fetchImpl: typeof fetch) =>
    withEnv({ ...NO_GOOGLE, GSC_CREDENTIALS_JSON: JSON.stringify(credentials) }, () => new SearchConsole({ fetchImpl }).sites());
  const { calls, fetchImpl } = fakeApi(({ url }) => (url.host === 'oauth2.googleapis.com' ? { access_token: 'abc' } : {}));
  expect(await sites({ refresh_token: 'r', client_id: 'i', client_secret: 's' }, fetchImpl)).toEqual([]);
  expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ grant_type: 'refresh_token', refresh_token: 'r', client_id: 'i', client_secret: 's' });

  await expect(sites({ client_email: 'a@b.c', private_key: 'secret' }, fetchImpl)).rejects.toThrow('The private key of the Google service account is invalid');
  await expect(sites({ type: 'external_account' }, fetchImpl)).rejects.toThrow('Unsupported Google credentials');
  await withEnv({ ...NO_GOOGLE, GOOGLE_APPLICATION_CREDENTIALS: '/lost/key.json' }, () =>
    expect(new SearchConsole().sites()).rejects.toThrow('Google credentials file not found: /lost/key.json'));
});

test('explains answers that are not what the API promises', async () => {
  const sites = (response: Response) => token(() => new SearchConsole({ fetchImpl: fakeApi(() => response).fetchImpl }).sites());
  await expect(sites(new Response('<html>', { status: 200 }))).rejects.toThrow('the answer is not JSON');
  await expect(sites(new Response('', { status: 302, headers: { location: 'https://other.com/' } }))).rejects.toThrow('unexpected redirect');
  await expect(sites(Response.json({ error: { message: 'User does not have sufficient permission' } }, { status: 403 }))).rejects.toThrow('answers 403: User does not have');
  await expect(sites(new Response('<html>', { status: 404 }))).rejects.toThrow('answers 404: no detail');
});
