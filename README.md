# seobear

SEO audit CLI for the terminal and CI.

## Install

Requires Node.js 20.18.1 or later.

```sh
npm ci && npm run build
node dist/index.js --help
```

## Commands

| Command | What it does |
|---|---|
| `doctor:https <domain>` | HTTP must redirect to a working HTTPS page of the same site |
| `doctor:www <domain>` | www and non-www must end on a single host (`--prefer www\|apex\|any`) |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Everything is fine |
| 1 | The site fails a check |
| 2 | The check could not run (network, invalid option, missing credentials) |

A bad certificate, a redirect loop or a redirect to a host that does not exist is a fault of the site: the exit code is 1.

Behind a proxy, set `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` and `HTTP_PROXY`.
