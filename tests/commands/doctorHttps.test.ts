import { test, expect } from '@playwright/test';
import { APIRequestContext } from 'playwright';
import { checkHttpsRedirect } from '../../src/commands/doctorHttps';

function mockContext(finalUrl: string, status: number): APIRequestContext {
  return {
    get: async () => ({ url: () => finalUrl, status: () => status }),
    dispose: async () => {},
  } as unknown as APIRequestContext;
}

test.describe('checkHttpsRedirect', () => {
  test('returns success when HTTP redirects to HTTPS', async () => {
    const result = await checkHttpsRedirect('example.com', () =>
      Promise.resolve(mockContext('https://example.com', 200)),
    );

    expect(result.success).toBe(true);
    expect(result.finalUrl).toBe('https://example.com');
    expect(result.status).toBe(200);
  });

  test('returns failure when HTTP does not redirect to HTTPS', async () => {
    const result = await checkHttpsRedirect('example.com', () =>
      Promise.resolve(mockContext('http://example.com', 200)),
    );

    expect(result.success).toBe(false);
    expect(result.finalUrl).toBe('http://example.com');
  });

  test('makes the request to the http:// URL of the domain', async () => {
    let requestedUrl = '';
    const ctx = {
      get: async (url: string) => {
        requestedUrl = url;
        return { url: () => 'https://example.com', status: () => 200 };
      },
      dispose: async () => {},
    } as unknown as APIRequestContext;

    await checkHttpsRedirect('example.com', () => Promise.resolve(ctx));

    expect(requestedUrl).toBe('http://example.com');
  });

  test('disposes the context even when the request throws', async () => {
    let disposeCalled = false;
    const ctx = {
      get: async () => { throw new Error('Network error'); },
      dispose: async () => { disposeCalled = true; },
    } as unknown as APIRequestContext;

    await expect(
      checkHttpsRedirect('example.com', () => Promise.resolve(ctx)),
    ).rejects.toThrow('Network error');

    expect(disposeCalled).toBe(true);
  });
});
