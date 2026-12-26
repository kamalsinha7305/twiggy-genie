import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/snapshot.ts'],
    // Each file boots its own app on an in-memory Postgres. Three at a time keeps memory modest.
    maxWorkers: 3,
    hookTimeout: 60_000,
    testTimeout: 20_000,
  },
});
