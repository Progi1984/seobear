import { test, expect } from '@playwright/test';
import { auditContent } from '../../src/page/content';
import { defaultConfig } from '../../src/core/config';
import { crawl, DEFAULT_CRAWL_OPTIONS } from '../../src/crawl/crawler';
import { auditSite } from '../../src/crawl/rules';
import { HttpClient } from '../../src/http/client';
import { pageFrom } from '../helpers/page';
import { startServer } from '../helpers/server';
import { siteFrom } from '../helpers/site';
import { atMost } from '../helpers/project';

const NOTHING = { fakeButtons: [], unlabelled: [], unnamed: [] };

test('accepts every way to name a control', () => {
  expect(pageFrom(`<body>
    <label for="a">A</label><input id="a"><label>B <input></label><input aria-label="C"><select title="D"></select>
    <input type="hidden"><input type="submit"><div style="display: none"><input name="trap"></div><div hidden><button></button></div>
    <button>E</button><button><img src="/x.png" alt="F"></button><button aria-label="G"></button><button><svg><title>H</title></svg></button>
    <div onclick="x()"><a href="/card">Card</a></div><div role="button" tabindex="0" onclick="x()">I</div>
    <span id="t" hidden>L</span><input aria-labelledby="t"><input type="image" alt="M"><input type="button" value="N"><input type="reset">
    <div role="tablist"><div role="tab" onclick="x()">O</div></div><div onclick="event.stopPropagation()">P</div><div contenteditable onclick="x()"></div>
    <button><span onclick="x()">J</span></button><a href="/k" onclick="x()">K</a></body>`).controls).toEqual(NOTHING);
});

test('finds controls that cannot be understood', () => {
  expect(pageFrom(`<body><a class="buy" onclick="x()">Buy</a><div role="button" onclick="x()">No keyboard</div>
    <textarea name="message"></textarea><input id="mail" placeholder="E-mail"><div role="button" tabindex="0"></div></body>`).controls).toEqual({
    fakeButtons: ['<a class="buy"> "Buy"', '<div> "No keyboard"'],
    unlabelled: ['<textarea name="message">', '<input id="mail">, only a placeholder: "E-mail"'],
    unnamed: ['<div>'],
  });
});

test('an empty or hidden name is no name', () => {
  const { unlabelled, unnamed } = pageFrom(`<body><label for="a"> </label><input id="a"><input id="b" aria-labelledby="lost">
    <label><select id="c"><option>Choice</option></select></label><button id="d"><span style="display:none">Close</span></button>
    <input id="e" type="image" src="/x.png"><input id="f" type="button"><input id="g" type="submit" value=""></body>`).controls;
  expect(unlabelled).toEqual(['<input id="a">', '<input id="b">', '<select id="c"> "Choice"']);
  expect(unnamed).toEqual(['<button id="d">', '<input id="e">', '<input id="f">', '<input id="g">']);
});

test('elements in one another do not take minutes', () => {
  const start = Date.now();
  for (const tag of ['div onclick="x()"', 'div role="button"']) {
    expect(pageFrom(`<body>${`<${tag}>`.repeat(10_000)}</body>`).controls).toMatchObject(tag.includes('role') ? { unnamed: { length: 10_000 } } : { fakeButtons: { length: 10_000 } });
  }
  expect(Date.now() - start).toBeLessThan(atMost(10_000));
});

test('the main image is large and near the top', () => {
  const main = (html: string) => pageFrom(`<main>${html}</main>`).mainImage;
  const photo = '<img src="/photo.jpg" width="800" loading="lazy">';
  expect(main(`<img src="/logo.png" width="40"><h1>Title</h1>${photo}`)).toEqual({ src: 'https://example.com/photo.jpg', lazy: true });
  expect(main('<img src="/photo.jpg" width="800">')?.lazy).toBe(false);
  expect(main('<img src="/unknown.jpg" loading="lazy">')).toBeUndefined();
  // The first one may be the main image: the next one is not accused.
  expect(main(`<img src="/hero.jpg">${photo}`)).toBeUndefined();
  expect(main(`<img src="/icon.svg"><div hidden><img src="/modal.jpg" width="900"></div>${photo}`)?.lazy).toBe(true);
  expect(pageFrom(`<body><header>${photo}</header><h1>Title</h1></body>`).mainImage).toBeUndefined();
  expect(main(`<p>${'word '.repeat(80)}</p>${photo}`)).toBeUndefined();
});

test('heavy images need a modern format and several sizes', () => {
  const site = siteFrom({
    '/': `<img src="/a.jpg"><img src="/b.webp" srcset="/b2.webp 2x"><img src="/small.png"><img src="/huge.png" srcset="/h.png 2x"><img src="/v.svg">
      <picture><source type="image/avif" srcset="/c.avif"><img src="/c.jpg"></picture>`,
  });
  const add = (name: string, kb: number, type: string) => site.resources.set(`https://example.com/${name}`, { status: 200, bytes: kb * 1024, type });
  add('a.jpg', 200, 'image/jpeg');
  add('b.webp', 200, 'image/webp');
  add('c.jpg', 200, 'image/jpeg');
  add('small.png', 50, 'image/png');
  add('huge.png', 900, 'image/png');
  add('v.svg', 200, 'image/svg+xml');
  const found = Object.fromEntries(auditSite(site, defaultConfig()).filter((f) => f.rule.startsWith('image-')).map((f) => [f.rule, f.details]));
  expect(found).toEqual({
    'image-weight': ['900 KB https://example.com/huge.png'],
    'image-format': ['200 KB JPEG https://example.com/a.jpg'],
    'image-responsive': ['200 KB https://example.com/a.jpg'],
  });
});

test('figures need a source in their paragraph', () => {
  const claims = (html: string) =>
    auditContent(pageFrom(`<html lang="en"><main>${html}</main></html>`), {}, defaultConfig()).findings.find((f) => f.rule === 'content-claim-source')?.details ?? [];
  expect(claims('<p>We sell chairs. 47% of buyers prefer blue ones.</p>')).toEqual(['47% of buyers prefer blue ones.']);
  expect(claims('<p>Des études montrent que le bleu apaise.</p><p>Il touche 3,5 millions de personnes.</p>')).toHaveLength(2);
  expect(claims('<p>According to a study, 12 % of chairs are blue.</p>')).toHaveLength(1);
  for (const unsourced of [
    'Une étude récente montre que le bleu apaise.', 'A recent study found that blue is calming.', '47% of buyers prefer blue <a href="#top">back to top</a>.',
    'This shows that 47% of buyers prefer blue.', 'Studies show that 47% prefer blue.',
  ]) expect(claims(`<p>${unsourced}</p>`), unsourced).toHaveLength(1);
  for (const fine of [
    '<p>47% of buyers prefer blue, <a href="https://a.com/study">says this study</a>.</p>',
    '<p>According to Gartner, 47% of buyers prefer blue.</p>', '<p>Selon l’Insee, 47 % des foyers en ont une.</p>',
    '<p>47% of buyers prefer blue [1].</p>', '<p>47% of buyers prefer blue.</p><p>Source: Gartner</p>',
    '<p>According to a 2023 study by Gartner, 47% of buyers prefer blue.</p>', '<p>Selon une étude de l’Insee, 47 % des foyers en ont une.</p>',
    '<p>47% of buyers prefer blue (Gartner, 2023).</p>', '<p>L’Insee estime que 47 % des foyers en ont une.</p>', '<p>A Gartner study found that 47% prefer blue.</p>',
    '<p>47% of buyers prefer blue <a href="#fn1">1</a>.</p>', '<p>Get 20% off today.</p>', '<p>Chairs at 20% off.</p>', '<p>Set the width to 50% of the screen.</p>',
    '<p>This chair is 100% cotton and costs 45 euros in 2026.</p>',
  ]) expect(claims(fine), fine).toEqual([]);
});

test('only images are requested as images, and the header of the user comes first', async () => {
  const accepts = new Map<string, string | undefined>();
  const server = await startServer((req, res) => {
    accepts.set(req.url!, req.headers.accept);
    if (req.url === '/robots.txt') return res.writeHead(404).end();
    return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>x</title><img src="/a.jpg"><script src="/a.js"></script>');
  });
  try {
    const crawlWith = (client: HttpClient) => crawl(`${server.url}/`, DEFAULT_CRAWL_OPTIONS, { client });
    await crawlWith(new HttpClient({ retries: 0 }));
    expect(accepts.get('/a.jpg')).toContain('image/webp');
    expect(accepts.get('/a.js')).toBe('*/*');
    await crawlWith(new HttpClient({ retries: 0, headers: { accept: 'image/png' }, headersFor: () => true }));
    expect(accepts.get('/a.jpg')).toBe('image/png');
  } finally {
    await server.close();
  }
});
