import { HttpError } from '../http/client';
import type { Page } from '../page/parse';
import type { PageLoader } from './crawler';

/** Reads pages one by one: one that cannot be read does not lose the others, and none counts twice. */
export async function readPages(urls: string[], loadPage: PageLoader): Promise<{ pages: Page[]; failures: string[] }> {
  const pages = new Map<string, Page>();
  const failures: string[] = [];
  for (const url of new Set(urls)) {
    try {
      const page = await loadPage(url);
      if (page.status >= 300) failures.push(`${url} answers ${page.status}`);
      else if (!page.isHtml) failures.push(`${url} is not an HTML page`);
      else pages.set(page.url, page);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      failures.push(error.message);
    }
  }
  return { pages: [...pages.values()], failures };
}
