import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'apps/**/src/**/*.test.ts',
      'packages/**/src/**/*.test.ts',
      'apps/server/scripts/capacity/*.test.ts',
    ],
    clearMocks: true,
    restoreMocks: true,
  },
});
