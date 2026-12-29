import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.test.{ts,js}',
  // Some tests start the CLI many times.
  timeout: process.env.NODE_V8_COVERAGE ? 180_000 : 60_000,
  // Compiled for the coverage: must run as it is.
  build: { external: ['**/coverage/build/**'] },
});
