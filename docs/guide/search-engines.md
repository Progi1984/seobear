---
description: Read Google Search Console, Bing Webmaster Tools and Core Web Vitals from the command line.
---

# Search Console, Bing and Core Web Vitals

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

## Search Console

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

## Other services

| Variable | Where to get it |
|---|---|
| `CRUX_API_KEY` | Google Cloud, API key with the **Chrome UX Report API** enabled |
| `BING_WEBMASTER_API_KEY` | Bing Webmaster Tools, Settings > API Access |
| `INDEXNOW_KEY` | A key you choose, published at `https://<site>/<key>.txt` |
