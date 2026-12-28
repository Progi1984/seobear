# seobear

SEO audit CLI for the terminal and CI.

## Install

Requires Node.js 20.19 or later.

```sh
npm ci && npm run build
node dist/index.js --help
```

## Commands

| Command | What it does |
|---|---|
| `doctor:https <domain>` | HTTP must redirect to a working HTTPS page of the same site |
| `doctor:www <domain>` | www and non-www must end on a single host (`--prefer www\|apex\|any`) |
| `audit <urls...>` | Audits pages: indexing, content, links, images, structured data, hreflang, performance, security |
| `crawl <url>` | Crawls a site and audits every page, plus broken links, redirects, orphans, duplicates, sitemap, robots.txt, hreflang, images, AI crawlers |
| `lighthouse <urls...>` | Runs Lighthouse and fails below `--min-performance`, `--min-seo`... |
| `diff <before.json> <after.json>` | Compares two JSON reports: new and fixed problems, pages added or removed, changed titles, canonicals... |
| `rules` | Lists every rule (`--json` for tools) |

### Crawling

```sh
seobear crawl https://example.com --max-pages 2000 --exclude '*/search*'
```

- The crawl starts from the links, then visits the sitemap URLs that no page links to.
- robots.txt and `Crawl-delay` are respected (user agent `seobear`), for pages, redirects and files, unless `--ignore-robots`. When robots.txt answers with a server error, the crawl stops: robots must then stay away.
- With `--max-depth`, the pages of the sitemap are read but their links are not followed.
- Pages that answer 401, 403 or 429 only refuse robots: they are counted in the report, not reported as broken.
- External links and images, scripts and stylesheets are checked; disable with `--no-external` and `--no-resources`.
- The JSON report lists every page with its depth, incoming links and internal PageRank.
- The health score is the share of internal URLs without error.

### JavaScript sites

`audit --render` and `crawl --render` read pages after running their JavaScript in Chromium, and report content that is missing from the server HTML. Playwright and Lighthouse are optional:

```sh
npm install playwright && npx playwright install chromium   # --render
npm install lighthouse                                      # seobear lighthouse
```

- Each page is requested once, then given to the browser, which starts without the cookies of the other pages. It loads the images and scripts it needs, without pause between them, except those that robots.txt forbids.
- A redirect made by JavaScript is followed like any other one, and reported by `meta-refresh`.
- When the JavaScript of a page never stops or crashes, `render-failed` says so and the HTML of the server is used.
- Set `CHROME_PATH` to use an existing browser.
- `lighthouse` does not support `--auth`, `--header` and the headers of the configuration: Lighthouse would send them to third parties. A page that cannot be measured gives the exit code 2, and the others are still reported.

## Reports

The report is printed in the `--format` of your choice. `--report <format>=<file>` also writes files, and can be repeated:

```sh
seobear audit https://example.com --report junit=seo.xml --report html=seo.html
```

Formats: `console`, `json`, `junit`, `sarif`, `markdown`, `html`, `csv`.

## Only fail on regressions

Keep the JSON report of a run and compare the next ones with it. Known problems are left out of the report and of the exit code:

```sh
seobear crawl https://example.com --format json --fail-on never > baseline.json
seobear crawl https://preview.example.com --baseline baseline.json
```

- Host names are left out of the comparison, so a preview can be compared with production. A preview may keep the canonicals and the sitemap of production: this is not a new problem.
- Sizes, times and counts may move without being reported. A new HTTP status, canonical or element is.
- The JSON report of a run with `--baseline` keeps the known problems: it can be the next baseline.
- A problem only counts as fixed when its page was read again.

## Configuration

`seobear.config.json` in the current directory, or `--config <file>`:

```json
{
  "failOn": "warning",
  "rules": { "csp": "off", "image-alt": "error" },
  "thresholds": { "titleMax": 70, "minWords": 150 },
  "ignore": [{ "rule": "noindex", "url": "https://example.com/account/*" }],
  "headers": { "Authorization": "Bearer ${PREVIEW_TOKEN}" },
  "crawl": { "maxPages": 1000, "exclude": ["*/search*"] }
}
```

`${NAME}` in headers is read from the environment. Headers and `--auth` are only sent to the audited host, and only over HTTPS unless you type the address with `http://`.

Thresholds: `titleMin`, `titleMax`, `descriptionMin`, `descriptionMax`, `minWords`, `slowResponseMs`, `maxHtmlKb`, `maxUrlLength`, `maxRedirects`, `maxDepth`, `maxImageKb`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Everything is fine |
| 1 | A finding reaches `--fail-on` (default: `error`) |
| 2 | The check could not run (network, invalid option, missing credentials) |

A bad certificate, a redirect loop or a redirect to a host that does not exist is a fault of the site: the exit code is 1.

When a page cannot be read, `audit` still reports the others, with an `unreachable` finding for this one.

Behind a proxy, set `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` and `HTTP_PROXY`.
