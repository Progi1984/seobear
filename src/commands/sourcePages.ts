import { ROBOTS_AGENT } from '../crawl/crawler';
import { forEachLimit, pacer } from '../crawl/pool';
import { crawlDelay, isAllowed, parseRobots, type Robots } from '../crawl/robots';
import type { HttpClient, HttpResult } from '../http/client';
import { parsePage, type Page } from '../page/parse';
import { isPublicUrl } from '../utils/publicUrl';

const MAX_REDIRECTS = 5;
const MAX_DELAY_MS = 10_000;
/** Below, the text probably needs JavaScript. */
const MIN_WORDS = 30;
/** Screens shown to robots with a 200 status. */
const CHALLENGE = /just a moment|attention required|access denied|are you (a )?(human|robot)|\bcaptcha|checking your browser|verify you are human|security check/i;

/** "Protected by reCAPTCHA" under a form is not one. */
export const isChallenge = (page: Page): boolean =>
  page.headers['cf-mitigated'] === 'challenge' || (page.wordCount < 200 && CHALLENGE.test(`${page.titles.join(' ')} ${page.text}`));

/** Why the text of a page says nothing, if so. */
function unreadable(page: Page): string | undefined {
  if (page.status >= 300) return `HTTP ${page.status}`;
  if (!page.isHtml) return 'not an HTML page';
  if (isChallenge(page)) return 'refuses robots';
  return undefined;
}

/** Everything a visitor sees or a search engine reads, logos included. */
const contentOf = (page: Page) =>
  [...page.titles, ...page.descriptions, page.text, ...page.images.map((i) => i.alt ?? ''), page.openGraph.title ?? '', page.openGraph.description ?? ''].join(' | ');

/**
 * Reads pages of other sites, as a polite robot: robots.txt is respected, and each
 * site gets one request at a time. `onPage` receives the content, or why it is unknown.
 */
export async function readSourcePages<T extends { url: string }>(
  client: HttpClient, pages: T[], isFound: (content: string) => boolean, onPage: (page: T, result: { found: boolean } | { error: string }) => void,
): Promise<void> {
  type Rules = { robots: Robots; wait: () => Promise<void> } | { error: string };
  const rules = new Map<string, Promise<Rules>>();
  const rulesOf = (origin: string): Promise<Rules> => {
    const known = rules.get(origin);
    if (known) return known;
    const reading = (async (): Promise<Rules> => {
      try {
        const { status, body, refusedRedirect } = await client.request(`${origin}/robots.txt`, { follow: isPublicUrl });
        // Robots must stay away while the server fails.
        if (status === 429 || status >= 500) return { error: `robots.txt answers ${status}` };
        const robots = parseRobots(status === 200 && !refusedRedirect ? body.toString('utf8') : '');
        return { robots, wait: pacer(Math.min((crawlDelay(robots, ROBOTS_AGENT) ?? 0) * 1000, MAX_DELAY_MS)) };
      } catch (error) {
        return { error: (error as Error).message };
      }
    })();
    rules.set(origin, reading);
    return reading;
  };

  /** Each address has its own robots.txt: redirects to another host are followed here. */
  async function read(url: string): Promise<HttpResult> {
    let next = url;
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      if (!isPublicUrl(next)) throw new Error('not a public address');
      const { origin } = new URL(next);
      const site = await rulesOf(origin);
      if ('error' in site) throw new Error(site.error);
      const isPermitted = (target: string) => isAllowed(site.robots, ROBOTS_AGENT, target);
      if (!isPermitted(next)) throw new Error('blocked by robots.txt');
      await site.wait();
      const result = await client.request(next, { follow: (target) => new URL(target).origin === origin && isPermitted(target) });
      if (!result.refusedRedirect) return result;
      next = result.refusedRedirect;
    }
    throw new Error('too many redirects');
  }

  const byHost = new Map<string, T[]>();
  for (const page of pages) {
    const { host } = new URL(page.url);
    const list = byHost.get(host);
    if (list) list.push(page);
    else byHost.set(host, [page]);
  }
  await forEachLimit(byHost.values(), 4, async (list) => {
    for (const target of list) {
      try {
        const page = parsePage(await read(target.url));
        const error = unreadable(page);
        const found = !error && isFound(contentOf(page));
        if (error) onPage(target, { error });
        else if (!found && page.wordCount < MIN_WORDS) onPage(target, { error: 'almost no text without JavaScript' });
        else onPage(target, { found });
      } catch (error) {
        onPage(target, { error: (error as Error).message });
      }
    }
  });
}
