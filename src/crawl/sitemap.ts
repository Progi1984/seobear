import { gunzipSync } from 'node:zlib';
import type { HttpClient } from '../http/client';
import { absoluteUrl } from '../page/parse';

export interface SitemapResult {
  /** Sitemap files that were read. */
  files: string[];
  urls: string[];
  errors: { url: string; message: string }[];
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

export function parseSitemap(source: string): { type: 'index' | 'urlset' | 'invalid'; locations: string[] } {
  const xml = simplifyXml(source);
  const type = /<sitemapindex[\s>]/i.test(xml) ? 'index' : /<urlset[\s>]/i.test(xml) ? 'urlset' : 'invalid';
  // <image:loc> and <video:...> entries are not pages.
  return { type, locations: readLocations(xml) };
}

/** Reads sitemaps, following sitemap indexes. A missing default sitemap is not an error. */
export async function readSitemaps(client: HttpClient, declared: string[], origin: string): Promise<SitemapResult> {
  const result: SitemapResult = { files: [], urls: [], errors: [] };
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
        if (!isGuess) fail(`The sitemap answers ${response.status}`);
        continue;
      }
      let { body } = response;
      if (body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body, { maxOutputLength: MAX_UNZIPPED_BYTES });
      const { type, locations } = parseSitemap(body.toString('utf8'));
      if (type === 'invalid') {
        // Many sites answer every URL with an HTML page: that is no sitemap at all.
        if (!isGuess) fail('Not a valid XML sitemap');
        continue;
      }
      result.files.push(url);
      if (response.truncated) fail('The sitemap is too large and was only partly read');
      if (locations.length > MAX_URLS_PER_FILE) fail(`${locations.length} URLs (limit ${MAX_URLS_PER_FILE})`);
      if (type === 'index') queue.push(...locations);
      else {
        for (const location of locations) {
          const absolute = /^https?:/i.test(location) ? absoluteUrl(location, origin) : undefined;
          if (absolute) urls.add(absolute);
          else fail(`Invalid URL in sitemap: ${location}`);
        }
      }
    } catch (error) {
      if (!isGuess) fail((error as Error).message);
    }
  }
  result.urls = [...urls];
  return result;
}
