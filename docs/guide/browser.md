---
description: Read pages after running their JavaScript, and measure them with Lighthouse, scripts included.
---

# JavaScript and Lighthouse

`audit --render` and `crawl --render` read pages after running their JavaScript in Chromium, and report what differs from the HTML sent by the server: missing content, a canonical URL or a title that changes, a `noindex` that only JavaScript removes. Playwright and Lighthouse are [optional tools](../install.md#optional-tools).

- Each page is requested once, then given to the browser, which starts without the cookies of the other pages. It loads the images and scripts it needs, without pause between them, except those that robots.txt forbids.
- A redirect made by JavaScript is followed like any other one, and reported by `meta-refresh`.
- When the JavaScript of a page never stops or crashes, `render-failed` says so and the HTML of the server is used.
- Set `CHROME_PATH` to use an existing browser.
- `lighthouse` does not support `--auth`, `--header` and the headers of the configuration: Lighthouse would send them to third parties. A page that cannot be measured gives the exit code 2, and the others are still reported.

## Lighthouse

```sh
seobear lighthouse https://example.com --min-performance 90 --max-js 300
```

Runs Lighthouse, lists every script with its weight and CPU time, and fails below `--min-performance`, `--min-seo`... or above `--max-js`.
