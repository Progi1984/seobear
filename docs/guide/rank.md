---
description: Follow the position of your keywords over time and be told when they fall.
---

# Rank tracking

```sh
seobear rank example.com --file keywords.txt --history ranks.jsonl
```

Each run adds a line per keyword to the history, and reports the keywords that disappear, or lose `--drop` positions since the last run or since their best position of the last 30 days. When the file can no longer be written, the results are shown and the command ends with the code 2.

- `--source gsc` (default, free): average position of the last week in Search Console, for all countries and languages.
- `--source dataforseo`: live Google results, for any site, in the market given by `--location` and `--lang`. Each page of 10 results is billed: the default `--depth 50` costs up to five pages per keyword.
