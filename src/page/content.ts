import type { Config, Thresholds } from '../core/config';
import { toFindings } from '../core/report';
import type { Finding, Issue, RuleMeta } from '../core/types';
import { groupBy } from '../utils/group';
import { excerpt, readContent, type Section } from './citability';
import { guessLanguage, Keyword } from './keyword';
import { countWords, pieces, type Page } from './parse';
import { auditPage, PAGE_RULES } from './rules';

/** Writing of an article: what a reader sees, and whether its topic is clear. */
interface Article {
  page: Page;
  keyword?: Keyword;
  h1?: string;
  /** Beginning of the text, after the h1. */
  opening: string;
  sections: Section[];
  paragraphs: { text: string; words: number }[];
  sentences: { text: string; words: number }[];
  /** Sentences with a figure or a study, in a paragraph without any source. */
  claims: string[];
  words: number;
  /** Times the keyword is used in the text and its headings. */
  uses: number;
}
interface ContentRule extends RuleMeta {
  check: (article: Article, thresholds: Thresholds) => Issue | undefined;
}

const OPENING_WORDS = 100;
/** Fewer uses than this are never too many, however short the text. */
const MIN_REPEATED = 5;

const VAGUE_ALT = /^((image|img|photo|picture|pic|screenshot|screen shot|capture|capture d['’]écran|illustration|logo|icon|icône|figure|graph|chart|graphique|untitled|sans titre|dsc|pxl)?[\s_\-\d().]*|\S+\.(jpe?g|png|gif|webp|avif|svg))$/i;

/** Figures and studies that a reader may want to check. "100%" is mostly a way of speaking. */
const CLAIM = new RegExp([
  String.raw`(?<![\d.,])(?!100\s?%)\d+([.,]\d+)?\s?(%|percent\b|pour ?cent(?!\p{L}))(?!\s(off|discount|de (réduction|remise|rabais))(?!\p{L}))`,
  String.raw`\d+([.,]\d+)?\s(millions?|billions?|milliards?)(?!\p{L})`,
  String.raw`\d+([.,]\d+)?\s?(x|times|fois)\s(more|less|faster|higher|better|plus|moins)(?!\p{L})`,
  String.raw`(?<!\p{L})(study|studies|research|surveys?|experts)\s(\p{L}+\s)?(shows?|showed|suggests?|finds?|found|says?|agree)(?!\p{L})`,
  String.raw`(?<!\p{L})(études?|recherches|sondages?|enquêtes?|experts)\s(\p{L}+\s){0,2}(montre|démontre|prouve|indique|révèle|affirme|estime|disent)(nt)?(?!\p{L})`,
].join('|'), 'iu');
/** Offers and settings: "Save 20%", "Set the width to 50%". */
const NOT_A_CLAIM = /^(save|get|enjoy|set|économisez|profitez|bénéficiez|obtenez|réglez|définissez|mettez)(?!\p{L})/iu;

/** A name after the study: "a study by Gartner", "une étude de l'Insee". Names start with a capital letter. */
const STUDY_BY = String.raw`(?:[Ss]tud(?:y|ies)|[Rr]esearch|[Ss]urveys?|[Rr]eports?|[Dd]ata|[Ff]igures|[Ee]xperts|[Éé]tudes?|[Ee]nquêtes?|[Ss]ondages?|[Rr]apports?|[Cc]hiffres|[Dd]onnées)(?:\s\p{L}+){0,2}\s(?:by|from|of|de|du|des|par|d['’])\s?(?:the\s|la\s|le\s|l['’])?\p{Lu}`;
/** First words of a sentence that are not a name. */
const NOT_A_NAME = String.raw`(?:(?:Stud|Survey|Expert|Report|Result|Statistic|Figure|Number|Étude|Enquête|Sondage|Recherche|Résultat|Donnée|Chiffre)\p{L}*|Research|Data|This|That|It|He|She|We|They|Our|One|Another|The|An?|Une?|Les?|La|Des|Cela|Ceci|Ce|Il|Elle|On|Nous)(?!\p{L})`;
const NAMED_SOURCES = [
  /(?<!\p{L})(according to|selon|d['’]après)\s+(?!(an?|une?|des|some|several|many|plusieurs|certain(e?s)?|(les |the )?(experts?|études|studies))(?!\p{L}))|(?<!\p{L})sources?\s?:|\[\^?\d+\]/iu,
  new RegExp(String.raw`(?<!\p{L})${STUDY_BY}`, 'u'),
  // "(Gartner, 2023)"
  /\(\p{Lu}[^()]{1,80}(?<!\d)(19|20)\d{2}[a-z]?\)/u,
  // "A Gartner study found", "L'Insee estime"
  new RegExp(String.raw`(?<!\p{L})(?!${NOT_A_NAME})\p{Lu}[\p{L}\d&.-]+\s(?:(?:study|survey|research|report|data)\s)?(?:estimates?|estimated|found|finds|says?|said|reports|reported|shows?|showed|estime|indique|affirme|constate|révèle|montre|rapporte|annonce)(?!\p{L})`, 'u'),
];
const isSourced = (text: string) => NAMED_SOURCES.some((pattern) => pattern.test(text));

const quoted = (text: string) => `"${text}"`;
const list = (message: string, details: string[]): Issue | undefined => (details.length ? { message: `${details.length} ${message}`, details } : undefined);

/** Whether a short text names the keyword. */
function named({ keyword }: Article, text: string | undefined, where: string): Issue | undefined {
  if (!keyword || !text) return undefined;
  const missing = keyword.missingFrom(text);
  return missing.length ? { message: `${where} lacks ${missing.map(quoted).join(', ')}`, details: [excerpt(text)] } : undefined;
}

export const CONTENT_RULES: ContentRule[] = [
  {
    id: 'content-title-missing', severity: 'warning', category: 'content',
    description: 'An article needs a title',
    check: ({ page }) => (page.titles[0] ? undefined : { message: 'No title' }),
  },
  {
    id: 'content-keyword-title', severity: 'warning', category: 'content',
    description: 'The title should name the topic of the article',
    check: (a) => named(a, a.page.titles[0], 'The title'),
  },
  {
    id: 'content-keyword-h1', severity: 'warning', category: 'content',
    description: 'The h1 should name the topic of the article',
    // One problem, not two, when both have the same text.
    check: (a) => (a.h1 === a.page.titles[0] ? undefined : named(a, a.h1, 'The h1')),
  },
  {
    id: 'content-keyword-intro', severity: 'warning', category: 'content',
    description: `The first ${OPENING_WORDS} words should say what the article is about`,
    check: (a) => named(a, a.opening, 'The beginning of the text'),
  },
  {
    id: 'content-keyword-headings', severity: 'info', category: 'content',
    description: 'At least one subheading should name the topic of the article',
    check: ({ keyword, sections }) =>
      keyword && sections.length > 1 && sections.every((s) => keyword.missingFrom(s.heading).length)
        ? { message: `None of the ${sections.length} subheadings names ${quoted(keyword.text)}` }
        : undefined,
  },
  {
    id: 'content-keyword-repeated', severity: 'warning', category: 'content',
    description: 'Repeating the keyword too often tires readers, and search engines treat it as spam',
    check: ({ keyword, uses, words }, { maxKeywordPercent }) => {
      const percent = (uses / (words || 1)) * 100;
      return keyword && uses >= MIN_REPEATED && percent > maxKeywordPercent
        ? { message: `${quoted(keyword.text)} is used ${uses} times in ${words} words (${percent.toFixed(1)}%, limit ${maxKeywordPercent}%)` }
        : undefined;
    },
  },
  {
    id: 'content-long-sentence', severity: 'info', category: 'content',
    description: 'Long sentences are hard to follow',
    check: ({ sentences }, { maxSentenceWords }) =>
      list(`sentence(s) above ${maxSentenceWords} words`, sentences.filter((s) => s.words > maxSentenceWords).sort((a, b) => b.words - a.words).map((s) => `${s.words} words: ${excerpt(s.text)}`)),
  },
  {
    id: 'content-long-paragraph', severity: 'info', category: 'content',
    description: 'Long paragraphs discourage readers, on phones most of all',
    check: ({ paragraphs }, { maxParagraphWords }) =>
      list(`paragraph(s) above ${maxParagraphWords} words`, paragraphs.filter((p) => p.words > maxParagraphWords).map((p) => `${p.words} words: ${excerpt(p.text)}`)),
  },
  {
    id: 'content-long-section', severity: 'info', category: 'content',
    description: 'Long stretches of text need subheadings',
    check: ({ sections, page }, { maxSectionWords }) =>
      list(`section(s) above ${maxSectionWords} words without a subheading`,
        [readContent(page).intro, ...sections].filter((s) => s.proseWords > maxSectionWords).map((s) => `${s.proseWords} words: ${excerpt(s.heading) || '(before the first subheading)'}`)),
  },
  {
    id: 'content-claim-source', severity: 'info', category: 'content',
    description: 'Figures and studies should have their source next to them: a link, or the name of who says it',
    check: ({ claims }) => list('claim(s) without a source in their paragraph', claims.map(excerpt)),
  },
  {
    id: 'content-alt-vague', severity: 'info', category: 'images',
    description: 'The alt text should say what the image shows, not "image" or a file name',
    check: ({ page }) =>
      list('image(s) with a vague alt text', page.images.filter((i) => i.inContent && i.alt?.trim() && VAGUE_ALT.test(i.alt.trim())).map((i) => `${quoted(i.alt!.trim())}: ${i.src || '(inline image)'}`)),
  },
  {
    id: 'content-alt-duplicate', severity: 'info', category: 'images',
    description: 'Different images need different alt texts',
    check: ({ page }) => {
      const described = page.images.filter((i) => i.inContent && i.src && i.alt?.trim());
      const groups = [...groupBy(described, (i) => i.alt!.trim().toLowerCase())].map(([, images]) => ({ alt: images[0].alt!.trim(), count: new Set(images.map((i) => i.src)).size }));
      return list('alt text(s) shared by several images', groups.filter((g) => g.count > 1).map((g) => `${quoted(g.alt)}: ${g.count} images`));
    },
  },
];

/** Rules of `audit` that depend on the writer rather than on the site. */
const WRITER_RULES = PAGE_RULES.filter((r) => ['title-length', 'description-length', 'heading-order', 'image-alt', 'link-text-missing', 'link-text-generic'].includes(r.id));

function sentencesOf(text: string, lang: string | undefined): string[] {
  let segmenter: Intl.Segmenter;
  try {
    segmenter = new Intl.Segmenter(lang, { granularity: 'sentence' });
  } catch {
    // The lang attribute of a page can be anything.
    segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
  }
  // "Name · Name · Name" is a list, not a long sentence.
  // Unicode rules join "... chairs. 47% of ..."; short words before the dot may be abbreviations ("art. 3").
  const sentences: string[] = [];
  for (const part of text.split(/[·•|]|(?<=\p{L}{4}[.!?…])\s+(?=\d)/u)) {
    // Far longer than any paragraph: a sentence is only cut in texts that are not written for readers.
    for (const piece of pieces(part, 20_000)) {
      for (const { segment } of segmenter.segment(piece)) if (segment.trim()) sentences.push(segment.trim());
    }
  }
  return sentences;
}

function readArticle(page: Page, keywordText: string | undefined, forcedLang: string | undefined): Article {
  const lang = (forcedLang ?? page.lang ?? guessLanguage(page.mainText))?.toLowerCase().split(/[-_]/)[0];
  const { sections, words } = readContent(page);
  const keyword = keywordText ? new Keyword(keywordText, lang) : undefined;
  const start = page.blocks.findIndex((b) => b.type === 'heading' && b.level === 1) + 1;
  const paragraphs = page.blocks.filter((b) => b.type === 'paragraph').map((b) => ({ text: b.text, words: countWords(b.text) }));
  const opening: string[] = [];
  let openingWords = 0;
  for (const block of page.blocks.slice(start)) {
    if (block.type !== 'paragraph') continue;
    if (openingWords >= OPENING_WORDS) break;
    opening.push(block.text);
    openingWords += countWords(block.text);
  }
  return {
    page, keyword, sections, paragraphs, words,
    h1: page.headings.find((h) => h.level === 1)?.text,
    opening: opening.join(' ').split(' ').slice(0, OPENING_WORDS).join(' '),
    sentences: paragraphs.flatMap((p) => sentencesOf(p.text, lang)).map((text) => ({ text, words: countWords(text) })),
    claims: page.blocks.flatMap((b, i) => {
      const next = page.blocks[i + 1]?.text ?? '';
      if (b.type !== 'paragraph' || b.linked || isSourced(b.text) || /^sources?(?!\p{L})/iu.test(next)) return [];
      return sentencesOf(b.text, lang).filter((text) => CLAIM.test(text) && !NOT_A_CLAIM.test(text));
    }),
    uses: keyword ? page.blocks.reduce((sum, b) => sum + keyword.count(b.text), 0) : 0,
  };
}

export interface ContentAudit {
  words: number;
  uses: number;
  sentences: number;
  /** Words in sentences: lists and tables are not sentences. */
  sentenceWords: number;
  findings: Finding[];
}

export function auditContent(page: Page, options: { keyword?: string; lang?: string }, config: Config): ContentAudit {
  const article = readArticle(page, options.keyword, options.lang);
  // Menus and footers belong to the site, not to the article.
  const written = { ...page, links: page.links.filter((l) => l.inContent), images: page.images.filter((i) => i.inContent) };
  return {
    words: article.words, uses: article.uses, sentences: article.sentences.length,
    sentenceWords: article.sentences.reduce((sum, s) => sum + s.words, 0),
    findings: [
      ...CONTENT_RULES.flatMap((rule) => toFindings(rule, rule.check(article, config.thresholds), page.url, config)),
      ...auditPage(written, config, WRITER_RULES),
    ],
  };
}
