import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // A CI runner has two cores to the four workers, and the heaviest tests take twice as long.
    testTimeout: process.env.CI ? 180_000 : 60_000,
    // The machine is shared with interactive work.
    maxWorkers: 4,
  },
});
