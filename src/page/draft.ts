import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { marked } from 'marked';
import { UsageError } from '../utils/target';
import { frontMatter } from './frontMatter';
import { parsePage, type Page } from './parse';

/** Articles that are not published yet: Markdown or HTML files. */
export interface Draft {
  file: string;
  page: Page;
  /** `keyword` of the front matter. */
  keyword?: string;
}

/** Relative links and images need a base; it never shows in reports. */
const ORIGIN = 'https://draft.invalid';
const FOLDER = '-draft-';
const DEPTH = 20;
const BASE = `${ORIGIN}/${`${FOLDER}/`.repeat(DEPTH)}`;
const DRAFT = /\.(mdx?|markdown|html?)$/i;
const EXPECTED = '.md, .mdx or .html';

/** Links to nowhere are kept: they are reported when they are read. */
function isFolder(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Files to read for an argument, or undefined when it is a URL. */
export function draftFiles(target: string): string[] | undefined {
  if (/^https?:\/\//i.test(target)) return undefined;
  const stat = statSync(target, { throwIfNoEntry: false });
  if (stat?.isDirectory()) {
    const files = readdirSync(target, { recursive: true, encoding: 'utf8' })
      .filter((f) => DRAFT.test(f) && !f.split(/[\\/]/).some((part) => part.startsWith('.') || part === 'node_modules'))
      .map((f) => join(target, f))
      .filter((f) => !isFolder(f))
      .sort();
    if (!files.length) throw new UsageError(`No ${EXPECTED} file in ${target}`);
    return files;
  }
  if (stat) {
    if (!DRAFT.test(target)) throw new UsageError(`Unknown extension for ${target}: expected ${EXPECTED}`);
    return [target];
  }
  // "post.md" could be a domain name: a missing file is far more likely.
  if (DRAFT.test(target)) throw new UsageError(`File not found: ${target} (start with https:// for a URL)`);
  return undefined;
}

/** Removes what is between two markers. A lone marker is a text like another. */
function strip(text: string, open: string, close: string, crossesParagraphs = false): string {
  const kept: string[] = [];
  let position = 0;
  let end = -1;
  let paragraph = -1;
  for (let start = text.indexOf(open); start >= 0; start = text.indexOf(open, Math.max(start + open.length, position))) {
    // Searched again only once passed: a file full of markers must stay fast.
    if (end < start + open.length) end = text.indexOf(close, start + open.length);
    if (end < 0) break;
    if (paragraph < start) paragraph = text.indexOf('\n\n', start);
    if (paragraph < 0) paragraph = Infinity;
    if (end > paragraph && !crossesParagraphs) continue;
    kept.push(text.slice(position, start));
    position = end + close.length;
  }
  return kept.join('') + text.slice(position);
}

/** MDX is Markdown with components and JavaScript. */
function withoutJsx(source: string): string {
  let isCode = false;
  let previous = '';
  const lines = strip(source, '{/*', '*/}', true).split('\n').filter((line) => {
    // Imports and exports are paragraphs of their own.
    isCode = Boolean(line.trim()) && (isCode || (!previous.trim() && /^(import|export)\s/.test(line)));
    previous = line;
    return !isCode;
  });
  return lines.join('\n')
    .replace(/<[A-Z][\w.]*(\s[^<>]*)?\/>/g, '')
    // The content of a component is Markdown, which HTML blocks are not.
    .replace(/^[ \t]*(<\/?[A-Z][^<>\n]*>)[ \t]*$/gm, '\n$1\n');
}

function markdownToHtml(source: string, isMdx: boolean): string {
  // Template tags of Jekyll, Hugo or Eleventy, and markers of GitHub notes, are not text.
  const text = strip(strip(isMdx ? withoutJsx(source) : source, '{%', '%}'), '{{', '}}').replace(/^([ \t]*>[ \t]*)\[!\w+\][+-]?/gm, '$1');
  return marked.parse(text, { async: false });
}

/** Address of a draft as it is written: "/a.png", "../a.png" and "a.png" are three files. */
function asWritten(url: string): string {
  if (!url.startsWith(`${ORIGIN}/`)) return url;
  if (url.startsWith(BASE)) return url.slice(BASE.length) || '#';
  let path = url.slice(ORIGIN.length + 1);
  let depth = 0;
  for (; path.startsWith(`${FOLDER}/`); depth++) path = path.slice(FOLDER.length + 1);
  return depth ? `${'../'.repeat(DEPTH - depth)}${path}` : `/${path}`;
}

export function readDraft(file: string): Draft {
  const { fields, body } = frontMatter(readFileSync(file, 'utf8'));
  const isMarkdown = /\.(mdx?|markdown)$/i.test(file);
  const html = isMarkdown ? markdownToHtml(body, /x$/i.test(file)) : body;
  const page = parsePage({
    requestedUrl: BASE, url: BASE, status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(html), truncated: false, redirects: [], timeMs: 0,
  });
  const h1 = page.headings.find((h) => h.level === 1)?.text;
  const title = fields.title ?? page.titles[0] ?? h1;
  return {
    file,
    keyword: fields.keyword,
    page: {
      ...page,
      url: file,
      titles: title ? [title] : [],
      descriptions: fields.description ? [fields.description] : page.descriptions,
      lang: fields.lang ?? fields.language ?? fields.locale ?? page.lang,
      links: page.links.map((l) => ({ ...l, url: asWritten(l.url) })),
      // ![](photo.png) is a forgotten text rather than a decorative image.
      images: page.images.map((i) => ({ ...i, src: asWritten(i.src), alt: isMarkdown && !i.alt ? null : i.alt })),
    },
  };
}
