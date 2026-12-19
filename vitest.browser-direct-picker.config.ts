import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/browser/direct-picker.browser.ts'],
    fileParallelism: false,
    testTimeout: 60000,
  },
});
