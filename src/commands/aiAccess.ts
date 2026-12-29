import { setTimeout as sleep } from 'node:timers/promises';
import { pageKey } from '../api/searchConsole';
import type { Config } from '../core/config';
import { createReport, toFindings } from '../core/report';
import type { Finding, Report, RuleMeta } from '../core/types';
import { isAllowed, parseRobots, type Robots } from '../crawl/robots';
import type { HttpClient } from '../http/client';
import { attr, childrenOf, isElement, parseHtml } from '../page/dom';
import { parsePage, type Page } from '../page/parse';
import { isChallenge } from './sourcePages';

export const AI_ACCESS_RULES = [
  { id: 'ai-bot-refused', severity: 'warning', category: 'ai', description: 'The server refuses AI robots that robots.txt allows' },
  { id: 'ai-bot-content', severity: 'warning', category: 'ai', description: 'AI robots should receive the same content as visitors' },
  { id: 'ai-robots-txt', severity: 'warning', category: 'ai', description: 'robots.txt must answer: robots stay away while the server fails' },
  { id: 'ai-bot-js', severity: 'info', category: 'ai', description: 'Most AI robots do not run JavaScript: the HTML should hold the content' },
] as const satisfies readonly RuleMeta[];

const webkit = (bot: string) => `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ${bot})`;
const VISITOR = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface Bot {
  name: string;
  owner: string;
  /** What the owner of a site loses by blocking it. */
  use: 'training' | 'search' | 'user request';
  userAgent: string;
  /** Its owner says that it may read pages blocked by robots.txt, as a user asked for them. */
  mayIgnoreRobots?: boolean;
  /** Firewalls often check its address: a refusal of the imitation says nothing. */
  isOftenVerified?: boolean;
}
/** Versions change, firewalls match the name. */
export const AI_BOTS: Bot[] = [
  { name: 'GPTBot', owner: 'OpenAI', use: 'training', userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot' },
  { name: 'OAI-SearchBot', owner: 'OpenAI', use: 'search', userAgent: `${VISITOR}; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot` },
  { name: 'ChatGPT-User', owner: 'OpenAI', use: 'user request', mayIgnoreRobots: true, userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot' },
  { name: 'ClaudeBot', owner: 'Anthropic', use: 'training', userAgent: webkit('ClaudeBot/1.0; +claudebot@anthropic.com') },
  { name: 'Claude-SearchBot', owner: 'Anthropic', use: 'search', userAgent: webkit('Claude-SearchBot/1.0; +https://www.anthropic.com') },
  { name: 'Claude-User', owner: 'Anthropic', use: 'user request', userAgent: webkit('Claude-User/1.0; +Claude-User@anthropic.com') },
  { name: 'PerplexityBot', owner: 'Perplexity', use: 'search', userAgent: 'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)' },
  { name: 'Perplexity-User', owner: 'Perplexity', use: 'user request', mayIgnoreRobots: true, userAgent: 'Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)' },
  // AI answers of Google and Copilot use the index of the search engine.
  { name: 'Googlebot', owner: 'Google', use: 'search', isOftenVerified: true, userAgent: `${webkit('Googlebot/2.1; +http://www.google.com/bot.html')} Chrome/131.0.0.0 Safari/537.36` },
  { name: 'bingbot', owner: 'Microsoft', use: 'search', isOftenVerified: true, userAgent: `${webkit('bingbot/2.0; +http://www.bing.com/bingbot.htm')} Chrome/131.0.0.0 Safari/537.36` },
  { name: 'CCBot', owner: 'Common Crawl', use: 'training', userAgent: 'CCBot/2.0 (https://commoncrawl.org/faq/)' },
];

interface Visit {
  page?: Page;
  html?: string;
  /** Why the content could not be read. */
  refusal?: string;
}

const HEADERS = (userAgent: string) => ({ 'user-agent': userAgent, accept: 'text/html,*/*;q=0.8' });

async function visit(client: HttpClient, url: string, userAgent: string): Promise<Visit> {
  try {
    const result = await client.request(url, { headers: HEADERS(userAgent) });
    const page = parsePage(result);
    if (page.status < 200 || page.status >= 300) return { page, refusal: `HTTP ${page.status}` };
    return { page, html: result.body.toString('utf8'), refusal: isChallenge(page) ? 'a screen against robots' : undefined };
  } catch (error) {
    return { refusal: (error as Error).message };
  }
}

/** robots.txt of a site, or why robots have to stay away from it. */
async function readRobots(client: HttpClient, origin: string): Promise<Robots | { failure: string }> {
  let failure = '';
  // A firewall may refuse seobear, or show it a page, and not the robots.
  for (const headers of [undefined, HEADERS(VISITOR)]) {
    try {
      const { status, body } = await client.request(`${origin}/robots.txt`, { headers });
      const text = body.toString('utf8');
      if (status === 200 && !/^\s*</.test(text)) return parseRobots(text);
      failure = status === 429 || status >= 500 ? `HTTP ${status}` : '';
    } catch (error) {
      failure = (error as Error).message;
    }
  }
  // Missing or refused: the standard allows everything.
  return failure ? { failure } : parseRobots('');
}

const wordsOf = (page: Page) => new Set([...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(page.text.toLowerCase())].filter((s) => s.isWordLike).map((s) => s.segment));

/** Less than this share of the words of visitors is another page. */
const SAME_CONTENT = 0.5;
const MORE_CONTENT = 1.25;
const MIN_WORDS = 50;

/** How the page of a robot differs from the one of visitors. */
function differenceOf(page: Page, visitor: Page): string | undefined {
  const target = pageKey(page.url) === pageKey(visitor.url) ? '' : `, sent to ${page.url}`;
  if (page.isHtml !== visitor.isHtml) return `another type of file${target}`;
  if (page.contentHash !== visitor.contentHash) {
    const expected = wordsOf(visitor);
    const received = wordsOf(page);
    const shared = [...expected].filter((word) => received.has(word)).length;
    if (shared < expected.size * SAME_CONTENT) return `another page${target}`;
    if (visitor.wordCount >= MIN_WORDS && page.wordCount < visitor.wordCount * SAME_CONTENT) return `less content${target}`;
  }
  return page.noindex && !visitor.noindex ? 'noindex, unlike visitors' : undefined;
}

/** The HTML holds an empty place that a script fills. A short page without one is only short. */
function needsJavaScript(page: Page, html: string): boolean {
  if (!page.isHtml || page.wordCount >= MIN_WORDS) return false;
  const { elements } = parseHtml(html);
  if (!elements.some((el) => el.tagName === 'script')) return false;
  const isEmpty = (el: (typeof elements)[number]) => !childrenOf(el).some((node) => isElement(node) || ('value' in node && node.value.trim()));
  return elements.some((el) =>
    (isEmpty(el) && (el.tagName === 'app-root' || (el.tagName === 'div' && /^(root|app|__next|__nuxt|___gatsby|svelte|main)$/i.test(attr(el, 'id') ?? '')))) ||
    (el.tagName === 'noscript' && /javascript/i.test(childrenOf(el).map((node) => ('value' in node ? node.value : '')).join(' ')))) || page.wordCount < 5;
}

/** `pauseMs`: a burst of requests could itself trigger the firewall. */
export async function aiAccess(url: string, client: HttpClient, config: Config, pauseMs = 300): Promise<Report> {
  const known = new Map<string, Promise<Robots | { failure: string }>>();
  const robotsOf = (origin: string) => {
    const robots = known.get(origin) ?? readRobots(client, origin);
    known.set(origin, robots);
    return robots;
  };
  const look = async (userAgent: string) => {
    await sleep(pauseMs);
    return visit(client, url, userAgent);
  };

  const { page: visitor, html = '', refusal } = await visit(client, url, VISITOR);
  // A page that visitors cannot open says nothing about robots.
  if (!visitor || refusal) throw new Error(`${url} cannot be opened with the User-Agent of a browser either: ${refusal}`);

  const findings: Finding[] = [];
  const failures: string[] = [];
  const bots: { name: string; owner: string; use: Bot['use']; robots: string; canRead?: boolean; status?: number; words?: number; access: string }[] = [];
  /** Each step of a redirect has its own robots.txt. */
  const robotsFor = async (bot: Bot, page?: Page): Promise<'allowed' | 'blocked' | 'unreachable'> => {
    for (const step of new Set([url, ...(page?.redirects.map((hop) => hop.location) ?? [])])) {
      const robots = await robotsOf(new URL(step).origin);
      if ('failure' in robots) return 'unreachable';
      if (!isAllowed(robots, bot.name, step)) return 'blocked';
    }
    return 'allowed';
  };

  let stopped = '';
  for (const bot of AI_BOTS) {
    let result: Visit = stopped ? {} : await look(bot.userAgent);
    if (result.refusal) {
      // Is it the robot that is refused, or this computer after too many requests?
      const control = await look(VISITOR);
      if (control.refusal) stopped = control.refusal;
      else result = await look(bot.userAgent);
    }
    const robots = await robotsFor(bot, result.page ?? visitor);
    const { name, owner, use } = bot;
    const shown = robots === 'blocked' && bot.mayIgnoreRobots ? 'blocked, may ignore it' : robots;
    if (stopped) {
      bots.push({ name, owner, use, robots: shown, access: 'not tested' });
      continue;
    }
    const { page } = result;
    const difference = result.refusal || !page ? undefined : differenceOf(page, visitor);
    let access = 'same as visitors';
    if (result.refusal) {
      access = `refused: ${result.refusal}${bot.isOftenVerified ? ' (maybe the imitation only)' : ''}`;
      if (robots === 'allowed' && !bot.isOftenVerified) {
        findings.push(...toFindings(AI_ACCESS_RULES[0], `${name} (${owner}, ${use}) is allowed by robots.txt but gets: ${result.refusal}`, url, config));
      }
    } else if (difference) {
      access = difference;
      if (robots === 'allowed') findings.push(...toFindings(AI_ACCESS_RULES[1], `${name} gets ${difference} (${page!.wordCount} words, visitors ${visitor.wordCount})`, url, config));
    } else if (page!.wordCount > visitor.wordCount * MORE_CONTENT) {
      // Often a choice, such as a paywall opened to robots: shown, not reported.
      access = 'more content';
    }
    const canRead = (robots === 'allowed' || Boolean(bot.mayIgnoreRobots)) && !result.refusal && !difference;
    bots.push({ name, owner, use, robots: shown, canRead, status: page?.status, words: page?.wordCount, access });
  }
  if (stopped) failures.push(`${url}: the site started to refuse visitors too (${stopped}), ${bots.filter((b) => b.access === 'not tested').length} robot(s) not tested. Try again later`);

  for (const [origin, reading] of known) {
    const robots = await reading;
    if ('failure' in robots) findings.push(...toFindings(AI_ACCESS_RULES[2], `robots.txt cannot be read (${robots.failure}): robots stay away`, `${origin}/robots.txt`, config));
  }
  if (needsJavaScript(visitor, html)) findings.push(...toFindings(AI_ACCESS_RULES[3], `Only ${visitor.wordCount} words without JavaScript`, url, config));

  const tested = bots.filter((b) => b.canRead !== undefined);
  return createReport({
    command: 'ai:access', target: url, findings, failures,
    stats: {
      ...(visitor.isHtml ? { 'Words for visitors, without JavaScript': visitor.wordCount } : { File: `not HTML (${visitor.headers['content-type'] ?? 'unknown type'}), its text is not compared` }),
      'Robots that can read the page': `${tested.filter((b) => b.canRead).length}/${tested.length}`,
      Note: 'robots are imitated by name; a firewall that checks addresses may refuse the imitation and accept the real one',
    },
    table: {
      columns: ['robot', 'owner', 'use', 'robots.txt', 'server', 'words'],
      rows: bots.map((b) => [b.name, b.owner, b.use, b.robots, b.access, b.words ?? '-']),
    },
    data: { bots },
  }, config);
}
