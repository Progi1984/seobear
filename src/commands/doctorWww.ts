import { HttpClient, HttpError } from '../http/client';
import { bareHost, parseTarget } from '../utils/target';
import type { DoctorResult } from './doctorHttps';

export type WwwPreference = 'any' | 'www' | 'apex';

/** Checks that the www and non-www versions both end on a single host. */
export async function checkWwwRedirect(
  domain: string,
  prefer: WwwPreference = 'any',
  client = new HttpClient(),
): Promise<DoctorResult> {
  const target = parseTarget(domain, 'http');
  target.protocol = 'http:';
  const apexHost = bareHost(target.host);

  const visit = async (host: string) => {
    const url = new URL(target.href);
    url.host = host;
    try {
      return await client.request(url.href);
    } catch (error) {
      if (error instanceof HttpError && error.kind === 'dns') return null;
      throw error;
    }
  };

  const [apex, www] = await Promise.all([visit(apexHost), visit(`www.${apexHost}`)]);
  const reached = [apex, www].filter((r) => r !== null);
  if (reached.length === 0) throw new HttpError('dns', `Host not found: ${apexHost}`, target.href);

  const finalUrl = reached[0].url;
  const status = reached[0].status;
  const fail = (message: string): DoctorResult => ({ success: false, message, finalUrl, status });

  const broken = reached.find((r) => r.status >= 400);
  if (broken) return fail(`${broken.requestedUrl} answers ${broken.status} (final: ${broken.url})`);

  const hosts = [...new Set(reached.map((r) => new URL(r.url).host))];
  if (hosts.length > 1) return fail(`www and non-www are both served: ${hosts.join(', ')}`);

  const [host] = hosts;
  if (bareHost(new URL(finalUrl).hostname) !== bareHost(target.hostname)) {
    return fail(`redirects to another domain (final: ${finalUrl})`);
  }
  const isWww = host.startsWith('www.');
  if (prefer === 'www' && !isWww) return fail(`non-www does NOT redirect to www (final: ${finalUrl})`);
  if (prefer === 'apex' && isWww) return fail(`www does NOT redirect to non-www (final: ${finalUrl})`);

  const missing = apex === null ? apexHost : www === null ? `www.${apexHost}` : '';
  const note = missing ? `, ${missing} does not resolve` : '';
  return { success: true, message: `single canonical host: ${host}${note}`, finalUrl, status };
}
