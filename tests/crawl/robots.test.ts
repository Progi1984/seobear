import { test, expect } from '@playwright/test';
import { crawlDelay, isAllowed, parseRobots } from '../../src/crawl/robots';
import { atMost } from '../helpers/project';

const allowed = (robots: string, path: string, agent = 'seobear') =>
  isAllowed(parseRobots(robots), agent, `https://example.com${path}`);

test('the longest rule wins and Allow wins ties', () => {
  const robots = 'User-agent: *\nDisallow: /a\nAllow: /a/b\nDisallow: /c\nAllow: /c';
  expect(allowed(robots, '/a/x')).toBe(false);
  expect(allowed(robots, '/a/b/c')).toBe(true);
  expect(allowed(robots, '/c')).toBe(true);
});

test('supports wildcards and end anchors', () => {
  const robots = 'User-agent: *\nDisallow: /*.pdf$\nDisallow: /*?sort=\nDisallow: /exact$';
  expect(allowed(robots, '/doc.pdf')).toBe(false);
  expect(allowed(robots, '/doc.pdf?x')).toBe(true);
  expect(allowed(robots, '/list?sort=a')).toBe(false);
  expect(allowed(robots, '/exact')).toBe(false);
  expect(allowed(robots, '/exactly')).toBe(true);
});

test('a named group replaces the default one', () => {
  const robots = 'User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nUser-agent: seobear\nDisallow: /private # why\nCrawl-delay: 2';
  expect(allowed(robots, '/')).toBe(true);
  expect(allowed(robots, '/private')).toBe(false);
  expect(allowed(robots, '/', 'bingbot')).toBe(false);
  expect(crawlDelay(parseRobots(robots), 'seobear')).toBe(2);
});

test('an empty Disallow allows everything', () => {
  expect(allowed('User-agent: *\nDisallow:', '/x')).toBe(true);
  expect(parseRobots('Sitemap: https://a.com/s.xml').sitemaps).toEqual(['https://a.com/s.xml']);
});

test('hostile patterns stay fast', () => {
  const start = Date.now();
  allowed(`User-agent: *\nDisallow: /${'*a'.repeat(200)}$`, `/${'a'.repeat(5000)}b`);
  expect(Date.now() - start).toBeLessThan(atMost(200));
});

test('compares paths whatever their encoding', () => {
  for (const rule of ['/privé/', '/priv%C3%A9/', '/priv%c3%a9/', '/%70riv%C3%A9/']) {
    expect(allowed(`User-agent: *\nDisallow: ${rule}`, '/privé/page'), rule).toBe(false);
  }
  // An encoded slash is not a separator.
  expect(allowed('User-agent: *\nDisallow: /a%2Fb', '/a/b')).toBe(true);
  expect(allowed('User-agent: *\nDisallow: /100%', '/100%25')).toBe(false);
});
