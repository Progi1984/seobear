import type { Config, Thresholds } from '../core/config';
import { toFindings } from '../core/report';
import type { Finding, Issue, RuleMeta, RuleOutput } from '../core/types';
import type { Page } from '../page/parse';
import { linksToAbout, publisherOf } from '../page/trust';
import type { Checked, Site } from './crawler';
import { nearDuplicates } from './similarity';
import { isAllowed } from './robots';
import { isNextPage } from './templates';
import { groupBy } from '../utils/group';

export interface SiteRule extends RuleMeta {
  check: (site: Site, thresholds: Thresholds) => RuleOutput;
}

const AI_CRAWLERS = [
  'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot',
  'Google-Extended', 'Applebot-Extended', 'Amazonbot', 'CCBot', 'Bytespider', 'meta-externalagent',
];

/** Fewer pages may really have been changed on the same day. */
const MIN_DATED = 20;

/** Lighter images have little to gain. */
const MIN_IMAGE_KB = 100;

const isLive = (page: Page) => page.isHtml && page.status >= 200 && page.status < 300;
const htmlPages = (site: Site) => [...site.pages.values()].filter(isLive);
const isCanonical = (page: Page) => !page.canonical || page.canonical === page.url;
const indexablePages = (site: Site) => htmlPages(site).filter((p) => !p.noindex && isCanonical(p));

/** Without the next pages of lists: they may share the title of the first one, and stay out of the sitemap. */
const firstPages = (site: Site) => indexablePages(site).filter((p) => !isNextPage(p.url));

/** Home page, if it was crawled. Sites by language have theirs in a folder. */
const homePage = (site: Site): Page | undefined => {
  const page = site.pages.get(site.visits.get(`${site.origin}/`)?.finalUrl ?? `${site.origin}/`);
  return page && isLive(page) ? page : undefined;
};

/** 401, 403, 429... mean that a robot was refused, not that the page is gone. */
const isBroken = ({ status, error }: Checked) =>
  error !== undefined || status === 404 || status === 410 || (status !== undefined && status >= 500 && status !== 999);
/** Same for the site itself, where any other 4xx is a mistake. */
export const isRefused = (status = 0) => [401, 403, 429, 999].includes(status);
const isDead = ({ status = 0, error }: Checked) => error !== undefined || (status >= 400 && !isRefused(status));

/** What is known about a URL, crawled or only checked. */
function reach(site: Site, url: string): (Checked & { redirected: boolean }) | undefined {
  const visit = site.visits.get(url);
  if (visit) return visit;
  const checked = site.targets.get(url) ?? site.external.get(url);
  return checked && { ...checked, redirected: checked.finalUrl !== undefined && checked.finalUrl !== url };
}
const outcome = ({ status, error }: Checked) => (error ? error : String(status));

/** One issue per page, listing the elements that match. */
function perPage(pages: Page[], text: string, find: (page: Page) => string[]): Issue[] {
  return pages.flatMap((page) => {
    const details = [...new Set(find(page))];
    return details.length ? [{ url: page.url, message: `${details.length} ${text}`, details }] : [];
  });
}

function duplicates(pages: Page[], label: string, keyOf: (page: Page) => string | undefined): Issue[] {
  return [...groupBy(pages, keyOf)]
    .filter(([key, group]) => key && group.length > 1)
    .map(([, group]) => ({ url: group[0].url, message: `${group.length} pages share the same ${label}`, details: group.map((p) => p.url) }));
}

export const SITE_RULES: SiteRule[] = [
  // Links
  {
    id: 'broken-link', severity: 'error', category: 'links',
    description: 'Internal links must lead to a working page',
    check: (site) =>
      perPage(htmlPages(site), 'broken internal link(s)', (page) =>
        page.links.flatMap((l) => {
          const visit = site.visits.get(l.url);
          return visit && isDead(visit) ? [`${outcome(visit)} ${l.url} "${l.text}"`] : [];
        })),
  },
  {
    id: 'broken-external-link', severity: 'warning', category: 'links',
    description: 'External links should lead to a working page',
    check: (site) =>
      perPage(htmlPages(site), 'broken external link(s)', (page) =>
        page.links.flatMap((l) => {
          const result = site.external.get(l.url);
          return result && isBroken(result) ? [`${outcome(result)} ${l.url} "${l.text}"`] : [];
        })),
  },
  {
    id: 'broken-resource', severity: 'error', category: 'links',
    description: 'Images, scripts and stylesheets must load',
    check: (site) =>
      perPage(htmlPages(site), 'broken resource(s)', (page) =>
        [...page.resources, ...page.images.map((i) => i.src)].flatMap((url) => {
          const result = site.resources.get(url);
          return result && isBroken(result) ? [`${outcome(result)} ${url}`] : [];
        })),
  },
  {
    id: 'redirected-link', severity: 'warning', category: 'links',
    description: 'Internal links should point directly to the final URL',
    check: (site) =>
      perPage(htmlPages(site), 'internal link(s) to a redirect', (page) =>
        page.links.flatMap((l) => {
          const visit = site.visits.get(l.url);
          return visit?.redirected ? [`${l.url} -> ${visit.finalUrl}`] : [];
        })),
  },
  {
    id: 'nofollow-internal-link', severity: 'info', category: 'links',
    description: 'nofollow on internal links wastes link equity',
    check: (site) =>
      perPage(htmlPages(site), 'nofollow internal link(s)', (page) =>
        page.links.filter((l) => l.rel.includes('nofollow') && l.url.startsWith(`${site.origin}/`)).map((l) => l.url)),
  },
  {
    id: 'orphan-page', severity: 'warning', category: 'links',
    description: 'Pages of the sitemap should be linked from the site',
    check: (site) =>
      site.truncated
        ? undefined
        : indexablePages(site)
            .filter((p) => p.url !== site.startUrl && !site.inlinks.get(p.url)?.size)
            .map((p) => ({ url: p.url, message: 'No internal link leads to this page' })),
  },
  {
    id: 'deep-page', severity: 'info', category: 'links',
    description: 'Important pages should be a few clicks away from the start page',
    check: (site, t) =>
      indexablePages(site).flatMap((p) => {
        const depth = site.depth.get(p.url) ?? 0;
        return depth > t.maxDepth ? [{ url: p.url, message: `${depth} clicks from the start page (limit ${t.maxDepth})` }] : [];
      }),
  },
  {
    id: 'dead-end', severity: 'info', category: 'links',
    description: 'Pages should link to other pages of the site',
    check: (site) =>
      htmlPages(site)
        .filter((p) => !p.links.some((l) => l.url.startsWith(`${site.origin}/`) && l.url !== p.url))
        .map((p) => ({ url: p.url, message: 'No internal link on this page' })),
  },

  // Duplicates
  {
    id: 'duplicate-title', severity: 'warning', category: 'content',
    description: 'Every indexable page needs its own title',
    check: (site) => duplicates(firstPages(site), 'title', (p) => p.titles[0]),
  },
  {
    id: 'duplicate-description', severity: 'info', category: 'content',
    description: 'Every indexable page needs its own meta description',
    check: (site) => duplicates(firstPages(site), 'meta description', (p) => p.descriptions[0]),
  },
  {
    id: 'duplicate-content', severity: 'warning', category: 'content',
    description: 'Identical pages should declare a common canonical URL',
    check: (site) => duplicates(indexablePages(site), 'content', (p) => (p.wordCount ? p.contentHash : undefined)),
  },
  {
    id: 'near-duplicate', severity: 'warning', category: 'content',
    description: 'Almost identical pages compete with each other: merge them or make them different',
    check: (site, t) =>
      nearDuplicates(indexablePages(site), t.nearDuplicatePercent).map(({ page, others }) => ({
        url: page.url,
        message: `${others.length} page(s) with almost the same text`,
        details: others.map((o) => `${o.page.url} (${o.percent}%${o.isIncluded ? ' of the shorter one' : ''})`),
      })),
  },

  // Indexing
  {
    id: 'canonical-broken', severity: 'error', category: 'indexing',
    description: 'A canonical URL must be a live, indexable and canonical page',
    check: (site) =>
      htmlPages(site).flatMap((p) => {
        if (isCanonical(p)) return [];
        const visit = reach(site, p.canonical!);
        const target = visit?.finalUrl ? site.pages.get(visit.finalUrl) : undefined;
        const problem =
          visit?.error ? 'unreachable'
          : visit && isDead(visit) ? `answering ${visit.status}`
          : visit?.redirected ? 'a redirect'
          : target?.noindex ? 'noindex'
          : target && !isCanonical(target) ? 'pointing to yet another canonical'
          : undefined;
        return problem ? [{ url: p.url, message: `The canonical URL is ${problem}: ${p.canonical}` }] : [];
      }),
  },
  {
    id: 'soft-404', severity: 'error', category: 'indexing',
    description: 'Unknown URLs must answer 404 or 410',
    check: ({ notFoundStatus: status, origin }) =>
      status !== undefined && status < 400 ? { url: origin, message: `A page that does not exist answers ${status}` } : undefined,
  },
  {
    id: 'robots-txt', severity: 'warning', category: 'indexing',
    description: 'robots.txt must be reachable',
    check: ({ robotsStatus: status, origin }) =>
      status === 200 ? undefined : { url: `${origin}/robots.txt`, message: status ? `robots.txt answers ${status}` : 'robots.txt is unreachable' },
  },
  {
    id: 'robots-googlebot', severity: 'error', category: 'indexing',
    description: 'The start page must not be blocked for Googlebot',
    check: (site) =>
      isAllowed(site.robots, 'googlebot', site.startUrl) ? undefined : { url: site.startUrl, message: 'robots.txt blocks Googlebot' },
  },
  {
    id: 'robots-blocked', severity: 'info', category: 'indexing',
    description: 'Linked URLs that robots.txt excludes',
    check: (site) =>
      site.blocked.size
        ? { url: `${site.origin}/robots.txt`, message: `${site.blocked.size} linked URL(s) blocked by robots.txt`, details: [...site.blocked] }
        : undefined,
  },

  // Sitemap
  {
    id: 'sitemap-missing', severity: 'warning', category: 'sitemap',
    description: 'The site should have an XML sitemap',
    check: ({ sitemap, origin }) =>
      sitemap.files.length || sitemap.errors.length ? undefined : { url: origin, message: 'No sitemap in robots.txt nor at /sitemap.xml' },
  },
  {
    id: 'sitemap-undeclared', severity: 'info', category: 'sitemap',
    description: 'The sitemap should be declared in robots.txt',
    check: ({ sitemap, robots, origin }) =>
      sitemap.files.length && !robots.sitemaps.length ? { url: `${origin}/robots.txt`, message: 'The sitemap is not declared in robots.txt' } : undefined,
  },
  {
    id: 'sitemap-invalid', severity: 'error', category: 'sitemap',
    description: 'Sitemaps must be reachable and valid',
    check: ({ sitemap }) => sitemap.errors,
  },
  {
    id: 'sitemap-url', severity: 'error', category: 'sitemap',
    description: 'The sitemap must only list live, canonical and indexable URLs',
    check: (site) => {
      const { host } = new URL(site.origin);
      return site.sitemap.urls.flatMap((url) => {
        const visit = site.visits.get(url);
        const page = visit && site.pages.get(visit.finalUrl);
        const problem =
          new URL(url).host !== host ? 'belongs to another host'
          : site.blocked.has(url) ? 'is blocked by robots.txt'
          : visit?.error ? `is unreachable (${visit.error})`
          : visit && isDead(visit) ? `answers ${visit.status}`
          : visit?.redirected ? `redirects to ${visit.finalUrl}`
          : page?.noindex ? 'is noindex'
          : page && !isCanonical(page) ? `has another canonical: ${page.canonical}`
          : undefined;
        return problem ? [{ url, message: `Sitemap URL ${problem}` }] : [];
      });
    },
  },
  {
    id: 'sitemap-incomplete', severity: 'info', category: 'sitemap',
    description: 'Indexable pages should be in the sitemap',
    check: ({ sitemap, ...site }) => {
      if (!sitemap.files.length) return undefined;
      const listed = new Set(sitemap.urls);
      // js-noindex already tells that Google may not index a page.
      const missing = firstPages({ sitemap, ...site }).filter((p) => !listed.has(p.url) && !p.server?.noindex).map((p) => p.url);
      return missing.length
        ? { url: sitemap.files[0], message: `${missing.length} indexable page(s) missing from the sitemap`, details: missing }
        : undefined;
    },
  },
  {
    id: 'sitemap-lastmod', severity: 'warning', category: 'sitemap',
    description: 'lastmod must be a W3C date (2026-01-31, or with a time and its time zone) that is not in the future',
    check: ({ sitemap }) =>
      [...groupBy(sitemap.lastmod.invalid, (i) => i.file)].map(([url, invalid]) => ({
        url, message: `${invalid.length} invalid lastmod in the sitemap`, details: invalid.map((i) => `${i.value}: ${i.url}`),
      })),
  },
  {
    id: 'sitemap-lastmod-same', severity: 'info', category: 'sitemap',
    description: 'lastmod should be the date of the last change of each page: Google ignores it when it is not reliable',
    check: ({ sitemap }) => {
      const { dated, days } = sitemap.lastmod;
      return dated >= MIN_DATED && days.size === 1
        ? { url: sitemap.files[0], message: `The ${dated} dates of the sitemap are all ${[...days][0]}, probably the day it was generated` }
        : undefined;
    },
  },

  // International
  {
    id: 'hreflang-return', severity: 'error', category: 'international',
    description: 'hreflang annotations must be reciprocal',
    check: (site) =>
      // Variants of a page, such as ?ref=menu, repeat the annotations of the canonical one.
      perPage(htmlPages(site).filter(isCanonical), 'hreflang target(s) broken or without return link', (page) =>
        page.hreflangs.flatMap(({ lang, url }) => {
          const visit = reach(site, url);
          if (!visit || url === page.url) return [];
          if (isDead(visit)) return [`${lang} ${url}: ${outcome(visit)}`];
          const target = visit.finalUrl ? site.pages.get(visit.finalUrl) : undefined;
          return target && !target.hreflangs.some((h) => h.url === page.url) ? [`${lang} ${url}: no return link`] : [];
        })),
  },

  // Images
  {
    id: 'image-weight', severity: 'warning', category: 'images',
    description: 'Images should be compressed',
    check: (site, t) =>
      perPage(htmlPages(site), 'heavy image(s)', (page) =>
        page.images.flatMap(({ src }) => {
          const bytes = site.resources.get(src)?.bytes ?? 0;
          return bytes > t.maxImageKb * 1024 ? [`${Math.round(bytes / 1024)} KB ${src}`] : [];
        })),
  },
  {
    id: 'image-format', severity: 'info', category: 'images',
    description: `JPEG, PNG and GIF images above ${MIN_IMAGE_KB} KB are lighter in WebP or AVIF`,
    check: (site, t) =>
      perPage(htmlPages(site), 'image(s) in an old format', (page) =>
        page.images.flatMap(({ src, hasModernSource }) => {
          const { bytes = 0, type = '' } = site.resources.get(src) ?? {};
          const format = /^image\/(jpe?g|png|gif)\b/i.exec(type)?.[1];
          // Above the limit, image-weight already reports it.
          return format && !hasModernSource && bytes > MIN_IMAGE_KB * 1024 && bytes <= t.maxImageKb * 1024
            ? [`${Math.round(bytes / 1024)} KB ${format.toUpperCase()} ${src}`]
            : [];
        })),
  },
  {
    id: 'image-responsive', severity: 'info', category: 'images',
    description: `Images above ${MIN_IMAGE_KB} KB should come in several sizes (srcset): phones do not need the largest one`,
    check: (site) =>
      perPage(htmlPages(site), 'large image(s) in a single size', (page) =>
        page.images.flatMap(({ src, responsive }) => {
          const { bytes = 0, type = '' } = site.resources.get(src) ?? {};
          return !responsive && bytes > MIN_IMAGE_KB * 1024 && !/svg/i.test(type) ? [`${Math.round(bytes / 1024)} KB ${src}`] : [];
        })),
  },

  // Trust
  {
    id: 'publisher-missing', severity: 'info', category: 'trust',
    description: 'The home page should describe its publisher (Organization or Person) with links to its official profiles',
    check: (site) => {
      const home = homePage(site);
      if (!home) return undefined;
      const publisher = publisherOf(home);
      if (!publisher) return { url: home.url, message: 'No Organization or Person in the structured data of the home page' };
      return publisher.hasProfiles ? undefined : { url: home.url, message: 'The publisher has no sameAs link to a profile on another site' };
    },
  },
  {
    id: 'about-missing', severity: 'info', category: 'trust',
    description: 'The home page should link to an about, contact or legal page',
    check: (site) => {
      const home = homePage(site);
      return home && linksToAbout(home) === false ? { url: home.url, message: 'No link to an about, contact or legal page' } : undefined;
    },
  },

  // AI search
  {
    id: 'ai-crawlers', severity: 'info', category: 'ai',
    description: 'AI crawlers blocked by robots.txt cannot read or cite the site',
    check: (site) => {
      const blocked = AI_CRAWLERS.filter((agent) => !isAllowed(site.robots, agent, site.startUrl));
      return blocked.length ? { url: `${site.origin}/robots.txt`, message: `${blocked.length} AI crawler(s) blocked`, details: blocked } : undefined;
    },
  },
  {
    id: 'llms-txt', severity: 'info', category: 'ai',
    description: 'llms.txt is a summary for AI tools, mostly read by coding assistants. Google ignores it',
    check: (site) => (site.llmsTxt ? undefined : { url: `${site.origin}/llms.txt`, message: 'No llms.txt' }),
  },
];

export const auditSite = (site: Site, config: Config): Finding[] =>
  SITE_RULES.flatMap((rule) => toFindings(rule, rule.check(site, config.thresholds), site.origin, config));
