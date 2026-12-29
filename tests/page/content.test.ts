import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { defaultConfig } from '../../src/core/config';
import { auditContent } from '../../src/page/content';
import { draftFiles, readDraft } from '../../src/page/draft';
import { frontMatter } from '../../src/page/frontMatter';
import { guessLanguage, Keyword } from '../../src/page/keyword';
import { runCli } from '../helpers/cli';
import { pageFrom } from '../helpers/page';
import { startServer } from '../helpers/server';
import { atMost } from '../helpers/project';

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${'abcdefghij'[i % 10]}`).join(' ');
const audit = (html: string, options: { keyword?: string; lang?: string } = {}) => auditContent(pageFrom(html), options, defaultConfig());
const rules = (html: string, options?: { keyword?: string; lang?: string }) => audit(html, options).findings.map((f) => f.rule).filter((r) => r.startsWith('content-'));

test('finds plurals in French and English', () => {
  const same = (lang: string, pairs: [string, string][]) => {
    for (const [one, many] of pairs) {
      expect(new Keyword(one, lang).missingFrom(many), `${one} in ${many}`).toEqual([]);
      expect(new Keyword(many, lang).missingFrom(one), `${many} in ${one}`).toEqual([]);
    }
  };
  same('fr', [['chaise bleue', 'Les chaises bleues'], ['cheval', 'chevaux'], ['travail', 'travaux'], ['bateau', 'bateaux'], ['tuyau', 'tuyaux'], ['jeu', 'jeux'], ['création', 'creations']]);
  same('en', [['box', 'boxes'], ['cache', 'caches'], ['city', 'cities'], ['key', 'keys'], ['house', 'houses'], ['class', 'classes'], ['movie', 'movies'], ['analysis', 'analysis']]);
  expect(new Keyword('car', 'en').missingFrom('care')).toEqual(['car']);
  // Other languages: exact words.
  expect(new Keyword('silla', 'es').missingFrom('sillas')).toEqual(['silla']);
});

test('counts the keyword, small words aside', () => {
  const keyword = new Keyword("robot d'indexation", 'fr');
  expect(keyword.count("Un robot d'indexation, des robots d’indexation. L'indexation par un robot.")).toBe(2);
  expect(keyword.missingFrom('Le robot')).toEqual(['indexation']);
  expect(new Keyword('the who', 'en').count('The Who are a band')).toBe(1);
  // Nothing to look for: must not search without end.
  expect(new Keyword('🎉', 'en').count('Some text 🎉')).toBe(0);
  // Accents may be separate characters.
  expect(new Keyword('référencement', 'fr').count('Le référencement'.normalize('NFD'))).toBe(1);
  expect(new Keyword('référencement'.normalize('NFD'), 'fr').missingFrom('Le référencement')).toEqual([]);
  expect(guessLanguage('Le chat est dans la maison et les chiens sont avec lui')).toBe('fr');
  expect(guessLanguage('The cat is in the house and it is not for you')).toBe('en');
  expect(guessLanguage('123')).toBeUndefined();
});

test('tells C++ from C, joins e-mail, and searches scripts without spaces', () => {
  expect(new Keyword('C++', 'fr').count('Le C++ et le C#, puis le langage C, puis C++.')).toBe(2);
  expect(new Keyword('C#', 'en').missingFrom('C++ and C')).toEqual(['c#']);
  expect(new Keyword('email', 'fr').count('Un e-mail, des e-mails, un email')).toBe(3);
  expect(new Keyword('e-commerce', 'en').missingFrom('Ecommerce')).toEqual([]);
  expect(new Keyword('椅子', 'ja').missingFrom('東京の椅子はとても良いです。')).toEqual([]);
  expect(new Keyword('椅子', 'ja').count('椅子と椅子')).toBe(2);
  expect(new Keyword('椅子', 'ja').missingFrom('東京')).toEqual(['椅子']);
});

test('a clear article has no problem', () => {
  expect(rules(`<html lang="en"><title>Blue chairs: how to choose</title><nav><p>${words(400)}</p></nav><main><h1>Choosing a blue chair</h1>
    <p>A blue chair suits a bright room.</p><h2>Which blue chair?</h2><p>Short text.</p><h2>Price</h2><p>Short text.</p><img src="a.jpg" alt="A blue chair near a window"></main>`, { keyword: 'blue chair' })).toEqual([]);
});

test('reports where the topic is missing, and says nothing without a keyword', () => {
  const html = `<html lang="en"><title>Welcome</title><main><h1>Our advice</h1><p>${`Some ${words(20)}. `.repeat(6)} Blue chair.</p><h2>One</h2><p>Text.</p><h2>Two</h2><p>Text.</p></main>`;
  expect(rules(html, { keyword: 'blue chair' })).toEqual(['content-keyword-title', 'content-keyword-h1', 'content-keyword-intro', 'content-keyword-headings']);
  expect(rules(html)).toEqual([]);
  expect(rules(html.replace('Our advice', 'Welcome'), { keyword: 'blue chair' })).not.toContain('content-keyword-h1');
});

test('reports repetition, not a normal use', () => {
  const text = (n: number) => `<html lang="en"><main><p>${Array.from({ length: n }, () => `blue chair ${words(20)}.`).join(' ')}</p></main>`;
  expect(rules(text(4), { keyword: 'blue chair' })).not.toContain('content-keyword-repeated');
  expect(rules(text(6), { keyword: 'blue chair' })).toContain('content-keyword-repeated');
  expect(rules(text(6).replace(/worda/g, words(10)), { keyword: 'blue chair' })).not.toContain('content-keyword-repeated');
});

test('shows the long passages, and does not take lists of names for sentences', () => {
  const { findings } = audit(`<html lang="en"><main><p>${words(10)}. Start ${words(40)}. Then ${words(120)}.</p><h2>Long</h2><p>${words(100)}</p><p>${words(100)}</p><p>${words(110)}</p></main>`);
  expect(findings.find((f) => f.rule === 'content-long-sentence')?.details).toContainEqual(expect.stringMatching(/^41 words: Start worda/));
  expect(findings.find((f) => f.rule === 'content-long-paragraph')?.message).toBe('1 paragraph(s) above 150 words');
  expect(findings.find((f) => f.rule === 'content-long-section')?.details).toEqual(['310 words: Long']);
  expect(rules(`<title>T</title><main><p>${Array.from({ length: 60 }, (_, i) => `Name${i}`).join(' · ')}</p></main>`)).toEqual([]);
  expect(rules('<html lang="not a language"><title>T</title><main><p>Fine.</p></main>')).toEqual([]);
});

test('reports alt texts that say nothing, in the text only', () => {
  const { findings } = audit(`<header><img src="/l.svg" alt="logo"></header><main>
    <img src="/1.jpg" alt="IMG_2041"><img src="/2.jpg" alt="photo.jpg"><img src="/3.jpg" alt=""><img src="/4.jpg" alt="A cat"><img src="/5.jpg" alt="a cat"><img src="/5.jpg" alt="A cat"></main>`);
  expect(findings.find((f) => f.rule === 'content-alt-vague')?.details).toEqual(['"IMG_2041": https://example.com/1.jpg', '"photo.jpg": https://example.com/2.jpg']);
  expect(findings.find((f) => f.rule === 'content-alt-duplicate')?.details).toEqual(['"A cat": 2 images']);
});

test('reads YAML and TOML front matter', () => {
  expect(frontMatter('\uFEFF---\r\ntitle: "A: \\"b\\""\r\ndescription: >\r\n  one\r\n  two\r\ntags:\r\n  - x\r\nlist: [a]\r\nkeyword: it\'s # note\r\nsub: \'d\'\'e\'\r\n---\r\nBody\r\n\r\n---\r\n')).toEqual({
    fields: { title: 'A: "b"', description: 'one two', keyword: "it's", sub: "d'e" }, body: 'Body\n\n---\n',
  });
  expect(frontMatter('---\nkeyword: ["seo", guide]\n---\n').fields).toEqual({ keyword: 'seo' });
  expect(frontMatter('---\nkeyword:\n- seo tips\n- guide\ntitle: T\n---\n').fields).toEqual({ keyword: 'seo tips', title: 'T' });
  expect(frontMatter('+++\ntitle = "T"\n+++\nBody').fields).toEqual({ title: 'T' });
  expect(frontMatter('---\ntitle: "On two\n  lines \\u00e9"\nkeyword: ["blue, chair", x]\n...\nBody').fields).toEqual({ title: 'On two lines é', keyword: 'blue, chair' });
  expect(frontMatter('---\ntitle: ~\nkeyword: null\nseo:\n  title: Other\nkeywords: [a]\n---\n').fields).toEqual({});
  expect(frontMatter('---\nkeyword: [\n  chair, table\n]\ntitle: a # b\n---\n').fields).toMatchObject({ title: 'a' });
  expect(frontMatter('+++\n  title = "T"\ntags = [\n"a",\n]\nkeyword = [\n"k",\n]\ndescription = """\nLong\ntext"""\n[params]\ntitle = "Other"\n+++\n').fields).toEqual({ title: 'T', keyword: 'k', description: 'Long text' });
  expect(frontMatter('Text\n\n---\na: b\n---\n').fields).toEqual({});
});

const DRAFT = `---\ntitle: Choisir une chaise bleue\nlang: fr\nkeyword: chaises bleues\n---\n{% include toc.html %}\n> [!NOTE]\n> Une note.\n\nUne chaise bleue.\n\n![](photos/a.jpg)\n\n[ici](autre.md)\n`;

test('reads drafts, and checks them from the command line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  mkdirSync(join(dir, 'posts', '.hidden'), { recursive: true });
  writeFileSync(join(dir, 'posts', 'a.md'), DRAFT);
  writeFileSync(join(dir, 'posts', 'b.html'), '<title>B</title><p>Text</p>');
  writeFileSync(join(dir, 'posts', '.hidden', 'c.md'), 'x');
  writeFileSync(join(dir, 'posts', 'data.json'), '{}');
  expect(draftFiles(join(dir, 'posts'))).toEqual([join(dir, 'posts', 'a.md'), join(dir, 'posts', 'b.html')]);
  expect(draftFiles('example.com')).toBeUndefined();
  expect(() => draftFiles('missing.md')).toThrow('File not found');
  expect(() => draftFiles(join(dir, 'posts', 'data.json'))).toThrow('Unknown extension');

  const draft = readDraft(join(dir, 'posts', 'a.md'));
  expect(draft.page.mainText).toBe('Une note. Une chaise bleue. ici');
  expect(draft.page.images[0]).toMatchObject({ src: 'photos/a.jpg', alt: null });

  const result = await runCli(['content', 'posts/a.md', './posts/a.md', join(dir, 'posts/a.md'), '--format', 'json', '--report', 'sarif=out.sarif', '--fail-on', 'warning'], { cwd: dir });
  expect(result.code).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report.findings.map((f: { rule: string }) => f.rule)).toEqual(['image-alt', 'link-text-generic']);
  expect(report.stats.Articles).toBe(1);
  expect(report.findings[0].url).toBe('posts/a.md');
  expect(result.stdout).not.toContain('draft.invalid');
  expect(readFileSync(join(dir, 'out.sarif'), 'utf8')).toContain('"uri": "posts/a.md"');
  expect((await runCli(['content', 'posts/a.md'], { cwd: dir })).code).toBe(0);
  expect((await runCli(['content', 'nope.md'], { cwd: dir })).code).toBe(2);
});

const folderWith = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'seobear-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
};

test('shows addresses as they are written, and survives lone or repeated markers', () => {
  const dir = folderWith({
    'a.md': '![](/img/a.png) ![](../b.png) ![](../../c/d.png) ![](e.png) ![](https://example.com/f.png)',
    'b.md': 'Before {{ lone.\n\nKept {{ tag }}text {% x %}here.',
    'c.md': '{%'.repeat(100_000),
    'd.md': `---\nkeyword: [${' '.repeat(100_000)}x\n---\n`,
  });
  expect(readDraft(join(dir, 'a.md')).page.images.map((i) => i.src)).toEqual(['/img/a.png', '../b.png', '../../c/d.png', 'e.png', 'https://example.com/f.png']);
  expect(readDraft(join(dir, 'b.md')).page.mainText).toBe('Before {{ lone. Kept text here.');
  const start = Date.now();
  readDraft(join(dir, 'c.md'));
  readDraft(join(dir, 'd.md'));
  expect(audit(`<main><p>${'Some words here. '.repeat(10_000)}</p></main>`)).toMatchObject({ words: 30_000, sentences: expect.closeTo(10_000, -2) });
  expect(Date.now() - start).toBeLessThan(atMost(5000));
});

test('reads MDX without its imports and components', () => {
  const dir = folderWith({
    'a.mdx': `---\ntitle: T\n---\nimport Card from './Card.astro'\nimport {\n  Tabs,\n} from 'x'\n\nexport const a = 1\n\n{/* hidden\n\nnote */}\n<Card>\nSome **bold** text.\n</Card>\n\nUse <Icon name="x" /> here.\nimport duties are low.\n`,
  });
  expect(readDraft(join(dir, 'a.mdx')).page.blocks.map((b) => b.text)).toEqual(['Some bold text.', 'Use here. import duties are low.']);
});

test('what cannot be read is told, and does not lose the rest', async () => {
  const dir = folderWith({ 'ok.md': '---\ntitle: A title for this article\nkeyword: "🎉"\n---\nSome text.\n', 'untitled.md': 'Some text.', 'empty.md': '' });
  symlinkSync('nowhere.md', join(dir, 'broken.md'));
  const server = await startServer((req, res) => {
    if (req.url === '/ko') res.statusCode = 404;
    if (req.url === '/moved') res.writeHead(301, { location: '/a' });
    else res.setHeader('content-type', req.url === '/pdf' ? 'application/pdf' : 'text/html');
    res.end('<title>A title for this article</title><p>Some text.</p>');
  });
  const urls = ['ko', 'pdf', 'a', 'a', 'moved'].map((path) => `${server.url}/${path}`);
  const result = await runCli(['content', '.', ...urls, '--format', 'json'], { cwd: dir });
  await server.close();
  expect(result.code).toBe(2);
  const report = JSON.parse(result.stdout);
  expect(report.stats).toMatchObject({ Articles: 4, 'Without any text': 1 });
  expect(report.failures).toEqual([
    expect.stringMatching(/^broken.md cannot be read/), 'ok.md: the keyword "🎉" has no word to look for', `${urls[0]} answers 404`, `${urls[1]} is not an HTML page`,
  ]);
  expect(report.findings.filter((f: { rule: string }) => f.rule === 'content-title-missing').map((f: { url: string }) => f.url)).toEqual(['empty.md', 'untitled.md']);

  const empty = await runCli(['content', 'empty.md'], { cwd: dir });
  expect(empty.code).toBe(2);
  expect(empty.stderr).toContain('No text to check in empty.md');
  const sarif = await runCli(['content', join(dir, 'untitled.md'), '--format', 'sarif'], { cwd: dir });
  expect(sarif.stdout).toContain('"uri": "untitled.md"');
});

test('reads the usual forms of front matter', () => {
  const fields = (text: string) => frontMatter(text).fields;
  expect(fields('+++\ntitle = "Say \\"hi\\""\n+++\nText')).toEqual({ title: 'Say "hi"' });
  expect(fields("---\ntitle: 'It''s here' # note\ndescription: >\n  On two\n  lines\ntags: [a, b]\nauthor:\n  name: Jo\nlang: fr # French\n---\n")).toEqual({
    title: "It's here", description: 'On two lines', lang: 'fr',
  });
  expect(fields('---\nkeyword:\n  - "blue chair"\n  - other\n---\n')).toEqual({ keyword: 'blue chair' });
  expect(fields('---\nkeyword: [blue chair, other]\n---\n')).toEqual({ keyword: 'blue chair' });
  // A line in the middle of the text is no front matter.
  expect(frontMatter('Text\n---\ntitle: x\n---\n').fields).toEqual({});
  expect(() => draftFiles(mkdtempSync(join(tmpdir(), 'seobear-')))).toThrow('No .md, .mdx or .html file');
});
