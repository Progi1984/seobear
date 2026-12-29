---
description: Check whether AI assistants can read, quote and recommend your site.
---

# AI assistants

Two questions matter: can assistants read and quote your pages, and do they talk about you?

## Can they read and quote your pages?

These checks need no account.

| Command | What it does |
|---|---|
| [`citability`](../reference/commands.md#citability) | How easy pages are to quote for AI assistants (`--site` for the whole site, `--min-score` for CI). Editorial hints: engines do not publish their criteria, and [Google says](https://developers.google.com/search/docs/fundamentals/ai-optimization-guide) that no special way of writing is needed for its own AI answers |
| [`ai:access`](../reference/commands.md#aiaccess) | What AI robots really get, compared with a visitor: robots.txt, firewall, content |

`crawl` also reports AI robots blocked by robots.txt, and the lack of author, date or publisher. It mentions a missing `llms.txt` too: Google ignores this file, which mostly helps coding assistants to read a documentation.

### Citability

`citability` gives each page a score: the share of the relevant checks that pass. The table says how many counted, as a short page is judged on fewer of them; `--format json` lists the result of each one.

- Pages under 150 words of text are not scored. With `--min-score`, the command fails with code 2 when no page could be scored.
- Question headings and vague openings are judged in English and French only. In other languages, only a question mark counts.
- These are editorial hints, not rules published by the engines.

### Access of robots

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

## Do they talk about you?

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
