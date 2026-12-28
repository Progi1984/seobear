# seobear

SEO audit CLI for the terminal and CI.

## Install

Requires Node.js 20.19 or later.

```sh
npm ci && npm run build
node dist/index.js --help
```

## Commands

| Command | What it does |
|---|---|
| `doctor:https <domain>` | HTTP must redirect to a working HTTPS page of the same site |
| `doctor:www <domain>` | www and non-www must end on a single host (`--prefer www\|apex\|any`) |
| `audit <urls...>` | Audits pages: indexing, content, links, images, structured data, hreflang, performance, security |
| `rules` | Lists every rule (`--json` for tools) |

## Reports

The report is printed in the `--format` of your choice. `--report <format>=<file>` also writes files, and can be repeated:

```sh
seobear audit https://example.com --report junit=seo.xml --report html=seo.html
```

Formats: `console`, `json`, `junit`, `sarif`, `markdown`, `html`, `csv`.

## Configuration

`seobear.config.json` in the current directory, or `--config <file>`:

```json
{
  "failOn": "warning",
  "rules": { "csp": "off", "image-alt": "error" },
  "thresholds": { "titleMax": 70, "minWords": 150 },
  "ignore": [{ "rule": "noindex", "url": "https://example.com/account/*" }],
  "headers": { "Authorization": "Bearer ${PREVIEW_TOKEN}" }
}
```

`${NAME}` in headers is read from the environment. Headers and `--auth` are only sent to the audited host, and only over HTTPS unless you type the address with `http://`.

Thresholds: `titleMin`, `titleMax`, `descriptionMin`, `descriptionMax`, `minWords`, `slowResponseMs`, `maxHtmlKb`, `maxUrlLength`, `maxRedirects`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Everything is fine |
| 1 | A finding reaches `--fail-on` (default: `error`) |
| 2 | The check could not run (network, invalid option, missing credentials) |

A bad certificate, a redirect loop or a redirect to a host that does not exist is a fault of the site: the exit code is 1.

When a page cannot be read, `audit` still reports the others, with an `unreachable` finding for this one.

Behind a proxy, set `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` and `HTTP_PROXY`.
