import { request as playwrightRequest, APIRequestContext } from 'playwright';

export interface WwwCheckResult {
  success: boolean;
  finalUrl: string;
  status: number;
}

type ContextFactory = () => Promise<APIRequestContext>;

export async function checkWwwRedirect(
  domain: string,
  contextFactory: ContextFactory = () => playwrightRequest.newContext(),
): Promise<WwwCheckResult> {
  const context = await contextFactory();
  try {
    const response = await context.get(`http://${domain}`);
    const finalUrl = response.url();
    const url = new URL(finalUrl);
    return {
      success: url.hostname === `www.${domain}`,
      finalUrl,
      status: response.status(),
    };
  } finally {
    await context.dispose();
  }
}
