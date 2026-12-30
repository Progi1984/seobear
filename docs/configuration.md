---
description: Change the severity of rules, thresholds, exceptions, headers and crawl limits in one file.
---

# Configuration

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

| Key | Meaning |
|---|---|
| `failOn` | Lowest severity that makes a command fail: `error`, `warning`, `info` or `never` |
| `rules` | Severity of each rule, or `off` |
| `thresholds` | Limits used by the rules |
| `ignore` | Problems to leave out, by `rule`, by `url`, or both. `*` is a wildcard |
| `headers` | Headers sent to the audited host |
| `crawl` | `maxPages`, `maxDepth`, `concurrency`, `delay`, `include`, `exclude`, `sample` |
| `blockTrackers` | Other statistics tools to block, see [Your statistics stay clean](guide/statistics.md) |

Options of the command line come before this file.

`${NAME}` in headers is read from the environment. Headers and `--auth` are only sent to the audited host, and only over HTTPS unless you type the address with `http://`.

The [reference](reference/rules.md#thresholds) lists every rule and threshold.
