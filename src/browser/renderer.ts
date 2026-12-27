import type { Browser, BrowserContext, Page as PlaywrightPage, Route } from 'playwright';
import type { PageLoader } from '../crawl/crawler';
import { matchesPattern } from '../core/config';
import { DEFAULT_USER_AGENT, HttpError, type HttpClient, type HttpResult } from '../http/client';
import { parsePage, type Page } from '../page/parse';
import { schemaTypes } from '../page/schema';
import { isLocalHost } from '../utils/network';
import { UsageError } from '../utils/target';
import { findPlaywright } from './playwright';
import { PRIVACY_HEADERS, type TrackerFilter } from './trackers';

export interface RendererOptions {
  timeoutMs: number;
  userAgent?: string;
  /** Extra headers, only sent to the URLs accepted by `headersFor`. */
  headers: Record<string, string>;
  headersFor: (url: URL) => boolean;
  insecure?: boolean;
  /** Requests that must not be sent. */
  isTracker?: TrackerFilter;
  /** Same, as patterns: Chromium also applies them to redirects. */
  trackingPatterns?: string[];
}

type MayLoad = Parameters<PageLoader>[2];

/** What the browser did with a page: its HTML, a move to another page, or a failure. */
type Outcome = { html: string } | { leftFor: string } | { error: string };

const MAX_REDIRECTS = 10;
/** Some pages set a cookie, then reload. */
const MAX_RELOADS = 3;
/** Time to read a page once it is loaded, and to close it. */
const GRACE_MS = 5000;

/** They describe the transfer that is over, or would start a download. Cookies are set apart. */
const DROPPED_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'content-disposition', 'set-cookie']);

async function launch(): Promise<Browser> {
  const playwright = await findPlaywright();
  if (!playwright) throw new UsageError('--render needs Playwright: npm install playwright && npx playwright install chromium');
  try {
    return await playwright.chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  } catch (error) {
    throw new UsageError(`Chromium cannot start (npx playwright install chromium, or set CHROME_PATH): ${firstLine(error)}`);
  }
}

const firstLine = (error: unknown) => (error as Error).message.split('\n', 1).join('');
const withoutHash = (url: string) => url.replace(/#.*$/s, '');

/** Undefined when the time is over: a page whose JavaScript never stops does not answer any more. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)));
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
    // It may fail later, when the page is closed.
    promise.catch(() => undefined);
  }
}

/** Loads pages in Chromium to read the HTML produced by JavaScript. */
export class Renderer {
  /** Sent by the browser. The cookies of the user go through its own store: it ignores this header. */
  private readonly headers: Record<string, string>;
  private readonly cookie: string;

  private constructor(
    private readonly browser: Browser,
    private readonly client: HttpClient,
    private readonly options: RendererOptions,
  ) {
    const { cookie = '', ...headers } = options.headers;
    this.headers = headers;
    this.cookie = cookie;
  }

  static async create(client: HttpClient, options: RendererOptions): Promise<Renderer> {
    return new Renderer(await launch(), client, options);
  }

  /** Status, headers and redirects come from HTTP; the content from the browser. */
  load: PageLoader = async (url, follow, mayLoad) => {
    // One context for each page: the cookies of the previous ones must not change the result.
    const context = await this.browser.newContext({
      userAgent: this.options.userAgent ?? DEFAULT_USER_AGENT,
      ignoreHTTPSErrors: this.options.insecure,
      acceptDownloads: false,
      // Requests made by service workers would escape the rules below.
      serviceWorkers: 'block',
      extraHTTPHeaders: this.options.isTracker ? PRIVACY_HEADERS : undefined,
    });
    try {
      if (this.options.isTracker) {
        await context.addInitScript(() => {
          Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: () => '1' });
          Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true });
        });
      }
      // Only popups: the audited page has its own rules.
      await context.route('**/*', (route) => route.abort());
      const seen = new Set<string>();
      let redirects: Page['redirects'] = [];
      for (let target = url; ;) {
        const cookies = (await context.cookies(target)).map(({ name, value }) => `${name}=${value}`).join('; ');
        const step = `${target} ${cookies}`;
        if (seen.has(step) || seen.size > MAX_REDIRECTS) throw new HttpError('redirect', `Redirect loop on ${target}`, url);
        seen.add(step);

        const answer = await this.client.request(target, { follow, ...(cookies ? { headers: { cookie: cookies } } : {}) });
        const response = { ...answer, requestedUrl: url, redirects: [...redirects, ...answer.redirects] };
        const raw = parsePage(response);
        if (!raw.isHtml || raw.status >= 300) return raw;

        const outcome = await this.render(context, response, mayLoad);
        if ('error' in outcome) return { ...raw, renderError: outcome.error };
        if ('html' in outcome) {
          const rendered = parsePage(response, outcome.html);
          return {
            ...rendered,
            server: { words: raw.wordCount, title: raw.titles[0], canonical: raw.canonical, noindex: raw.noindex, schemaTypes: schemaTypes(raw) },
            // Like noindex, reported by js-noindex: Google may stop before running JavaScript.
            nofollow: raw.nofollow || rendered.nofollow,
          };
        }
        // Same as an HTTP redirect: the next page is reported under its own address.
        redirects = [...response.redirects, { url: raw.url, status: raw.status, location: outcome.leftFor }];
        if (follow && !follow(outcome.leftFor)) return { ...raw, redirects, refusedRedirect: outcome.leftFor };
        target = outcome.leftFor;
      }
    } finally {
      await within(GRACE_MS, context.close());
    }
  };

  private async render(context: BrowserContext, response: HttpResult, mayLoad: MayLoad): Promise<Outcome> {
    await this.addCookies(context, response);
    const { origin, hostname } = new URL(response.url);
    if (await isLocalHost(hostname)) {
      // Chromium does not know where the page comes from, and protects the local network from it. Old versions do not.
      await context.grantPermissions(['local-network-access'], { origin }).catch(() => undefined);
    }
    const tab = await context.newPage();
    await this.blockRedirects(context, tab, response.url);
    const deadline = Date.now() + this.options.timeoutMs;
    const timeLeft = () => Math.max(1, deadline - Date.now());
    let isServed = false;
    let reloads = 0;
    let leave: (url: string) => void = () => undefined;
    const left = new Promise<Outcome>((resolve) => (leave = (url) => resolve({ leftFor: url })));

    await tab.route('**/*', async (route) => {
      const request = route.request();
      try {
        if (request.isNavigationRequest() && request.frame() === tab.mainFrame()) {
          if (!isServed) {
            isServed = true;
            // Already downloaded: asking again would double the visits, and could get another answer.
            const headers = Object.entries(response.headers).filter(([name]) => !DROPPED_HEADERS.has(name));
            return await route.fulfill({
              status: response.status, body: response.body,
              headers: Object.fromEntries(headers.map(([name, value]) => [name, value.replace(/\s*\n\s*/g, ', ')])),
            });
          }
          if (withoutHash(request.url()) !== withoutHash(response.url)) {
            if (request.method() === 'GET') leave(withoutHash(request.url()));
            return await route.abort('aborted');
          }
          if (++reloads > MAX_RELOADS) return await route.abort('aborted');
        }
        await this.send(route, response.url, mayLoad);
      } catch {
        // The page is closed, or the server does not answer.
        await route.abort().catch(() => undefined);
      }
    });
    tab.on('popup', (popup) => void popup.close().catch(() => undefined));

    const read = async (): Promise<Outcome> => {
      await tab.goto(response.url, { waitUntil: 'commit', timeout: this.options.timeoutMs });
      // An image that never comes does not prevent from reading the page: use what is there.
      await tab.waitForLoadState('load', { timeout: timeLeft() }).catch(() => undefined);
      await tab.waitForLoadState('networkidle', { timeout: Math.min(GRACE_MS, timeLeft()) }).catch(() => undefined);
      for (let attempt = 1; ; attempt++) {
        try {
          const html = await within(GRACE_MS, tab.content());
          return html === undefined ? { error: 'the JavaScript of the page never stops' } : { html };
        } catch (error) {
          if (attempt >= MAX_RELOADS) throw error;
          // The page is being reloaded.
          await tab.waitForLoadState('load', { timeout: GRACE_MS }).catch(() => undefined);
        }
      }
    };
    try {
      return await Promise.race([left, read()]);
    } catch (error) {
      if (!this.browser.isConnected()) throw new Error('Chromium stopped during the audit', { cause: error });
      return { error: firstLine(error) };
    } finally {
      await within(GRACE_MS, tab.close());
    }
  }

  /** `route` only sees the first address of a request, not where it is redirected. */
  private async blockRedirects(context: BrowserContext, tab: PlaywrightPage, url: string): Promise<void> {
    const urls = (this.options.trackingPatterns ?? []).filter((pattern) => !matchesPattern(pattern, url));
    if (!urls.length) return;
    const session = await context.newCDPSession(tab);
    await session.send('Network.enable');
    await session.send('Network.setBlockedURLs', { urls });
  }

  /** Cookies given by the user, and those received with the page. */
  private async addCookies(context: BrowserContext, { url, cookies = '' }: HttpResult): Promise<void> {
    const own = this.options.headersFor(new URL(url)) ? this.cookie : '';
    for (const pair of `${own}; ${cookies}`.split(';')) {
      const [name = '', ...value] = pair.trim().split('=');
      // A malformed cookie is refused by the browser, as it would be for a visitor.
      if (name) await context.addCookies([{ name, value: value.join('='), url: new URL('/', url).href }]).catch(() => undefined);
    }
  }

  /** Sends the request of a page. Credentials only go to the audited host, even when it redirects elsewhere. */
  private async send(route: Route, page: string, mayLoad: MayLoad): Promise<void> {
    const request = route.request();
    let url = request.url();
    let method = request.method();
    // The audited page itself is always loaded, whatever its address.
    const isPage = request.isNavigationRequest() && !request.frame().parentFrame();
    const isAllowed = async () => (isPage || !this.options.isTracker?.(url, page)) && (!mayLoad || (await mayLoad(url)));
    if (!(await isAllowed())) return route.abort('blockedbyclient');
    if (!Object.keys(this.headers).length || !this.options.headersFor(new URL(url))) return route.continue();

    // `route.continue` would repeat these headers on every redirect.
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const own = this.options.headersFor(new URL(url)) ? this.headers : {};
      const response = await route.fetch({ url, method, headers: { ...request.headers(), ...own }, maxRedirects: 0, timeout: this.options.timeoutMs });
      const { location } = response.headers();
      if (response.status() < 300 || response.status() >= 400 || !location) return route.fulfill({ response });
      url = new URL(location, url).href;
      if (response.status() < 304 && method !== 'HEAD') method = 'GET';
      if (!(await isAllowed())) break;
    }
    return route.abort('blockedbyclient');
  }

  close = () => this.browser.close();
}
