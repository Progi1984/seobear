import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { referringDomains } from '../../src/commands/openData';
import { defaultConfig } from '../../src/core/config';
import { startServer } from '../helpers/server';
import { authorityScore, findSources, lineBlocks, resolveNames, WebGraph } from '../../src/data/commonCrawl';

/** Cuts the text in chunks of `size` bytes, to test lines split anywhere. */
async function* chunks(text: string, size: number) {
  const data = Buffer.from(text);
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

const vertices = '0\tcom.a\t1\n1\tcom.aa\t1\n2\tcom.b\t3\n12\tcom.l\t1\n112\torg.z\t1\n';
const edges = '0\t2\n0\t12\n1\t2\n1\t12\n2\t112\n12\t2\n112\t2\n';

test('finds ids and names whatever the chunk size', async () => {
  for (let size = 1; size < 40; size++) {
    // 12 and 112 contain "2" but are other domains.
    expect(await findSources(lineBlocks(chunks(edges, size)), ['2', '12']), `size ${size}`).toEqual(new Map([['2', [0, 1, 12, 112]], ['12', [0, 1]]]));
    expect(await resolveNames(lineBlocks(chunks(vertices, size)), [0, 1, 12, 112]), `size ${size}`).toEqual(['a.com', 'aa.com', 'l.com', 'z.org']);
  }
});

test('reads a last line without line feed', async () => {
  expect(await findSources(lineBlocks(chunks('1\t2\n3\t2', 4)), ['2'])).toEqual(new Map([['2', [1, 3]]]));
});

function graph() {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  const write = (name: string, text: string) => writeFileSync(join(dir, `test-domain-${name}.txt.gz`), gzipSync(text));
  write('vertices', vertices);
  write('edges', edges);
  write('ranks', '#harmonicc_pos\t#harmonicc_val\t#pr_pos\t#pr_val\t#host_rev\t#n_hosts\n1\t9.0\t2\t0.1\torg.z\t1\n2\t8.0\t1\t0.2\tcom.b\t3\n3\t7\t3\t0\tcom.a\t1\n');
  return new WebGraph({ release: 'test', graphDir: dir, cacheDir: join(dir, 'cache') });
}

test('lists referring domains by authority, then from the cache', async () => {
  const g = graph();
  const report = await referringDomains(g, 'https://www.b.com/page', { limit: 3 }, defaultConfig());
  expect(report.stats['Referring domains']).toBe(4);
  expect(report.table!.rows.map((r) => r[0])).toEqual(['z.org', 'a.com', 'aa.com']);
  expect((await g.referrers(['b.com'])).get('b.com')).toMatchObject({ total: 4 });
  expect((await g.ranks(['b.com'])).get('b.com')).toEqual({ domain: 'b.com', harmonicRank: 2, pageRank: 1, hosts: 3 });
  expect((await g.ranks(['unknown.com'])).get('unknown.com')).toEqual({ domain: 'unknown.com', missing: true });
});

test('finds the link gap with a competitor', async () => {
  // l.com is linked by a.com and aa.com; b.com is linked by both, plus l.com and z.org.
  const report = await referringDomains(graph(), 'l.com', { limit: 10, compare: ['b.com'] }, defaultConfig());
  expect(report.table!.rows).toEqual([['z.org', 100, 'b.com']]);
  await expect(referringDomains(graph(), 'nope.com', { limit: 1 }, defaultConfig())).rejects.toThrow('not in the Common Crawl graph');
});

test('authority goes from 100 to 0', () => {
  expect(authorityScore(1)).toBe(100);
  expect(authorityScore(1000)).toBeGreaterThan(authorityScore(100_000));
  expect(authorityScore(500_000_000)).toBe(0);
});

test('resumes a download that stops, and gives up on a missing file', async () => {
  const file = gzipSync('1\t9\t2\t0.1\tcom.a\t1\n');
  const ranges: (string | undefined)[] = [];
  const server = await startServer((req, res) => {
    if (req.url!.includes('lost')) return void res.writeHead(404).end();
    ranges.push(req.headers.range);
    const from = Number(/=(\d+)/.exec(req.headers.range ?? '')?.[1] ?? 0);
    res.writeHead(from ? 206 : 200, { 'content-length': file.length - from });
    if (from) return void res.end(file.subarray(from));
    // The connection is lost after 10 bytes.
    res.write(file.subarray(0, 10), () => setTimeout(() => res.destroy(), 50));
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => realFetch(server.url + new URL(input as string).pathname, init);
  const graphOf = (release: string) => new WebGraph({ release, cacheDir: mkdtempSync(join(tmpdir(), 'seobear-')), onProgress: (_, read, total) => void progress.push([read, total]) });
  const progress: [number, number][] = [];
  try {
    expect((await graphOf('test').ranks(['a.com'])).get('a.com')).toEqual({ domain: 'a.com', harmonicRank: 1, pageRank: 2, hosts: 1 });
    expect(ranges).toEqual([undefined, 'bytes=10-']);
    expect(progress.at(-1)).toEqual([file.length, file.length]);
    await expect(graphOf('lost').ranks(['a.com'])).rejects.toThrow('file not found');
  } finally {
    globalThis.fetch = realFetch;
    await server.close();
  }
});
