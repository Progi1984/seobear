---
description: Find backlinks, keyword ideas and content gaps from public data, without any account.
---

# Backlinks, keywords and competitors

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
