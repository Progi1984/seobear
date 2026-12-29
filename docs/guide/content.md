---
description: Check the writing of blog articles, published or still in Markdown, from the terminal or a CI.
---

# Write articles

[`content`](../reference/commands.md#content) checks an article the way a proofreader would. It reads pages, Markdown, MDX and HTML files, or whole folders:

```sh
seobear content https://example.com/blog/blue-chairs --keyword "blue chair"
seobear content posts/blue-chairs.md --keyword "blue chair"
seobear content posts/
```

## What it checks

| Part | Checks |
|---|---|
| Topic | The keyword is in the title, the h1, the first 100 words and one subheading. It is not repeated too often |
| Reading | Sentences, paragraphs and sections that are too long, with the passages |
| Sources | Figures ("47% of buyers") and studies ("studies show") without a link or a named source in their paragraph. Names are recognised in common forms, such as "according to Gartner", "a study by Gartner" or "(Gartner, 2023)". Your own figures are listed too: nothing tells them apart. English and French only |
| Images | Missing, vague or duplicate alt texts |
| Basics | Missing title, length of the title and description, order of headings, links named "here" |

Without a keyword, the topic is not checked.

There is no overall score, no minimum length and no minimum number of keywords: Google [has no word count target](https://developers.google.com/search/docs/fundamentals/seo-starter-guide), and a text without any meaning can satisfy a list of rules. The command points at passages to read again; the writer decides.

Plurals are recognised in French and English ("chaises bleues" for "chaise bleue"). Other languages need the exact words.

## Drafts

The title, description, language and keyword come from the front matter, in YAML or TOML:

```yaml
---
title: How to choose a blue chair
description: Materials, sizes and prices to choose a blue chair that suits your room.
lang: en
keyword: blue chair
---
```

`--keyword` and `--lang` replace them. When `keyword` is a list, its first item is used. Without a title in the front matter, the h1 is used.

Template tags (`{% %}`, `{{ }}`), and the imports and self-closing components of MDX, are left out. The syntax of a single tool, such as `!!! note` of MkDocs, is read as plain text and may give false remarks.

## In a CI

Problems of writing are warnings or hints, so the command succeeds by default. It fails with the code 2 when a page or a file cannot be read, when no text was found, or when the keyword of a draft has no word; the others are still checked. To block an article:

```yaml
- uses: actions/checkout@v7
- uses: Progi1984/seobear@main
  with:
    command: content
    url: posts/
    args: --fail-on=warning
```

The limits are in the [configuration](../configuration.md):

```json
{
  "thresholds": { "maxSentenceWords": 25, "maxParagraphWords": 120, "maxSectionWords": 300, "maxKeywordPercent": 4 },
  "rules": { "content-keyword-headings": "off" }
}
```

For a published article, [`citability`](ai.md) adds direct answers, clear sections and external sources, and [`audit`](audit.md) adds author, dates and structured data.
