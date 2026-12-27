import { request as playwrightRequest, APIRequestContext } from 'playwright';

export interface HttpsCheckResult {
  success: boolean;
  finalUrl: string;
  status: number;
}

type ContextFactory = () => Promise<APIRequestContext>;

export async function checkHttpsRedirect(
  domain: string,
  contextFactory: ContextFactory = () => playwrightRequest.newContext(),
): Promise<HttpsCheckResult> {
  const context = await contextFactory();
  try {
    const response = await context.get(`http://${domain}`);
    const finalUrl = response.url();
    return {
      success: finalUrl.startsWith('https://'),
      finalUrl,
      status: response.status(),
    };
  } finally {
    await context.dispose();
  }
}
