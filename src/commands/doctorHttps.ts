import { HttpClient, HttpError } from '../http/client';
import { bareHost, parseTarget } from '../utils/target';

export interface DoctorResult {
  success: boolean;
  message: string;
  finalUrl?: string;
  status?: number;
}

/** Checks that the http:// version ends on a working https:// page of the same site. */
export async function checkHttpsRedirect(domain: string, client = new HttpClient()): Promise<DoctorResult> {
  const target = parseTarget(domain, 'http');
  target.protocol = 'http:';

  let response;
  try {
    response = await client.request(target.href);
  } catch (error) {
    if (error instanceof HttpError && error.kind === 'tls') return { success: false, message: error.message };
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
