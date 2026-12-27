/** robots.txt parser following RFC 9309 (longest match wins, Allow wins ties). */

interface Group {
  agents: string[];
  rules: { allow: boolean; path: string }[];
  crawlDelay?: number;
}

export interface Robots {
  groups: Group[];
  sitemaps: string[];
}

/** Longer files are cut: the standard only asks to read the first 500 KB. */
const MAX_LENGTH = 512 * 1024;

/** One way to write each path: `/privé`, `/priv%c3%a9` and `/priv%C3%A9` are the same. */
const normalize = (path: string) =>
  path
    .replace(/[^!-~\p{Cs}]+/gu, encodeURIComponent)
    .replace(/%[\da-f]{2}/gi, (code) => {
      const char = String.fromCharCode(parseInt(code.slice(1), 16));
      return /[\w.~-]/.test(char) ? char : code.toUpperCase();
    });

export function parseRobots(content: string): Robots {
  const robots: Robots = { groups: [], sitemaps: [] };
  let group: Group | undefined;
  let readingAgents = false;

  for (const line of content.slice(0, MAX_LENGTH).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    // No regular expression: a hostile line could block it for minutes.
    const text = line.split('#', 1).join('');
    const colon = text.indexOf(':');
    if (colon === -1) continue;
    const name = text.slice(0, colon).trim().toLowerCase();
    const value = text.slice(colon + 1).trim();
    switch (name) {
      case 'user-agent':
        if (!readingAgents || !group) {
          group = { agents: [], rules: [] };
          robots.groups.push(group);
        }
        group.agents.push(value.toLowerCase());
        readingAgents = true;
        break;
      case 'allow':
      case 'disallow':
        readingAgents = false;
        if (group && value) group.rules.push({ allow: name === 'allow', path: normalize(value) });
        break;
      case 'crawl-delay':
        readingAgents = false;
        if (group && Number(value) > 0) group.crawlDelay = Number(value);
        break;
      case 'sitemap':
        if (value) robots.sitemaps.push(value);
        break;
    }
  }
  return robots;
}

function groupsFor(robots: Robots, agent: string): Group[] {
  const named = robots.groups.filter((g) => g.agents.includes(agent.toLowerCase()));
  return named.length ? named : robots.groups.filter((g) => g.agents.includes('*'));
}

/** Linear wildcard matching: a RegExp built from "*" sequences could backtrack for ever. */
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0])) return false;
  let position = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    const last = i === parts.length - 1;
    if (last && anchored) return path.length - parts[i].length >= position && path.endsWith(parts[i]);
    const index = path.indexOf(parts[i], position);
    if (index === -1) return false;
    position = index + parts[i].length;
  }
  return !anchored || position === path.length;
}

export function isAllowed(robots: Robots, agent: string, url: string): boolean {
  const { pathname, search } = new URL(url);
  const path = normalize(pathname + search);
  let best: { allow: boolean; length: number } | undefined;
  for (const rule of groupsFor(robots, agent).flatMap((g) => g.rules)) {
    if (!matches(rule.path, path)) continue;
    const { length } = rule.path;
    if (!best || length > best.length || (length === best.length && rule.allow)) best = { allow: rule.allow, length };
  }
  return best?.allow ?? true;
}

export const crawlDelay = (robots: Robots, agent: string): number | undefined =>
  groupsFor(robots, agent).find((g) => g.crawlDelay)?.crawlDelay;
