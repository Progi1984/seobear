import dns from 'node:dns/promises';
import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { readReport } from '../core/baseline';
import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { forEachLimit } from '../crawl/pool';
import { UsageError } from '../utils/target';

export const LOG_RULES = [
  { id: 'log-bot-errors', severity: 'warning', category: 'logs', description: 'Search and AI robots should not hit errors' },
  { id: 'log-not-crawled', severity: 'info', category: 'logs', description: 'Pages of the site that Googlebot did not visit' },
  { id: 'log-fake-bot', severity: 'info', category: 'logs', description: 'Visitors pretending to be a search engine' },
] as const satisfies readonly RuleMeta[];

const BOTS: { name: string; type: 'search' | 'ai' | 'seo'; pattern: RegExp; hosts?: RegExp }[] = [
  { name: 'Googlebot', type: 'search', pattern: /Googlebot/i, hosts: /\.(googlebot|google)\.com$/ },
  { name: 'Bingbot', type: 'search', pattern: /bingbot/i, hosts: /\.search\.msn\.com$/ },
  { name: 'Applebot', type: 'search', pattern: /Applebot/i, hosts: /\.applebot\.apple\.com$/ },
  { name: 'YandexBot', type: 'search', pattern: /YandexBot/i, hosts: /\.yandex\.(ru|net|com)$/ },
  { name: 'DuckDuckBot', type: 'search', pattern: /DuckDuckBot/i },
  { name: 'GPTBot', type: 'ai', pattern: /GPTBot/i },
  { name: 'OAI-SearchBot', type: 'ai', pattern: /OAI-SearchBot/i },
  { name: 'ChatGPT-User', type: 'ai', pattern: /ChatGPT-User/i },
  { name: 'ClaudeBot', type: 'ai', pattern: /ClaudeBot|Claude-(SearchBot|User)/i },
  { name: 'PerplexityBot', type: 'ai', pattern: /Perplexity/i },
  { name: 'CCBot', type: 'ai', pattern: /CCBot/i },
  { name: 'Bytespider', type: 'ai', pattern: /Bytespider/i },
  { name: 'Amazonbot', type: 'ai', pattern: /Amazonbot/i },
  { name: 'Meta', type: 'ai', pattern: /meta-external(agent|fetcher)/i },
  { name: 'AhrefsBot', type: 'seo', pattern: /AhrefsBot/i },
  { name: 'SemrushBot', type: 'seo', pattern: /SemrushBot/i },
];

export interface LogEntry {
  ip: string;
  path: string;
  status: number;
  userAgent: string;
}

/** Combined format of Apache and nginx, with an optional virtual host first. */
const COMBINED = /^(?:\S+ )??(\S+) \S+ \S+ \[[^\]]+\] "(?:[A-Z]+) (\S+)[^"]*" (\d{3}) \S+ "(?:[^"\\]|\\.)*" "((?:[^"\\]|\\.)*)"/;

export function parseLogLine(line: string): LogEntry | undefined {
  const [, ip, path, status, userAgent] = COMBINED.exec(line) ?? [];
  // The user agent may be empty, the others may not.
  return ip && path && userAgent !== undefined ? { ip, path, status: Number(status), userAgent } : undefined;
}

/** The same IPv6 address can be written in several ways. */
const canonicalIp = (ip: string) => (ip.includes(':') && URL.canParse(`http://[${ip}]`) ? new URL(`http://[${ip}]`).hostname : ip);

/**
 * Official check: the reverse DNS name belongs to the engine and resolves to the
 * same address. Anyone can choose the name of their own address.
 */
async function isGenuine(address: string, hosts: RegExp): Promise<boolean | undefined> {
  const ip = address.replace(/^::ffff:(?=\d+\.)/i, '');
  try {
    for (const name of await dns.reverse(ip)) {
      if (!hosts.test(name)) continue;
      const addresses = await (ip.includes(':') ? dns.resolve6(name) : dns.resolve4(name));
      if (addresses.some((found) => canonicalIp(found) === canonicalIp(ip))) return true;
    }
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOTFOUND' || code === 'ENODATA' ? false : undefined;
  }
}

interface Visits {
  hits: number;
  paths: Set<string>;
  errors: Map<string, { status: number; hits: number }>;
}
interface BotStats extends Visits {
  ips: Set<string>;
}
const noVisits = (): Visits => ({ hits: 0, paths: new Set(), errors: new Map() });

function addVisits(to: Visits, from: Visits): void {
  to.hits += from.hits;
  for (const path of from.paths) to.paths.add(path);
  for (const [path, { status, hits }] of from.errors) to.errors.set(path, { status, hits: hits + (to.errors.get(path)?.hits ?? 0) });
}

/** Servers and browsers do not encode addresses the same way: %c3%a9, %C3%A9, \\xc3\\xa9. */
function pathKey(path: string): string {
  const encoded = path.replace(/\\x([\da-f]{2})/gi, '%$1');
  const url = /^https?:/i.test(encoded) ? encoded : `http://host${encoded}`;
  if (!URL.canParse(url)) return path;
  const { pathname, search } = new URL(url);
  return (pathname + search).replace(/%[\da-f]{2}/gi, (code) => {
    const char = String.fromCharCode(parseInt(code.slice(1), 16));
    return /[\w.~-]/.test(char) ? char : code.toUpperCase();
  });
}

/** Pages that Googlebot should visit. */
function crawledPages(file: string): string[] {
  const { pages } = readReport(file).data ?? {};
  const rows = (Array.isArray(pages) ? pages : []) as { url?: unknown; status?: unknown; noindex?: boolean }[];
  const read = rows.filter((p): p is typeof p & { url: string; status: number } => typeof p?.status === 'number' && URL.canParse(String(p.url)));
  if (!read.length) throw new UsageError(`${file} has no list of pages: use the JSON report of crawl`);
  return read.filter((p) => p.status < 300 && !p.noindex).map((p) => p.url);
}

export async function analyseLogs(files: string[], options: { crawl?: string; verify: boolean }, config: Config): Promise<Report> {
  // A mistake must not be found after hours of reading.
  const pages = options.crawl ? crawledPages(options.crawl) : [];
  /** Visits of each robot, by address: some may be fake. */
  const visits = new Map<string, Map<string, Visits>>();
  let lines = 0;
  let unreadable = 0;
  for (const file of files) {
    if (!existsSync(file)) throw new UsageError(`Log file not found: ${file}`);
    const stream = createReadStream(file);
    const input = file.endsWith('.gz') ? stream.pipe(createGunzip()) : stream;
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (!line) continue;
        lines++;
        const entry = parseLogLine(line);
        if (!entry) {
          unreadable++;
          continue;
        }
        const bot = BOTS.find((b) => b.pattern.test(entry.userAgent));
        if (!bot) continue;
        const addresses = visits.get(bot.name) ?? new Map<string, Visits>();
        visits.set(bot.name, addresses);
        const s = addresses.get(entry.ip) ?? noVisits();
        addresses.set(entry.ip, s);
        s.hits++;
        s.paths.add(entry.path);
        if (entry.status >= 400) {
          const previous = s.errors.get(entry.path);
          s.errors.set(entry.path, { status: entry.status, hits: (previous?.hits ?? 0) + 1 });
        }
      }
    } catch (error) {
      throw new UsageError(`Cannot read ${file}: ${(error as Error).message}`);
    }
  }
  if (lines && unreadable === lines) throw new UsageError('Unknown log format: the Apache/nginx combined format is expected');

  const [errorsRule, missingRule, fakeRule] = LOG_RULES;
  const findings: Finding[] = [];
  let fakeVisits = 0;
  let unverified = 0;
  if (options.verify) {
    for (const bot of BOTS) {
      const addresses = visits.get(bot.name);
      if (!bot.hosts || !addresses) continue;
      const { hosts } = bot;
      const fake: string[] = [];
      await forEachLimit([...addresses.keys()], 10, async (ip) => {
        const genuine = await isGenuine(ip, hosts);
        if (genuine === false) fake.push(ip);
        if (genuine === undefined) unverified++;
      });
      for (const ip of fake) {
        fakeVisits += addresses.get(ip)?.hits ?? 0;
        addresses.delete(ip);
      }
      if (fake.length) {
        findings.push(...toFindings(fakeRule, { message: `${fake.length} address(es) pretend to be ${bot.name}`, details: fake.sort() }, bot.name, config));
      }
    }
  }

  const stats = new Map<string, BotStats>();
  for (const [name, addresses] of visits) {
    if (!addresses.size) continue;
    const all: BotStats = { ...noVisits(), ips: new Set(addresses.keys()) };
    for (const some of addresses.values()) addVisits(all, some);
    stats.set(name, all);
  }

  // Tools like AhrefsBot are often refused on purpose.
  const matters = new Set(BOTS.filter((b) => b.type !== 'seo').map((b) => b.name));
  for (const [name, s] of stats) {
    if (!s.errors.size || !matters.has(name)) continue;
    const details = [...s.errors].sort((a, b) => b[1].hits - a[1].hits).map(([path, e]) => `${e.status} ${path} (${e.hits} hits)`);
    findings.push(...toFindings(errorsRule, { message: `${name} got an error on ${s.errors.size} URL(s)`, details }, name, config));
  }
  if (options.crawl) {
    const visited = new Set([...(stats.get('Googlebot')?.paths ?? [])].map(pathKey));
    const missing = pages.filter((url) => !visited.has(pathKey(url)));
    if (missing.length) {
      findings.push(...toFindings(missingRule, { message: `${missing.length} page(s) not visited by Googlebot`, details: missing }, 'Googlebot', config));
    }
  }
  return createReport({
    command: 'logs', target: files.join(', '), findings,
    stats: {
      Lines: lines,
      ...(unreadable ? { 'Unreadable lines': unreadable } : {}),
      ...(fakeVisits ? { 'Visits of fake robots, left out': fakeVisits } : {}),
      ...(unverified ? { 'Addresses that DNS could not verify': unverified } : {}),
    },
    table: {
      columns: ['robot', 'type', 'hits', 'URLs', 'URLs in error', 'addresses'],
      rows: BOTS.filter((b) => stats.has(b.name))
        .map((b): (string | number)[] => {
          const s = stats.get(b.name)!;
          return [b.name, b.type, s.hits, s.paths.size, s.errors.size, s.ips.size];
        })
        .sort((a, b) => Number(b[2]) - Number(a[2])),
    },
  }, config);
}
