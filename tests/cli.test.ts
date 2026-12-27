import { test, expect } from '@playwright/test';
import { runCli } from './helpers/cli';
import { startServer, type TestServer } from './helpers/server';

let server: TestServer;
test.beforeAll(async () => {
  server = await startServer((_req, res) => res.end('ok'));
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
