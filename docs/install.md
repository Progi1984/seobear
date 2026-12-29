---
description: Install seobear from its sources or with Docker, and add the optional browser tools.
---

# Install

Requires Node.js 20.19 or later.

```sh
git clone https://github.com/Progi1984/seobear.git && cd seobear
npm ci && npm run build
node dist/index.js --help
```

Or with Docker, without Node.js:

```sh
docker build -t seobear https://github.com/Progi1984/seobear.git
docker run --rm seobear audit https://example.com
```

In the rest of the documentation, `seobear` stands for `node dist/index.js`. Run `npm link` to get it as a command.

## Optional tools

Most commands need nothing else. Two features need a browser:

```sh
npm install playwright && npx playwright install chromium   # --render
npm install lighthouse                                      # seobear lighthouse
```

Set `CHROME_PATH` to use an existing browser.
