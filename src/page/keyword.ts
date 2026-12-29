/** Finds a keyword in a text, plurals included in French and English. */

/** Words that carry no topic. */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  `a an and are as at be but by can do for from has have how i if in is it its more my new no not of on or our out so than that the
  their there they this to up us was we what when which who why will with you your all about get one other over any use using
  au aux avec ce ces cet cette comme comment dans de des du elle en est et eux il ils je la le les leur leurs lui ma mais mes moi mon
  ne nos notre nous on ou où par pas plus pour pourquoi qu que quel quelle quels qui sa sans se ses si son sont sur ta te tes toi ton tous tout toute
  toutes tu un une vos votre vous y à été être c d j l m n s t`.split(/\s+/),
);

/** Accents may be separate characters, that some alphabets always need. */
export const wordsOf = (text: string): string[] => text.normalize('NFC').toLowerCase().replace(/[’']/g, ' ').match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];

const FRENCH = new Set('le la les des du une est et dans pour que qui sur avec pas vous nous ce cette sont au'.split(' '));
const ENGLISH = new Set('the of and to is that for with you are this it be on your as can from not have'.split(' '));

/** "fr" or "en" from the most common words, when one is clearly ahead. */
export function guessLanguage(text: string): string | undefined {
  let french = 0;
  let english = 0;
  for (const word of wordsOf(text)) {
    if (FRENCH.has(word)) french++;
    if (ENGLISH.has(word)) english++;
  }
  if (french > english * 2) return 'fr';
  return english > french * 2 ? 'en' : undefined;
}

/**
 * Same form for the singular and the plural of a word. It is not always a real
 * word, which does not matter: both sides of a comparison go through here.
 */
function singular(word: string, lang: string | undefined): string {
  if (word.length <= 3) return word;
  if (lang === 'fr') {
    // cheval, chevaux: chevau. travail, travaux: travau. bateau, bateaux: bateau.
    return word.replace(/[sx]$/, '').replace(/(al|ail)$/, 'au');
  }
  if (lang === 'en') {
    // boxes: box. caches, cache: cach. cities, city: citie.
    return word.replace(/([^sui])s$/, '$1').replace(/(x|z|ch|sh|ss)e$/, '$1').replace(/([^aeiou])y$/, '$1ie');
  }
  return word;
}

/** Like `wordsOf`, but C++ and C# are not C, and e-mail is email. */
const tokens = (text: string): string[] =>
  text.normalize('NFC').toLowerCase().replace(/[’']/g, ' ').replace(/(?<![\p{L}\p{N}\p{M}])([em])[-‑](?=\p{L}{3})/gu, '$1').match(/[\p{L}\p{N}\p{M}]+(?:\+\+|#(?![\p{L}\p{N}]))?/gu) ?? [];

/** Scripts written without spaces: words cannot be told apart, texts are searched instead. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const plain = (text: string) => text.normalize('NFKC').toLowerCase();

/** Whether there is something to look for: an emoji is not a word. */
export const hasWords = (text: string): boolean => /[\p{L}\p{N}]/u.test(text);

const reduce = (word: string, lang: string | undefined) => singular(word.normalize('NFD').replace(/[\u0300-\u036f]/g, ''), lang);

export class Keyword {
  /** Words to look for, as typed. */
  private readonly words: string[];
  private readonly forms: string[];
  private readonly onlyStopWords: boolean;
  /** Parts to search, for scripts without spaces. */
  private readonly parts?: string[];

  constructor(readonly text: string, private readonly lang: string | undefined) {
    if (UNSPACED.test(text)) this.parts = plain(text).split(/\s+/).filter(Boolean);
    const all = tokens(text);
    const useful = all.filter((w) => !STOP_WORDS.has(w));
    this.onlyStopWords = !useful.length;
    this.words = [...new Set(this.onlyStopWords ? all : useful)];
    this.forms = (this.onlyStopWords ? all : useful).map((w) => reduce(w, lang));
  }

  private read(text: string): string[] {
    const all = tokens(text);
    return (this.onlyStopWords ? all : all.filter((w) => !STOP_WORDS.has(w))).map((w) => reduce(w, this.lang));
  }

  /** Words of the keyword that the text lacks, in any order. */
  missingFrom(text: string): string[] {
    if (this.parts) return this.parts.filter((part) => !plain(text).includes(part));
    const found = new Set(this.read(text));
    return this.words.filter((w) => !found.has(reduce(w, this.lang)));
  }

  /** Times the whole keyword appears, small words aside: "chaise en bois" counts for "chaise bois". */
  count(text: string): number {
    if (this.parts) return Math.min(...this.parts.map((part) => plain(text).split(part).length - 1));
    // Nothing to look for would be found without end.
    if (!this.forms.length) return 0;
    const words = this.read(text);
    let count = 0;
    for (let i = 0; i + this.forms.length <= words.length;) {
      if (this.forms.every((form, j) => words[i + j] === form)) {
        count++;
        i += this.forms.length;
      } else i++;
    }
    return count;
  }
}
