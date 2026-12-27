import { parsePage, type Page } from '../../src/page/parse';

/** Parses HTML as if it had been downloaded. */
export function pageFrom(html: string, overrides: { url?: string; status?: number; headers?: Record<string, string> } = {}): Page {
  const url = overrides.url ?? 'https://example.com/';
  return parsePage({
    requestedUrl: url,
    url,
    status: overrides.status ?? 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...overrides.headers },
    body: Buffer.from(html),
    truncated: false,
    redirects: [],
    timeMs: 10,
  });
}

export const GOOD_HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>A perfectly reasonable title</title>
<meta name="description" content="A description that is long enough to be displayed by a search engine.">
<link rel="canonical" href="https://example.com/">
<meta property="og:title" content="t"><meta property="og:description" content="d">
<meta property="og:image" content="i"><meta property="og:url" content="u"><meta name="twitter:card" content="summary">
<script type="application/ld+json">{"@type":"Organization","name":"x"}</script>`;

export const GOOD_PAGE = `<!doctype html><html lang="en"><head>${GOOD_HEAD}</head><body><h1>Title</h1><p>${'word '.repeat(250)}</p></body></html>`;

export const GOOD_HEADERS = {
  'content-encoding': 'gzip',
  'strict-transport-security': 'max-age=1',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'",
};
