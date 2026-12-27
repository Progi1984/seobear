import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { runCli } from '../helpers/cli';
import { startServer, type TestServer } from '../helpers/server';

let server: TestServer;
test.beforeAll(async () => {
  server = await startServer((req, res) => {
    if (req.url === '/loop') return res.writeHead(302, { location: '/loop' }).end();
    if (req.url === '/cut') return res.destroy();
    return res.writeHead(200, { 'content-type': 'text/html' }).end('ok');
  });
});
test.afterAll(() => server.close());

test('exits with 1 when the check fails, without colors outside a terminal', async () => {
  const result = await runCli(['doctor:https', server.host]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('[KO]');
  expect(result.stderr).not.toContain('\x1b[');
});

test('exits with 2 when the check cannot run', async () => {
  const result = await runCli(['doctor:https', 'does-not-exist.invalid']);
  expect(result.code).toBe(2);
  expect(result.stderr.trim()).toBe('[ERROR] Host not found: does-not-exist.invalid');
});

test('exits with 2 on invalid usage and 0 on help', async () => {
  expect((await runCli(['doctor:www', 'example.com', '--prefer', 'nope'])).code).toBe(2);
  expect((await runCli(['doctor:www', 'ftp://example.com'])).code).toBe(2);
  expect((await runCli(['--help'])).code).toBe(0);
});

test('audit writes reports and honours --fail-on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  const file = join(dir, 'report.xml');
  const args = ['audit', server.url, '--format', 'json', '--report', `junit=${file}`];
  const result = await runCli(args);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).summary.error).toBeGreaterThan(0);
  expect(readFileSync(file, 'utf8')).toContain('<testsuites');
  expect((await runCli([...args, '--fail-on', 'never'])).code).toBe(0);
  expect((await runCli(['audit', server.url, '--report', 'nope'])).code).toBe(2);
});

test('audit reports the other pages when one cannot be read', async () => {
  const audit = async (path: string, ...args: string[]) => {
    const result = await runCli(['audit', server.url, server.url + path, '--format', 'json', ...args]);
    const { findings, stats } = JSON.parse(result.stdout);
    expect(stats.Pages).toBe(1);
    const unreachable = findings.filter((f: { rule: string }) => f.rule === 'unreachable').map((f: { url: string }) => f.url);
    return { code: result.code, stderr: result.stderr, unreachable };
  };
  // A fault of the site.
  expect(await audit('/loop')).toEqual({ code: 1, stderr: '', unreachable: [`${server.url}/loop`] });
  expect((await audit('/loop', '--fail-on', 'never')).code).toBe(0);
  // The check could not run.
  const cut = await audit('/cut', '--fail-on', 'never');
  expect(cut).toMatchObject({ code: 2, unreachable: [`${server.url}/cut`] });
  expect(cut.stderr).toContain('[ERROR] Connection to');
});

test('audit refuses a report it cannot write before any request', async () => {
  const before = server.requests.length;
  const result = await runCli(['audit', server.url, '--report', 'junit=/no/such/folder/seo.xml']);
  expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('Cannot write /no/such/folder/seo.xml') });
  expect(server.requests.length).toBe(before);
});

test('doctor commands do not send credentials in clear', async () => {
  const headers = async (target: string) => {
    await runCli(['doctor:https', target, '--auth', 'u:p']);
    return server.requests.at(-1)?.headers.authorization;
  };
  expect(await headers(server.host)).toBeUndefined();
  expect(await headers(server.url)).toContain('Basic');
});
