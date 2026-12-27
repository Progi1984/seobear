import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Folder of the project: tests compiled by `npm run coverage` run from another one. */
function findProject(): string {
  let folder = __dirname;
  while (!existsSync(join(folder, 'package.json'))) folder = dirname(folder);
  return folder;
}
export const PROJECT = findProject();

/** Limit of a test that must be fast, in milliseconds: counting the lines that run takes time too. */
export const atMost = (ms: number) => (process.env.NODE_V8_COVERAGE ? ms * 5 : ms);
