import { defineConfig, configDefaults } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      // Matches the dashboard's tsconfig path alias so tests under
      // dashboard/src/**/__tests__ can import dashboard source via "@/…".
      '@': path.resolve(__dirname, 'dashboard/src'),
      // Dashboard tests need to resolve `next/server` and other Next deps
      // from dashboard/node_modules, because root's package.json does not
      // depend on Next.js.
      'next/server': path.resolve(__dirname, 'dashboard/node_modules/next/server.js'),
    },
  },
  test: {
    globals: true,
    testTimeout: 10000,
    setupFiles: ['./tests/setup-env.ts'],
    include: [
      'tests/**/*.test.ts',
      'dashboard/src/**/__tests__/**/*.test.ts',
    ],
    exclude: [
      ...configDefaults.exclude,
      // Heavy, timing-sensitive cron simulation files. They use fake-timer 72h/24h
      // sims with exact-ish fire-count assertions; under FULL-SUITE CPU contention
      // (the parallel worker pool + a live daemon) they intermittently overshoot and
      // flake, but pass cleanly in isolation. Rather than loosen correct assertions,
      // they run in the dedicated SEQUENTIAL `npm run test:sims` config (no inter-file
      // contention) and are excluded from the default parallel suite so it stays
      // reliably green for merge validation. (CI-watch task_1782098127186.)
      'tests/integration/phase1-backtesting.test.ts',
      'tests/integration/phase2-backtesting.test.ts',
      'tests/integration/phase5-failure-modes.test.ts',
      'tests/integration/phase5-e2e-simulation.test.ts',
      'tests/integration/multi-agent-crons.test.ts',
    ],
  },
});
