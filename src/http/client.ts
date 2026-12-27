/** Minimal HTTP client that keeps track of every redirect hop. */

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
  redirects: Hop[];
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
  /** Extra headers, only ever sent to `headersHost`. */
  headers?: Record<string, string>;
  headersHost?: string;
  maxRedirects?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; seobear; +https://github.com/Progi1984/seobear)';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_WAIT_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class HttpClient {
  private readonly options: Required<Omit<HttpClientOptions, 'headersHost'>> & { headersHost?: string };

  constructor(options: HttpClientOptions = {}) {
    this.options = {
      timeoutMs: options.timeoutMs ?? 15_000,
      retries: options.retries ?? 1,
      retryDelayMs: options.retryDelayMs ?? 500,
      userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
      headers: options.headers ?? {},
      headersHost: options.headersHost,
      maxRedirects: options.maxRedirects ?? 10,
      maxBytes: options.maxBytes ?? 10 * 1024 * 1024,
      fetchImpl: options.fetchImpl ?? fetch,
    };
  }

  /** GET (by default) a URL and follow its redirects. HTTP error statuses do not throw. */
  async request(requestedUrl: string, request: RequestOptions = {}): Promise<HttpResult> {
    const redirects: Hop[] = [];
    const seen = new Set<string>();
    const startedAt = Date.now();
    let url = requestedUrl;

    for (;;) {
      if (seen.has(url)) {
        throw new HttpError('redirect', `Redirect loop on ${url}`, requestedUrl);
      }
      seen.add(url);

      const { response, body, truncated } = await this.send(url, request);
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
        url = next.href;
        continue;
      }

      return {
        requestedUrl,
        url,
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body,
        truncated,
        redirects,
        timeMs: Date.now() - startedAt,
      };
    }
  }

  private async send(url: string, request: RequestOptions) {
    const { retries, retryDelayMs } = this.options;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.sendOnce(url, request);
        if (attempt >= retries || !RETRY_STATUSES.has(result.response.status)) return result;
        const retryAfter = Number(result.response.headers.get('retry-after')) * 1000;
        await sleep(Math.min(retryAfter || retryDelayMs * 2 ** attempt, MAX_RETRY_WAIT_MS));
      } catch (error) {
        const failure = toHttpError(error, url, this.options.timeoutMs);
        // A bad certificate or an unknown host will not fix itself.
        if (attempt >= retries || failure.kind === 'tls' || failure.kind === 'dns') throw failure;
        await sleep(retryDelayMs * 2 ** attempt);
      }
    }
  }

  private async sendOnce(url: string, request: RequestOptions) {
    const { fetchImpl, timeoutMs, userAgent, headers, headersHost, maxBytes } = this.options;
    // Credentials must not leak to third parties through links or redirects.
    const custom = headersHost && new URL(url).host === headersHost ? headers : {};
    const response = await fetchImpl(url, {
      method: request.method ?? 'GET',
      redirect: 'manual',
      headers: { 'user-agent': userAgent, accept: '*/*', ...custom, ...request.headers },
      body: request.body,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    if (response.body) {
      const reader = response.body.getReader();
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

function toHttpError(error: unknown, url: string, timeoutMs: number): HttpError {
  if (error instanceof HttpError) return error;
  const err = error as Error & { cause?: { code?: string; message?: string } };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new HttpError('timeout', `No response within ${timeoutMs} ms`, url);
  }
  const code = err?.cause?.code ?? '';
  const host = new URL(url).host;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new HttpError('dns', `Host not found: ${host}`, url);
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_/.test(code)) {
    return new HttpError('tls', `Invalid TLS certificate or handshake for ${host} (${code})`, url);
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
    return new HttpError('connection', `Connection to ${host} failed (${code})`, url);
  }
  return new HttpError('network', err?.cause?.message || err?.message || String(error), url);
}
