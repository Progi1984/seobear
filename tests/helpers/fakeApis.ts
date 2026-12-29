import undici from 'undici';

/**
 * Loaded before the CLI in the child process: every request that leaves the
 * machine goes to the server of the test instead, as /<host>/<path>.
 */
const redirected = (realFetch: typeof fetch): typeof fetch => (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const isLocal = url.hostname === '127.0.0.1';
  return realFetch(isLocal ? url : `${process.env.FAKE_APIS}/${url.host}${url.pathname}${url.search}`, init);
};

globalThis.fetch = redirected(globalThis.fetch);
// The HTTP client has its own fetch, for its timeouts.
Object.assign(undici, { fetch: redirected(undici.fetch as unknown as typeof fetch) });
