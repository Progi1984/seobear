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
| `crawl <url>` | Crawls a site and audits every page, plus broken links, redirects, orphans, exact and near duplicates, sitemap, robots.txt, hreflang, images, AI crawlers |
| `report <url>` | Complete audit in the terminal, HTML and Markdown, from a single crawl: action plan, problems, internal links, AI assistants |
| `plan <url>` | What to fix first: problems of the crawl, weighted by traffic (`--gsc`) and effort |
| `links <url>` | Internal links to add, with their text: pages that mention the topic of another one without linking to it |
| `schema <urls...>` | JSON-LD to add to pages, built from their own content, with the list of what is missing |
| `citability <urls...>` | How easy pages are to quote for AI assistants (`--site` for the whole site, `--min-score` for CI). Editorial hints: engines do not publish their criteria |
| `lighthouse <urls...>` | Runs Lighthouse, lists every script with its weight and CPU time, and fails below `--min-performance`, `--min-seo`... or above `--max-js` |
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
- `near-duplicate` compares the words of the texts, without menus, links and headings. It reports pages that share 80% of them (`nearDuplicatePercent`, from 50 to 100), or that include most of another page. Texts under 20 words, versions of a page linked with hreflang and exact copies, which `duplicate-content` reports, are left out.
- The health score is the share of internal URLs without error.
- The text of pages is kept in the temporary folder rather than in memory, and deleted at the end. Set `TMPDIR` to use another disk.

A long crawl can survive an interruption:

```sh
seobear crawl https://example.com --max-pages 50000 --resume crawl.jsonl
```

Run the same command again to continue: pages already read are not requested, except those that answered with a server error. The file is deleted once the report is written. It is kept when many pages could not be read, because the site was probably down: run the command again later. It holds the content of the pages, so keep it private when the site is. A crawl started with other headers or credentials cannot be continued, and two crawls cannot use the same file at once.

`--resume` also works with `report`, `plan`, `links` and `citability --site`.

### Complete report

```sh
seobear report https://example.com --output audit.html --output audit.md
```

The whole report is printed in the terminal, and written in HTML or Markdown according to the extension. Without `--output`, it goes to `seobear-report.html`, unless you ask for another format with `--format` or `--report`. The HTML page needs no other file: it can be sent or printed. No account is needed.

- `--gsc example.com`, `--crux` and `--lighthouse` add their data. `--add <report.json>` adds the saved report of another command (`backlinks`, `keywords`, `rank`, `ai:visibility`...).
- `--baseline <report.json>` keeps only what is new, in the problems and in the action plan. The other parts stay complete. A part that is not in this run, such as Lighthouse, is not counted as fixed.
- When a part is missing or incomplete, the report says so and the exit code is 2. Some firewalls refuse the test of AI robots: leave it out with `--no-ai-access`.

### Action plan

```sh
seobear crawl https://example.com --format json --fail-on never > crawl.json
seobear plan https://example.com --crawl crawl.json --gsc example.com --crux
```

- The priority combines severity, the share of the site concerned and the work needed. It is relative: the first action always has 100, even when it is a detail.
- With `--gsc`, pages weigh what they bring in Google, and the plan adds titles that get few clicks and pages close to the first results. Pages that Google may no longer show, such as those in noindex, keep the weight of their internal links. The crawl of a preview is compared with the traffic of production, by path.
- `--crux` reads the Core Web Vitals of the host that was crawled.
- The exit code follows `--fail-on`, as for `crawl`: add `--fail-on never` to only read the plan.
- Possible clicks are rough estimates, to compare actions rather than to forecast.

### Internal links

`links` looks for the subject of each page, from its h1, title and address, in the text of the others. Link texts are those of the page, and only pages in the same language are linked together.

- Menus, existing links, headings and code are left out. A phrase that several pages could claim is never suggested.
- Links from strong pages to weak ones come first. `--format json` lists every suggestion.
- These are ideas to read again: a phrase may have another meaning in its sentence.

### Structured data

`audit` and `crawl` check the JSON-LD of each page, nested items included: properties that Google requires for its rich results, and the format of dates, prices, ratings and URLs.

`schema` writes the JSON-LD that a page lacks: product, article, breadcrumb, organization. It only uses what the page says: a missing or unusable value is listed, never guessed. Read the result again before you paste it. Nothing is proposed for pages in noindex or with another canonical, nor before an invalid block is repaired.

### Who publishes, and when

Five hints, all `info`: they help readers and engines, but none is a confirmed ranking factor.

- `article-author` and `article-date`: articles should give theirs. Those of comments, reviews and related pages do not count.
- `article-old`: last dated more than `maxArticleMonths` ago (24 by default). News are left out.
- `publisher-missing`: the home page should describe its publisher in structured data, with `sameAs` links to its profiles on other sites.
- `about-missing`: the home page should link to an about, contact or legal page.

A page is an article when its metadata or its structured data say so. `og:type` alone is not enough, as many sites declare it everywhere.

### Citability

`citability` gives each page a score: the share of the relevant checks that pass. The table says how many counted, as a short page is judged on fewer of them; `--format json` lists the result of each one.

- Pages under 150 words of text are not scored. With `--min-score`, the command fails with code 2 when no page could be scored.
- Question headings and vague openings are judged in English and French only. In other languages, only a question mark counts.
- These are editorial hints, not rules published by the engines.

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

## Search engine data

Audits need no account. These commands read the data that only search engines have, with free API access. Credentials come from environment variables, never from options.

| Command | Data |
|---|---|
| `gsc:sites` | Search Console properties you can read |
| `gsc:performance <site>` | Clicks, impressions and positions compared with the previous period; drops, opportunities, cannibalization |
| `gsc:decay <site>` | Pages losing clicks for months, the likely reason, and whether it is only a season |
| `gsc:inspect <site> [urls...]` | Whether Google indexed each URL, and the canonical it chose (`--sitemap <url>`, `--file <file>`) |
| `gsc:sitemaps <site>` | Errors Google found in the submitted sitemaps |
| `crux <urls...>` | Core Web Vitals of real Chrome visitors (`--origin`, `--device phone`, `--history`) |
| `bing:sites`, `bing:performance <site>`, `bing:crawl-issues <site>` | Bing Webmaster Tools |
| `bing:backlinks <site>` | Backlinks of your site with their anchor, as known by Bing |
| `indexnow [urls...]` | Tells Bing, Yandex... that pages changed. No account needed |

### Search Console

1. In a Google Cloud project, enable the **Google Search Console API** and create a service account with a JSON key.
2. In Search Console, Settings > Users and permissions, add the e-mail address of the service account.
3. Set one of these variables:

| Variable | Value |
|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | Path of the JSON key |
| `GSC_CREDENTIALS_JSON` | Content of the JSON key, handy as a CI secret |
| `GSC_ACCESS_TOKEN` | OAuth access token obtained by other means |

- Google keeps 16 months: beyond `--days 240`, `gsc:performance` compares nothing.
- `gsc:decay` compares the last three months of each page with its best three. With 15 months, the default, a page that has as many clicks as a year earlier is not reported: it may only be out of season. Pages that are recovering are in the table, but not reported either.
- `gsc:decay` adds up the addresses of a page with or without HTTPS, `www` or a final slash. A page moved to another address looks removed.
- `gsc:inspect` checks 200 URLs unless `--limit` says otherwise, and tells how many are left. Google allows 2000 a day.
- When some URLs cannot be checked, the others are still reported and the exit code is 2.

`<site>` is `example.com` for a domain property, or `https://example.com/` for a URL-prefix property.

### Other services

| Variable | Where to get it |
|---|---|
| `CRUX_API_KEY` | Google Cloud, API key with the **Chrome UX Report API** enabled |
| `BING_WEBMASTER_API_KEY` | Bing Webmaster Tools, Settings > API Access |
| `INDEXNOW_KEY` | A key you choose, published at `https://<site>/<key>.txt` |

## Backlinks, keywords and competitors

These commands use public data and need no account.

| Command | What it does |
|---|---|
| `backlinks <domain>` | Domains linking to a domain, most authoritative first. `--compare <competitor>` lists those that link to competitors and not to you |
| `authority <domains...>` | Authority from 0 to 100, from the position of the domain in the web graph |
| `keywords <seeds...>` | Ideas and questions from Google and Bing autocompletion (`--lang fr --country fr`, `--deep`) |
| `content-gap <url> <competitors...>` | Topics in the titles and headings of competitors that your site never mentions |
| `logs <files...>` | Visits of Googlebot, Bingbot and AI robots in access logs, errors they get, pages they miss (`--crawl report.json`), fake robots (`--verify`) |

What to expect:

- `backlinks` and `authority` read the [Common Crawl web graph](https://commoncrawl.org/web-graphs). It knows domains, not pages: no anchor and no source URL. For those, use `bing:backlinks` on your own site.
- The files are large: about 8 GB for `backlinks`, up to 2.5 GB for `authority`. They are streamed, not stored, and results are cached in `~/.cache/seobear` for each release. A single run reads them once, whatever the number of domains or competitors. Run them on a schedule rather than on every build, and keep that folder in the CI cache.
- `content-gap` reads 100 pages of each site unless `--max-pages` says otherwise. `--include`, `--exclude` and credentials only apply to your own site.
- With `--verify`, `logs` leaves the visits of fake robots out of the figures.
- The authority score is not the Domain Rating of Ahrefs: only compare it with itself.
- `keywords` has no search volume, and relies on public but undocumented addresses that may refuse robots.

## Rank tracking

```sh
seobear rank example.com --file keywords.txt --history ranks.jsonl
```

Each run adds a line per keyword to the history, and reports the keywords that disappear, or lose `--drop` positions since the last run or since their best position of the last 30 days.

- `--source gsc` (default, free): average position of the last week in Search Console, for all countries and languages.
- `--source dataforseo`: live Google results, for any site, in the market given by `--location` and `--lang`. Each page of 10 results is billed: the default `--depth 50` costs up to five pages per keyword.

## AI assistants

```sh
seobear ai:visibility example.com "What is the best SEO tool?" --brand Example \
  --competitor Rival --assistant openai:<model> --assistant anthropic:<model> --assistant perplexity:low
```

Asks each question with web search on, then checks whether the brand is mentioned and the site cited, compared with competitors. Needs `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `PERPLEXITY_API_KEY`; each answer is billed by the provider. A question that fails, or whose answer is refused or cut short, is left out of the figures: the exit code is then 2. Answers vary: follow trends rather than single results.

```sh
seobear ai:visibility example.com --file questions.txt --brand Example --assistant perplexity:low --format json > answers.json
seobear ai:sources answers.json --check
```

`ai:sources` lists the sites that these answers cite, starting with those cited when your brand is absent: that is where being present may help. It asks no new question, and accepts several reports.

`--check` reads the cited pages (50 at most, see `--max-pages`) to see whether they name your brand. robots.txt is respected. Pages that refuse robots or need JavaScript are shown as unknown.

To follow visibility over time, keep each run in a file:

```sh
seobear ai:visibility example.com --file questions.txt --brand Example --assistant perplexity:low --runs 5 --history ai.jsonl
seobear ai:trend ai.jsonl
```

- `--runs 5` asks each question five times, as answers vary. Each one is billed.
- `--history` adds the results to the file, without the questions nor the answers, and reports `ai-visibility-drop` when the brand is mentioned or cited clearly less often than in the five previous runs. In CI, keep this file between runs.
- `ai:trend` shows all the runs. It asks nothing.

Each question is only compared with itself: you can add or remove some. Another model is another assistant, with its own history. Chance alone raises an alert in about 5% of runs at most. Below 10 answers per assistant, nothing is concluded; with 20, only large drops are seen.

```sh
seobear ai:access https://example.com/page
```

`ai:access` opens a page as eleven robots of AI assistants and search engines would, and compares the answer with the one of a visitor.

- `ai-bot-refused`: robots.txt allows the robot, but the server refuses it. Each refusal is checked twice.
- `ai-bot-content`: the robot gets another page, less content, or a `noindex` that visitors do not get.
- `ai-robots-txt`: robots.txt answers with an error of the server. Robots then stay away.
- `ai-bot-js`: the HTML is almost empty until JavaScript runs.

A robot blocked by robots.txt is your choice, and is not reported. `ChatGPT-User` and `Perplexity-User`, sent by a user, may ignore robots.txt according to their owners.

Robots are imitated by their name: a firewall that checks addresses may refuse the imitation and accept the real robot. Confirm with `logs`. This is so common for Googlebot and bingbot that their refusal is shown but not reported: `gsc:inspect` tells what Google really sees.

## Paid data (optional)

No free source gives search volumes, or the traffic and full backlinks of other sites. These commands use [DataForSEO](https://dataforseo.com), billed per request without subscription. Set `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD`; the cost of each run is in the report.

| Command | Data |
|---|---|
| `paid:keywords [keywords...]` | Volume, difficulty, CPC (`--location France --lang fr`) |
| `paid:organic <domain>` | Keywords and estimated traffic of any site |
| `paid:competitors <domain>` | Sites ranking for the same keywords |
| `paid:backlinks <domain>` | Backlinks with anchor, follow and date |
| `paid:mentions <keyword>` | Pages mentioning a brand or a topic |

## Your statistics stay clean

By default, audits do not count as visits in Matomo (cloud or self-hosted), Google Analytics, Tag Manager, Plausible, Piano, Hotjar, Clarity, advertising pixels and similar tools. Except with `lighthouse`, that measures pages as visitors get them, requests also carry the `DNT` and `Sec-GPC` headers.

| Command | Scripts of these tools | Statistics they send |
|---|---|---|
| `lighthouse` | Loaded and run: scores include their real cost | Blocked |
| `--render`, check of images and scripts | Not loaded | Blocked |

Links of advertisements and links that record a visit are not checked. The report of `crawl` tells how many addresses were left out.

- For a tool with an unusual address, add it to `seobear.config.json`: `"blockTrackers": ["https://stats.example.com/collect*"]`. A host alone, such as `stats.example.com`, blocks all of it. Lighthouse blocks these patterns too: target the address that receives statistics to keep the script in the measure.
- `--allow-trackers` blocks nothing, for instance when Tag Manager adds content to your pages.
- A tool that is neither in the built-in list nor in `blockTrackers` can still record the visit. Self-hosted ones are recognised for Matomo and Google Analytics only.
- Statistics computed from server logs still see the requests: filter the user agent `seobear`, or set your own with `--user-agent`. With `lighthouse`, pages are loaded by Chrome itself.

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

## In a CI

### GitHub Actions

```yaml
on: [push]
permissions:
  contents: read
  security-events: write                   # only to send the SARIF file
jobs:
  seo:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7          # for seobear.config.json and the baseline
      - uses: Progi1984/seobear@main
        with:
          url: https://preview.example.com
          args: |
            --baseline seo-baseline.json
            --report sarif=seo.sarif
      - uses: github/codeql-action/upload-sarif@v4
        if: always() && hashFiles('seo.sarif') != ''
        with:
          sarif_file: seo.sarif
```

- The report, or the reason why there is none, is added to the job summary.
- `args` takes one option per line, without quotes.
- Pass credentials with `env:` on the step, from repository secrets.
- `@main` follows every change of seobear. Replace it with the full hash of a commit to choose when to update.
- For `--render`, add `CHROME_PATH: /usr/bin/google-chrome` to the `env:` of the step: the Ubuntu runners of GitHub have Chrome. `lighthouse` needs a local install.

### Docker

```sh
docker build -t seobear https://github.com/Progi1984/seobear.git
docker run --rm seobear crawl https://example.com --format junit > seo.xml
```

To read a configuration or a baseline, and to write files, mount the current directory and run as yourself:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" seobear crawl https://example.com --baseline baseline.json --report html=seo.html
```

Add `--cache-dir .cache` to `backlinks` and `authority`, to keep their results in that directory. The image has no browser: `--render` and `lighthouse` need a local install.

### GitLab

Build the image and push it to your registry, then:

```yaml
seo:
  image:
    name: registry.example.com/seobear
    entrypoint: ['']
  script:
    - seobear crawl https://preview.example.com --report junit=seo.xml
  artifacts:
    when: always
    reports:
      junit: seo.xml
```

Jenkins and others also read the `junit` format.

## Compared with Ahrefs

| Ahrefs | seobear | Account |
|---|---|---|
| Site Audit | `report`, `crawl`, `audit`, `lighthouse` | None |
| Site Audit, changes between crawls | `--baseline`, `diff` | None |
| Bot Analytics | `logs` | None |
| Referring domains, Link Intersect | `backlinks`, `backlinks --compare` | None, domains only |
| Domain Rating | `authority` | None, another scale |
| Keyword ideas | `keywords` | None, without volume |
| Content Gap | `content-gap` | None, topics instead of rankings |
| Your keywords, traffic and backlinks | `gsc:*`, `bing:*`, `crux` | Free |
| Rank Tracker | `rank` | Free, or paid for live results |
| Volume, difficulty, any site's traffic and backlinks, competitors | `paid:*` | Paid per request |
| Content Explorer | `paid:mentions` | Paid per request |
| Brand Radar | `ai:visibility`, `ai:sources`, `ai:trend` | Paid per request |
| Web Analytics, Social Media Manager, GBP Monitor, Content Kit | Not covered | |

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

Thresholds: `titleMin`, `titleMax`, `descriptionMin`, `descriptionMax`, `minWords`, `slowResponseMs`, `maxHtmlKb`, `maxUrlLength`, `maxRedirects`, `maxDepth`, `maxImageKb`, `nearDuplicatePercent`, `maxArticleMonths`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Everything is fine |
| 1 | A finding reaches `--fail-on` (default: `error`) |
| 2 | The check could not run (network, invalid option, missing credentials) |

A bad certificate, a redirect loop or a redirect to a host that does not exist is a fault of the site: the exit code is 1.

When a page cannot be read, `audit` still reports the others, with an `unreachable` finding for this one.

Behind a proxy, set `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` and `HTTP_PROXY`.
