import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TestServer {
  url: string;
  host: string;
  requests: IncomingMessage[];
  close: () => Promise<void>;
}

/** Starts a real HTTP server on a free port. */
export async function startServer(handler: RequestListener): Promise<TestServer> {
  const requests: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    requests.push(req);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `http://${host}`,
    host,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export type Route = { status?: number; location?: string; body?: string; headers?: Record<string, string>; error?: string };

/** Fake `fetch` for the cases a local server cannot cover: real domains, HTTPS, DNS failures. */
export function fakeFetch(routes: Record<string, Route>): typeof fetch {
  return (async (input: string) => {
    const route = routes[String(input)];
    if (!route) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (route.error) throw Object.assign(new TypeError('fetch failed'), { cause: { code: route.error } });
    const headers = { ...route.headers, ...(route.location ? { location: route.location } : {}) };
    return new Response(route.body ?? '', { status: route.status ?? (route.location ? 301 : 200), headers });
  }) as unknown as typeof fetch;
}
