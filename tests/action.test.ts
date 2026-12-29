import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROJECT } from './helpers/project';

/** Runs the script of the action with a fake seobear, that prints its arguments and does as its code says. */
async function runAction(inputs: { url?: string; command?: string; args?: string; summary?: string }, fake = '') {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  const summaryFile = join(dir, 'summary.md');
  mkdirSync(join(dir, 'dist'));
  writeFileSync(summaryFile, '');
  writeFileSync(join(dir, 'dist', 'index.js'), `
    const args = process.argv.slice(2);
    if (args[1] === '--help') { console.log(args[0].startsWith('doctor') ? 'Usage' : '--report <format=file>'); process.exit(); }
    console.log(JSON.stringify(args));
    const summary = args.at(-1).split('markdown=')[1];
    ${fake}`);
  const child = spawn('bash', [join(PROJECT, 'scripts', 'action.sh')], {
    env: {
      PATH: process.env.PATH, GITHUB_ACTION_PATH: dir, GITHUB_STEP_SUMMARY: summaryFile,
      SEOBEAR_URL: inputs.url ?? 'https://a.com', SEOBEAR_COMMAND: inputs.command ?? 'crawl', SEOBEAR_ARGS: inputs.args ?? '', SEOBEAR_SUMMARY: inputs.summary ?? 'true',
    },
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const code = await new Promise((resolve) => child.on('close', resolve));
  return { code, output, args: () => JSON.parse(output.split('\n')[0]) as string[], summary: readFileSync(summaryFile, 'utf8'), summaryFile };
}

test.skip(process.platform === 'win32', 'needs bash');

test('action: reads one option per line, however it is written', async () => {
  const args = ['--fail-on never', '--format=json  ', '', '  --no-external', '--header X-Name: a value', '--max-pages', '5', '--exclude=*/a b*', '$(touch /tmp/x) `id`'];
  const { args: received, code } = await runAction({ args: args.join('\r\n'), summary: 'false' });
  expect(code).toBe(0);
  expect(received()).toEqual([
    'crawl', 'https://a.com', '--fail-on', 'never', '--format=json', '--no-external', '--header', 'X-Name: a value', '--max-pages', '5', '--exclude=*/a b*', '$(touch /tmp/x) `id`',
  ]);
});

test('action: the report goes to the summary, and the exit code is kept', async () => {
  const { args, code, summary, summaryFile } = await runAction({}, `require('fs').writeFileSync(summary, '# Report'); process.exit(1);`);
  expect(args()).toEqual(['crawl', 'https://a.com', '--report', `markdown=${summaryFile}`]);
  expect(code).toBe(1);
  expect(summary).toBe('# Report');
});

test('action: the summary explains why there is no report', async () => {
  const { code, summary } = await runAction({}, `console.error('[ERROR] Host not found'); process.exit(2);`);
  expect(code).toBe(2);
  expect(summary).toContain('[ERROR] Host not found');
  expect(summary).toContain('Exit code: 2');
});

test('action: commands without --report still have a summary', async () => {
  const { args, code, summary } = await runAction({ command: 'doctor:https', url: 'a.com' }, `console.log('[OK] a.com');`);
  expect(args()).toEqual(['doctor:https', 'a.com']);
  expect(code).toBe(0);
  expect(summary).toContain('[OK] a.com');
});

test('action: an empty URL is explained', async () => {
  const { code, output } = await runAction({ url: '' });
  expect(code).toBe(2);
  expect(output).toContain('::error title=seobear::The "url" input is empty');
});
