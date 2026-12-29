---
description: Get a complete SEO audit in the terminal, in HTML or in Markdown, and know what to fix first.
---

# Complete report and action plan

```sh
seobear report https://example.com --output audit.html --output audit.md
```

The whole report is printed in the terminal, and written in HTML or Markdown according to the extension. Without `--output`, it goes to `seobear-report.html`, unless you ask for another format with `--format` or `--report`. The HTML page needs no other file: it can be sent or printed. No account is needed.

- `--gsc example.com`, `--crux` and `--lighthouse` add their data. `--add <report.json>` adds the saved report of another command (`backlinks`, `keywords`, `rank`, `ai:visibility`...).
- `--baseline <report.json>` keeps only what is new, in the problems and in the action plan. The other parts stay complete. A part that is not in this run, such as Lighthouse, is not counted as fixed.
- When a part is missing or incomplete, the report says so and the exit code is 2. Some firewalls refuse the test of AI robots: leave it out with `--no-ai-access`.

## Action plan

```sh
seobear crawl https://example.com --format json --fail-on never > crawl.json
seobear plan https://example.com --crawl crawl.json --gsc example.com --crux
```

- The priority combines severity, the share of the site concerned and the work needed. It is relative: the first action always has 100, even when it is a detail.
- With `--gsc`, pages weigh what they bring in Google, and the plan adds titles that get few clicks and pages close to the first results. Pages that Google may no longer show, such as those in noindex, keep the weight of their internal links. The crawl of a preview is compared with the traffic of production, by path.
- `--crux` reads the Core Web Vitals of the host that was crawled.
- The exit code follows `--fail-on`, as for `crawl`: add `--fail-on never` to only read the plan.
- Possible clicks are rough estimates, to compare actions rather than to forecast.
