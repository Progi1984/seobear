import type { Config } from '../core/config';
import { createReport } from '../core/report';
import type { Report } from '../core/types';
import type { HttpClient } from '../http/client';
import { UsageError } from '../utils/target';
import { ApiClient, type ApiOptions } from './request';
import { isNonEmpty } from '../utils/group';

const MAX_URLS = 10_000;

/**
 * Tells Bing, Yandex and other IndexNow engines that pages changed. No account
 * is needed: the key is a text file at the root of the site.
 */
export async function indexNow(urls: URL[], key: string, site: HttpClient, config: Config, options: ApiOptions = {}): Promise<Report> {
  if (!/^[a-zA-Z0-9-]{8,128}$/.test(key)) throw new UsageError('The IndexNow key must have 8 to 128 letters, digits or hyphens');
  if (urls.length > MAX_URLS) throw new UsageError(`IndexNow accepts ${MAX_URLS} URLs at most`);
  if (!isNonEmpty(urls)) throw new UsageError('No URL to submit');
  const [{ host, origin }] = urls;
  if (urls.some((url) => url.host !== host)) throw new UsageError('All URLs must be on the same host');

  const keyLocation = `${origin}/${key}.txt`;
  const file = await site.request(keyLocation);
  if (file.status !== 200 || file.body.toString('utf8').trim() !== key) {
    throw new UsageError(`${keyLocation} must exist and contain the key`);
  }
  await new ApiClient(options).call({
    service: 'IndexNow',
    url: 'https://api.indexnow.org/indexnow',
    json: { host, key, keyLocation, urlList: urls.map((u) => u.href) },
  });
  return createReport({ command: 'indexnow', target: origin, findings: [], stats: { 'URLs submitted': urls.length } }, config);
}
