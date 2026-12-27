import { createHash } from 'node:crypto';
import type { Hop, HttpResult } from '../http/client';
import { readControls, type Controls } from './controls';
import { attr, BOILERPLATE, childrenOf, descendants, HIDDEN, iconLabel, INLINE, isConcealed, isElement, isSkipped, parseHtml, textOf, type Element, type Node } from './dom';

export interface Link {
  url: string;
  text: string;
  rel: string[];
  /** In the text of the page, rather than in a menu or a footer. */
  inContent: boolean;
}
export interface Image {
  src: string;
  /** null when the attribute is missing; an empty alt marks a decorative image. */
  alt: string | null;
  hasSize: boolean;
  /** Several sizes to choose from: srcset, or the sources of a <picture>. */
  responsive: boolean;
  /** Also offered in WebP or AVIF by a <picture>. */
  hasModernSource: boolean;
  /** In the text of the page, rather than in a menu or a footer. */
  inContent: boolean;
}
/** Piece of the main content, in reading order. */
export interface Block {
  type: 'heading' | 'paragraph' | 'list' | 'table';
  /** Of headings only. */
  level?: number;
  text: string;
  /** Has a link that may be a source. */
  linked?: boolean;
}
export interface JsonLd {
  items: Record<string, unknown>[];
  error?: string;
}

export interface Hreflang {
  lang: string;
  url: string;
}
/** What the server sent, before JavaScript ran. */
export interface ServerHtml {
  words: number;
  title?: string;
  canonical?: string;
  noindex: boolean;
  schemaTypes: string[];
}

export interface Page {
  requestedUrl: string;
  url: string;
  status: number;
  headers: Record<string, string>;
  redirects: Hop[];
  /** Target of a redirect that was not followed: this is not the page behind it. */
  refusedRedirect?: string;
  timeMs: number;
  bytes: number;
  isHtml: boolean;
  titles: string[];
  descriptions: string[];
  noindex: boolean;
  nofollow: boolean;
  /** Raw canonical values, from the HTML and the Link header. */
  canonicals: string[];
  /** Absolute canonical URL, when there is a valid one. */
  canonical?: string;
  /** From the HTML and the Link header; a crawl adds those of the sitemap. */
  hreflangs: Hreflang[];
  headings: { level: number; text: string }[];
  lang?: string;
  viewport?: string;
  charset?: string;
  metaRefresh?: string;
  links: Link[];
  images: Image[];
  /** First large image of the content, when little text comes before it: probably the main one on screen. */
  mainImage?: { src: string; lazy: boolean };
  controls: Controls;
  /** Scripts, stylesheets, frames and media loaded by the page. */
  resources: string[];
  /** Images listed in srcset: the browser loads one of them. */
  imageCandidates: string[];
  jsonLd: JsonLd[];
  /** Types described with microdata or RDFa attributes, once for each item. */
  markupTypes: string[];
  /** Values of these attributes that tell who publishes the page and when. Comments and reviews are left out. */
  markupProps: Record<'author' | 'datePublished' | 'dateModified' | 'sameAs', string[]>;
  /** Every named meta tag, by lowercase name or property. */
  meta: Record<string, string>;
  openGraph: Record<string, string>;
  twitter: Record<string, string>;
  text: string;
  wordCount: number;
  /** Text without menus, headers, footers and forms. */
  mainText: string;
  /** Same, also without the text of links and headings: where a link could be added. A "|" separates its blocks. */
  linkableText: string;
  blocks: Block[];
  /** Dates of the <time> tags of the content, without those of comments and related pages. */
  times: string[];
  /** Link with rel="author". */
  hasAuthorLink: boolean;
  contentHash: string;
  /** Only when the page was rendered in a browser. */
  server?: ServerHtml;
  /** Why the browser could not render the page: this is then the HTML sent by the server. */
  renderError?: string;
}

const NOT_LINKABLE = ['a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'code'];

const clean = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

export function absoluteUrl(href: string, base: string): string | undefined {
  try {
    const url = new URL(href.trim(), base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

/** Alternate versions given by the Link header. */
function headerHreflangs(header: string, base: string): Hreflang[] {
  return header.split(/,(?=\s*<)/).flatMap((entry) => {
    const target = /^\s*<([^>]*)>/.exec(entry)?.[1];
    const lang = /;\s*hreflang\s*=\s*"?([^";\s]+)/i.exec(entry)?.[1];
    const isAlternate = /;\s*rel\s*=\s*(?:"[^"]*\balternate\b[^"]*"|alternate\b)/i.test(entry);
    return target !== undefined && lang && isAlternate ? [{ lang, url: absoluteUrl(target, base) ?? '' }] : [];
  });
}

const VALUE_DIRECTIVES = /^(max-snippet|max-image-preview|max-video-preview|unavailable_after)$/;
const SEARCH_AGENTS = /^(googlebot|bingbot|robots)$/;

/** Reads robots directives that apply to every engine, Googlebot or Bingbot. */
export function robotsDirectives(value: string): Set<string> {
  const directives = new Set<string>();
  let applies = true;
  for (const part of value.toLowerCase().split(',')) {
    let token = part.trim();
    const [, agent, directive = ''] = /^([\w-]+)\s*:\s*(.*)$/.exec(token) ?? [];
    if (agent && !VALUE_DIRECTIVES.test(agent)) {
      applies = SEARCH_AGENTS.test(agent);
      token = directive;
    }
    if (applies && token) directives.add(token);
  }
  if (directives.has('none')) directives.add('noindex').add('nofollow');
  return directives;
}

function decode(result: HttpResult): string {
  const head = result.body.subarray(0, 2048).toString('latin1');
  const label =
    /charset=["']?([\w-]+)/i.exec(result.headers['content-type'] ?? '')?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(label).decode(result.body);
  } catch {
    return result.body.toString('utf8');
  }
}

/**
 * Pieces to give to Intl.Segmenter: Node.js 20 copies the whole text for each
 * segment. They do not cut a word, except in very long texts without spaces.
 */
export function* pieces(text: string, size: number): Generator<string> {
  for (let start = 0; start < text.length;) {
    const space = /\s/.exec(text.slice(start + size, start + 2 * size));
    const end = start + size + (space?.index ?? size);
    yield text.slice(start, end);
    start = end;
  }
}

export function countWords(text: string): number {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  let count = 0;
  for (const piece of pieces(text, 2000)) {
    for (const segment of segmenter.segment(piece)) if (segment.isWordLike) count++;
  }
  return count;
}

/** "https://schema.org/Product", "schema:Product" or "Product". */
const schemaNames = (value = '') => value.split(/\s+/).flatMap((v) => /^(?:https?:\/\/(?:www\.)?schema\.org\/|schema:)?([A-Z]\w+)$/.exec(v)?.[1] ?? []);

const isInside = (el: Element, test: (parent: Element) => boolean): boolean => {
  for (let parent = el.parentNode; parent; parent = 'parentNode' in parent ? parent.parentNode : null) {
    if (isElement(parent) && test(parent)) return true;
  }
  return false;
};
/** Comments, reviews and links to other pages: their authors and dates are not those of the page. */
const isAside = (el: Element): boolean =>
  ['nav', 'aside', 'footer'].includes(el.tagName) && !(el.tagName === 'footer' && isInside(el, (parent) => parent.tagName === 'article')) ||
  [...schemaNames(attr(el, 'itemtype')), ...schemaNames(attr(el, 'typeof'))].some((type) => /^(Comment|UserComments|Review|UserReview)$/.test(type)) ||
  // Classes of the whole page say what it has, not what it is.
  !['html', 'body', 'main'].includes(el.tagName) && /(^|[\s_-])(comments?|commentlist|respond|related|recommended|recommendations|similar)([\s_-]|$)/i.test(`${attr(el, 'class') ?? ''} ${attr(el, 'id') ?? ''}`);

function parseJsonLd(raw: string): JsonLd {
  try {
    const data: unknown = JSON.parse(raw);
    const items = (Array.isArray(data) ? (data as unknown[]) : [data]).flatMap((item) => {
      if (typeof item !== 'object' || item === null) return [];
      const graph = (item as Record<string, unknown>)['@graph'];
      return Array.isArray(graph) ? (graph as unknown[]).filter((g) => typeof g === 'object' && g !== null) : [item];
    });
    return { items: items as Record<string, unknown>[] };
  } catch (error) {
    return { items: [], error: (error as Error).message };
  }
}

/** URLs of a srcset attribute: `a.png 1x, b.png 2x`. */
const srcsetUrls = (srcset: string) => [...srcset.matchAll(/([^\s,](?:\S*[^\s,])?)(?:\s+[^,]*)?(?:,|$)/g)].map((m) => m[1]!);

const BLOCK_TYPES: Record<string, Block['type']> = { p: 'paragraph', blockquote: 'paragraph', ul: 'list', ol: 'list', dl: 'list', table: 'table' };

/** Not text to read, or not part of a sentence. */
const NOT_A_BLOCK = [...HIDDEN, 'pre', 'figcaption', 'textarea', 'iframe', 'video', 'audio', 'object'];
/** Do not cut the sentence around them. */
const IN_TEXT: ReadonlySet<string> = new Set([...INLINE, 'img', 'picture', 'source', 'label']);
/** Text outside of a paragraph must look like a sentence: dates and labels are often in a <div> too. */
const isSentence = (text: string) => /\p{L}/u.test(text) && (/[.!?…:。！？]["”»)]?$/.test(text) || countWords(text) >= 10);
/** Lists of sections and layout tables only hold other blocks. */
const isLayout = (el: Element) =>
  /^(presentation|none)$/.test(attr(el, 'role') ?? '') || descendants(el).some((d) => /^(h[1-6]|table)$/.test(d.tagName));

/** A link to another page or to a note, rather than to the top of the page or to a mail box. */
function isSourceLink(el: Element): boolean {
  if (el.tagName !== 'a') return false;
  const href = attr(el, 'href')?.trim() ?? '';
  if (href.startsWith('#')) return /^#.*(fn|note|ref|source|cit|bib)/i.test(href) || /^[[(]?\d+[\])]?$/.test(textOf(el).trim());
  return href !== '' && !/^(mailto|tel|javascript|sms):/i.test(href);
}

function readBlocks(root: Element, skip: ReadonlySet<string>): Block[] {
  const ignored = new Set([...skip, ...NOT_A_BLOCK]);
  const blocks: Block[] = [];
  let loose = '';
  let isAfterBreak = false;
  let looseLink = false;
  const flush = () => {
    const text = clean(loose);
    if (isSentence(text)) blocks.push({ type: 'paragraph', text, ...(looseLink ? { linked: true } : {}) });
    loose = '';
    looseLink = false;
  };
  // null marks the end of a container.
  const stack: (Node | null)[] = [...childrenOf(root)].reverse();
  while (stack.length) {
    const node = stack.pop() as Node | null;
    if (node === null) flush();
    else if (node.nodeName === '#text' && 'value' in node) {
      loose += node.value;
      if (node.value.trim()) isAfterBreak = false;
    }
    if (node === null || !isElement(node)) continue;
    const tag = node.tagName;
    const level = /^h[1-6]$/.test(tag) ? Number(tag[1]) : undefined;
    const type = level ? 'heading' : Object.hasOwn(BLOCK_TYPES, tag) ? BLOCK_TYPES[tag] : undefined;
    if (isSkipped(node, ignored)) {
      flush();
    } else if (tag === 'br') {
      // Two of them often stand for a new paragraph.
      if (isAfterBreak) flush();
      else loose += ' ';
      isAfterBreak = true;
    } else if (type && !((type === 'list' || type === 'table') && isLayout(node))) {
      flush();
      // Paragraphs of a list or a table are part of it.
      const text = clean(textOf(node));
      if (text) blocks.push({ type, text, ...(level ? { level } : {}), ...(descendants(node).some(isSourceLink) ? { linked: true } : {}) });
    } else {
      looseLink ||= isSourceLink(node);
      if (!IN_TEXT.has(tag)) {
        flush();
        stack.push(null);
      }
      const children = childrenOf(node);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    }
  }
  flush();
  return blocks;
}

/** Words that may come before the main image. */
const WORDS_ABOVE = 60;
/** Smaller images are icons, logos and portraits. */
const MIN_MAIN_WIDTH = 250;

/** Undefined when an image that comes first may be the main one, but does not tell its size. */
function findMainImage(root: Element): Element | undefined {
  // Without <main>, the header is the one of the site, with its logo.
  const skip = new Set([...HIDDEN, 'nav', ...(root.tagName === 'body' ? ['header', 'footer', 'aside'] : [])]);
  let words = 0;
  const stack: Node[] = [...childrenOf(root)].reverse();
  while (stack.length && words <= WORDS_ABOVE) {
    const node = stack.pop()!;
    if (node.nodeName === '#text' && 'value' in node) words += countWords(node.value);
    if (!isElement(node) || isSkipped(node, skip) || isConcealed(node)) continue;
    if (node.tagName === 'img') {
      const width = attr(node, 'width')?.trim() ?? '';
      const isIcon = /\.svg([?#]|$)|^data:image\/svg/i.test(attr(node, 'src') ?? '');
      if (/^\d+(\.\d+)?(px)?$/.test(width)) {
        if (Number.parseFloat(width) >= MIN_MAIN_WIDTH) return node;
      } else if (!isIcon) return undefined;
    }
    stack.push(...[...childrenOf(node)].reverse());
  }
  return undefined;
}

/** Extracts everything the rules need. `renderedHtml` replaces the body after JavaScript rendering. */
export function parsePage(result: HttpResult, renderedHtml?: string): Page {
  const contentType = result.headers['content-type'] ?? '';
  const isHtml = renderedHtml !== undefined || /html/i.test(contentType) || (!contentType && result.body.length > 0);
  const { elements, body } = parseHtml(isHtml ? (renderedHtml ?? decode(result)) : '');
  const byTag = (...tags: string[]) => elements.filter((el) => tags.includes(el.tagName));
  const values = (els: Element[], name: string) => els.map((el) => clean(attr(el, name))).filter(Boolean);
  const hasRel = (el: Element, rel: string) => (attr(el, 'rel') ?? '').toLowerCase().split(/\s+/).includes(rel);

  const base = absoluteUrl(values(byTag('base'), 'href')[0] ?? '', result.url) ?? result.url;
  const metas = byTag('meta');
  const linkTags = byTag('link');
  const meta = (name: string) => values(metas.filter((el) => attr(el, 'name')?.toLowerCase() === name), 'content');
  const httpEquiv = (name: string) => values(metas.filter((el) => attr(el, 'http-equiv')?.toLowerCase() === name), 'content');
  /** Alternative text of the first described image inside an element. */
  const imageAlt = (el: Element) => clean(attr(descendants(el).find((d) => d.tagName === 'img' && attr(d, 'alt')), 'alt'));

  const byId = new Map(elements.map((el) => [attr(el, 'id'), el]));
  const labelledBy = (el: Element) =>
    clean((attr(el, 'aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
      .map((id) => byId.get(id)).map((e) => (e ? textOf(e) : '')).join(' '));

  const directives = new Set(
    [...meta('robots'), ...meta('googlebot'), ...meta('bingbot'), ...(result.headers['x-robots-tag'] ?? '').split('\n')].flatMap((v) => [
      ...robotsDirectives(v),
    ]),
  );

  const declared = values(linkTags.filter((el) => hasRel(el, 'canonical')), 'href');
  const linkHeader = /<([^>]+)>\s*;[^,]*rel="?canonical"?/i.exec(result.headers.link ?? '')?.[1];
  if (linkHeader) declared.push(linkHeader);
  // Two ways to write the same URL are not a conflict.
  const canonicals: string[] = [];
  const known = new Set<string>();
  for (const canonical of declared) {
    const url = absoluteUrl(canonical, base) ?? canonical;
    if (!known.has(url)) canonicals.push(canonical);
    known.add(url);
  }

  const social = (attribute: string, prefix: string) => {
    const found: Record<string, string> = {};
    for (const el of metas) {
      const name = attr(el, attribute);
      if (name?.startsWith(prefix)) found[name.slice(prefix.length)] ??= clean(attr(el, 'content'));
    }
    return found;
  };

  // <main> when there is one: many sites do not mark their menus.
  const main = byTag('main')[0] ?? elements.find((el) => attr(el, 'role') === 'main') ?? body;
  // Some sites, often in ASP.NET, put the whole page in a form.
  const size = (el: Element) => clean(textOf(el)).length;
  const isInForm = main !== undefined && descendants(main).some((el) => el.tagName === 'form' && size(el) > size(main) / 2);
  const skip = isInForm ? new Set([...BOILERPLATE].filter((tag) => tag !== 'form')) : BOILERPLATE;
  const mainElements = new Set(main ? descendants(main, skip) : []);

  const metaByName: Record<string, string> = {};
  for (const el of metas) {
    const name = (attr(el, 'name') ?? attr(el, 'property'))?.toLowerCase();
    if (name) metaByName[name] ??= clean(attr(el, 'content'));
  }

  const links: Link[] = byTag('a').flatMap((el) => {
    const url = attr(el, 'href') === undefined ? undefined : absoluteUrl(attr(el, 'href')!, base);
    if (!url) return [];
    return {
      url,
      text: clean(textOf(el)) || clean(attr(el, 'aria-label')) || clean(attr(el, 'title')) || imageAlt(el) || clean(iconLabel(el)) || labelledBy(el),
      rel: (attr(el, 'rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean),
      inContent: mainElements.has(el),
    };
  });

  const imageUrl = (el: Element) => {
    const src = attr(el, 'src') ?? attr(el, 'data-src') ?? '';
    return !src.trim() || src.startsWith('data:') ? '' : (absoluteUrl(src, base) ?? '');
  };
  const images: Image[] = byTag('img').map((el) => {
    const parent = el.parentNode;
    const sources = parent && isElement(parent) && parent.tagName === 'picture' ? childrenOf(parent).filter(isElement).filter((n) => n.tagName === 'source') : [];
    const style = attr(el, 'style') ?? '';
    return {
      src: imageUrl(el),
      alt: attr(el, 'alt') ?? null,
      hasSize: Boolean((attr(el, 'width') && attr(el, 'height')) || /aspect-ratio|height\s*:/.test(style)),
      responsive: [el, ...sources].some((n) => Boolean(attr(n, 'srcset') ?? attr(n, 'data-srcset'))),
      hasModernSource: sources.some((n) => /webp|avif|jxl/i.test(`${attr(n, 'type') ?? ''} ${attr(n, 'srcset') ?? ''}`)),
      inContent: mainElements.has(el),
    };
  });

  const mainImage = main && findMainImage(main);

  const resources = [
    ...values(byTag('script', 'iframe', 'video', 'audio', 'source', 'embed'), 'src'),
    ...values(byTag('object'), 'data'),
    ...values(byTag('video'), 'poster'),
    ...values(linkTags.filter((el) => hasRel(el, 'stylesheet')), 'href'),
  ].flatMap((src) => absoluteUrl(src, base) ?? []);

  const imageCandidates = values(byTag('img', 'source'), 'srcset').flatMap(srcsetUrls).flatMap((src) => absoluteUrl(src, base) ?? []);

  const markupValues = (name: string) => elements
    .filter((el) => [attr(el, 'itemprop'), attr(el, 'property')?.replace(/^schema:/, '')].some((v) => v?.split(/\s+/).includes(name)) && !isInside(el, isAside))
    .map((el) => clean(attr(el, 'content') ?? attr(el, 'datetime') ?? attr(el, 'href') ?? textOf(el))).filter(Boolean);

  const jsonLd = byTag('script')
    .filter((el) => attr(el, 'type')?.toLowerCase() === 'application/ld+json')
    .map((el) => parseJsonLd(textOf(el, { raw: true })));
  const headings = byTag('h1', 'h2', 'h3', 'h4', 'h5', 'h6').map((el) => ({
    level: Number(el.tagName[1]),
    text: clean(textOf(el)) || imageAlt(el),
  }));
  const titles = byTag('title').map((el) => clean(textOf(el, { raw: true })));
  const text = body ? clean(textOf(body)) : '';

  return {
    requestedUrl: result.requestedUrl,
    url: result.url,
    status: result.status,
    headers: result.headers,
    redirects: result.redirects,
    ...(result.refusedRedirect ? { refusedRedirect: result.refusedRedirect } : {}),
    timeMs: result.timeMs,
    bytes: result.body.length,
    isHtml,
    titles: titles.length > 1 ? titles.filter(Boolean) : titles,
    descriptions: meta('description'),
    noindex: directives.has('noindex'),
    nofollow: directives.has('nofollow'),
    canonicals,
    canonical: canonicals[0] ? absoluteUrl(canonicals[0], base) : undefined,
    hreflangs: [
      ...linkTags
        .filter((el) => hasRel(el, 'alternate') && attr(el, 'hreflang') !== undefined)
        .map((el) => {
          // An empty address would be read as the page itself.
          const href = clean(attr(el, 'href'));
          return { lang: clean(attr(el, 'hreflang')), url: (href && absoluteUrl(href, base)) || '' };
        }),
      ...headerHreflangs(result.headers.link ?? '', result.url),
    ],
    headings,
    lang: clean(values(byTag('html'), 'lang')[0]) || undefined,
    viewport: meta('viewport')[0],
    charset:
      values(metas, 'charset')[0] ??
      /charset=([\w-]+)/i.exec(contentType + ' ' + httpEquiv('content-type').join(' '))?.[1],
    metaRefresh: httpEquiv('refresh')[0],
    links,
    images,
    ...(mainImage ? { mainImage: { src: imageUrl(mainImage), lazy: attr(mainImage, 'loading')?.toLowerCase() === 'lazy' } } : {}),
    controls: readControls(body),
    resources: [...new Set(resources)],
    imageCandidates: [...new Set(imageCandidates)],
    jsonLd,
    markupTypes: elements.flatMap((el) => [...schemaNames(attr(el, 'itemtype')), ...schemaNames(attr(el, 'typeof'))]),
    markupProps: { author: markupValues('author'), datePublished: markupValues('datePublished'), dateModified: markupValues('dateModified'), sameAs: markupValues('sameAs') },
    meta: metaByName,
    openGraph: social('property', 'og:'),
    twitter: { ...social('property', 'twitter:'), ...social('name', 'twitter:') },
    text,
    wordCount: countWords(text),
    mainText: main ? clean(textOf(main, { skip })) : '',
    linkableText: main ? clean(textOf(main, { skip: new Set([...skip, ...NOT_LINKABLE]), breaks: true })) : '',
    blocks: main ? readBlocks(main, skip) : [],
    // An article often has its date and author in its own <header>.
    times: main ? descendants(main).filter((el) => el.tagName === 'time' && !isInside(el, isAside)).map((el) => clean(attr(el, 'datetime') ?? textOf(el))).filter(Boolean) : [],
    hasAuthorLink: elements.some((el) => (el.tagName === 'a' || el.tagName === 'link') && hasRel(el, 'author') && !isInside(el, isAside)),
    contentHash: createHash('sha1').update(text.toLowerCase()).digest('hex'),
  };
}
