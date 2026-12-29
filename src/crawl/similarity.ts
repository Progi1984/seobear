import type { Page } from '../page/parse';

/**
 * Near duplicates with MinHash and locality sensitive hashing: comparing every
 * pair would take minutes on a site of a few thousand pages.
 */
const HASHES = 96;
const BANDS = 32;
const ROWS = HASHES / BANDS;
/** Below, a shared sentence is enough to look similar. */
const MIN_WORDS = 20;
/** Texts really compared with each page: those whose signatures are the closest. */
const MAX_COMPARED = 20;

/** 32-bit FNV-1a. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

function mix(value: number, seed: number): number {
  let h = Math.imul(value ^ seed, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  return (h ^ (h >>> 13)) >>> 0;
}
const SEEDS = Array.from({ length: HASHES }, (_, i) => hash(`seed ${i}`));

/** Languages written without spaces between words. */
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function wordsOf(text: string): string[] {
  const lower = text.normalize('NFC').toLowerCase();
  if (UNSPACED.test(lower)) return [...segmenter.segment(lower)].filter((s) => s.isWordLike).map((s) => s.segment);
  return lower.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

/** Hashes of every run of `size` words, sorted so that two lists compare in one pass. */
function runs(words: string[], size: number): Uint32Array {
  const list = new Set<number>();
  for (let i = 0; i + size <= words.length; i++) list.add(hash(words.slice(i, i + size).join(' ')));
  return Uint32Array.from(list).sort();
}

/** Number of values that two sorted lists share. */
function countCommon(a: Uint32Array, b: Uint32Array): number {
  let common = 0;
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) {
      common++;
      i++;
      j++;
    } else if (a[i]! < b[j]!) i++;
    else j++;
  }
  return common;
}

interface Document {
  page: Page;
  /** Every word, repetitions included. */
  words: Uint32Array;
  phrases: Uint32Array;
  signature: Uint32Array;
  /** Last document it was a candidate for: a Set would be too slow. */
  candidateFor?: Document;
}

function documentOf(page: Page): Document | undefined {
  // Without links nor headings: menus are not always marked, and they are the same everywhere.
  const words = wordsOf(page.linkableText);
  if (words.length < MIN_WORDS) return undefined;
  const signature = new Uint32Array(HASHES).fill(0xffffffff);
  for (const value of runs(words, 2)) {
    for (let i = 0; i < HASHES; i++) {
      const h = mix(value, SEEDS[i]!);
      if (h < signature[i]!) signature[i] = h;
    }
  }
  return { page, words: Uint32Array.from(words, hash).sort(), phrases: runs(words, 4), signature };
}

const bandsOf = ({ signature }: Document) =>
  Array.from({ length: BANDS }, (_, band) => `${band}:${signature.subarray(band * ROWS, (band + 1) * ROWS).join()}`);

/** Rough similarity, much faster than comparing the texts. */
function estimate(a: Document, b: Document): number {
  let same = 0;
  for (let i = 0; i < HASHES; i++) if (a.signature[i] === b.signature[i]) same++;
  return same / HASHES;
}

export interface Similar {
  page: Page;
  percent: number;
  /** One page has this share of the text of the other, and much more. */
  isIncluded: boolean;
}

function compare(a: Document, b: Document, minPercent: number): Similar | undefined {
  // The share of common words: a city name in each sentence breaks most phrases, not most words.
  const percent = Math.floor((countCommon(a.words, b.words) / Math.max(a.words.length, b.words.length)) * 100);
  if (percent >= minPercent) return { page: b.page, percent, isIncluded: false };
  // Phrases here: a long text has most of the words of any short one.
  const included = Math.floor((countCommon(a.phrases, b.phrases) / (Math.min(a.phrases.length, b.phrases.length) || 1)) * 100);
  return included >= minPercent ? { page: b.page, percent: included, isIncluded: true } : undefined;
}

/** Versions of a page for several countries are meant to be similar. */
const areAlternates = (a: Page, b: Page) => a.hreflangs.some((h) => h.url === b.url) || b.hreflangs.some((h) => h.url === a.url);

export interface SimilarPages {
  page: Page;
  /** Other pages, the most similar to `page` first. */
  others: Similar[];
}

/** Groups pages whose text is similar. Only the first of several exact copies is read. */
export function nearDuplicates(pages: Page[], minPercent: number): SimilarPages[] {
  const copies = new Set<string>();
  // The same groups whatever the order in which the server answered; the shortest address first.
  const documents = [...pages]
    .sort((a, b) => a.url.length - b.url.length || (a.url < b.url ? -1 : 1))
    .flatMap((page) => {
      if (copies.has(page.contentHash)) return [];
      copies.add(page.contentHash);
      return documentOf(page) ?? [];
    });

  // Share of the pairs of words that stay when the other words are spread over the text.
  const kept = Math.max(0, 1 - 2 * (1 - minPercent / 100));
  const minEstimate = Math.min(0.35, Math.max(0.05, kept / (2 - kept) - 0.15));

  /** Most similar document of the buckets. */
  function closest(document: Document, bands: string[], buckets: Map<string, Document[]>) {
    const candidates: { other: Document; score: number }[] = [];
    for (const band of bands) {
      for (const other of buckets.get(band) ?? []) {
        if (other === document || other.candidateFor === document) continue;
        other.candidateFor = document;
        const score = estimate(document, other);
        if (score >= minEstimate && !areAlternates(document.page, other.page)) candidates.push({ other, score });
      }
    }
    let best: { document: Document; result: Similar } | undefined;
    for (const { other } of candidates.sort((a, b) => b.score - a.score).slice(0, MAX_COMPARED)) {
      const result = compare(other, document, minPercent);
      if (result && result.percent > (best?.result.percent ?? 0)) best = { document: other, result };
    }
    return best;
  }
  const add = (buckets: Map<string, Document[]>, bands: string[], document: Document) => {
    for (const band of bands) {
      const bucket = buckets.get(band);
      if (bucket) bucket.push(document);
      else buckets.set(band, [document]);
    }
  };

  // Each page is only compared with the first one of each group: thousands of pages
  // made from one template would otherwise all be compared with each other.
  const first = new Map<string, Document[]>();
  const members = new Map<string, Document[]>();
  const groups = new Map<Document, Similar[]>();
  for (const document of documents) {
    const bands = bandsOf(document);
    const match = closest(document, bands, first);
    if (match) {
      groups.get(match.document)!.push(match.result);
      add(members, bands, document);
    } else {
      groups.set(document, []);
      add(first, bands, document);
    }
  }
  // A page may only look like another member of a group.
  for (const [document, others] of groups) {
    if (others.length) continue;
    const match = closest(document, bandsOf(document), members);
    if (match) others.push({ ...match.result, page: match.document.page });
  }
  return [...groups].filter(([, others]) => others.length)
    .map(([{ page }, others]) => ({ page, others: others.sort((a, b) => b.percent - a.percent) }));
}
