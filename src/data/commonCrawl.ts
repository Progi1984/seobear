import { accessSync, constants, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { ApiClient } from '../api/request';
import { DEFAULT_USER_AGENT } from '../http/client';
import { SHARED_SUFFIX } from '../utils/domain';
import { warn } from '../utils/output';
import { parseTarget, UsageError } from '../utils/target';

/**
 * Reads the domain level web graph of Common Crawl: free, public, no account.
 * https://commoncrawl.org/web-graphs
 *
 * Files are far too large to be loaded, or even split into lines: they are
 * streamed and searched as bytes.
 *   vertices  id \t reversed domain \t number of hosts   (sorted by id)
 *   edges     source id \t target id                     (sorted by source)
 *   ranks     position \t harmonic centrality \t PageRank position \t PageRank \t reversed domain \t hosts
 */
const BASE = 'https://data.commoncrawl.org/projects/hyperlinkgraph';
const TOP_DOMAINS = 1_000_000;

export type Progress = (file: string, read: number, total: number) => void;

export interface GraphOptions {
  release?: string;
  /** Folder with files that were already downloaded. */
  graphDir?: string;
  cacheDir?: string;
  onProgress?: Progress;
  /** First pause after a network failure, then doubled. */
  retryDelayMs?: number;
}

export interface Referrer {
  domain: string;
  /** Rank among all domains, only known for the first million. */
  rank?: number;
}

export interface Referrers {
  release: string;
  domain: string;
  total: number;
  referrers: Referrer[];
}

export interface Rank {
  domain: string;
  harmonicRank: number;
  pageRank: number;
  hosts: number;
}

/** The domain is not in the graph. `parent` is there: Common Crawl groups subdomains under it. */
export interface Missing {
  domain: string;
  missing: true;
  parent?: string;
}

export const reverseDomain = (domain: string) => domain.split('.').reverse().join('.');

/** Yields blocks of whole lines. Each block starts and ends with a line feed. */
export async function* lineBlocks(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let carry = Buffer.from('\n');
  for await (const chunk of source) {
    const block = Buffer.concat([carry, chunk]);
    const last = block.lastIndexOf(10);
    if (last > 0) yield block.subarray(0, last + 1);
    carry = Buffer.from(block.subarray(last));
  }
  if (carry.length > 1) yield Buffer.concat([carry, Buffer.from('\n')]);
}

/** Text of the line containing a position. */
function lineAt(block: Buffer, position: number): string {
  // A position on a line feed designates the line that follows it.
  const start = block[position] === 10 ? position : block.lastIndexOf(10, position);
  return block.toString('utf8', start + 1, block.indexOf(10, start + 1));
}

/**
 * First line of each field: they are searched in a single reading. `optional`
 * ones do not extend it once all the others were found.
 */
export async function findLines(blocks: AsyncIterable<Buffer>, fields: string[], optional: string[] = []): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  const needles = new Map([...fields, ...optional].map((field) => [field, Buffer.from(`\t${field}\t`)]));
  for await (const block of blocks) {
    for (const [field, needle] of needles) {
      const position = block.indexOf(needle);
      if (position === -1) continue;
      found.set(field, lineAt(block, position).split('\t'));
      needles.delete(field);
    }
    if (fields.every((field) => found.has(field))) break;
  }
  return found;
}

/** Ids of the domains linking to each target, in ascending order. */
export async function findSources(blocks: AsyncIterable<Buffer>, targets: string[]): Promise<Map<string, number[]>> {
  const searches = targets.map((target) => ({ target, needle: Buffer.from(`\t${target}\n`), sources: [] as number[] }));
  for await (const block of blocks) {
    for (const { needle, sources } of searches) {
      for (let i = block.indexOf(needle); i !== -1; i = block.indexOf(needle, i + needle.length - 1)) {
        sources.push(Number(lineAt(block, i).split('\t')[0]));
      }
    }
  }
  return new Map(searches.map(({ target, sources }) => [target, sources]));
}

/** Domain names of ascending vertex ids. */
export async function resolveNames(blocks: AsyncIterable<Buffer>, ids: number[]): Promise<string[]> {
  const names: string[] = [];
  if (!ids.length) return names;
  for await (const block of blocks) {
    let offset = 0;
    while (names.length < ids.length) {
      const position = block.indexOf(`\n${ids[names.length]}\t`, offset);
      if (position === -1) break;
      names.push(reverseDomain(lineAt(block, position).split('\t')[1] ?? ''));
      offset = position + 1;
    }
    if (names.length === ids.length) break;
  }
  return names;
}

/** Downloads a file, resuming where it stopped after a network failure. */
async function* download(url: string, onBytes: (read: number, total: number) => void, signal: AbortSignal, retryDelayMs: number): AsyncGenerator<Buffer> {
  let read = 0;
  let total = 0;
  let failures = 0;
  for (;;) {
    try {
      const response = await fetch(url, {
        headers: { 'user-agent': DEFAULT_USER_AGENT, ...(read ? { range: `bytes=${read}-` } : {}) },
        signal,
      });
      if (!response.ok || !response.body || (read && response.status !== 206)) {
        await response.body?.cancel();
        if (response.status === 404) throw Object.assign(new Error(`Common Crawl file not found: ${url}`), { fatal: true });
        throw new Error(`Common Crawl answers ${response.status}`);
      }
      total ||= Number(response.headers.get('content-length'));
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        read += chunk.byteLength;
        failures = 0;
        onBytes(read, total);
        yield Buffer.from(chunk);
      }
      if (!total || read >= total) return;
      throw new Error('Common Crawl closed the connection');
    } catch (error) {
      if (signal.aborted || (error as { fatal?: boolean }).fatal || ++failures > 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * 2 ** (failures - 1)));
    }
  }
}

export class WebGraph {
  private release?: string;
  private readonly cacheDir: string;

  constructor(private readonly options: GraphOptions = {}) {
    this.release = options.release;
    this.cacheDir = options.cacheDir ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'seobear');
  }

  async latestRelease(): Promise<string> {
    this.release ??= this.localRelease();
    if (!this.release) {
      const { data } = await new ApiClient().call<{ id: string }[]>({
        service: 'Common Crawl', url: 'https://index.commoncrawl.org/graphinfo.json',
      });
      const latest = data?.[0]?.id;
      if (!latest) throw new Error('Common Crawl: no release found in the answer');
      this.release = latest;
    }
    return this.release;
  }

  /** The files of the folder decide, rather than the latest release: it would be downloaded. */
  private localRelease(): string | undefined {
    const { graphDir } = this.options;
    if (!graphDir) return undefined;
    if (!existsSync(graphDir)) throw new UsageError(`Folder not found: ${graphDir}`);
    const releases = new Set(readdirSync(graphDir).flatMap((file) => /^(.+)-domain-(?:vertices|edges|ranks)\.txt\.gz$/.exec(file)?.[1] ?? []));
    if (releases.size > 1) throw new UsageError(`Several graphs in ${graphDir}, choose one with --release: ${[...releases].sort().join(', ')}`);
    if (!releases.size) throw new UsageError(`No graph file in ${graphDir}, expected <release>-domain-ranks.txt.gz, -vertices or -edges`);
    return [...releases][0];
  }

  private async *open(name: 'vertices' | 'edges' | 'ranks'): AsyncGenerator<Buffer> {
    const release = await this.latestRelease();
    const file = `${release}-domain-${name}.txt.gz`;
    const local = this.options.graphDir && join(this.options.graphDir, file);
    if (local && !existsSync(local)) warn(`${file} is not in ${this.options.graphDir}: it will be downloaded`);
    const abort = new AbortController();
    const source =
      local && existsSync(local)
        ? createReadStream(local, { highWaterMark: 1 << 20 })
        : Readable.from(download(`${BASE}/${release}/domain/${file}`, (read, total) => this.options.onProgress?.(name, read, total), abort.signal, this.options.retryDelayMs ?? 2000));
    const gunzip = createGunzip({ chunkSize: 1 << 20 });
    source.on('error', (error) => gunzip.destroy(error));
    try {
      yield* lineBlocks(source.pipe(gunzip));
    } finally {
      // Reached early when the caller has found what it wanted.
      abort.abort();
      source.destroy();
      gunzip.destroy();
    }
  }

  /** Results for each domain: from the cache, and from a single reading of the files for all the others. */
  private async cached<T>(kind: string, domains: string[], compute: (missing: string[]) => Promise<Map<string, T>>): Promise<Map<string, T>> {
    const release = await this.latestRelease();
    const fileOf = (domain: string) => join(this.cacheDir, `${release}-${kind}-${domain}.json`);
    const results = new Map<string, T>();
    for (const domain of domains) {
      if (!existsSync(fileOf(domain))) continue;
      try {
        results.set(domain, JSON.parse(readFileSync(fileOf(domain), 'utf8')) as T);
      } catch {
        // Damaged: computed again.
      }
    }
    const missing = [...new Set(domains)].filter((domain) => !results.has(domain));
    if (!missing.length) return results;
    // Before the download: an unwritable folder must not waste it.
    mkdirSync(this.cacheDir, { recursive: true });
    accessSync(this.cacheDir, constants.W_OK);
    for (const [domain, value] of await compute(missing)) {
      results.set(domain, value);
      // An interruption must not leave half a file.
      const temporary = `${fileOf(domain)}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(value));
      renameSync(temporary, fileOf(domain));
    }
    return results;
  }

  /** Lines of the domains in a file, or what is known of those that are not there. */
  private async lookUp(name: 'vertices' | 'ranks', domains: string[]): Promise<{ lines: Map<string, string[]>; missing: Missing[] }> {
    const parents = domains.flatMap(parentsOf);
    const found = await findLines(this.open(name), domains.map(reverseDomain), parents.map(reverseDomain));
    const lines = new Map<string, string[]>();
    const missing: Missing[] = [];
    for (const domain of domains) {
      const line = found.get(reverseDomain(domain));
      const parent = parentsOf(domain).find((candidate) => found.has(reverseDomain(candidate)));
      if (line) lines.set(domain, line);
      else missing.push({ domain, missing: true, ...(parent ? { parent } : {}) });
    }
    return { lines, missing };
  }

  ranks(domains: string[]): Promise<Map<string, Rank | Missing>> {
    return this.cached<Rank | Missing>('rank', domains, async (wanted) => {
      const { lines, missing } = await this.lookUp('ranks', wanted);
      return new Map<string, Rank | Missing>([
        ...missing.map((m) => [m.domain, m] as const),
        ...[...lines].map(([domain, line]) =>
          [domain, { domain, harmonicRank: Number(line[0]), pageRank: Number(line[2]), hosts: Number(line[5]) }] as const),
      ]);
    });
  }

  referrers(domains: string[]): Promise<Map<string, Referrers | Missing>> {
    return this.cached<Referrers | Missing>('referrers', domains, async (wanted) => {
      const release = await this.latestRelease();
      const { lines, missing } = await this.lookUp('vertices', wanted);
      const results = new Map<string, Referrers | Missing>(missing.map((m) => [m.domain, m]));
      if (!lines.size) return results;
      const sources = await findSources(this.open('edges'), [...lines.values()].map(([id = '']) => id));
      const ids = [...new Set([...sources.values()].flat())].sort((a, b) => a - b);
      const names = await resolveNames(this.open('vertices'), ids);
      const nameOf = new Map(ids.map((id, i) => [id, names[i] ?? '']));
      const top = await this.topRanks(new Set(names));
      for (const [domain, [id = '']] of lines) {
        const referrers = (sources.get(id) ?? [])
          .map((source) => nameOf.get(source) ?? '')
          .map((name): Referrer => ({ domain: name, ...(top.has(name) ? { rank: top.get(name) } : {}) }))
          .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.domain.localeCompare(b.domain));
        results.set(domain, { release, domain, total: referrers.length, referrers });
      }
      return results;
    });
  }

  /** The ranks file is sorted: its beginning holds the domains that matter. */
  private async topRanks(domains: Set<string>): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    if (!domains.size) return found;
    let lines = 0;
    for await (const block of this.open('ranks')) {
      for (const line of block.toString('utf8').split('\n')) {
        if (!line || line.startsWith('#')) continue;
        lines++;
        const fields = line.split('\t');
        const domain = reverseDomain(fields[4] ?? '');
        if (domains.has(domain)) found.set(domain, Number(fields[0]));
      }
      if (lines >= TOP_DOMAINS || found.size === domains.size) break;
    }
    return found;
  }
}

/** Common Crawl aggregates hosts by registered domain. */
export const registeredDomain = (input: string) => parseTarget(input).hostname.replace(/^www\./, '');

/** a.b.example.com: b.example.com, then example.com. */
function parentsOf(domain: string): string[] {
  const labels = domain.split('.');
  return labels.slice(1, -1).map((_, i) => labels.slice(i + 1).join('.')).filter((parent) => !SHARED_SUFFIX.test(parent));
}

const DOMAINS_IN_GRAPH = 126_000_000;
/** 100 for the first domain, 0 for the last one, on a logarithmic scale. */
export const authorityScore = (rank: number) =>
  Math.max(0, Math.round(100 * (1 - Math.log(rank) / Math.log(DOMAINS_IN_GRAPH))));
