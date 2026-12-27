import { siteDomain } from '../utils/domain';
import type { Page } from './parse';
import { allItems, articleOf, generalType, isDate, isFilled, isItem } from './schema';

type Item = Record<string, unknown>;
const jsonLdOf = (page: Page) => allItems(page.jsonLd.flatMap((j) => j.items));

/** A name, or a reference to a person described elsewhere. */
const isNamed = (author: unknown): boolean =>
  Array.isArray(author) ? author.some(isNamed) : isItem(author) ? isFilled(author.name) || isFilled(author['@id']) || isFilled(author.url) : isFilled(author);

/** Only the author of the article: comments and reviews have theirs. */
export function hasAuthor(page: Page): boolean {
  const { meta } = page;
  return Boolean(meta.author || meta['article:author'] || meta['dc.creator'] || meta['parsely-author']) || page.hasAuthorLink || page.markupProps.author.length > 0 ||
    isNamed(articleOf(page)?.author) || jsonLdOf(page).some(({ item, key }) => key === '' && isItem(item) && /Page$/.test(String(item['@type'])) && isNamed(item.author));
}

/** Publication and update dates of the article. The <time> tags only count without any other: they may date something else. */
export function datesOf(page: Page): Date[] {
  const { meta, markupProps } = page;
  const pages = jsonLdOf(page).filter(({ item, key }) => key === '' && /Page$/.test(String(item['@type']))).map(({ item }) => item);
  const read = (values: unknown[]) => values.flat().flatMap((value) => {
    // "10:30" or "P2D" are valid in <time> but are not dates.
    const text = typeof value === 'string' ? value.trim() : '';
    if (!/^\d{4}-\d{2}/.test(text)) return [];
    if (isDate(text)) return [new Date(text.replace(' ', 'T'))];
    // "2026-12-08 13:00:00 +0000 UTC": the day is enough.
    const day = /^\d{4}-\d{2}-\d{2}(?=[ T])/.exec(text)?.[0];
    return day && isDate(day) ? [new Date(day)] : [];
  });
  const declared = read([
    meta['article:published_time'], meta['article:modified_time'], meta['og:updated_time'], meta.date, meta['dc.date'],
    ...[articleOf(page) ?? {}, ...pages].flatMap((item: Item) => [item.datePublished, item.dateModified]),
    ...markupProps.datePublished, ...markupProps.dateModified,
  ]);
  return declared.length ? declared : read(page.times);
}

/** Latest date, those to come left out: they announce something. */
export function lastDated(page: Page, now = Date.now()): Date | undefined {
  const past = datesOf(page).filter((d) => d.getTime() <= now + 86_400_000);
  return past.length ? past.reduce((a, b) => (b > a ? b : a)) : undefined;
}

const isPublisherType = (type: string) =>
  generalType(type) === 'LocalBusiness' ||
  /^(\w*Organization|Corporation|Person|Online(Store|Business)|NGO|Airline|Consortium|Cooperative|MusicGroup|PoliticalParty|SportsTeam|(High|Middle|Elementary)?School|Preschool|CollegeOrUniversity|Hospital|Museum|GovernmentOffice)$/.test(type);
/** Where an item stands for the publisher, unlike the author of a review or a client. */
const PUBLISHER_KEYS = new Set(['', 'publisher', 'mainEntity', 'about', 'creator', 'author', 'copyrightHolder', 'provider', 'sourceOrganization']);
const OTHER_AUTHORS = /^(Review|UserReview|Comment|Product|Rating|AggregateRating|Quotation)$/;

/** What the home page says of who publishes the site. */
export function publisherOf(page: Page): { hasProfiles: boolean } | undefined {
  const items = jsonLdOf(page).filter(({ types, key, parents }) => types.some(isPublisherType) && PUBLISHER_KEYS.has(key) && !parents.some((t) => OTHER_AUTHORS.test(t)));
  const inMarkup = page.markupTypes.some(isPublisherType);
  if (!items.length && !inMarkup) return undefined;
  const own = siteDomain(new URL(page.url).hostname);
  const profiles = [...items.map(({ item }) => item.sameAs), ...page.markupProps.sameAs].flat();
  return { hasProfiles: profiles.some((url) => typeof url === 'string' && /^https?:/i.test(url) && URL.canParse(url) && siteDomain(new URL(url).hostname) !== own) };
}

/** Names of these pages, without accents. The same words are used in addresses: "/ueber-uns". */
const ABOUT = new RegExp(`^(${[
  'about( .{1,30})?', 'who we are', 'our (story|team|company|mission)', 'company', 'team', 'contact( us)?', 'get in touch', 'legal( notice)?', 'imprint',
  'a propos( .{1,30})?', 'apropos', 'qui sommes nous', '(l |notre )?equipe', 'notre (histoire|entreprise|societe|mission)', 'contactez nous', 'nous contacter', 'mentions legales',
  'uber (uns|mich)', 'ueber (uns|mich)', 'kontakt( .{1,20})?', 'impressum', 'unternehmen',
  'sobre (nosotros|mi|nos|mim|a empresa)', 'acerca de( .{1,20})?', 'quienes somos', 'contact[oe]s?', 'aviso legal', 'quem somos', 'contatos?', 'fale conosco',
  'chi (siamo|sono)', 'contatti', 'note legali', 'over (ons|mij)', 'om (oss|os|mig)', 'kontakta oss', 'o nas', 'o firmie', 'meista', 'yhteystiedot',
].join('|')})$`);
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const KNOWN_LANGUAGES = /^(en|fr|de|es|it|pt|nl|sv|da|no|nb|pl|fi)([-_]|$)/i;

/** Undefined when the names of these pages are not known in the language of the page. */
export function linksToAbout(page: Page): boolean | undefined {
  const own = siteDomain(new URL(page.url).hostname);
  const found = page.links.some((l) => {
    const { hostname, pathname } = new URL(l.url);
    if (siteDomain(hostname) !== own) return false;
    let path = pathname;
    try {
      path = decodeURIComponent(pathname);
    } catch { /* Not UTF-8: read as it is. */ }
    return ABOUT.test(plain(l.text)) || path.split('/').filter(Boolean).slice(-2).some((part) => ABOUT.test(plain(part.replace(/\.\w+$/, ''))));
  });
  return found || !page.lang || KNOWN_LANGUAGES.test(page.lang) ? found : undefined;
}
