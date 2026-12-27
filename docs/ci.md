---
description: Run SEO checks in GitHub Actions, GitLab or Jenkins, and only fail on regressions.
---

# Use in a CI

## GitHub Actions

```yaml
on: [push]
permissions:
  contents: read
  security-events: write                   # only to send the SARIF file
jobs:
  seo:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7          # for seobear.config.json and the baseline
      - uses: Progi1984/seobear@main
        with:
          url: https://preview.example.com
          args: |
            --baseline seo-baseline.json
            --report sarif=seo.sarif
      - uses: github/codeql-action/upload-sarif@v4
        if: always() && hashFiles('seo.sarif') != ''
        with:
          sarif_file: seo.sarif
```

- The report, or the reason why there is none, is added to the job summary.
- `args` takes one option per line, without quotes.
- Pass credentials with `env:` on the step, from repository secrets.
- `@main` follows every change of seobear. Replace it with the full hash of a commit to choose when to update.
- For `--render`, add `CHROME_PATH: /usr/bin/google-chrome` to the `env:` of the step: the Ubuntu runners of GitHub have Chrome. `lighthouse` needs a local install.

## Docker

```sh
docker build -t seobear https://github.com/Progi1984/seobear.git
docker run --rm seobear crawl https://example.com --format junit > seo.xml
```

To read a configuration or a baseline, and to write files, mount the current directory and run as yourself:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" seobear crawl https://example.com --baseline baseline.json --report html=seo.html
```

Add `--cache-dir .cache` to `backlinks` and `authority`, to keep their results in that directory. The image has no browser: `--render` and `lighthouse` need a local install.

## GitLab and others

Build the image and push it to your registry, then:

```yaml
seo:
  image:
    name: registry.example.com/seobear
    entrypoint: ['']
  script:
    - seobear crawl https://preview.example.com --report junit=seo.xml
  artifacts:
    when: always
    reports:
      junit: seo.xml
```

Jenkins and others also read the `junit` format.

## Only fail on regressions

Keep the JSON report of a run and compare the next ones with it. Known problems are left out of the report and of the exit code:

```sh
seobear crawl https://example.com --format json --fail-on never > baseline.json
seobear crawl https://preview.example.com --baseline baseline.json
```

- Host names are left out of the comparison, so a preview can be compared with production. A preview may keep the canonicals and the sitemap of production: this is not a new problem.
- Sizes, times and counts may move without being reported. A new HTTP status, canonical or element is.
- The JSON report of a run with `--baseline` keeps the known problems: it can be the next baseline.
- Structured data, `hreflang` and Open Graph tags that a page lost are reported by `signal-lost`, once: the report that says so no longer has them. They are not compared when one of the runs could not see them: without `--render`, or when the sitemap that gives the languages did not answer or belongs to another host.
- A problem only counts as fixed when its page was read again.

## Report formats

The report is printed in the `--format` of your choice. `--report <format>=<file>` also writes files, and can be repeated:

```sh
seobear audit https://example.com --report junit=seo.xml --report html=seo.html
```

Formats: `console`, `json`, `junit`, `sarif`, `markdown`, `html`, `csv`, `dashboard`. The last one is a [short JSON for your own dashboard](guide/dashboard.md).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Everything is fine |
| 1 | A finding reaches `--fail-on` (default: `error`) |
| 2 | The check could not run (network, invalid option, missing credentials) |

A bad certificate, a redirect loop or a redirect to a host that does not exist is a fault of the site: the exit code is 1.

When a page cannot be read, `audit` still reports the others, with an `unreachable` finding for this one.

Behind a proxy, set `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` and `HTTP_PROXY`.
