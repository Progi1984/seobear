interface Cookie {
  value: string;
  domain: string;
  /** Sent to this exact host only. */
  hostOnly: boolean;
  secure: boolean;
}

/** Cookies received while following the redirects of a single request. */
export class CookieJar {
  private readonly cookies = new Map<string, Cookie>();

  store(url: string, setCookies: string[]): void {
    const { hostname } = new URL(url);
    for (const line of setCookies) {
      const [pair = '', ...parts] = line.split(';');
      const equal = pair.indexOf('=');
      if (equal < 1) continue;
      const attributes = new Map(
        parts.map((part) => {
          const [name = '', ...value] = part.split('=');
          return [name.trim().toLowerCase(), value.join('=').trim()] as const;
        }),
      );
      const wanted = attributes.get('domain')?.replace(/^\./, '').toLowerCase();
      if (wanted && hostname !== wanted && !hostname.endsWith(`.${wanted}`)) continue;
      const domain = wanted || hostname;
      const name = pair.slice(0, equal).trim();
      const key = `${domain} ${name}`;
      const maxAge = attributes.get('max-age');
      const expired = maxAge ? Number(maxAge) <= 0 : Date.parse(attributes.get('expires') ?? '') <= Date.now();
      if (expired) this.cookies.delete(key);
      else {
        const value = `${name}=${pair.slice(equal + 1).trim()}`;
        this.cookies.set(key, { value, domain, hostOnly: !wanted, secure: attributes.has('secure') });
      }
    }
  }

  /** Value of the `Cookie` header for a URL, empty when there is none. */
  header(url: string): string {
    const { hostname, protocol } = new URL(url);
    return [...this.cookies.values()]
      .filter((c) => hostname === c.domain || (!c.hostOnly && hostname.endsWith(`.${c.domain}`)))
      .filter((c) => !c.secure || protocol === 'https:')
      .map((c) => c.value)
      .join('; ');
  }
}
