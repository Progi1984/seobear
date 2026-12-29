---
title: SEO audit for the terminal and CI
description: SEO audit command line tool for the terminal and CI. Most checks need no account.
---

![seobear logo: a bear winking with a command prompt](assets/logo.svg){ width="140" }

# seobear

seobear audits the SEO of a site from the terminal or a CI, without any account for most checks.

```sh
seobear report https://example.com
```

This crawls the site, then gives what to fix first, every problem found, the internal links to add, and how AI robots see the site.

## What it does

| Need | Page |
|---|---|
| Find the problems of a site | [Audit a site](guide/audit.md) |
| Know what to fix first, and share it | [Complete report and action plan](guide/report.md) |
| Check an article before publishing it | [Write articles](guide/content.md) |
| Measure speed and JavaScript | [JavaScript and Lighthouse](guide/browser.md) |
| Fail a build when SEO gets worse | [Use in a CI](ci.md) |
| Read clicks, positions and indexing | [Search Console, Bing and Core Web Vitals](guide/search-engines.md) |
| Find backlinks and keywords | [Backlinks, keywords and competitors](guide/open-data.md) |
| Be read and quoted by AI assistants | [AI assistants](guide/ai.md) |

Start with the [installation](install.md). Audits [do not count as visits](guide/statistics.md) in your statistics.
