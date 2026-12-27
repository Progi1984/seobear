<img src="docs/assets/logo.svg" alt="" width="120">

# seobear

SEO audit CLI for the terminal and CI. Most checks need no account.

**[Read the documentation](https://progi1984.github.io/seobear/)**

## Quick start

Requires Node.js 20.19 or later.

```sh
git clone https://github.com/Progi1984/seobear.git && cd seobear
npm ci && npm run build
node dist/index.js report https://example.com
```

This crawls the site and gives what to fix first, every problem found, the internal links to add, and how AI robots see the site, in the terminal and in `seobear-report.html`.

## In GitHub Actions

```yaml
- uses: Progi1984/seobear@main
  with:
    url: https://preview.example.com
```

## What it covers

| Need | Commands |
|---|---|
| Audit | `report`, `crawl`, `audit`, `plan`, `links`, `schema`, `lighthouse`, `diff` |
| Articles and drafts | `content` |
| AI assistants | `citability`, `ai:access`, `ai:visibility`, `ai:trend`, `ai:sources` |
| Search engines | `gsc:*`, `bing:*`, `crux`, `indexnow`, `rank` |
| Open data | `backlinks`, `authority`, `keywords`, `content-gap`, `logs` |
| Paid data, optional | `paid:*` |

`node dist/index.js <command> --help` lists the options.

## Work on the documentation

Pages are in `docs/`. The reference of commands and rules is generated from the code.

```sh
pip install -r docs/requirements.txt
npm run docs && properdocs serve
```

## Run the tests

```sh
npm test
npm run coverage
```

The coverage report is in `coverage/report/index.html`, and its limits in `.c8rc.json`.

## License

[MIT](LICENSE)
