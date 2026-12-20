import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/browser/security-headers.browser.ts'],
    fileParallelism: false,
    testTimeout: 30000,
  },
});
