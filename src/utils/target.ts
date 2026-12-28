/** Raised when the command line input is invalid. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** Accepts `example.com`, `example.com/path` or a full http(s) URL. */
export function parseTarget(input: string, defaultProtocol: 'http' | 'https' = 'https'): URL {
  const value = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `${defaultProtocol}://${value}`);
  } catch {
    throw new UsageError(`"${input}" is not a valid domain or URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError(`"${input}": only http and https are supported`);
  }
  if (url.username || url.password) {
    throw new UsageError('Credentials in the URL are not supported, use --auth or --header');
  }
  url.hash = '';
  return url;
}

/** Plain HTTP version of a target. The port of an https:// URL does not speak HTTP: it is dropped. */
export function parseHttpTarget(input: string): URL {
  const target = parseTarget(input, 'http');
  if (target.protocol === 'https:') target.port = '';
  target.protocol = 'http:';
  return target;
}

/**
 * Where credentials given for a target may be sent: its own host, and never in
 * clear unless the target itself was typed with http://.
 */
export function credentialScope(target: URL, { withWww = false } = {}): (url: URL) => boolean {
  const hosts = new Set([target.host]);
  if (withWww) {
    for (const host of [target.host, target.hostname]) hosts.add(bareHost(host)).add(`www.${bareHost(host)}`);
  }
  return (url) => hosts.has(url.host) && (url.protocol === 'https:' || target.protocol === 'http:');
}

/** Host without its leading `www.`. */
export const bareHost = (host: string) => host.replace(/^www\./, '');
