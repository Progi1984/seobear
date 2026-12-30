import { matchesPattern } from '../core/config';
import { HttpError, type HttpClient } from '../http/client';
import { parsePage, type Page } from '../page/parse';
import { forEachLimit, pacer } from './pool';
import { bareHost } from '../utils/target';
import { crawlDelay, isAllowed, parseRobots, type Robots } from './robots';
import type { PageStore } from './store';
import { sample } from './templates';
import { readSitemaps, type SitemapResult } from './sitemap';

export const ROBOTS_AGENT = 'seobear';
const MAX_CRAWL_DELAY_MS = 10_000;

export interface CrawlOptions {
  maxPages: number;
  maxDepth?: number;
  concurrency: number;
  delayMs: number;
  include: string[];
  exclude: string[];
  ignoreRobots: boolean;
  checkExternal: boolean;
  checkResources: boolean;
  /** When the sitemap lists more pages than `maxPages`, reads some of each template instead of the first ones found. */
  sample?: boolean;
  /** Resources that are not requested, so that the crawl is not counted as a visit. */
  isTracker?: (url: string, page: string) => boolean;
  /** Links that are not checked, because following them records a visit or a click. */
  isTrackingLink?: (url: string) => boolean;
}

export const DEFAULT_CRAWL_OPTIONS: CrawlOptions = {
  maxPages: 500,
  concurrency: 5,
  delayMs: 0,
  include: [],
  exclude: [],
  ignoreRobots: false,
  checkExternal: true,
  checkResources: true,
};

/** Outcome of a requested URL. Several URLs may lead to the same page. */
export interface Visit {
  finalUrl: string;
  status?: number;
  error?: string;
  redirected: boolean;
  /** Redirect to a URL that must not be crawled: the page behind it is unknown. */
  skipped?: boolean;
}

export interface Checked {
  /** After redirects. */
  finalUrl?: string;
  status?: number;
  error?: string;
  bytes?: number;
  /** Content type. */
  type?: string;
}

export interface Site {
  /** URL of the first page, after redirects. */
  startUrl: string;
  origin: string;
  /** Internal pages by final URL. */
  pages: Map<string, Page>;
  visits: Map<string, Visit>;
  /** Clicks from the start page. Pages only found in the sitemap have none. */
  depth: Map<string, number>;
  /** Final URL of the target -> URLs of the pages linking to it. */
  inlinks: Map<string, Set<string>>;
  blocked: Set<string>;
  robots: Robots;
  robotsStatus?: number;
  sitemap: SitemapResult;
  external: Map<string, Checked>;
  resources: Map<string, Checked>;
  /** Links and resources not requested, to stay out of the statistics. */
  trackers: Set<string>;
  /** Canonical and hreflang URLs that the crawl did not meet. */
  targets: Map<string, Checked>;
  llmsTxt: boolean;
  /** Some pages only give their languages in the sitemap. */
  sitemapLanguages?: boolean;
  /** Status of a page that cannot exist; anything but 404/410 hides broken links. */
  notFoundStatus?: number;
  /** Part of the site was left out (page limit, depth, include, exclude): absence of a link or page proves nothing. */
  truncated: boolean;
  /** Only some pages of each template were read. */
  sampled?: boolean;
  /** Pages read by an earlier run that this one resumed, and the date of the oldest. */
  resumed?: { pages: number; since: string };
}

/** `follow` tells which redirects may be followed, `mayLoad` which files a browser may load for the page. */
export type PageLoader = (
  url: string,
  follow?: (url: string) => boolean,
  mayLoad?: (url: string) => boolean | Promise<boolean>,
) => Promise<Page>;

export interface CrawlDependencies {
  client: HttpClient;
  loadPage?: PageLoader;
  onProgress?: (done: number, queued: number) => void;
  /** Keeps the text of pages out of the memory, and makes it possible to resume. */
  store?: PageStore;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Like a browser: many servers choose the format of an image from this header. */
const IMAGE_ACCEPT = 'image/avif,image/webp,*/*;q=0.8';

interface CheckOptions {
  /** Called before each request. */
  pace?: () => Promise<void>;
  follow?: (url: string) => boolean;
  accept?: string;
}

async function checkUrl(client: HttpClient, url: string, { pace, follow, accept }: CheckOptions = {}): Promise<Checked> {
  const request = async (method: string) => {
    await pace?.();
    return client.request(url, { method, accept, follow });
  };
  // Many servers do not implement HEAD properly: some cut the connection.
  const head = async () => {
    try {
      const response = await request('HEAD');
      return response.status < 400 ? response : undefined;
    } catch (error) {
      if (error instanceof HttpError && ['dns', 'tls', 'redirect'].includes(error.kind)) throw error;
      return undefined;
    }
  };
  try {
    const response = (await head()) ?? (await request('GET'));
    const length = Number(response.headers['content-length']);
    return {
      finalUrl: response.refusedRedirect ?? response.url,
      status: response.status,
      bytes: length > 0 ? length : undefined,
      type: response.headers['content-type'],
    };
  } catch (error) {
    return { error: message(error) };
  }
}

export async function crawl(start: string, options: CrawlOptions, dependencies: CrawlDependencies): Promise<Site> {
  const { client, onProgress, store } = dependencies;
  const fetchPage: PageLoader = dependencies.loadPage ?? (async (url, follow) => parsePage(await client.request(url, { follow })));
  const loadPage: PageLoader = async (url, follow, mayLoad) => store?.get(url) ?? (await fetchPage(url, follow, mayLoad));
  const isSaved = (url: string) => store?.has(url) ?? false;
  /** Only for pages that are kept. */
  const keep = (url: string, page: Page) => (store && !isSaved(url) ? store.add(url, page) : page);

  const optional = async (url: string) => {
    try {
      return await client.request(url);
    } catch (error) {
      if (error instanceof HttpError) return undefined;
      throw error;
    }
  };
  const robotsFiles = new Map<string, Promise<{ status?: number; robots: Robots }>>();
  const readRobots = (site: string) => {
    const known = robotsFiles.get(site);
    if (known) return known;
    const reading = optional(`${site}/robots.txt`).then((file) =>
      ({ status: file?.status, robots: parseRobots(file?.status === 200 ? file.body.toString('utf8') : '') }));
    robotsFiles.set(site, reading);
    return reading;
  };
  /** Files that a browser may load for a page. The first page needs this before its host is known. */
  let siteHost = bareHost(new URL(start).host);
  const mayLoad = async (url: string) => {
    const target = new URL(url);
    if (options.ignoreRobots || bareHost(target.host) !== siteHost) return true;
    return isAllowed((await readRobots(target.origin)).robots, ROBOTS_AGENT, url);
  };

  // The first page decides which host is crawled (example.com may redirect to www.example.com).
  const first = keep(start, await loadPage(start, undefined, mayLoad));
  const { origin, host } = new URL(first.url);
  siteHost = bareHost(host);
  const isInternal = (url: string) => new URL(url).host === host;

  const [{ status: robotsStatus, robots }, llms, missing] = await Promise.all([
    readRobots(origin),
    optional(`${origin}/llms.txt`),
    optional(`${origin}/seobear-this-page-does-not-exist`),
  ]);
  if (!options.ignoreRobots && (robotsStatus === undefined || robotsStatus === 429 || robotsStatus >= 500)) {
    const problem = robotsStatus ? `answers ${robotsStatus}` : 'is unreachable';
    throw new Error(`${origin}/robots.txt ${problem}: robots must not crawl the site meanwhile (--ignore-robots to do it on your own site)`);
  }

  const site: Site = {
    startUrl: first.url,
    origin,
    pages: new Map(),
    visits: new Map(),
    depth: new Map(),
    inlinks: new Map(),
    blocked: new Set(),
    robots,
    robotsStatus,
    sitemap: await readSitemaps(client, robots.sitemaps, origin),
    external: new Map(),
    resources: new Map(),
    trackers: new Set(),
    targets: new Map(),
    llmsTxt: llms?.status === 200 && !/html/i.test(llms.headers['content-type'] ?? ''),
    notFoundStatus: missing?.status,
    truncated: options.include.length > 0 || options.exclude.length > 0,
    ...(store?.resumed ? { resumed: { pages: store.resumed, since: store.oldest! } } : {}),
  };

  const delayMs = options.ignoreRobots
    ? options.delayMs
    : Math.max(options.delayMs, Math.min((crawlDelay(robots, ROBOTS_AGENT) ?? 0) * 1000, MAX_CRAWL_DELAY_MS));

  const inScope = (url: string) =>
    isInternal(url) &&
    (!options.include.length || options.include.some((p) => matchesPattern(p, url))) &&
    !options.exclude.some((p) => matchesPattern(p, url));

  const pace = pacer(delayMs);
  const isPermitted = (url: string) => options.ignoreRobots || isAllowed(robots, ROBOTS_AGENT, url);
  /** Redirects must not lead where links may not. */
  const follow = (url: string) => !isInternal(url) || (inScope(url) && isPermitted(url));
  /** Links of error pages prove nothing, and a relative one could be followed for ever. */
  const hasLinks = (page: Page) => page.status >= 200 && page.status < 300;

  const queued = new Set<string>([start, first.url]);
  let budget = options.maxPages - 1;

  /** Keeps the URLs worth visiting, within the page budget. */
  const select = (urls: Iterable<string>): string[] => {
    const selected: string[] = [];
    for (const url of urls) {
      if (queued.has(url) || !inScope(url)) continue;
      queued.add(url);
      if (!isPermitted(url)) {
        site.blocked.add(url);
      } else if (budget > 0) {
        budget--;
        selected.push(url);
      } else {
        site.truncated = true;
      }
    }
    return selected;
  };

  /** Stores a page; returns true when it had not been reached through another URL. */
  const record = (requested: string, page: Page, depth: number | undefined): boolean => {
    if (page.refusedRedirect) {
      if (!isPermitted(page.refusedRedirect)) site.blocked.add(page.refusedRedirect);
      site.visits.set(requested, { finalUrl: page.refusedRedirect, status: page.status, redirected: true, skipped: true });
      return false;
    }
    // Some sites set a cookie, then redirect to the same page.
    const visit = { finalUrl: page.url, status: page.status, redirected: page.url !== requested };
    site.visits.set(requested, visit);
    if (!isInternal(page.url) || site.pages.has(page.url)) return false;
    queued.add(page.url);
    if (!site.visits.has(page.url)) site.visits.set(page.url, { ...visit, redirected: false });
    site.pages.set(page.url, page);
    if (depth !== undefined) site.depth.set(page.url, depth);
    return true;
  };

  /** Breadth first, one level at a time, so that depth is the shortest click path. */
  const explore = async (level: string[], startDepth: number | undefined, followsLinks = true) => {
    for (let depth = startDepth; level.length; depth = depth === undefined ? undefined : depth + 1) {
      const found = new Set<string>();
      const visit = async (url: string) => {
        let page: Page | undefined;
        try {
          // Saved pages make no request: the delay is not for them.
          if (!isSaved(url)) await pace();
          page = await loadPage(url, follow, mayLoad);
        } catch (error) {
          site.visits.set(url, { finalUrl: url, error: message(error), redirected: false });
          store?.addFailure();
        }
        // Out of the "try": a full disk is not a problem of the page.
        if (page) {
          page = keep(url, page);
          if (record(url, page, depth) && hasLinks(page)) for (const link of page.links) found.add(link.url);
        }
        onProgress?.(site.visits.size, queued.size);
      };
      await forEachLimit(level.filter(isSaved), 1, visit);
      await forEachLimit(level.filter((url) => !isSaved(url)), options.concurrency, visit);
      if (!followsLinks) return;
      // The depth of pages found in the sitemap is unknown: with a limit, their links are not followed.
      if (options.maxDepth !== undefined && (depth === undefined || depth >= options.maxDepth)) return;
      level = select(found);
    }
  };

  record(start, first, 0);
  // Links would lead to one part of the site: only the pages chosen are read, their links are not followed.
  const listed = options.sample ? [...first.links.map((l) => l.url), ...site.sitemap.urls].filter((url) => !queued.has(url) && inScope(url) && isPermitted(url)) : [];
  if (new Set(listed).size > budget) {
    await explore(select(sample(listed, budget)), undefined, false);
    site.truncated = site.sampled = true;
  }
  if (options.maxDepth !== 0 && hasLinks(first)) await explore(select(first.links.map((l) => l.url)), 1);
  await explore(select(site.sitemap.urls), undefined);

  const pages = [...site.pages.values()];
  const linking = pages.filter(hasLinks);
  if (options.maxDepth !== undefined && linking.some((p) => p.links.some((l) => !queued.has(l.url) && inScope(l.url)))) {
    site.truncated = true;
  }
  const alternates = site.sitemap.hreflangsOf(site.pages.keys());
  for (const page of linking) {
    const others = alternates.get(page.url);
    if (others) {
      // Sites may repeat them in the page and in several sitemaps.
      const own = page.hreflangs.length;
      const all = new Map([...page.hreflangs, ...others].map((h) => [`${h.lang.toLowerCase()} ${h.url}`, h]));
      page.hreflangs = [...all.values()];
      if (all.size > own) site.sitemapLanguages = true;
    }
    for (const { url } of page.links) {
      if (!isInternal(url)) continue;
      const target = site.visits.get(url)?.finalUrl ?? url;
      if (target === page.url) continue;
      if (!site.inlinks.has(target)) site.inlinks.set(target, new Set());
      site.inlinks.get(target)!.add(page.url);
    }
  }

  /** `isExcluded` tells which addresses must not be requested, nor reached through a redirect. */
  const images = new Set(pages.flatMap((p) => p.images.map((i) => i.src)));
  const check = async (urls: Iterable<string>, results: Map<string, Checked>, isExcluded: (url: string) => boolean = () => false) =>
    forEachLimit(urls, options.concurrency, async (url) => {
      if (isExcluded(url)) return void site.trackers.add(url);
      const known = store?.getCheck(url);
      if (known) return void results.set(url, known);
      const isOwn = isInternal(url);
      const follow = (target: string) => !isExcluded(target) && (!isOwn || !isInternal(target) || isPermitted(target));
      const result = await checkUrl(client, url, { follow, accept: images.has(url) ? IMAGE_ACCEPT : undefined, ...(isOwn ? { pace } : {}) });
      store?.addCheck(url, result);
      results.set(url, result);
    });
  if (options.checkExternal) {
    await check(new Set(pages.flatMap((p) => p.links.map((l) => l.url)).filter((u) => !isInternal(u))), site.external, options.isTrackingLink);
  }
  if (options.checkResources) {
    const resources = pages.flatMap((p) => [...p.resources]).concat([...images]);
    await check(new Set(resources.filter((url) => url && (!isInternal(url) || isPermitted(url)))), site.resources, (url) => options.isTracker?.(url, origin) ?? false);
  }
  // As many as pages at most: a site in sixty languages has thousands of alternates.
  const declared = [...linking.flatMap((p) => p.canonical ?? []), ...linking.flatMap((p) => p.hreflangs.map((h) => h.url))];
  const unknown = declared.filter((url) =>
    url && !site.visits.has(url) && !site.external.has(url) && (isInternal(url) ? inScope(url) && isPermitted(url) : options.checkExternal));
  await check([...new Set(unknown)].slice(0, options.maxPages), site.targets);
  return site;
}
