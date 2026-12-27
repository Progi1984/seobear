---
description: How seobear avoids counting audits as visits in Matomo, Google Analytics and others.
---

# Your statistics stay clean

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
