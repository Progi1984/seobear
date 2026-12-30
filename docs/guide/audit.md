---
description: Crawl a whole site or audit a few pages, compare two crawls and resume an interrupted one.
---

# Audit a site

| Command | What it does |
|---|---|
| [`audit`](../reference/commands.md#audit) | Audits pages: indexing, content, links, images, structured data, hreflang, performance, security |
| [`crawl`](../reference/commands.md#crawl) | Crawls a site and audits every page, plus broken links, redirects, orphans, exact and near duplicates, sitemap, robots.txt, hreflang, images, AI crawlers |
| [`links`](../reference/commands.md#links) | Internal links to add, with their text: pages that mention the topic of another one without linking to it |
| [`schema`](../reference/commands.md#schema) | JSON-LD to add to pages, built from their own content, with the list of what is missing |
| [`diff`](../reference/commands.md#diff) | Compares two JSON reports: new and fixed problems, pages added or removed, changed titles, canonicals..., lost structured data, `hreflang` and Open Graph tags |
| [`doctor:https`](../reference/commands.md#doctorhttps) | HTTP must redirect to a working HTTPS page of the same site |
| [`doctor:www`](../reference/commands.md#doctorwww) | www and non-www must end on a single host (`--prefer www\|apex\|any`) |
| [`rules`](../reference/commands.md#rules) | Lists every rule (`--json` for tools) |

Three rules are about how images load:

- `image-lazy-main`: the main image must not have `loading="lazy"`, which delays it. It is the first image of the content with a `width` of 250 or more, near the top. Nothing is reported when an image without `width` comes first, as it may be the main one.
- `image-format` and `image-responsive`: images above 100 KB should come in WebP or AVIF, and in several sizes. They need `crawl`, which reads the weight of images.

Buttons and form fields are checked too: screen readers and AI agents that act for a visitor need their name. Click handlers added by a script cannot be seen, only the `onclick` attribute.

Every problem has a rule, listed in the [reference](../reference/rules.md).

## Crawling

```sh
seobear crawl https://example.com --max-pages 2000 --exclude '*/search*'
```

- The crawl starts from the links, then visits the sitemap URLs that no page links to.
- robots.txt and `Crawl-delay` are respected (user agent `seobear`), for pages, redirects and files, unless `--ignore-robots`. When robots.txt answers with a server error, the crawl stops: robots must then stay away.
- With `--sample`, a site that lists more pages than `--max-pages` in its sitemap is not read from its first links: some pages of each template are, always the same ones, so that two crawls can be compared. The template is guessed from the shape of the address: `/france/*/*` for the cities of a country. The depth of these pages is unknown.
- `data.templates`, in the JSON report, lists the problems found on almost every page of a template: 5 pages at least, and 80% of those read. They are fixed once, in the template, and `plan` and `report` say so.
- The next pages of a list (`/page/2/`, `?page=2`) may share the title of the first one and stay out of the sitemap.
- With `--max-depth`, the pages of the sitemap are read but their links are not followed.
- Pages that answer 401, 403 or 429 only refuse robots: they are counted in the report, not reported as broken.
- External links and images, scripts and stylesheets are checked; disable with `--no-external` and `--no-resources`.
- The JSON report lists every page with its depth, incoming links and internal PageRank.
- `near-duplicate` compares the words of the texts, without menus, links and headings. It reports pages that share 80% of them (`nearDuplicatePercent`, from 50 to 100), or that include most of another page. Texts under 20 words, versions of a page linked with hreflang and exact copies, which `duplicate-content` reports, are left out.
- The health score is the share of internal URLs without error.
- The text of pages is kept in the temporary folder rather than in memory, and deleted at the end. Set `TMPDIR` to use another disk.

A long crawl can survive an interruption:

```sh
seobear crawl https://example.com --max-pages 50000 --resume crawl.jsonl
```

Run the same command again to continue: pages already read are not requested, except those that answered with a server error. The file is deleted once the report is written. It is kept when many pages could not be read, because the site was probably down: run the command again later. It holds the content of the pages, so keep it private when the site is. A crawl started with other headers or credentials cannot be continued, and two crawls cannot use the same file at once.

`--resume` also works with `report`, `plan`, `links` and `citability --site`.

## Internal links

`links` looks for the subject of each page, from its h1, title and address, in the text of the others. Link texts are those of the page, and only pages in the same language are linked together.

- Menus, existing links, headings and code are left out. A phrase that several pages could claim is never suggested.
- Links from strong pages to weak ones come first. `--format json` lists every suggestion.
- These are ideas to read again: a phrase may have another meaning in its sentence.

## Structured data

`audit` and `crawl` check the JSON-LD of each page, nested items included: properties that Google requires for its rich results, and the format of dates, prices, ratings and URLs.

`schema` writes the JSON-LD that a page lacks: product, article, breadcrumb, organization. It only uses what the page says: a missing or unusable value is listed, never guessed. Read the result again before you paste it. Nothing is proposed for pages in noindex or with another canonical, nor before an invalid block is repaired.

## Who publishes, and when

Five hints, all `info`: they help readers and engines, but none is a confirmed ranking factor.

- `article-author` and `article-date`: articles should give theirs. Those of comments, reviews and related pages do not count.
- `article-old`: last dated more than `maxArticleMonths` ago (24 by default). News are left out.
- `publisher-missing`: the home page should describe its publisher in structured data, with `sameAs` links to its profiles on other sites.
- `about-missing`: the home page should link to an about, contact or legal page.

A page is an article when its metadata or its structured data say so. `og:type` alone is not enough, as many sites declare it everywhere.
