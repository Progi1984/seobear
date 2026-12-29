import type { Config } from '../core/config';
import { toFindings } from '../core/report';
import type { Finding, Issue, RuleMeta } from '../core/types';
import { isSameSite } from '../utils/domain';
import { countWords, type Block, type Page } from './parse';

/**
 * How easy a page is to quote for an AI assistant. These are editorial hints:
 * no engine documents its criteria, hence the `info` severity.
 */
interface CitabilityRule extends RuleMeta {
  /** Undefined when the page passes, null when the question makes no sense for it. */
  check: (content: Content, page: Page) => Issue | string | undefined | null;
}

export interface Section {
  heading: string;
  blocks: Block[];
  words: number;
  /** Words of plain text: lists and tables are already split. */
  proseWords: number;
}
interface Content {
  words: number;
  sections: Section[];
  /** Text before the first subheading. */
  intro: Section;
  blocks: Block[];
}

/** Below this, there is not enough text to judge. */
export const MIN_WORDS = 150;
const LONG_PAGE = 600;
const LONG_SECTION = 350;
const MAX_FIRST_PARAGRAPH = 90;
const MIN_FIRST_PARAGRAPH = 12;

const QUESTION_MARK = /[?？؟]\s*$/;
/** Questions without a question mark. "Who we are", "What's new" and "Do not disturb" are not. */
const QUESTION = new RegExp(`^(${[
  '(how|what|why|when|where|who|which)( much| many| long| often)? (to|is|are|was|were|do|does|did|can|could|should|will|would|has|have|happens|makes)',
  'which', '(can|could|should|is|are|do|does|did|will)(?! not )',
  'comment', 'pourquoi', 'quand', 'où', 'combien', 'quel(le)?s?', 'que (faire|faut|signifie|veut|vaut|devient)', "qu['’](est|y|en|ils?|elles?|on)", 'qui (est|sont|peut|doit|a)',
  'est-ce', '(faut|peut|doit|a|y a)-(t-)?(il|on)', '(à|a|de|en|dans|pour|sur|avec|par) (quoi|quel(le)?s?|combien|qui)',
].join('|')})(?![\\p{L}])`, 'iu');
/** Openings that mean nothing once the passage is taken out of its page. "This guide..." names its subject. */
const DANGLING = new RegExp(`^(${[
  '(it|they|he|she)', "(this|that|these|those)( (also|only|then))?( (is|are|was|were|can|could|will|would|should|may|might|must|has|have|had|means|makes|allows|helps|works|does|leads|gives|lets|happens|includes|shows|depends)|['’]s)",
  'as (mentioned|seen|explained) (above|before|earlier)', 'il', 'elle', 'ils', 'elles', 'cela', 'ça', 'ceci', 'celui-ci', 'celle-ci', 'ceux-ci', 'celles-ci', 'ces derniers', 'ces dernières',
  'comme (vu|indiqué|expliqué) (plus haut|ci-dessus|précédemment)',
].join('|')})(?![\\p{L}])`, 'iu');
/** "It is important to", "Il ne faut pas": the pronoun stands for nothing. */
const IMPERSONAL = new RegExp(`^(${[
  "it(['’]s| is| was| takes| depends| seems| turns| makes sense| (can|may|might|will) (be|take))",
  "il (ne |n['’]|s['’]|se |me |te |nous |vous |lui |leur )*((est|était|sera|faut|faudra|faudrait|existe|agit|suffit|convient|peut|pourrait|vaut|arrive|reste|semble|paraît|manque|importe|devient|avère)|y (en )?(a|avait|aura))",
].join('|')})(?![\\p{L}])`, 'iu');

/** A measure, an amount or a number above ten: neither "HTML5", nor "2026", nor "step 2", nor "1.4.2". */
const NUMBER = /(?<![\p{L}\p{N}.,_-])([€$£]\s?)?(\d{1,3}(?:[\s\u00a0\u202f.,]\d{3})+|\d+)([.,]\d+)?(?![.,]?\d)(\s?(?:%|€|\$|£|ms|s|min|h|km|kg|cm|mm|m|g|mo|go|ko|mb|gb|kb|x|k)(?![\p{L}\p{N}]))?(?![\p{L}\p{N}])/giu;
function hasFigure(text: string): boolean {
  return [...text.matchAll(NUMBER)].some(([, currency, whole = '', decimals, unit]) => {
    const value = Number(whole.replace(/\D/g, ''));
    const isYear = whole.length === 4 && value >= 1900 && value < 2100;
    return Boolean(currency || decimals || unit) || (value >= 10 && !isYear);
  });
}

/** Share buttons and profiles are not sources. */
const SOCIAL = /(^|\.)(facebook|twitter|x|linkedin|instagram|tiktok|threads|whatsapp|reddit|getpocket|bsky|pinterest)\.[a-z.]+$|^(wa|t)\.me$/;

/** The hints about words only know these languages. */
const isKnownLanguage = (page: Page) => !page.lang || /^(en|fr)([-_]|$)/i.test(page.lang);

export function readContent(page: Page): Content {
  let hasTitle = false;
  const intro: Section = { heading: '', blocks: [], words: 0, proseWords: 0 };
  const sections = [intro];
  for (const block of page.blocks) {
    if (block.type === 'heading') {
      // The first h1 names the page: what follows is still its introduction.
      if (block.level !== 1 || hasTitle) sections.push({ heading: block.text, blocks: [], words: 0, proseWords: 0 });
      hasTitle ||= block.level === 1;
      continue;
    }
    const section = sections.at(-1)!;
    section.blocks.push(block);
    const words = countWords(block.text);
    section.words += words;
    if (block.type === 'paragraph') section.proseWords += words;
  }
  return {
    sections: sections.slice(1), intro,
    blocks: sections.flatMap((s) => s.blocks), words: sections.reduce((sum, s) => sum + s.words, 0),
  };
}

export const excerpt = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);

export const CITABILITY_RULES: CitabilityRule[] = [
  {
    id: 'cite-answer-first', severity: 'info', category: 'ai',
    description: 'The page should open with a short paragraph that answers its topic',
    check: ({ intro }) => {
      const first = intro.blocks.find((b) => b.type === 'paragraph' && countWords(b.text) >= MIN_FIRST_PARAGRAPH);
      if (!first) return 'No paragraph before the first subheading: open with the answer in two or three sentences';
      const words = countWords(first.text);
      return words > MAX_FIRST_PARAGRAPH ? `The first paragraph has ${words} words: give the answer in fewer than ${MAX_FIRST_PARAGRAPH}` : undefined;
    },
  },
  {
    id: 'cite-question-headings', severity: 'info', category: 'ai',
    description: 'Some subheadings should be the questions that people ask',
    check: ({ sections }, page) => {
      if (sections.length < 3) return null;
      if (sections.some((s) => QUESTION_MARK.test(s.heading))) return undefined;
      if (!isKnownLanguage(page)) return null;
      return sections.some((s) => QUESTION.test(s.heading)) ? undefined : `None of the ${sections.length} subheadings is a question`;
    },
  },
  {
    id: 'cite-long-section', severity: 'info', category: 'ai',
    description: 'Long sections should be split under precise subheadings',
    check: ({ intro, sections }) => {
      const long = [intro, ...sections].filter((s) => s.proseWords > LONG_SECTION);
      return long.length
        ? { message: `${long.length} section(s) above ${LONG_SECTION} words of plain text`, details: long.map((s) => `${excerpt(s.heading) || '(introduction)'}: ${s.proseWords} words`) }
        : undefined;
    },
  },
  {
    id: 'cite-standalone', severity: 'info', category: 'ai',
    description: 'Sections should make sense out of their page: name the subject instead of "it" or "this"',
    check: ({ sections }, page) => {
      if (!isKnownLanguage(page)) return null;
      const openings = sections.flatMap((s) => (s.blocks[0]?.type === 'paragraph' ? [s.blocks[0].text] : []));
      if (!openings.length) return null;
      const dangling = openings.filter((text) => DANGLING.test(text) && !IMPERSONAL.test(text));
      return dangling.length ? { message: `${dangling.length} section(s) opening with a vague word`, details: dangling.map(excerpt) } : undefined;
    },
  },
  {
    id: 'cite-figures', severity: 'info', category: 'ai',
    description: 'Precise figures make a text easier to quote',
    check: ({ words, blocks }) => {
      if (words < LONG_PAGE / 2) return null;
      return blocks.some((b) => hasFigure(b.text)) ? undefined : 'No figure in the text';
    },
  },
  {
    id: 'cite-sources', severity: 'info', category: 'ai',
    description: 'Long texts should link to their sources',
    check: ({ words }, page) => {
      if (words < LONG_PAGE) return null;
      const external = page.links.some((l) => l.inContent && !isSameSite(l.url, page.url) && !SOCIAL.test(new URL(l.url).hostname));
      return external ? undefined : 'No link to an external source in the text';
    },
  },
  {
    id: 'cite-structure', severity: 'info', category: 'ai',
    description: 'Long texts should have a list or a table',
    check: ({ words, blocks }) => {
      if (words < LONG_PAGE) return null;
      return blocks.some((b) => b.type === 'list' || b.type === 'table') ? undefined : 'No list or table in the text';
    },
  },
];

export type Outcome = 'passed' | 'to improve' | 'not relevant' | 'off';

export interface Citability {
  /** Share of the relevant checks that pass; undefined when there is too little text. */
  score?: number;
  words: number;
  /** Result of each check, by rule. Empty when there is too little text. */
  checks: Record<string, Outcome>;
  findings: Finding[];
}

export function countChecks(checks: Record<string, Outcome>): { passed: number; relevant: number } {
  const outcomes = Object.values(checks);
  const passed = outcomes.filter((o) => o === 'passed').length;
  return { passed, relevant: passed + outcomes.filter((o) => o === 'to improve').length };
}

export function auditCitability(page: Page, config: Config): Citability {
  const content = readContent(page);
  if (content.words < MIN_WORDS) return { words: content.words, checks: {}, findings: [] };
  const findings: Finding[] = [];
  const checks: Record<string, Outcome> = {};
  for (const rule of CITABILITY_RULES) {
    // A rule that the user turned off must not lower the score.
    const outcome = config.rules[rule.id] === 'off' ? 'off' : rule.check(content, page);
    checks[rule.id] = outcome === 'off' ? 'off' : outcome === null ? 'not relevant' : outcome === undefined ? 'passed' : 'to improve';
    if (checks[rule.id] === 'to improve') findings.push(...toFindings(rule, outcome as Issue | string, page.url, config));
  }
  const { passed, relevant } = countChecks(checks);
  return { score: relevant ? Math.round((passed / relevant) * 100) : undefined, checks, words: content.words, findings };
}
