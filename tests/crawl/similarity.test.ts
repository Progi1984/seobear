import { test, expect } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_THRESHOLDS } from '../../src/core/config';
import { SITE_RULES } from '../../src/crawl/rules';
import { nearDuplicates } from '../../src/crawl/similarity';
import type { Page } from '../../src/page/parse';
import { runCli } from '../helpers/cli';
import { pageFrom } from '../helpers/page';
import { siteFrom } from '../helpers/site';
import { atMost } from '../helpers/project';

const words = (seed: number, length = 300) => Array.from({ length }, (_, i) => `w${(seed * 7919 + i * i * 31 + i) % 5000}`);
const text = (seed: number, length?: number) => words(seed, length).join(' ');
const page = (path: string, content: string) => pageFrom(`<main><p>${content}</p></main>`, { url: `https://a.com${path}` });
const groups = (pages: Page[], percent = 80) => nearDuplicates(pages, percent).map((g) =>
  [g.page, ...g.others.map((o) => o.page)].map((p) => p.url.replace('https://a.com', '')));

test('groups similar pages and leaves the others alone', () => {
  const pages = [page('/a', text(1)), page('/bb', `${text(1)} more words`), page('/c', text(2)), page('/short', 'too short')];
  expect(groups(pages)).toEqual([['/a', '/bb']]);
  expect(groups([...pages].reverse())).toEqual([['/a', '/bb']]);
  expect(nearDuplicates(pages, 80)[0].others[0]).toMatchObject({ percent: 99, isIncluded: false });
});

test('finds pages where only a name changes, even often', () => {
  const city = (name: string, every: number) => page(`/${name}`, words(1).map((w, i) => (i % every ? w : name)).join(' '));
  for (const every of [6, 10, 20]) expect(groups([city('lyon', every), city('paris', every)]), `every ${every}`).toEqual([['/lyon', '/paris']]);
  expect(groups([city('lyon', 3), city('paris', 3)])).toEqual([]);
});

test('finds a page included in another one, but not words in common', () => {
  const [found] = nearDuplicates([page('/a', text(1, 200)), page('/long', `${text(1, 200)} ${text(2, 200)}`)], 80);
  expect(found.others).toMatchObject([{ percent: 100, isIncluded: true }]);
  const shuffled = words(1, 200).sort().join(' ');
  expect(groups([page('/a', text(1, 60)), page('/long', `${shuffled} ${text(2, 100)}`)])).toEqual([]);
});

test('reads short texts and languages without spaces', () => {
  expect(groups([page('/a', `${text(1, 30)} red`), page('/b', `${text(1, 30)} blue`)])).toEqual([['/a', '/b']]);
  const japanese = '検索エンジン最適化とは、ウェブサイトを検索結果の上位に表示させるための取り組みです。内容の質と速度、そして使いやすさも大切な要素になります。';
  const other = '今日は天気が良いので、友達と一緒に公園へ行って、お弁当を食べながらゆっくり話しました。';
  expect(groups([page('/a', japanese), page('/b', `${japanese}追加。`), page('/c', other)])).toEqual([['/a', '/b']]);
});

test('every similar page is in a group', () => {
  const base = words(1, 400);
  const step = (k: number) => page(`/${k}`, base.map((w, i) => (i < k * 50 ? `z${i}` : w)).join(' '));
  expect(new Set(groups([0, 1, 2, 3, 4].map(step)).flat())).toEqual(new Set(['/0', '/1', '/2', '/3', '/4']));
  // /2 looks like /1 only, which is already with /0.
  expect(groups([0, 1, 2].map(step))).toEqual([['/0', '/1'], ['/2', '/1']]);
});

test('menus, alternates and exact copies are not near duplicates', () => {
  const menu = `<div class="menu">${words(9, 200).map((w) => `<a href="/${w}">${w} ${w}</a>`).join('')}</div>`;
  expect(groups([1, 2, 3].map((k) => pageFrom(`<body>${menu}<p>${text(k, 30)}</p></body>`, { url: `https://a.com/${k}` })))).toEqual([]);

  const check = (pages: Record<string, string>) => SITE_RULES.find((r) => r.id === 'near-duplicate')!.check(siteFrom(pages), DEFAULT_THRESHOLDS);
  const main = (content: string) => `<main><p>${content}</p></main>`;
  const alternates = '<link rel="alternate" hreflang="en-us" href="/us"><link rel="alternate" hreflang="en-gb" href="/uk">';
  expect(check({ '/us': `${alternates}${main(`${text(1)} color`)}`, '/uk': `${alternates}${main(`${text(1)} colour`)}` })).toEqual([]);
  expect(check({ '/a': main(text(1)), '/copy': main(text(1)) })).toEqual([]);
  expect(check({ '/a': main(text(1)), '/copy': main(text(1)), '/b': main(`${text(1)} x`), '/long': main(`${text(1)} ${text(2)}`) })).toEqual([{
    url: 'https://example.com/a', message: '2 page(s) with almost the same text',
    details: ['https://example.com/long (100% of the shorter one)', 'https://example.com/b (99%)'],
  }]);
});

test('finds almost every pair, quickly', () => {
  const pages = Array.from({ length: 1000 }, (_, i) => page(`/${i}`, `${text(Math.floor(i / 2) + 1)}${i % 2 ? ' one two three four five six' : ''}`));
  const start = Date.now();
  expect(nearDuplicates(pages, 80).length).toBeGreaterThanOrEqual(495);
  expect(Date.now() - start).toBeLessThan(atMost(10_000));
});

test('thousands of pages from one template are one group', () => {
  const pages = Array.from({ length: 6000 }, (_, i) => page(`/${i}`, `${text(1, 200)} item${i} ref${i}`));
  const start = Date.now();
  const found = nearDuplicates(pages, 80);
  expect(found.map((g) => g.others.length)).toEqual([5999]);
  expect(Date.now() - start).toBeLessThan(atMost(20_000));
});

test('pages that share half of their text stay fast', () => {
  const pages = Array.from({ length: 3000 }, (_, i) => page(`/${i}`, `${text(1, 150)} ${Array.from({ length: 150 }, (_, w) => `p${i}x${w}`).join(' ')}`));
  const start = Date.now();
  expect(nearDuplicates(pages, 80)).toEqual([]);
  expect(Date.now() - start).toBeLessThan(atMost(20_000));
});

test('refuses a limit that means nothing', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'seobear-'));
  for (const value of [150, 20]) {
    writeFileSync(join(cwd, 'seobear.config.json'), JSON.stringify({ thresholds: { nearDuplicatePercent: value } }));
    const { code, stderr } = await runCli(['audit', 'https://a.invalid'], { cwd });
    expect([code, stderr]).toEqual([2, expect.stringContaining('must be from 50 to 100')]);
  }
});
