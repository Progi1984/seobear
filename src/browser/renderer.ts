import type { Browser, BrowserContext } from 'playwright';
import type { HttpClient } from '../http/client';
import { parsePage, type Page } from '../page/parse';
import { UsageError } from '../utils/target';

export interface RendererOptions {
  timeoutMs: number;
  userAgent?: string;
  /** Extra headers, only sent to the URLs accepted by `headersFor`. */
  headers: Record<string, string>;
  headersFor: (url: URL) => boolean;
  insecure?: boolean;
}

async function launch(): Promise<Browser> {
  let playwright: typeof import('playwright');
  try {
    playwright = await import('playwright');
  } catch {
    throw new UsageError('--render needs Playwright: npm install playwright && npx playwright install chromium');
  }
  try {
    return await playwright.chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  } catch (error) {
    const reason = (error as Error).message.split('\n')[0];
    throw new UsageError(`Chromium cannot start (npx playwright install chromium, or set CHROME_PATH): ${reason}`);
  }
}

/** Loads pages in Chromium to read the HTML produced by JavaScript. */
export class Renderer {
  private constructor(
    private readonly browser: Browser,
    private readonly context: BrowserContext,
    private readonly client: HttpClient,
    private readonly options: RendererOptions,
  ) {}

  static async create(client: HttpClient, options: RendererOptions): Promise<Renderer> {
    const browser = await launch();
    const context = await browser.newContext({ userAgent: options.userAgent, ignoreHTTPSErrors: options.insecure });
    if (Object.keys(options.headers).length) {
      // Not extraHTTPHeaders: that would send credentials to every third party.
      await context.route(
        (url) => options.headersFor(url),
        (route) => route.continue({ headers: { ...route.request().headers(), ...options.headers } }),
      );
    }
    return new Renderer(browser, context, client, options);
  }

  /** Status, headers and redirects come from HTTP; the content from the browser. */
  load = async (url: string, follow?: (url: string) => boolean): Promise<Page> => {
    const response = await this.client.request(url, { follow });
    const raw = parsePage(response);
    if (!raw.isHtml || raw.status >= 300) return raw;

    const tab = await this.context.newPage();
    try {
      await tab.goto(raw.url, { waitUntil: 'load', timeout: this.options.timeoutMs });
      // Pages that keep a connection open never become idle: use what is there.
      await tab.waitForLoadState('networkidle', { timeout: Math.min(5000, this.options.timeoutMs) }).catch(() => undefined);
      const rendered = parsePage(response, await tab.content());
      return { ...rendered, rawWordCount: raw.wordCount };
    } finally {
      await tab.close();
    }
  };

  close = () => this.browser.close();
}
