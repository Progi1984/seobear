import { appendFileSync, existsSync, readFileSync } from 'node:fs';

/** Lines of a JSON Lines file, none when it does not exist. */
export function readLines(file: string): string[] {
  // Some Windows editors add an invisible mark at the start.
  return existsSync(file) ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split('\n') : [];
}

/** Adds values to a JSON Lines file, one per line. */
export function appendJsonLines(file: string, values: unknown[]): void {
  // An editor may have removed the last line break.
  const start = readLines(file).at(-1) ? '\n' : '';
  if (values.length) appendFileSync(file, start + values.map((value) => `${JSON.stringify(value)}\n`).join(''));
}

/** Adds results that may have been paid for: when they cannot be written, returns why, so that they are still shown. */
export function saveResults(file: string, values: unknown[]): string[] {
  try {
    appendJsonLines(file, values);
    return [];
  } catch (error) {
    return [`These results are not in the history ${file}: ${(error as Error).message}`];
  }
}
