/** Minimal HTTP client that keeps track of every redirect hop. */

import { setTimeout as sleep } from 'node:timers/promises';
import { Agent, DecoratorHandler, EnvHttpProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { CookieJar } from './cookies';

export interface Hop {
  url: string;
  status: number;
  location: string;
}

export interface HttpResult {
  requestedUrl: string;
  /** URL of the last response, after redirects. */
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  /** True when the body was cut because it exceeded `maxBytes`. */
  truncated: boolean;
  /** Target of a redirect that `follow` refused: the result is then the redirect itself. */
  refusedRedirect?: string;
  redirects: Hop[];
  /** Cookies to send back to this URL, as in a Cookie header. */
  cookies?: string;
  timeMs: number;
}

export type HttpErrorKind = 'timeout' | 'dns' | 'tls' | 'redirect' | 'connection' | 'network';

export class HttpError extends Error {
  constructor(
    readonly kind: HttpErrorKind,
    message: string,
    readonly url: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface HttpClientOptions {
  timeoutMs?: number;
  /** Extra attempts after a network failure or a 429/502/503/504 response. */
  retries?: number;
  retryDelayMs?: number;
  userAgent?: string;
  /** Extra headers, only sent to the URLs accepted by `headersFor`. */
  headers?: Record<string, string>;
  headersFor?: (url: URL) => boolean;
  /** Harmless headers sent to every host. */
  publicHeaders?: Record<string, string>;
  maxRedirects?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  /** Default `accept` header: the one chosen by the user comes first. */
  accept?: string;
  body?: string;
  /** Stops the request, its redirects and its retries. */
  signal?: AbortSignal;
  /** Decides whether a redirect may be followed. */
  follow?: (url: string) => boolean;
  /** Overrides the limit of the client. */
  maxBytes?: number;
}

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; seobear; +https://github.com/Progi1984/seobear)';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_WAIT_MS = 30_000;

/** Request headers that hold no secret: the others stay on the origin they were meant for. */
const PORTABLE_HEADERS = new Set(['user-agent', 'accept', 'accept-language']);

// The types of undici leave out the methods of this class.
type ResponseStart = Parameters<NonNullable<Dispatcher.DispatchHandler['onResponseStart']>>;
const Decorator = DecoratorHandler as new (handler: Dispatcher.DispatchHandler) => { onResponseStart(...args: ResponseStart): void };

/** Collects the X-Robots-Tag headers of a response one by one: `fetch` joins them. */
class RobotsReader extends Decorator {
  constructor(handler: Dispatcher.DispatchHandler, private readonly robots: string[]) {
    super(handler);
  }

  override onResponseStart(...args: ResponseStart) {
    this.robots.push(...[args[2]['x-robots-tag'] ?? []].flat());
    super.onResponseStart(...args);
  }
}

/** The `fetch` of Node gives up on connections after 10 seconds, whatever the timeout asked. */
function createFetch(timeoutMs: number): typeof fetch {
  const options = { connect: { timeout: timeoutMs }, headersTimeout: 0, bodyTimeout: 0 };
  // Same switch as the `fetch` of Node.
  const dispatcher = process.env.NODE_USE_ENV_PROXY === '1' ? new EnvHttpProxyAgent(options) : new Agent(options);
  return (async (url: string, init: object) => {
    const robots: string[] = [];
    const reader = dispatcher.compose((dispatch) => (request, handler) => dispatch(request, new RobotsReader(handler, robots)));
    const response = await undiciFetch(url, { ...init, dispatcher: reader });
    return Object.assign(response, { robots });
  }) as unknown as typeof fetch;
}

/**
 * Several X-Robots-Tag headers are kept on separate lines: joined with commas,
 * a directive for every robot would be read as part of the previous one.
 */
function readHeaders(response: Response & { robots?: string[] }): Record<string, string> {
  const headers = Object.fromEntries(response.headers.entries());
  if (response.robots && response.robots.length > 1) headers['x-robots-tag'] = response.robots.join('\n');
  return headers;
}

export class HttpClient {
  private readonly options: Required<HttpClientOptions>;

  constructor(options: HttpClientOptions = {}) {
    this.options = {
      timeoutMs: options.timeoutMs ?? 15_000,
      retries: options.retries ?? 1,
      retryDelayMs: options.retryDelayMs ?? 500,
      userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
      headers: options.headers ?? {},
      headersFor: options.headersFor ?? (() => false),
      publicHeaders: options.publicHeaders ?? {},
      maxRedirects: options.maxRedirects ?? 10,
      maxBytes: options.maxBytes ?? 10 * 1024 * 1024,
      fetchImpl: options.fetchImpl ?? createFetch(options.timeoutMs ?? 15_000),
    };
  }

  /** GET (by default) a URL and follow its redirects. HTTP error statuses do not throw. */
  async request(requestedUrl: string, request: RequestOptions = {}): Promise<HttpResult> {
    const redirects: Hop[] = [];
    const seen = new Set<string>();
    const jar = new CookieJar();
    const startedAt = Date.now();
    let url = requestedUrl;
    let refusedRedirect: string | undefined;

    for (;;) {
      // Some sites set a cookie, then redirect to the same page.
      const cookies = jar.header(url);
      const step = `${url} ${cookies}`;
      if (seen.has(step)) {
        throw new HttpError('redirect', `Redirect loop on ${url}`, requestedUrl);
      }
      seen.add(step);

      const { response, body, truncated } = await this.send(url, scopeHeaders(request, requestedUrl, url), cookies);
      jar.store(url, response.headers.getSetCookie());
      const location = response.headers.get('location');
      if (REDIRECT_STATUSES.has(response.status) && location) {
        if (redirects.length >= this.options.maxRedirects) {
          throw new HttpError('redirect', `More than ${this.options.maxRedirects} redirects`, requestedUrl);
        }
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new HttpError('redirect', `Invalid redirect target "${location}"`, requestedUrl);
        }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          throw new HttpError('redirect', `Unsupported redirect target "${location}"`, requestedUrl);
        }
        next.hash = '';
        redirects.push({ url, status: response.status, location: next.href });
        if (request.follow?.(next.href) ?? true) {
          url = next.href;
          continue;
        }
        refusedRedirect = next.href;
      }

      return {
        requestedUrl,
        url,
        status: response.status,
        headers: readHeaders(response),
        body,
        truncated,
        ...(refusedRedirect ? { refusedRedirect } : {}),
        redirects,
        ...(jar.header(url) ? { cookies: jar.header(url) } : {}),
        timeMs: Date.now() - startedAt,
      };
    }
  }

  private async send(url: string, request: RequestOptions, cookies: string) {
    const { retries, retryDelayMs } = this.options;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.sendOnce(url, request, cookies);
        if (attempt >= retries || !RETRY_STATUSES.has(result.response.status)) return result;
        const retryAfter = retryAfterMs(result.response.headers.get('retry-after'));
        await sleep(Math.min(retryAfter ?? retryDelayMs * 2 ** attempt, MAX_RETRY_WAIT_MS), undefined, { signal: request.signal });
      } catch (error) {
        if (request.signal?.aborted) throw error;
        const failure = toHttpError(error, url, this.options.timeoutMs);
        // A bad certificate or an unknown host will not fix itself.
        if (attempt >= retries || failure.kind === 'tls' || failure.kind === 'dns') throw failure;
        await sleep(retryDelayMs * 2 ** attempt, undefined, { signal: request.signal });
      }
    }
  }

  private async sendOnce(url: string, request: RequestOptions, cookies: string) {
    const { fetchImpl, timeoutMs, userAgent, headers, headersFor, publicHeaders } = this.options;
    const maxBytes = request.maxBytes ?? this.options.maxBytes;
    // Credentials must not leak to third parties through links or redirects.
    const custom = headersFor(new URL(url)) ? headers : {};
    const sent = mergeHeaders({ 'user-agent': userAgent, accept: request.accept ?? '*/*' }, publicHeaders, custom, request.headers);
    if (cookies) sent.cookie = sent.cookie ? `${sent.cookie}; ${cookies}` : cookies;
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, {
      method: request.method ?? 'GET',
      redirect: 'manual',
      headers: sent,
      body: request.body,
      signal: request.signal ? AbortSignal.any([timeout, request.signal]) : timeout,
    });

    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    if (response.body) {
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.byteLength;
        if (size > maxBytes) {
          truncated = true;
          await reader.cancel();
          break;
        }
      }
    }
    return { response, body: Buffer.concat(chunks).subarray(0, maxBytes), truncated };
  }
}

/** Credentials given for a URL must not follow a redirect to another origin. */
function scopeHeaders(request: RequestOptions, requestedUrl: string, url: string): RequestOptions {
  if (!request.headers || new URL(url).origin === new URL(requestedUrl).origin) return request;
  const headers = Object.entries(request.headers).filter(([name]) => PORTABLE_HEADERS.has(name.toLowerCase()));
  return { ...request, headers: Object.fromEntries(headers) };
}

/** Merges header maps with lowercase names so mixed-case keys override rather than duplicate. */
function mergeHeaders(...groups: (Record<string, string> | undefined)[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const group of groups) {
    if (!group) continue;
    for (const [name, value] of Object.entries(group)) merged[name.toLowerCase()] = value;
  }
  return merged;
}

const HTTP_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IMF_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/** Parses an RFC 9110 §5.6.7 HTTP-date (IMF-fixdate, rfc850-date, or asctime-date) in UTC ms. */
function parseHttpDate(value: string, now: number): number | undefined {
  let parts: [number, string, number, number, number, number] | undefined;
  let match = IMF_DATE.exec(value);
  if (match) {
    parts = [Number(match[3]), match[2] ?? '', Number(match[1]), Number(match[4]), Number(match[5]), Number(match[6])];
  } else if ((match = RFC850_DATE.exec(value))) {
    const currentYear = new Date(now).getUTCFullYear();
    let year = Math.floor(currentYear / 100) * 100 + Number(match[3]);
    if (year - currentYear > 50) year -= 100;
    else if (currentYear - year >= 50) year += 100;
    parts = [year, match[2] ?? '', Number(match[1]), Number(match[4]), Number(match[5]), Number(match[6])];
  } else if ((match = ASCTIME_DATE.exec(value))) {
    parts = [Number(match[6]), match[1] ?? '', Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5])];
  }
  if (!parts) return undefined;
  const [year, monthName, day, hour, minute, second] = parts;
  const month = HTTP_MONTHS.indexOf(monthName);
  if (month < 0) return undefined;
  const ms = Date.UTC(year, month, day, hour, minute, second);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  return ms;
}

/** Parses an RFC 9110 Retry-After value (non-negative seconds or HTTP-date) in milliseconds. */
function retryAfterMs(header: string | null): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const now = Date.now();
  const at = parseHttpDate(value, now);
  return at !== undefined ? Math.max(0, at - now) : undefined;
}

function toHttpError(error: unknown, url: string, timeoutMs: number): HttpError {
  if (error instanceof HttpError) return error;
  const err = error as Error & { cause?: { code?: string; message?: string } };
  const code = err?.cause?.code ?? '';
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new HttpError('timeout', `No response within ${timeoutMs} ms`, url);
  }
  const host = new URL(url).host;
  if (code === 'ENOTFOUND') return new HttpError('dns', `Host not found: ${host}`, url);
  // The resolver is unavailable: this says nothing about the host.
  if (code === 'EAI_AGAIN') return new HttpError('network', `DNS lookup of ${host} failed temporarily`, url);
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_/.test(code)) {
    return new HttpError('tls', `Invalid TLS certificate or handshake for ${host} (${code})`, url);
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
    return new HttpError('connection', `Connection to ${host} failed (${code})`, url);
  }
  return new HttpError('network', err?.cause?.message || err?.message || String(error), url);
}
