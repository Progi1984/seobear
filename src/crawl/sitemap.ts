import { gunzipSync, gzipSync } from 'node:zlib';
import type { HttpClient } from '../http/client';
import { absoluteUrl, type Hreflang } from '../page/parse';
import { isDate } from '../page/schema';

export interface SitemapResult {
  /** Sitemap files that were read. */
  files: string[];
  urls: string[];
  errors: { url: string; message: string }[];
  /** Files that exist, but could not be read this time or not to the end. */
  unread: string[];
  /** Alternate versions of the pages asked for, by page URL. */
  hreflangsOf: (pages: Iterable<string>) => Map<string, Hreflang[]>;
  lastmod: {
    /** URLs with a valid date. */
    dated: number;
    /** Different days among them. */
    days: Set<string>;
    invalid: { file: string; url: string; value: string }[];
  };
}

const MAX_FILES = 200;
const MAX_URLS_PER_FILE = 50_000;
const MAX_UNZIPPED_BYTES = 60 * 1024 * 1024;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(raw: string): string {
  const text = raw.trim();
  if (text.startsWith('<![CDATA[') && text.endsWith(']]>')) return text.slice(9, -3).trim();
  return text
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (entity, decimal?: string, hex?: string, name?: string) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? entity;
      const code = decimal ? Number(decimal) : parseInt(hex ?? '', 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    })
    .trim();
}

/** Removes comments, and the prefix of a sitemap that writes <sm:url> for <url>. */
export function simplifyXml(xml: string): string {
  const parts: string[] = [];
  let from = 0;
  for (let open = xml.indexOf('<!--'); open !== -1; open = xml.indexOf('<!--', from)) {
    parts.push(xml.slice(from, open));
    const close = xml.indexOf('-->', open + 4);
    from = close === -1 ? xml.length : close + 3;
  }
  const text = parts.join('') + xml.slice(from);
  const prefix = /<([\w-]{1,50}):(?:urlset|sitemapindex)[\s>]/i.exec(text)?.[1];
  return prefix ? text.replaceAll(`<${prefix}:`, '<').replaceAll(`</${prefix}:`, '</') : text;
}

/** Texts of the <loc> tags. An unclosed tag ends the search: a hostile file must not be read again and again. */
function readLocations(xml: string): string[] {
  const found: string[] = [];
  const open = /<loc\s*>/gi;
  const close = /<\/loc\s*>/gi;
  for (let start = open.exec(xml); start; start = open.exec(xml)) {
    close.lastIndex = open.lastIndex;
    const end = close.exec(xml);
    if (!end) break;
    found.push(decodeXml(xml.slice(open.lastIndex, end.index)));
    open.lastIndex = close.lastIndex;
  }
  return found.filter(Boolean);
}

interface Entry {
  location: string;
  lastmod?: string;
  hreflangs: { lang: string; href: string }[];
}

const attributesOf = (tag: string) =>
  Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1]!.toLowerCase(), decodeXml(m[2] ?? m[3] ?? '')]));

/** Details of each <url>. Alternate versions are slow to read: only for the locations that need them. */
export function parseEntries(xml: string, needsHreflangs: (location: string) => boolean = () => true): Entry[] {
  return simplifyXml(xml).split(/<url(?=[\s>])/i).slice(1).flatMap((part) => {
    const location = decodeXml(/<loc\s*>([^<]*(?:<!\[CDATA\[[^<]*)?)<\/loc\s*>/i.exec(part)?.[1] ?? '');
    if (!location) return [];
    const lastmod = /<lastmod\s*>([^<]*)</i.exec(part)?.[1]?.trim();
    const links = needsHreflangs(location) ? [...part.matchAll(/<(?:\w+:)?link\s([^<>]{0,5000})>/gi)] : [];
    const hreflangs = links.flatMap((m) => {
      const { rel, hreflang, href } = attributesOf(m[1] ?? '');
      return rel?.toLowerCase() === 'alternate' && hreflang && href !== undefined ? [{ lang: hreflang, href }] : [];
    });
    return [{ location, hreflangs, ...(lastmod ? { lastmod } : {}) }];
  });
}

/** W3C date: a time needs its time zone. */
const W3C_DATE = /^\d{4}(-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?)?)?$/;
const DAY_MS = 86_400_000;

/** Day of a valid date, which cannot be in the future. */
export function lastmodDay(value: string, now = Date.now()): string | undefined {
  const time = W3C_DATE.test(value) && isDate(value) ? Date.parse(value) : NaN;
  // One day of margin for time zones.
  return Number.isNaN(time) || time > now + DAY_MS ? undefined : new Date(time).toISOString().slice(0, 10);
}

export function parseSitemap(source: string): { type: 'index' | 'urlset' | 'invalid'; locations: string[] } {
  const xml = simplifyXml(source);
  const type = /<sitemapindex[\s>]/i.test(xml) ? 'index' : /<urlset[\s>]/i.test(xml) ? 'urlset' : 'invalid';
  // <image:loc> and <video:...> entries are not pages.
  return { type, locations: readLocations(xml) };
}

/**
 * A sitemap with sixty languages per page weighs hundreds of megabytes, for a few
 * crawled pages: files are kept compressed until these pages are known.
 */
class HreflangArchive {
  private readonly files: Buffer[] = [];
  /** Nearly always one file: a list for each of 200,000 pages would be heavy. */
  private readonly filesOf = new Map<string, number | number[]>();

  constructor(private readonly origin: string) {}

  add(xml: Buffer, pages: string[]): void {
    const index = this.files.length;
    for (const page of new Set(pages)) {
      const others = this.filesOf.get(page);
      this.filesOf.set(page, others === undefined ? index : [others, index].flat());
    }
    this.files.push(gzipSync(xml, { level: 1 }));
  }

  read(pages: Iterable<string>): Map<string, Hreflang[]> {
    const wanted = new Set(pages);
    const found = new Map<string, Hreflang[]>();
    const absolute = (url: string) => (/^https?:/i.test(url) ? (absoluteUrl(url, this.origin) ?? '') : '');
    for (const index of new Set([...wanted].flatMap((page) => this.filesOf.get(page) ?? []))) {
      const xml = gunzipSync(this.files[index]!).toString('utf8');
      for (const { location, hreflangs } of parseEntries(xml, (l) => wanted.has(absolute(l)))) {
        if (!hreflangs.length) continue;
        const known = found.get(absolute(location)) ?? [];
        found.set(absolute(location), [...known, ...hreflangs.map(({ lang, href }) => ({ lang, url: absolute(href) }))]);
      }
    }
    return found;
  }
}

/** Reads sitemaps, following sitemap indexes. A missing default sitemap is not an error. */
export async function readSitemaps(client: HttpClient, declared: string[], origin: string): Promise<SitemapResult> {
  const result: SitemapResult = { files: [], urls: [], errors: [], unread: [], hreflangsOf: (pages) => archive.read(pages), lastmod: { dated: 0, days: new Set(), invalid: [] } };
  const archive = new HreflangArchive(origin);
  const urls = new Set<string>();
  const seen = new Set<string>();
  const guessed = `${origin}/sitemap.xml`;
  const queue = declared.length ? [...declared] : [guessed];

  while (queue.length && seen.size < MAX_FILES) {
    const url = absoluteUrl(queue.shift()!, origin);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const fail = (message: string) => result.errors.push({ url, message });
    const isGuess = !declared.length && url === guessed;
    try {
      const response = await client.request(url, { maxBytes: MAX_UNZIPPED_BYTES });
      if (response.status !== 200) {
        if (![404, 410].includes(response.status)) result.unread.push(url);
        if (!isGuess) fail(`The sitemap answers ${response.status}`);
        continue;
      }
      let { body } = response;
      if (body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body, { maxOutputLength: MAX_UNZIPPED_BYTES });
      const xml = body.toString('utf8');
      const { type, locations } = parseSitemap(xml);
      if (type === 'invalid') {
        // Many sites answer every URL with an HTML page: that is no sitemap at all.
        if (!isGuess) fail('Not a valid XML sitemap');
        continue;
      }
      result.files.push(url);
      if (response.truncated) {
        result.unread.push(url);
        fail('The sitemap is too large and was only partly read');
      }
      if (locations.length > MAX_URLS_PER_FILE) fail(`${locations.length} URLs (limit ${MAX_URLS_PER_FILE})`);
      if (type === 'index') queue.push(...locations);
      else {
        for (const location of locations) {
          const absolute = /^https?:/i.test(location) ? absoluteUrl(location, origin) : undefined;
          if (absolute) urls.add(absolute);
          else fail(`Invalid URL in sitemap: ${location}`);
        }
        const pages: string[] = [];
        for (const { location, lastmod } of parseEntries(xml, () => false)) {
          const page = absoluteUrl(location, origin);
          if (!page) continue;
          pages.push(page);
          if (lastmod) {
            const day = lastmodDay(lastmod);
            if (day) {
              result.lastmod.dated++;
              result.lastmod.days.add(day);
            } else result.lastmod.invalid.push({ file: url, url: page, value: lastmod.slice(0, 40) });
          }
        }
        if (/\shreflang\s*=/i.test(xml)) archive.add(body, pages);
      }
    } catch (error) {
      result.unread.push(url);
      if (!isGuess) fail((error as Error).message);
    }
  }
  result.urls = [...urls];
  return result;
}
