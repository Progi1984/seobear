import { forEachLimit } from '../crawl/pool';
import { HttpClient, HttpError } from '../http/client';
import { UsageError } from '../utils/target';

export interface ApiRequest {
  /** Name shown in error messages. URLs are never shown: some contain an API key. */
  service: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  body?: string;
  /** Statuses returned to the caller rather than thrown. */
  accept?: number[];
}

export interface ApiOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Set to 0 for services that bill each request. */
  retries?: number;
}

export class ApiClient {
  private readonly http: HttpClient;

  constructor({ fetchImpl, timeoutMs = 60_000, retries = 2 }: ApiOptions = {}) {
    // No redirects: credentials must not follow them to another host.
    this.http = new HttpClient({ fetchImpl, timeoutMs, retries, maxRedirects: 0, maxBytes: 100 * 1024 * 1024 });
  }

  async call<T>(request: ApiRequest): Promise<{ status: number; data: T }> {
    const { service, url, json } = request;
    // The error of fetch would show the value.
    if (Object.values(request.headers ?? {}).some((value) => /[^\t\x20-\x7e]/.test(value))) {
      throw new UsageError(`${service}: the credential contains a line break or a character that is not allowed`);
    }
    let response;
    try {
      response = await this.http.request(url, {
        method: request.method ?? (json !== undefined || request.body !== undefined ? 'POST' : 'GET'),
        headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...request.headers },
        body: json !== undefined ? JSON.stringify(json) : request.body,
      });
    } catch (error) {
      // Without the cause: it holds the URL, where some services want the key.
      /* eslint-disable preserve-caught-error */
      if (error instanceof HttpError && error.kind === 'redirect') throw new Error(`${service}: unexpected redirect`);
      throw new Error(`${service}: ${(error as Error).message}`);
      /* eslint-enable preserve-caught-error */
    }
    const text = response.body.toString('utf8');
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      if (response.status < 400) throw new Error(`${service}: the answer is not JSON`);
    }
    const accepted = response.status < 400 || request.accept?.includes(response.status);
    if (!accepted) throw new Error(`${service} answers ${response.status}: ${errorMessage(data) ?? 'no detail'}`);
    return { status: response.status, data: data as T };
  }
}

/** Finds the message in the error formats of the supported services. */
function errorMessage(data: unknown): string | undefined {
  const body = data as Record<string, unknown> | undefined;
  const message = body?.error_description ?? (body?.error as { message?: unknown } | undefined)?.message ?? body?.error ?? body?.Message ?? body?.status_message ?? body?.message;
  return typeof message === 'string' ? message.slice(0, 500) : undefined;
}

/** Failures in a row after which the service is considered down, or its quota used up. */
const MAX_FAILURES_IN_A_ROW = 5;

/**
 * Runs a task for each item. A failure does not lose the results of the others:
 * its message is returned. Throws when nothing worked.
 */
export async function forEachTolerant<T>(items: T[], concurrency: number, name: (item: T) => string, task: (item: T) => Promise<void>): Promise<string[]> {
  const failures: string[] = [];
  let firstError: Error | undefined;
  let succeeded = 0;
  let skipped = 0;
  let inARow = 0;
  await forEachLimit(items, concurrency, async (item) => {
    if (inARow >= MAX_FAILURES_IN_A_ROW) {
      skipped++;
      return;
    }
    try {
      await task(item);
      succeeded++;
      inARow = 0;
    } catch (error) {
      firstError ??= error as Error;
      inARow++;
      failures.push(`${name(item)}: ${(error as Error).message}`);
    }
  });
  if (firstError && !succeeded) throw firstError;
  if (skipped) failures.push(`${skipped} other(s) not requested after ${MAX_FAILURES_IN_A_ROW} failures in a row`);
  return failures;
}

/** Reads a mandatory credential from the environment. */
export function requireEnv(name: string, help: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new UsageError(`${name} is not set. ${help}`);
  return value;
}
