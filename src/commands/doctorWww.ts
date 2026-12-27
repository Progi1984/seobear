import { HttpClient, HttpError, type HttpResult } from '../http/client';
import { bareHost, parseHttpTarget } from '../utils/target';
import { siteDefect, type DoctorResult } from './doctorHttps';
import { isNonEmpty } from '../utils/group';

export type WwwPreference = 'any' | 'www' | 'apex';

/** Checks that the www and non-www versions both end on a single host. */
export async function checkWwwRedirect(
  domain: string,
  prefer: WwwPreference = 'any',
  client = new HttpClient(),
): Promise<DoctorResult> {
  const target = parseHttpTarget(domain);
  const apexHost = bareHost(target.host);

  const controller = new AbortController();
  const visit = async (host: string): Promise<{ response: HttpResult | null; defect?: string }> => {
    const url = new URL(target.href);
    url.host = host;
    try {
      return { response: await client.request(url.href, { signal: controller.signal }) };
    } catch (error) {
      const defect = siteDefect(error, url);
      if (defect) return { response: null, defect };
      if (error instanceof HttpError && error.kind === 'dns') return { response: null };
      // The check cannot run any more: no need to wait for the other host.
      controller.abort();
      throw error;
    }
  };

  const visits = await Promise.all([visit(apexHost), visit(`www.${apexHost}`)]);
  const defect = visits.find((v) => v.defect)?.defect;
  if (defect) return { success: false, message: defect };

  const [apex, www] = [visits[0].response, visits[1].response];
  const reached = [apex, www].filter((r) => r !== null);
  if (!isNonEmpty(reached)) throw new HttpError('dns', `Host not found: ${apexHost}`, target.href);

  const { url: finalUrl, status } = reached[0];
  const fail = (message: string): DoctorResult => ({ success: false, message, finalUrl, status });

  const broken = reached.find((r) => r.status >= 400);
  if (broken) return fail(`${broken.requestedUrl} answers ${broken.status} (final: ${broken.url})`);

  const hosts = [...new Set(reached.map((r) => new URL(r.url).host))];
  if (hosts.length > 1) return fail(`www and non-www are both served: ${hosts.join(', ')}`);

  if (bareHost(new URL(finalUrl).hostname) !== bareHost(target.hostname)) {
    return fail(`redirects to another domain (final: ${finalUrl})`);
  }
  const isWww = new URL(finalUrl).host.startsWith('www.');
  if (prefer === 'www' && !isWww) return fail(`non-www does NOT redirect to www (final: ${finalUrl})`);
  if (prefer === 'apex' && isWww) return fail(`www does NOT redirect to non-www (final: ${finalUrl})`);

  const missing = apex === null ? apexHost : www === null ? `www.${apexHost}` : '';
  const note = missing ? `, ${missing} does not resolve` : '';
  return { success: true, message: `single canonical host: ${new URL(finalUrl).host}${note}`, finalUrl, status };
}
