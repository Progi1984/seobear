import { createRequire } from 'node:module';
import { join } from 'node:path';

type Playwright = typeof import('playwright');

/** Playwright is optional: installed with seobear, or in the current project when seobear is installed globally. */
export async function findPlaywright(): Promise<Playwright | undefined> {
  try {
    return await import('playwright');
  } catch {
    try {
      return createRequire(join(process.cwd(), 'package.json'))('playwright') as Playwright;
    } catch {
      return undefined;
    }
  }
}
