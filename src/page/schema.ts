import { absoluteUrl, type Page } from './parse';

type Item = Record<string, unknown>;

/** Properties Google requires for rich results; a nested array means "at least one of". */
const REQUIRED: Record<string, (string | string[])[]> = {
  Product: ['name', ['offers', 'review', 'aggregateRating']],
  Offer: [['price', 'priceSpecification']],
  AggregateOffer: ['lowPrice', 'priceCurrency'],
  AggregateRating: ['ratingValue', ['ratingCount', 'reviewCount']],
  Review: ['author', 'reviewRating'],
  Rating: ['ratingValue'],
  BreadcrumbList: ['itemListElement'],
  QAPage: ['mainEntity'],
  Question: ['name', ['acceptedAnswer', 'suggestedAnswer']],
  Answer: ['text'],
  Event: ['name', 'startDate', 'location'],
  Recipe: ['name', 'image'],
  LocalBusiness: ['name', 'address'],
  JobPosting: ['title', 'description', 'datePosted', 'hiringOrganization', ['jobLocation', 'applicantLocationRequirements']],
  VideoObject: ['name', 'thumbnailUrl', 'uploadDate'],
  SoftwareApplication: ['name', 'offers', ['aggregateRating', 'review']],
};

/** Only the subject of the page gets a rich result, not what an article mentions or an offer sells. */
const SUBJECTS = new Set(['Product', 'Event', 'Recipe', 'LocalBusiness', 'JobPosting', 'SoftwareApplication']);
const SUBJECT_KEYS = new Set(['', 'mainEntity', 'itemListElement', 'item']);

const SUBTYPES: Record<string, string> = Object.fromEntries(Object.entries({
  Event: `BusinessEvent ChildrensEvent ComedyEvent DanceEvent EducationEvent ExhibitionEvent Festival FoodEvent Hackathon LiteraryEvent MusicEvent
    ScreeningEvent SocialEvent SportsEvent TheaterEvent VisualArtsEvent`,
  SoftwareApplication: 'MobileApplication WebApplication',
  LocalBusiness: `AnimalShelter ArchiveOrganization AutomotiveBusiness AutoBodyShop AutoDealer AutoPartsStore AutoRental AutoRepair AutoWash GasStation
    MotorcycleDealer MotorcycleRepair ChildCare Dentist DryCleaningOrLaundry EmploymentAgency EntertainmentBusiness AdultEntertainment AmusementPark
    ArtGallery Casino ComedyClub MovieTheater NightClub FinancialService AccountingService AutomatedTeller BankOrCreditUnion InsuranceAgency
    FoodEstablishment Bakery BarOrPub Brewery CafeOrCoffeeShop Distillery FastFoodRestaurant IceCreamShop Restaurant Winery HealthAndBeautyBusiness
    BeautySalon DaySpa HairSalon HealthClub NailSalon TattooParlor HomeAndConstructionBusiness Electrician GeneralContractor HVACBusiness HousePainter
    Locksmith MovingCompany Plumber RoofingContractor InternetCafe LegalService Attorney Notary Library LodgingBusiness BedAndBreakfast Campground
    Hostel Hotel Motel Resort VacationRental MedicalBusiness MedicalClinic Optician Pharmacy Physician ProfessionalService RealEstateAgent
    RecyclingCenter SelfStorage ShoppingCenter SportsActivityLocation BowlingAlley ExerciseGym GolfCourse PublicSwimmingPool SkiResort SportsClub
    StadiumOrArena TennisComplex Store BikeStore BookStore ClothingStore ComputerStore ConvenienceStore DepartmentStore ElectronicsStore Florist
    FurnitureStore GardenStore GroceryStore HardwareStore HobbyShop HomeGoodsStore JewelryStore LiquorStore MensClothingStore MobilePhoneStore
    MovieRentalStore MusicStore OfficeEquipmentStore OutletStore PawnShop PetStore ShoeStore SportingGoodsStore TireShop ToyStore WholesaleStore
    TelevisionStation TouristInformationCenter TravelAgency VeterinaryCare`,
}).flatMap(([parent, names]) => names.split(/\s+/).map((name) => [name, parent])));
export const generalType = (type: string) => (Object.hasOwn(SUBTYPES, type) ? SUBTYPES[type]! : type);

/** What an item without type stands for. */
const TYPE_OF_KEY: Record<string, string> = { offers: 'Offer', aggregateRating: 'AggregateRating', review: 'Review', reviews: 'Review', reviewRating: 'Rating' };

/** Types that had their own display in Google results, and when it ended. */
const RETIRED: Record<string, string> = {
  FAQPage: 'May 2026',
  HowTo: 'September 2023',
  ClaimReview: 'June 2025',
  SpecialAnnouncement: 'July 2025',
};

const DATES = ['datePublished', 'dateModified', 'dateCreated', 'startDate', 'endDate', 'uploadDate', 'datePosted', 'validThrough', 'priceValidUntil'];
const URLS = ['url', 'logo', 'thumbnailUrl', 'contentUrl', 'embedUrl', 'sameAs'];
const NUMBERS = ['price', 'lowPrice', 'highPrice', 'ratingCount', 'reviewCount', 'bestRating', 'worstRating', 'position'];

const ISO_DATE = /^\d{4}(-\d{2}(-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?)?)?$/;
const MAX_DEPTH = 20;

export const typesOf = (item: Item): string[] =>
  [item['@type']].flat().filter((t): t is string => typeof t === 'string').map((t) => t.replace(/^(https?:\/\/(www\.)?schema\.org\/|schema:)/, ''));

export const isItem = (value: unknown): value is Item => typeof value === 'object' && value !== null && !Array.isArray(value);
/** `{"@id": "..."}` alone points to an item described elsewhere. */
const isReference = (item: Item) => '@id' in item && Object.keys(item).length === 1;
/** null, "", [] and {} say nothing. */
export const isFilled = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(isFilled) : isItem(value) ? Object.keys(value).length > 0 : value !== undefined && value !== null && (value as string | number | boolean).toString().trim() !== '';

interface Found {
  item: Item;
  path: string;
  /** Declared types, or the one that its place implies. */
  types: string[];
  /** Property that holds the item, empty at the top. */
  key: string;
  /** Types of the items around it, the closest last. */
  parents: string[];
}

/** Every described item, nested ones included, with its path. */
export function allItems(items: Item[]): Found[] {
  const found: Found[] = [];
  const visit = (value: unknown, path: string, key: string, parents: string[], depth: number) => {
    if (depth > MAX_DEPTH) return;
    if (Array.isArray(value)) value.forEach((v, i) => visit(v, value.length > 1 ? `${path}[${i}]` : path, key, parents, depth + 1));
    else if (isItem(value) && !isReference(value)) {
      const declared = typesOf(value);
      const types = declared.length || !Object.hasOwn(TYPE_OF_KEY, key) ? declared : [value.lowPrice === undefined ? TYPE_OF_KEY[key]! : 'AggregateOffer'];
      const here = path || (types[0] ?? '');
      if (types.length) found.push({ item: value, path: here, types, key, parents });
      for (const [name, child] of Object.entries(value)) {
        if (typeof child === 'object') visit(child, here ? `${here}.${name}` : name, name, [...parents, ...types], depth + 1);
      }
    }
  };
  for (const item of items) visit(item, '', '', [], 0);
  return found;
}

/** Every type described by the page, nested ones included, sorted. */
export const schemaTypes = (page: Page): string[] =>
  [...new Set(allItems(page.jsonLd.flatMap((j) => j.items)).flatMap(({ item }) => typesOf(item)))].sort();

/** Tags that must not be lost from one report to the next. */
export const pageSignals = (page: Page) => ({
  structuredData: schemaTypes(page),
  hreflang: [...new Set(page.hreflangs.map((h) => h.lang.toLowerCase()))].sort(),
  openGraph: Object.keys(page.openGraph).filter((name) => page.openGraph[name]).sort(),
  ...(page.server ? { rendered: true } : {}),
});

export const retiredTypes = (page: Page): string[] =>
  schemaTypes(page).flatMap((type) => (Object.hasOwn(RETIRED, type) ? [`${type} (since ${RETIRED[type]})`] : []));

function requiredBy(type: string, { key, parents }: Found): (string | string[])[] {
  const general = generalType(type);
  if (SUBJECTS.has(general) && !SUBJECT_KEYS.has(key)) return [];
  // The price of a service or the questions of a FAQ have no rich result.
  if (general === 'Offer' && !(key === 'offers' && ['Product', 'SoftwareApplication'].includes(generalType(parents.at(-1) ?? '')))) return [];
  if (['Question', 'Answer'].includes(general) && !parents.includes('QAPage')) return [];
  return Object.hasOwn(REQUIRED, general) ? REQUIRED[general]! : [];
}

/** Each step of a breadcrumb has a name and, except the last one, an address. */
function brokenSteps({ item: list, path }: Found): string[] {
  const steps = [list.itemListElement].flat().filter((step): step is Item => isItem(step) && !isReference(step));
  return steps.flatMap((step, i) => {
    const page = isItem(step.item) ? step.item : {};
    const missing = [
      ...(isFilled(step.position) ? [] : ['position']),
      ...(isFilled(step.name) || isFilled(page.name) ? [] : ['name']),
      ...(isFilled(step.item) || i === steps.length - 1 ? [] : ['item']),
    ];
    return missing.length ? [`${path}.itemListElement[${i}] (ListItem): ${missing.join(', ')}`] : [];
  });
}

export function missingProperties(items: Item[]): string[] {
  return allItems(items).flatMap((found) => {
    const { item, path, types } = found;
    const untyped = typesOf(item).length ? [] : [`${path}: @type (${types[0]})`];
    return [...untyped, ...types.flatMap((type) => {
      const missing = requiredBy(type, found).filter((prop) => ![prop].flat().some((name) => isFilled(item[name])));
      const label = path === type ? type : `${path} (${type})`;
      return missing.length ? [`${label}: ${missing.map((m) => [m].flat().join(' or ')).join(', ')}`] : [];
    }), ...(types.includes('BreadcrumbList') ? brokenSteps(found) : [])];
  });
}

export function isDate(value: string): boolean {
  if (!ISO_DATE.test(value) || Number.isNaN(Date.parse(value.replace(' ', 'T')))) return false;
  // JavaScript reads February 31 as March 3.
  const [year = 0, month = 1, day] = value.slice(0, 10).split('-').map(Number);
  return day === undefined || day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}
const isNumber = (value: string) => /^-?\d+(\.\d+)?$/.test(value);
/** Google also reads "60%" and "6/10". */
const FRACTION = /^(\d+(?:\.\d+)?)\s*(?:%|\/\s*(\d+(?:\.\d+)?))$/;

export function invalidValues(items: Item[]): string[] {
  return allItems(items).flatMap(({ item, path, types }) => {
    const problems: string[] = [];
    const check = (names: string[], isValid: (value: string) => boolean, expected: string) => {
      for (const name of names) {
        for (const value of [item[name]].flat()) {
          if ((typeof value !== 'string' && typeof value !== 'number') || !isFilled(value)) continue;
          if (!isValid(String(value).trim())) problems.push(`${path}.${name}: "${String(value).slice(0, 60)}", expected ${expected}`);
        }
      }
    };
    check(DATES, isDate, 'an ISO 8601 date');
    check(URLS, (v) => /^https?:\/\//i.test(v) && URL.canParse(v), 'an absolute URL');
    check(NUMBERS, isNumber, 'a number with a dot');
    check(['ratingValue'], (v) => isNumber(v) || FRACTION.test(v), 'a number with a dot, a fraction or a percentage');
    check(['priceCurrency'], (v) => /^[A-Z]{3}$/.test(v), 'an ISO 4217 currency');
    check(['availability', 'itemCondition'], (v) => /^(https?:\/\/(www\.)?schema\.org\/|schema:)?[A-Z][A-Za-z]+$/.test(v), 'a schema.org value');
    if (types.some((t) => /Rating$/.test(t)) && isFilled(item.ratingValue)) {
      const { ratingValue, bestRating = 5, worstRating = 0 } = item as Record<string, number | string>;
      const fraction = FRACTION.exec(String(ratingValue).trim());
      const isOut = fraction ? Number(fraction[1]) > Number(fraction[2] ?? 100) : Number(ratingValue) > Number(bestRating) || Number(ratingValue) < Number(worstRating);
      if (isOut) problems.push(`${path}.ratingValue: "${ratingValue}" is out of range`);
    }
    return problems;
  });
}

const ARTICLE_TYPES = /^(Article|\w*NewsArticle|(LiveBlog|Blog)Posting|TechArticle|APIReference|Report|(Medical)?ScholarlyArticle|SatiricalArticle|AdvertiserContentArticle)$/;
const isArticleType = (type: string) => ARTICLE_TYPES.test(type);

/** Home page of the site or of one of its languages. */
export const isHome = ({ url, lang }: Page): boolean => {
  const { pathname } = new URL(url);
  const code = /^\/([a-z]{2})(-[a-z]{2,4})?\/?$/i.exec(pathname)?.[1]?.toLowerCase();
  return pathname === '/' || (code !== undefined && (!lang || lang.toLowerCase().split(/[-_]/)[0] === code));
};

const SAME_PAGE = ['url', '@id', 'mainEntityOfPage'];
/** JSON-LD of the article that the page is about. A list describes several articles, none of which is the page. */
export function articleOf(page: Page): Item | undefined {
  const articles = allItems(page.jsonLd.flatMap((j) => j.items)).filter(({ types, key }) => types.some(isArticleType) && ['', 'mainEntity'].includes(key)).map(({ item }) => item);
  if (articles.length < 2) return articles[0];
  const address = (value: unknown) => String(isItem(value) ? (value['@id'] ?? value.url) : value).replace(/#.*$/, '').replace(/\/$/, '');
  return articles.find((item) => SAME_PAGE.some((name) => item[name] !== undefined && address(item[name]) === page.url.replace(/\/$/, '')));
}

/** og:type is not enough: many sites declare "article" on every page, lists included. */
export const isArticle = (page: Page): boolean =>
  !isHome(page) && (Boolean(page.meta['article:published_time']) || articleOf(page) !== undefined || page.markupTypes.filter(isArticleType).length === 1);

/** News are not meant to be updated. */
export const isNews = (page: Page): boolean => {
  const article = articleOf(page);
  return [...(article ? typesOf(article) : []), ...page.markupTypes].some((type) => /NewsArticle$|^LiveBlogPosting$/.test(type));
};

/** "Back" or "Read more" is not the name of a page. */
const NOT_A_NAME = /^\W*(back|return|retour|previous|précédent|read more|learn more|more|see all|view all|voir|tous|toutes|en savoir|lire|here|ici)(?![\p{L}])|^[←‹«<]/iu;

const AVAILABILITY: Record<string, string> = { instock: 'InStock', available: 'InStock', outofstock: 'OutOfStock', oos: 'OutOfStock', preorder: 'PreOrder', backorder: 'BackOrder', discontinued: 'Discontinued' };

export interface Proposal {
  jsonLd: Item;
  /** What the page does not say, or not in a usable format. */
  missing: string[];
  /** Why nothing is proposed. */
  skipped?: string;
}

function reasonToSkip(page: Page): string | undefined {
  if (!page.isHtml) return 'not an HTML page';
  if (page.noindex) return 'noindex page';
  if (page.canonical && page.canonical !== page.url) return `the canonical page is ${page.canonical}`;
  const broken = page.jsonLd.find((j) => j.error);
  return broken && `repair the invalid JSON-LD first (${broken.error})`;
}

/** Structured data built only from what the page says. Nothing is invented: gaps are listed. */
export function proposeSchema(page: Page): Proposal {
  const graph: Item[] = [];
  const jsonLd = { '@context': 'https://schema.org', '@graph': graph };
  const missing: string[] = [];
  const skipped = reasonToSkip(page);
  if (skipped) return { jsonLd, missing, skipped };

  const { url } = page;
  const { origin, pathname, hostname } = new URL(url);
  const existing = new Set([...page.markupTypes, ...allItems(page.jsonLd.flatMap((j) => j.items)).flatMap(({ types }) => types)]);
  const has = (...types: string[]) => types.some((type) => existing.has(type));
  /** The value when it is usable; its absence, or the reason, is listed otherwise. */
  const need = (value: string | undefined, name: string, isValid: (value: string) => boolean = () => true): string | undefined => {
    if (value && isValid(value)) return value;
    missing.push(value ? `${name}: "${value.slice(0, 60)}" is not valid` : name);
    return undefined;
  };
  const compact = (item: Item) => Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined && v !== ''));

  const { meta, openGraph } = page;
  const siteName = openGraph.site_name;
  const title = page.headings.find((h) => h.level === 1)?.text || openGraph.title || page.titles[0];
  const image = openGraph.image ? absoluteUrl(openGraph.image, url) : undefined;
  const description = page.descriptions[0];
  const price = meta['product:price:amount'] ?? meta['og:price:amount'];

  if (isHome(page)) {
    if (!has('Organization') && ![...existing].some((t) => generalType(t) === 'LocalBusiness')) {
      graph.push(compact({
        '@type': 'Organization', '@id': `${origin}/#organization`, url: `${origin}/`,
        name: need(siteName, 'Organization.name (og:site_name)'), logo: need(undefined, 'Organization.logo'),
        sameAs: need(undefined, 'Organization.sameAs (your official profiles)'),
      }));
    }
    // Google reads the name of the site on its main home page only.
    if (pathname === '/' && !has('WebSite')) {
      graph.push(compact({ '@type': 'WebSite', '@id': `${origin}/#website`, url: `${origin}/`, name: siteName || hostname, inLanguage: page.lang }));
    }
    return { jsonLd, missing };
  }

  if (price || openGraph.type?.startsWith('product')) {
    if (!has('Product', 'ProductGroup')) {
      const amount = need(price, 'Product.offers.price (product:price:amount)', isNumber);
      const currency = need(meta['product:price:currency'] ?? meta['og:price:currency'], 'Product.offers.priceCurrency (product:price:currency)', (v) => /^[A-Z]{3}$/.test(v));
      const stock = AVAILABILITY[(meta['product:availability'] ?? meta['og:availability'] ?? '').toLowerCase().replace(/[^a-z]/g, '')];
      const brand = meta['product:brand'];
      graph.push(compact({
        '@type': 'Product', name: need(title, 'Product.name'), description, image: need(image, 'Product.image (og:image)'),
        sku: meta['product:retailer_item_id'], brand: brand ? { '@type': 'Brand', name: brand } : undefined,
        offers: amount && currency ? compact({ '@type': 'Offer', url, price: amount, priceCurrency: currency, availability: stock && `https://schema.org/${stock}` }) : undefined,
      }));
    }
  } else if (isArticle(page) || openGraph.type === 'article') {
    if (![...existing].some(isArticleType)) {
      const author = need(meta.author, 'Article.author', (v) => !/^(https?:|@)|\w@\w/.test(v));
      graph.push(compact({
        '@type': 'Article', mainEntityOfPage: url, headline: need(title, 'Article.headline'), description,
        image: need(image, 'Article.image (og:image)'), inLanguage: page.lang,
        datePublished: need(meta['article:published_time'], 'Article.datePublished', isDate),
        dateModified: need(meta['article:modified_time'], 'Article.dateModified', isDate),
        author: author && { '@type': 'Person', name: author },
        // Described here: Google does not look for it on another page.
        publisher: siteName ? { '@type': 'Organization', name: siteName, url: `${origin}/` } : undefined,
      }));
    }
  } else if (existing.size === 0) {
    graph.push(compact({ '@type': 'WebPage', '@id': url, url, name: need(title, 'WebPage.name'), description, inLanguage: page.lang }));
  }
  if (!has('BreadcrumbList') && title) {
    const nameOf = (target: string) =>
      page.links.find((l) => l.url.replace(/\/$/, '') === target && l.text && l.text.length <= 60 && !NOT_A_NAME.test(l.text));
    const folders = pathname.split('/').filter(Boolean);
    // Names come from the links of the page to its parents; the address is no substitute.
    const named = folders.slice(0, -1).flatMap((_, i) => {
      const link = nameOf(`${origin}/${folders.slice(0, i + 1).join('/')}`);
      return link ? [{ name: link.text, item: link.url }] : [];
    });
    const steps = [{ name: nameOf(origin)?.text ?? (siteName || hostname), item: `${origin}/` }, ...named, { name: title }];
    graph.push({ '@type': 'BreadcrumbList', itemListElement: steps.map((step, i) => ({ '@type': 'ListItem', position: i + 1, ...step })) });
  }
  return { jsonLd, missing };
}

/** Ready to paste in a page: `</script>` in a title must not close the tag. */
export const toScript = (jsonLd: Item) =>
  `<script type="application/ld+json">\n${JSON.stringify(jsonLd, null, 2).replace(/</g, '\\u003c')}\n</script>`;
