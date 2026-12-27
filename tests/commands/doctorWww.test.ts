import { test, expect } from '@playwright/test';
import { APIRequestContext } from 'playwright';
import { checkWwwRedirect } from '../../src/commands/doctorWww';

function mockContext(finalUrl: string, status: number): APIRequestContext {
  return {
    get: async () => ({ url: () => finalUrl, status: () => status }),
    dispose: async () => {},
  } as unknown as APIRequestContext;
}

test.describe('checkWwwRedirect', () => {
  test('returns success when non-www redirects to www', async () => {
    const result = await checkWwwRedirect('example.com', () =>
      Promise.resolve(mockContext('https://www.example.com', 200)),
    );

    expect(result.success).toBe(true);
    expect(result.finalUrl).toBe('https://www.example.com');
    expect(result.status).toBe(200);
  });

  test('returns failure when non-www does not redirect to www', async () => {
    const result = await checkWwwRedirect('example.com', () =>
      Promise.resolve(mockContext('https://example.com', 200)),
    );

    expect(result.success).toBe(false);
    expect(result.finalUrl).toBe('https://example.com');
  });

  test('returns failure when redirected to a different domain', async () => {
    const result = await checkWwwRedirect('example.com', () =>
      Promise.resolve(mockContext('https://www.other.com', 200)),
    );

    expect(result.success).toBe(false);
  });

  test('makes the request to the http:// URL of the domain', async () => {
    let requestedUrl = '';
    const ctx = {
      get: async (url: string) => {
        requestedUrl = url;
        return { url: () => 'https://www.example.com', status: () => 200 };
      },
      dispose: async () => {},
    } as unknown as APIRequestContext;

    await checkWwwRedirect('example.com', () => Promise.resolve(ctx));

    expect(requestedUrl).toBe('http://example.com');
  });

  test('disposes the context even when the request throws', async () => {
    let disposeCalled = false;
    const ctx = {
      get: async () => { throw new Error('Network error'); },
      dispose: async () => { disposeCalled = true; },
    } as unknown as APIRequestContext;

    await expect(
      checkWwwRedirect('example.com', () => Promise.resolve(ctx)),
    ).rejects.toThrow('Network error');

    expect(disposeCalled).toBe(true);
  });
});
