import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
// Already compiled by `npm run coverage`, otherwise run by ts-node.
const COMPILED = join(ROOT, 'index.js');
const IS_COMPILED = existsSync(COMPILED);
const LOADER = IS_COMPILED ? [] : ['-r', join(ROOT, 'node_modules/ts-node/register/transpile-only.js')];
const ENTRY = IS_COMPILED ? COMPILED : join(ROOT, 'index.ts');

/** Runs the real CLI in a child process. `apis` is the address of the server that stands for the Internet. */
export function runCli(args: string[], options: { cwd?: string; env?: Record<string, string>; apis?: string } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [...LOADER, ...(options.apis ? ['-r', join(__dirname, 'fakeApis')] : []), ENTRY, ...args],
      {
        cwd: options.cwd ?? ROOT,
        env: { PATH: process.env.PATH, TS_NODE_PROJECT: join(ROOT, 'tsconfig.json'), ...(options.apis ? { FAKE_APIS: options.apis } : {}), ...options.env },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
