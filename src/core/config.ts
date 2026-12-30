import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { UsageError } from '../utils/target';
import { SEVERITIES, type FailOn, type Severity } from './types';

export const DEFAULT_THRESHOLDS = {
  titleMin: 15,
  titleMax: 65,
  descriptionMin: 50,
  descriptionMax: 160,
  minWords: 200,
  slowResponseMs: 1500,
  maxHtmlKb: 500,
  maxUrlLength: 115,
  maxRedirects: 1,
  maxDepth: 4,
  maxImageKb: 300,
  nearDuplicatePercent: 80,
  maxSentenceWords: 30,
  maxParagraphWords: 150,
  maxSectionWords: 300,
  maxKeywordPercent: 4,
  maxArticleMonths: 24,
};
export type Thresholds = typeof DEFAULT_THRESHOLDS;

/** Same options as the `crawl` command. */
export interface CrawlConfig {
  maxPages?: number;
  maxDepth?: number;
  concurrency?: number;
  delay?: number;
  include?: string[];
  exclude?: string[];
  sample?: boolean;
}
const CRAWL_NUMBERS = ['maxPages', 'maxDepth', 'concurrency', 'delay'];
const CRAWL_LISTS = ['include', 'exclude'];

export interface Config {
  failOn: FailOn;
  rules: Record<string, Severity | 'off'>;
  thresholds: Thresholds;
  /** Findings to drop. `url` accepts `*` wildcards. */
  ignore: { rule?: string; url?: string }[];
  headers: Record<string, string>;
  crawl: CrawlConfig;
  /** Trackers to block in addition to the known ones, `*` is a wildcard. */
  blockTrackers: string[];
}

const CONFIG_FILE = 'seobear.config.json';
const KEYS = ['$schema', 'failOn', 'rules', 'thresholds', 'ignore', 'headers', 'crawl', 'blockTrackers'];

export const defaultConfig = (): Config => ({
  failOn: 'error',
  rules: {},
  thresholds: { ...DEFAULT_THRESHOLDS },
  ignore: [],
  headers: {},
  crawl: {},
  blockTrackers: [],
});

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isFailOn(value: unknown): value is FailOn {
  return value === 'never' || SEVERITIES.includes(value as Severity);
}

/** "stats.example.com" and "https://stats.example.com" mean the whole host: as they are, they would match nothing. */
function trackerPatterns(value: string): string[] {
  const pattern = value.trim();
  if (pattern.startsWith('*')) return [pattern];
  if (pattern.startsWith('/')) return [`*://*${pattern}`];
  const [scheme = '', address = ''] = pattern.includes('://') ? pattern.split(/(?<=:\/\/)/, 2) : ['', pattern];
  const isHost = !/[/*]/.test(address.replace(/\/$/, ''));
  const full = isHost ? `${address.replace(/\/$/, '')}/*` : address;
  return scheme ? [`${scheme}${full}`] : [`*://${full}`, `*://*.${full}`];
}

/** Loads `seobear.config.json`, or the given file. `knownRules` catches typos in rule names. */
export function loadConfig(file: string | undefined, knownRules: ReadonlySet<string>, cwd = process.cwd()): Config {
  const path = resolve(cwd, file ?? CONFIG_FILE);
  if (!existsSync(path)) {
    if (file) throw new UsageError(`Config file not found: ${file}`);
    return defaultConfig();
  }
  const fail = (message: string): never => {
    throw new UsageError(`${file ?? CONFIG_FILE}: ${message}`);
  };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return fail(`invalid JSON (${(error as Error).message})`);
  }
  if (!isObject(raw)) return fail('expected an object');
  const unknownKey = Object.keys(raw).find((k) => !KEYS.includes(k));
  if (unknownKey) return fail(`unknown option "${unknownKey}"`);

  const config = defaultConfig();
  if (raw.failOn !== undefined) {
    if (!isFailOn(raw.failOn)) return fail(`failOn must be one of ${SEVERITIES.join(', ')}, never`);
    config.failOn = raw.failOn;
  }
  if (raw.rules !== undefined) {
    if (!isObject(raw.rules)) return fail('rules must be an object');
    for (const [id, level] of Object.entries(raw.rules)) {
      if (!knownRules.has(id)) return fail(`unknown rule "${id}" (see "seobear rules")`);
      if (level !== 'off' && !SEVERITIES.includes(level as Severity)) {
        return fail(`rule "${id}" must be off, error, warning or info`);
      }
      config.rules[id] = level as Severity | 'off';
    }
  }
  if (raw.thresholds !== undefined) {
    if (!isObject(raw.thresholds)) return fail('thresholds must be an object');
    for (const [key, value] of Object.entries(raw.thresholds)) {
      if (!Object.hasOwn(DEFAULT_THRESHOLDS, key)) return fail(`unknown threshold "${key}"`);
      if (typeof value !== 'number' || value < 0) return fail(`threshold "${key}" must be a positive number`);
      // Any two texts of the same language share many words.
      if (key === 'nearDuplicatePercent' && (value < 50 || value > 100)) return fail(`threshold "${key}" must be from 50 to 100`);
      config.thresholds[key as keyof Thresholds] = value;
    }
  }
  if (raw.ignore !== undefined) {
    if (!Array.isArray(raw.ignore)) return fail('ignore must be an array');
    for (const entry of raw.ignore) {
      // Strict: an entry read partly would hide more than what was asked.
      const fields = isObject(entry) ? Object.entries(entry) : [];
      if (!fields.length || fields.some(([key, value]) => !['rule', 'url'].includes(key) || typeof value !== 'string')) {
        return fail(`each ignore entry needs a "rule" and/or a "url", and nothing else: ${JSON.stringify(entry)}`);
      }
      const ignored = entry as Config['ignore'][number];
      if (ignored.rule !== undefined && !knownRules.has(ignored.rule)) return fail(`ignore: unknown rule "${ignored.rule}" (see "seobear rules")`);
      config.ignore.push(ignored);
    }
  }
  if (raw.headers !== undefined) {
    if (!isObject(raw.headers)) return fail('headers must be an object');
    for (const [name, value] of Object.entries(raw.headers)) {
      if (typeof value !== 'string') return fail(`header "${name}" must be a string`);
      // Secrets stay out of the file: "Bearer ${PREVIEW_TOKEN}".
      config.headers[name] = value.replace(/\$\{(\w+)\}/g, (_, variable: string) => {
        const resolved = process.env[variable];
        if (resolved === undefined) return fail(`environment variable ${variable} is not set`);
        return resolved;
      });
    }
  }
  if (raw.blockTrackers !== undefined) {
    if (!Array.isArray(raw.blockTrackers) || raw.blockTrackers.some((v) => typeof v !== 'string' || !v.trim())) {
      return fail('blockTrackers must be a list of URL patterns');
    }
    config.blockTrackers = raw.blockTrackers.flatMap(trackerPatterns);
  }
  if (raw.crawl !== undefined) {
    if (!isObject(raw.crawl)) return fail('crawl must be an object');
    for (const [key, value] of Object.entries(raw.crawl)) {
      if (CRAWL_NUMBERS.includes(key)) {
        if (!Number.isInteger(value) || (value as number) < 0) return fail(`crawl.${key} must be a positive integer`);
      } else if (CRAWL_LISTS.includes(key)) {
        if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return fail(`crawl.${key} must be a list of URL patterns`);
      } else if (key === 'sample') {
        if (typeof value !== 'boolean') return fail('crawl.sample must be true or false');
      } else {
        return fail(`unknown option "crawl.${key}"`);
      }
    }
    config.crawl = raw.crawl;
  }
  return config;
}

/** `*` matches anything; the rest is literal. */
export function matchesPattern(pattern: string, value: string): boolean {
  const [first = '', ...parts] = pattern.split('*');
  const last = parts.pop();
  if (last === undefined) return pattern === value;
  if (!value.startsWith(first)) return false;
  let position = first.length;
  for (const part of parts) {
    const index = value.indexOf(part, position);
    if (index === -1) return false;
    position = index + part.length;
  }
  return value.length - last.length >= position && value.endsWith(last);
}
