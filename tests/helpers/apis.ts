import type { IncomingMessage } from 'node:http';
import { startServer, type TestServer } from './server';

export interface ApiRequest {
  host: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  /** Parsed when it is JSON. */
  body: any;
}

export interface FakeApis extends TestServer {
  received: ApiRequest[];
}

/** Local server standing for the APIs, for the commands run by `runCli({ apis })`. Unknown addresses answer 404. */
export async function startApis(answer: (request: ApiRequest) => unknown): Promise<FakeApis> {
  const received: ApiRequest[] = [];
  const server = await startServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      const url = new URL(req.url!, 'http://local');
      const [, host, ...path] = url.pathname.split('/');
      const isJson = req.headers['content-type'] === 'application/json';
      const request = { host, path: `/${path.join('/')}`, query: url.searchParams, headers: req.headers, body: isJson ? JSON.parse(text) : text };
      received.push(request);
      const result = answer(request);
      if (result === undefined) res.writeHead(404).end('{}');
      else res.end(typeof result === 'string' || Buffer.isBuffer(result) ? result : JSON.stringify(result));
    });
  });
  return { ...server, received };
}
