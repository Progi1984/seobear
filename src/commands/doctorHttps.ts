import { HttpClient, HttpError } from '../http/client';
import { bareHost, parseHttpTarget } from '../utils/target';

export interface DoctorResult {
  success: boolean;
  message: string;
  finalUrl?: string;
  status?: number;
}

/**
 * Message when an error comes from the site itself: bad certificate, broken
 * redirects, redirect to a host that does not exist. Undefined when the check
 * could not run.
 */
export function siteDefect(error: unknown, visited: URL): string | undefined {
  if (!(error instanceof HttpError)) return undefined;
  if (error.kind === 'tls' || error.kind === 'redirect') return error.message;
  const failed = new URL(error.url);
  if (error.kind !== 'dns' || failed.hostname === visited.hostname) return undefined;
  return `${visited.href} redirects to ${failed.host}, which does not exist`;
}

/** Checks that the http:// version ends on a working https:// page of the same site. */
export async function checkHttpsRedirect(domain: string, client = new HttpClient()): Promise<DoctorResult> {
  const target = parseHttpTarget(domain);

  let response;
  try {
    response = await client.request(target.href);
  } catch (error) {
    const defect = siteDefect(error, target);
    if (defect) return { success: false, message: defect };
    throw error;
  }

  const { url: finalUrl, status } = response;
  const final = new URL(finalUrl);
  const fail = (message: string): DoctorResult => ({ success: false, message, finalUrl, status });

  if (final.protocol !== 'https:') return fail(`HTTP does NOT redirect to HTTPS (final: ${finalUrl})`);
  if (bareHost(final.hostname) !== bareHost(target.hostname)) {
    return fail(`HTTP redirects to another domain (final: ${finalUrl})`);
  }
  if (status >= 400) return fail(`HTTP redirects to HTTPS but the page answers ${status} (final: ${finalUrl})`);
  return { success: true, message: `HTTP redirects to HTTPS (${finalUrl})`, finalUrl, status };
}
