import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { authority, referringDomains } from '../../src/commands/openData';
import { defaultConfig } from '../../src/core/config';
import { WebGraph, type GraphOptions } from '../../src/data/commonCrawl';

const config = defaultConfig();
const VERTICES = '0\tcom.a\t1\n1\tcom.b\t1\n2\tcom.c\t2\n3\tcom.me\t1\n';
const EDGES = '0\t1\n0\t2\n1\t2\n2\t1\n';
const RANKS = '#h\n1\t9\t1\t.1\tcom.a\t1\n2\t8\t2\t.1\tcom.b\t1\n3\t8\t3\t.1\tcom.c\t2\n';

function folder(releases = ['r1']): string {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  for (const release of releases) {
    for (const [name, text] of Object.entries({ vertices: VERTICES, edges: EDGES, ranks: RANKS })) {
      writeFileSync(join(dir, `${release}-domain-${name}.txt.gz`), gzipSync(text));
    }
  }
  return dir;
}
const graph = (options: GraphOptions = {}) => {
  const graphDir = options.graphDir ?? folder();
  return new WebGraph({ graphDir, cacheDir: join(graphDir, 'cache'), ...options });
};
/** Counts how many times each file is read. */
function countReads(g: WebGraph): Record<string, number> {
  const reads: Record<string, number> = {};
  const target = g as unknown as { open: (name: string) => AsyncGenerator<Buffer> };
  const open = target.open.bind(g);
  target.open = (name) => {
    reads[name] = (reads[name] ?? 0) + 1;
    return open(name);
  };
  return reads;
}

test('reads the files once, whatever the number of domains', async () => {
  const g = graph();
  const reads = countReads(g);
  const report = await authority(g, ['a.com', 'b.com', 'www.b.com', 'nope.com'], config);
  expect(report.table!.rows.map((r) => [r[0], r[2]])).toEqual([['a.com', 1], ['b.com', 2], ['nope.com', 'unknown']]);
  expect(reads).toEqual({ ranks: 1 });
  await authority(g, ['b.com', 'a.com'], config);
  expect(reads).toEqual({ ranks: 1 });

  const other = graph();
  const otherReads = countReads(other);
  const gap = await referringDomains(other, 'me.com', { limit: 9, compare: ['b.com', 'c.com'] }, config);
  expect(gap.table!.rows).toEqual([['a.com', 100, 'b.com c.com'], ['b.com', expect.any(Number), 'c.com'], ['c.com', expect.any(Number), 'b.com']]);
  expect(otherReads).toEqual({ vertices: 2, edges: 1, ranks: 1 });
});

test('compares a new site, and tells about unknown competitors', async () => {
  const report = await referringDomains(graph(), 'new.com', { limit: 9, compare: ['b.com', 'nope.com'] }, config);
  expect(report.stats['Referring domains']).toBe('0, not in the graph yet');
  expect(report.table!.rows.map((r) => r[0])).toEqual(['a.com', 'c.com']);
  expect(report.failures).toEqual(['nope.com is not in the Common Crawl graph']);
  await expect(referringDomains(graph(), 'b.com', { limit: 9, compare: ['nope.com'] }, config)).rejects.toThrow('nope.com is not in');
});

test('gives the domain to use instead of a subdomain', async () => {
  const report = await authority(graph(), ['blog.fr.a.com', 'new.co.uk'], config);
  expect(report.table!.rows).toEqual([['blog.fr.a.com', 'unknown', 'unknown', 'unknown', 0], ['new.co.uk', 0, 'unknown', 'unknown', 0]]);
  expect(report.failures).toEqual(['blog.fr.a.com is a subdomain in the Common Crawl graph: use a.com']);
  await expect(referringDomains(graph(), 'blog.a.com', { limit: 9, compare: ['b.com'] }, config)).rejects.toThrow('use a.com');
});

test('a damaged cache is computed again', async () => {
  const graphDir = folder();
  mkdirSync(join(graphDir, 'cache'));
  writeFileSync(join(graphDir, 'cache', 'r1-rank-a.com.json'), '{"doma');
  expect((await graph({ graphDir }).ranks(['a.com'])).get('a.com')).toMatchObject({ harmonicRank: 1 });
  expect(readdirSync(join(graphDir, 'cache'))).toEqual(['r1-rank-a.com.json']);
});

test('uses the graph of the folder rather than the latest one', async () => {
  expect(await graph().latestRelease()).toBe('r1');
  await expect(graph({ graphDir: folder(['r1', 'r2']) }).latestRelease()).rejects.toThrow('choose one with --release: r1, r2');
  await expect(graph({ graphDir: mkdtempSync(join(tmpdir(), 'seobear-')) }).latestRelease()).rejects.toThrow('No graph file');
  await expect(graph({ graphDir: '/does/not/exist' }).latestRelease()).rejects.toThrow('Folder not found');
});

test('a server that keeps closing the connection is not asked for ever', async () => {
  const data = gzipSync(RANKS);
  const real = globalThis.fetch;
  const calls: (string | null)[] = [];
  const serve = (chunkOf: (call: number, from: number) => Buffer) => {
    calls.length = 0;
    globalThis.fetch = (_url, init) => {
      const range = new Headers(init?.headers).get('range');
      calls.push(range);
      const from = Number(/\d+/.exec(range ?? '')?.[0] ?? 0);
      return Promise.resolve(new Response(chunkOf(calls.length, from), { status: range ? 206 : 200, headers: { 'content-length': String(data.length - from) } }));
    };
  };
  const run = () => new WebGraph({ release: 'r', cacheDir: mkdtempSync(join(tmpdir(), 'seobear-')), retryDelayMs: 1 }).ranks(['b.com']);
  try {
    serve((call) => (call === 1 ? data.subarray(0, 10) : Buffer.alloc(0)));
    await expect(run()).rejects.toThrow('closed the connection');
    expect(calls.length).toBe(6);
    serve((_, from) => data.subarray(from, from + 20));
    expect((await run()).get('b.com')).toMatchObject({ harmonicRank: 2 });
    expect(calls.slice(0, 2)).toEqual([null, 'bytes=20-']);
  } finally {
    globalThis.fetch = real;
  }
});

test('warns before downloading a file that the folder lacks', async () => {
  const graphDir = folder();
  rmSync(join(graphDir, 'r1-domain-ranks.txt.gz'));
  const [realFetch, realError] = [globalThis.fetch, console.error];
  const messages: string[] = [];
  globalThis.fetch = () => Promise.resolve(new Response('', { status: 404 }));
  console.error = (text: string) => void messages.push(text);
  try {
    await expect(graph({ graphDir }).ranks(['a.com'])).rejects.toThrow('file not found');
  } finally {
    [globalThis.fetch, console.error] = [realFetch, realError];
  }
  expect(messages.join()).toContain('r1-domain-ranks.txt.gz is not in');
});
