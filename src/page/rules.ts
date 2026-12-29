import type { Config, Thresholds } from '../core/config';
import { toFindings } from '../core/report';
import type { Finding, RuleMeta, RuleOutput } from '../core/types';
import type { Page } from './parse';
import { invalidValues, isArticle, isNews, missingProperties, retiredTypes, schemaTypes } from './schema';
import { datesOf, hasAuthor, lastDated } from './trust';

export interface PageRule extends RuleMeta {
  /** `any` also runs on error pages and non-HTML files. */
  scope?: 'html' | 'any';
  check: (page: Page, thresholds: Thresholds) => RuleOutput;
}

const unique = (values: string[]) => [...new Set(values)];
const list = (message: string, details: string[]): RuleOutput =>
  details.length ? { message: `${details.length} ${message}`, details: unique(details) } : undefined;

const GENERIC_ANCHORS = new Set([
  'click here', 'here', 'read more', 'more', 'learn more', 'link', 'this page',
  'cliquez ici', 'ici', 'lire la suite', 'en savoir plus', 'plus', 'voir plus', 'lien',
]);

const languages = new Intl.DisplayNames('en', { type: 'language', fallback: 'none' });
const regions = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });

export function isValidHreflang(code: string): boolean {
  if (code.toLowerCase() === 'x-default') return true;
  const match = /^([a-z]{2,3})(?:-([a-z]{4}))?(?:-([a-z]{2}))?$/i.exec(code);
  if (!match) return false;
  const [, language = '', , region] = match;
  // "UK" is an alias that search engines reject: the ISO code is GB.
  return Boolean(languages.of(language)) && (!region || (region.toUpperCase() !== 'UK' && Boolean(regions.of(region.toUpperCase()))));
}

const missingHeader = (name: string) => (page: Page) =>
  page.headers[name] ? undefined : `The ${name} header is missing`;

/** Reported by the commands: there is no page to give to a rule. */
export const UNREACHABLE: RuleMeta = {
  id: 'unreachable', severity: 'error', category: 'indexing',
  description: 'The page must answer, with a valid certificate and working redirects',
};

export const PAGE_RULES: PageRule[] = [
  // Indexing
  {
    id: 'http-status', severity: 'error', category: 'indexing', scope: 'any',
    description: 'The page must answer with a 2xx status',
    check: (p) => (p.status >= 200 && p.status < 300 ? undefined : `The page answers ${p.status}`),
  },
  {
    id: 'noindex', severity: 'warning', category: 'indexing', scope: 'any',
    description: 'The page asks search engines not to index it',
    check: (p) => (p.noindex ? 'The page is noindex' : undefined),
  },
  {
    id: 'nofollow-page', severity: 'warning', category: 'indexing',
    description: 'The page asks search engines not to follow its links',
    check: (p) => (p.nofollow ? 'The page is nofollow' : undefined),
  },
  {
    id: 'canonical-missing', severity: 'warning', category: 'indexing',
    description: 'The page should declare a canonical URL',
    check: (p) => (p.canonicals.length ? undefined : 'No canonical URL'),
  },
  {
    id: 'canonical-multiple', severity: 'error', category: 'indexing',
    description: 'The page must not declare several canonical URLs',
    check: (p) => (unique(p.canonicals).length > 1 ? { message: 'Conflicting canonical URLs', details: unique(p.canonicals) } : undefined),
  },
  {
    id: 'canonical-invalid', severity: 'error', category: 'indexing',
    description: 'The canonical URL must be a valid absolute URL',
    check: (p) => {
      if (!p.canonicals.length) return undefined;
      const [canonical = ''] = p.canonicals;
      if (!p.canonical) return `Invalid canonical URL "${canonical}"`;
      return /^https?:\/\//i.test(canonical) ? undefined : `Relative canonical URL "${canonical}"`;
    },
  },
  {
    id: 'canonical-elsewhere', severity: 'info', category: 'indexing',
    description: 'The canonical URL is another page: this one will not be indexed',
    check: (p) => (p.canonical && p.canonical !== p.url ? `Canonical points to ${p.canonical}` : undefined),
  },
  {
    id: 'redirect-chain', severity: 'warning', category: 'indexing', scope: 'any',
    description: 'Too many redirects before the page',
    check: (p, t) =>
      p.redirects.length > t.maxRedirects
        ? { message: `${p.redirects.length} redirects in a row`, details: p.redirects.map((h) => `${h.status} ${h.url} -> ${h.location}`) }
        : undefined,
  },
  {
    id: 'meta-refresh', severity: 'warning', category: 'indexing',
    description: 'Use HTTP redirects rather than meta refresh or JavaScript',
    check: (p) => {
      // Followed by the browser of --render: this is the page after the redirect.
      const hop = p.redirects.find((h) => h.status < 300);
      if (hop) return `${hop.url} redirects here with JavaScript or a meta refresh`;
      return p.metaRefresh ? `Meta refresh: ${p.metaRefresh}` : undefined;
    },
  },
  {
    id: 'url-format', severity: 'info', category: 'indexing',
    description: 'URLs should be short, lowercase and use hyphens',
    check: (p, t) => {
      const { pathname, href } = new URL(p.url);
      const problems = [
        href.length > t.maxUrlLength && `${href.length} characters`,
        /[A-Z]/.test(pathname.replace(/%[0-9A-F]{2}/g, '')) && 'uppercase letters',
        pathname.includes('_') && 'underscores',
        pathname.includes('//') && 'double slash',
      ].filter(Boolean);
      return problems.length ? `URL format: ${problems.join(', ')}` : undefined;
    },
  },
  {
    id: 'js-noindex', severity: 'error', category: 'indexing',
    description: 'JavaScript must not be needed to remove noindex: Google may stop before running it (needs --render)',
    check: (p) => (p.server?.noindex && !p.noindex ? 'The server sends noindex and JavaScript removes it' : undefined),
  },
  {
    id: 'js-canonical', severity: 'warning', category: 'indexing',
    description: 'JavaScript must not change the canonical URL (needs --render)',
    check: (p) =>
      p.server?.canonical && p.server.canonical !== p.canonical
        ? `JavaScript changes the canonical URL from ${p.server.canonical} to ${p.canonical ?? 'nothing'}`
        : undefined,
  },

  // Content
  {
    id: 'title-missing', severity: 'error', category: 'content',
    description: 'The page must have a title',
    check: (p) => (p.titles[0] ? undefined : 'No title'),
  },
  {
    id: 'title-multiple', severity: 'warning', category: 'content',
    description: 'The page must have a single title',
    check: (p) => (p.titles.length > 1 ? { message: `${p.titles.length} title tags`, details: p.titles } : undefined),
  },
  {
    id: 'title-length', severity: 'warning', category: 'content',
    description: 'The title should fit in search results',
    check: (p, t) => {
      const [title = ''] = p.titles;
      const { length } = [...title];
      if (!length || (length >= t.titleMin && length <= t.titleMax)) return undefined;
      return { message: `Title is ${length} characters long (expected ${t.titleMin}-${t.titleMax})`, details: [title] };
    },
  },
  {
    id: 'description-missing', severity: 'warning', category: 'content',
    description: 'The page should have a meta description',
    check: (p) => (p.descriptions.length ? undefined : 'No meta description'),
  },
  {
    id: 'description-multiple', severity: 'warning', category: 'content',
    description: 'The page must have a single meta description',
    check: (p) => (p.descriptions.length > 1 ? { message: `${p.descriptions.length} meta descriptions`, details: p.descriptions } : undefined),
  },
  {
    id: 'description-length', severity: 'info', category: 'content',
    description: 'The meta description should fit in search results',
    check: (p, t) => {
      const length = [...(p.descriptions[0] ?? '')].length;
      if (!length || (length >= t.descriptionMin && length <= t.descriptionMax)) return undefined;
      return `Meta description is ${length} characters long (expected ${t.descriptionMin}-${t.descriptionMax})`;
    },
  },
  {
    id: 'h1-missing', severity: 'warning', category: 'content',
    description: 'The page should have an h1',
    check: (p) => (p.headings.some((h) => h.level === 1 && h.text) ? undefined : 'No h1, or an empty one'),
  },
  {
    id: 'h1-multiple', severity: 'info', category: 'content',
    description: 'A single h1 makes the main topic clearer',
    check: (p) => {
      const h1 = p.headings.filter((h) => h.level === 1);
      return h1.length > 1 ? { message: `${h1.length} h1 headings`, details: h1.map((h) => h.text) } : undefined;
    },
  },
  {
    id: 'heading-order', severity: 'info', category: 'content',
    description: 'Heading levels should not be skipped',
    check: (p) =>
      list('skipped heading level(s)', p.headings.flatMap((h, i) => {
        const previous = p.headings[i - 1];
        return previous && h.level > previous.level + 1 ? [`h${previous.level} -> h${h.level}: ${h.text}`] : [];
      })),
  },
  {
    id: 'thin-content', severity: 'warning', category: 'content',
    description: 'The page has little text',
    check: (p, t) => (p.wordCount < t.minWords ? `${p.wordCount} words (expected at least ${t.minWords})` : undefined),
  },
  {
    id: 'render-failed', severity: 'warning', category: 'content',
    description: 'Browsers must be able to run the JavaScript of the page (--render)',
    check: (p) => (p.renderError ? `Read without JavaScript: ${p.renderError}` : undefined),
  },
  {
    id: 'js-content', severity: 'warning', category: 'content',
    description: 'The main content should not depend on JavaScript',
    check: (p) => {
      if (p.server) {
        return p.wordCount >= 50 && p.server.words < p.wordCount / 2
          ? `Only ${p.server.words} of ${p.wordCount} words are in the HTML sent by the server`
          : undefined;
      }
      return p.wordCount < 20 && p.resources.some((r) => /\.m?js(\?|$)/.test(r))
        ? 'The page is almost empty without JavaScript, audit it with --render'
        : undefined;
    },
  },
  {
    id: 'js-metadata', severity: 'info', category: 'content',
    description: 'The title and the structured data should be in the HTML sent by the server: most AI robots do not run JavaScript (needs --render)',
    check: (p) => {
      if (!p.server) return undefined;
      const { title, schemaTypes: sent } = p.server;
      const added = schemaTypes(p).filter((type) => !sent.includes(type));
      return list('item(s) set by JavaScript', [
        ...(p.titles[0] && p.titles[0] !== title ? [`title: ${title ? `"${title}"` : 'none'} -> "${p.titles[0]}"`] : []),
        ...(added.length ? [`structured data: ${added.join(', ')}`] : []),
      ]);
    },
  },

  // Internationalisation
  {
    id: 'lang-missing', severity: 'warning', category: 'international',
    description: 'The html tag must declare a language',
    check: (p) => (p.lang ? undefined : 'No lang attribute on <html>'),
  },
  {
    id: 'hreflang-invalid', severity: 'error', category: 'international',
    description: 'hreflang codes must be ISO 639-1 languages with optional ISO 3166-1 regions',
    check: (p) =>
      list('invalid hreflang annotation(s)', p.hreflangs.filter((h) => !h.url || !isValidHreflang(h.lang)).map((h) => `${h.lang} ${h.url}`)),
  },
  {
    id: 'hreflang-self', severity: 'warning', category: 'international',
    description: 'hreflang annotations must include the page itself',
    check: (p) =>
      p.hreflangs.length && !p.hreflangs.some((h) => h.url === p.url || h.url === p.canonical)
        ? 'hreflang annotations do not include this page'
        : undefined,
  },
  {
    id: 'hreflang-conflict', severity: 'error', category: 'international',
    description: 'A language must not point to several URLs',
    check: (p) => {
      const byLang = new Map<string, Set<string>>();
      for (const { lang, url } of p.hreflangs) {
        byLang.set(lang.toLowerCase(), (byLang.get(lang.toLowerCase()) ?? new Set()).add(url));
      }
      return list('language(s) with several URLs', [...byLang].filter(([, urls]) => urls.size > 1).map(([lang]) => lang));
    },
  },

  // Mobile and rendering
  {
    id: 'viewport-missing', severity: 'error', category: 'mobile',
    description: 'The page must declare a viewport',
    check: (p) => (p.viewport ? undefined : 'No viewport meta tag'),
  },
  {
    id: 'charset-missing', severity: 'warning', category: 'mobile',
    description: 'The page should declare its encoding',
    check: (p) => (p.charset ? undefined : 'No charset declared'),
  },

  // Links
  {
    id: 'link-text-missing', severity: 'warning', category: 'links',
    description: 'Links need a text, an aria-label or an image with alt',
    check: (p) => list('link(s) without text', p.links.filter((l) => !l.text).map((l) => l.url)),
  },
  {
    id: 'link-text-generic', severity: 'info', category: 'links',
    description: 'Link texts should describe their target',
    check: (p) => list('link(s) with a generic text', p.links.filter((l) => GENERIC_ANCHORS.has(l.text.toLowerCase().replace(/[.…>→»\s]+$/, ''))).map((l) => `${l.text}: ${l.url}`)),
  },
  {
    id: 'link-insecure', severity: 'warning', category: 'links',
    description: 'Internal links should use HTTPS',
    check: (p) => {
      const { protocol, host } = new URL(p.url);
      return protocol === 'https:'
        ? list('internal link(s) over HTTP', p.links.filter((l) => l.url.startsWith(`http://${host}/`)).map((l) => l.url))
        : undefined;
    },
  },

  // Images
  {
    id: 'image-alt', severity: 'warning', category: 'images',
    description: 'Images need an alt attribute (empty for decorative ones)',
    check: (p) => list('image(s) without alt', p.images.filter((i) => i.alt === null).map((i) => i.src || '(inline image)')),
  },
  {
    id: 'image-size', severity: 'info', category: 'images',
    description: 'Images need width and height to avoid layout shifts',
    check: (p) => list('image(s) without dimensions', p.images.filter((i) => !i.hasSize).map((i) => i.src || '(inline image)')),
  },
  {
    id: 'image-lazy-main', severity: 'warning', category: 'images',
    description: 'The main image, at the top of the page, should not wait: loading="lazy" delays it',
    check: (p) => (p.mainImage?.lazy ? `The first large image has loading="lazy": ${p.mainImage.src || '(inline image)'}` : undefined),
  },

  // Screen readers, and AI agents that act for a visitor
  {
    id: 'fake-button', severity: 'info', category: 'accessibility',
    description: 'Use <button> or <a href>: assistive tools and AI agents do not see a click handler on another element',
    check: (p) => list('element(s) that only look like a button', p.controls.fakeButtons),
  },
  {
    id: 'button-name', severity: 'info', category: 'accessibility',
    description: 'Buttons need a text or an aria-label',
    check: (p) => list('button(s) without a name', p.controls.unnamed),
  },
  {
    id: 'field-label', severity: 'info', category: 'accessibility',
    description: 'Form fields need a label, so that people and AI agents know what to fill in',
    check: (p) => list('field(s) without a label', p.controls.unlabelled),
  },

  // Structured data and sharing
  {
    id: 'jsonld-invalid', severity: 'error', category: 'structured-data',
    description: 'JSON-LD blocks must be valid JSON',
    check: (p) => list('invalid JSON-LD block(s)', p.jsonLd.flatMap((j) => j.error ?? [])),
  },
  {
    id: 'jsonld-properties', severity: 'warning', category: 'structured-data',
    description: 'Structured data must contain the properties required for rich results',
    check: (p) => list('structured data item(s) with missing properties', missingProperties(p.jsonLd.flatMap((j) => j.items))),
  },
  {
    id: 'jsonld-values', severity: 'warning', category: 'structured-data',
    description: 'Dates, URLs, prices and ratings of structured data must have a valid format',
    check: (p) => list('invalid value(s) in structured data', invalidValues(p.jsonLd.flatMap((j) => j.items))),
  },
  {
    id: 'jsonld-retired', severity: 'info', category: 'structured-data',
    description: 'Google no longer has a special display for some types: they do no harm, but do not expect a rich result',
    check: (p) => {
      const retired = retiredTypes(p);
      return retired.length ? `No more rich result in Google for ${retired.join(', ')}` : undefined;
    },
  },
  {
    id: 'jsonld-missing', severity: 'info', category: 'structured-data',
    description: 'The page has no structured data',
    check: (p) => (p.jsonLd.length || p.markupTypes.length ? undefined : 'No structured data'),
  },
  {
    id: 'open-graph', severity: 'info', category: 'structured-data',
    description: 'Open Graph tags control how the page looks when shared',
    check: (p) => {
      const missing = ['title', 'description', 'image', 'url'].filter((k) => !p.openGraph[k]).map((k) => `og:${k}`);
      return missing.length ? `Missing Open Graph tags: ${missing.join(', ')}` : undefined;
    },
  },
  {
    id: 'twitter-card', severity: 'info', category: 'structured-data',
    description: 'twitter:card selects the preview format on X',
    check: (p) => (p.twitter.card ? undefined : 'No twitter:card'),
  },

  // Performance
  {
    id: 'slow-response', severity: 'warning', category: 'performance', scope: 'any',
    description: 'The server should answer quickly',
    check: (p, t) => (p.timeMs > t.slowResponseMs ? `Downloaded in ${p.timeMs} ms (limit ${t.slowResponseMs} ms)` : undefined),
  },
  {
    id: 'html-weight', severity: 'warning', category: 'performance',
    description: 'The HTML document should stay light',
    check: (p, t) => (p.bytes > t.maxHtmlKb * 1024 ? `HTML weighs ${Math.round(p.bytes / 1024)} KB (limit ${t.maxHtmlKb} KB)` : undefined),
  },
  {
    id: 'compression', severity: 'warning', category: 'performance',
    description: 'HTML should be compressed',
    check: (p) => (p.bytes > 2048 && !p.headers['content-encoding'] ? 'HTML is not compressed' : undefined),
  },

  // Security
  {
    id: 'https', severity: 'error', category: 'security', scope: 'any',
    description: 'The page must be served over HTTPS',
    check: (p) => {
      const { protocol, hostname } = new URL(p.url);
      const local = /^(localhost|127\.|\[::1\])/.test(hostname);
      return protocol === 'https:' || local ? undefined : 'The page is served over HTTP';
    },
  },
  {
    id: 'mixed-content', severity: 'error', category: 'security',
    description: 'An HTTPS page must not load HTTP resources',
    check: (p) =>
      p.url.startsWith('https:')
        ? list('resource(s) loaded over HTTP', [...p.resources, ...p.images.map((i) => i.src), ...p.imageCandidates].filter((r) => r.startsWith('http:')))
        : undefined,
  },
  {
    id: 'hsts', severity: 'info', category: 'security',
    description: 'HSTS forces browsers to use HTTPS',
    check: (p) => (p.url.startsWith('https:') ? missingHeader('strict-transport-security')(p) : undefined),
  },
  {
    id: 'content-type-options', severity: 'info', category: 'security',
    description: 'X-Content-Type-Options: nosniff prevents MIME sniffing',
    check: missingHeader('x-content-type-options'),
  },
  {
    id: 'csp', severity: 'info', category: 'security',
    description: 'A Content-Security-Policy limits script injection',
    check: missingHeader('content-security-policy'),
  },

  // Trust: who speaks, and when
  {
    id: 'article-author', severity: 'info', category: 'trust',
    description: 'Articles should name their author in the metadata or the structured data',
    check: (p) => (isArticle(p) && !hasAuthor(p) ? 'No author in the metadata, the structured data or a rel="author" link' : undefined),
  },
  {
    id: 'article-date', severity: 'info', category: 'trust',
    description: 'Articles should give their publication or update date',
    check: (p) => (isArticle(p) && !datesOf(p).length ? 'No date in the metadata, the structured data or a <time> tag' : undefined),
  },
  {
    id: 'article-old', severity: 'info', category: 'trust',
    description: 'Old articles should be reviewed, then updated with their date',
    check: (p, t) => {
      const latest = isArticle(p) && !isNews(p) ? lastDated(p) : undefined;
      if (!latest) return undefined;
      const months = Math.floor((Date.now() - latest.getTime()) / (30.44 * 86_400_000));
      return months > t.maxArticleMonths ? `Last dated ${latest.toISOString().slice(0, 10)}` : undefined;
    },
  },
];

export function auditPage(page: Page, config: Config, rules: PageRule[] = PAGE_RULES): Finding[] {
  const analysable = page.isHtml && page.status >= 200 && page.status < 300;
  return rules
    .filter((rule) => analysable || rule.scope === 'any')
    .flatMap((rule) => toFindings(rule, rule.check(page, config.thresholds), page.url, config));
}
