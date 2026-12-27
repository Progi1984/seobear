---
description: Send the SEO figures of your sites to your own dashboard, with a short and stable JSON.
---

# Feed a dashboard

The `dashboard` format is a short JSON made to be read every day by another application: whole numbers to draw, and things to do.

```sh
seobear crawl https://example.com --format dashboard --fail-on never > seo.json
```

`--fail-on never` keeps the exit code at 0 when the site has errors: any other code then means that the check itself could not run. Use [`report`](report.md) instead of `crawl` to add AI access, Search Console or Lighthouse.

```json
{
  "schema": 1,
  "tool": "seobear",
  "version": "1.0.0",
  "command": "crawl",
  "site": "example.com",
  "date": "2026-01-02",
  "generatedAt": "2026-01-02T05:00:00.000Z",
  "partial": false,
  "metrics": { "errors": 3, "warnings": 57, "infos": 201, "pages": 140, "health_score": 97 },
  "todos": [
    {
      "key": "example.com:broken-link",
      "rule": "broken-link",
      "severity": "error",
      "priority": 100,
      "effort": 1,
      "title": "Fix or remove broken internal links",
      "details": "3 broken internal link(s)",
      "pages": 2,
      "examples": ["https://example.com/a", "https://example.com/b"],
      "possible_clicks": null
    }
  ],
  "hidden_todos": 0
}
```

| Field | Meaning |
|---|---|
| `schema` | Changes only when a field is removed or changes meaning. New fields may appear at any time |
| `date` | Day of the figures, in UTC |
| `partial` | The crawl reached `--max-pages`, or a page or a part could not be read: do not compare these figures with those of a complete run |
| `metrics` | Whole numbers. `pages` and `health_score` need a crawl; `plan` has none of them |
| `todos` | The 20 most urgent ones; `hidden_todos` counts the others |
| `key` | The same every day as long as the problem lasts, 190 characters at most: use it to remember what was handled |
| `severity` | `error`, `warning`, `info`, or `opportunity` for clicks to win in Google |
| `priority` | From 1 to 100, within this site. `null` except with `crawl`, `report` and `plan`: the list then goes from errors to infos |
| `effort` | 1: minutes, 2: hours, 3: days |
| `details` | Message of the first problem, as an example |
| `possible_clicks` | Rough estimate over four weeks, with `--gsc` only |

With `--baseline`, `errors`, `warnings`, `infos` and `todos` only hold what is new since the baseline: leave it out to follow the state of a site.

The figures are those of the day: seobear cannot tell those of past days. Use the full `json` format for every problem and every page.
