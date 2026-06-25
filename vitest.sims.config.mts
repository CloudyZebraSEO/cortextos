import { defineConfig } from 'vitest/config';
import path from 'path';

// Isolated config for the heavy, timing-sensitive cron SIMULATION files. They run
// fake-timer 72h/24h sims with exact-ish fire-count assertions that pass in
// isolation but intermittently flake under full-suite CPU contention (parallel
// worker pool + live daemon inflate the timing). They are EXCLUDED from the default
// `vitest run` (vitest.config.ts) and run here instead:
//   npm run test:sims
// fileParallelism:false runs them ONE AT A TIME so they never contend with each
// other — a clean, deterministic signal. Cross-platform (no shell env prefix).
// Mirrors vitest.config.ts's alias + setup. (CI-watch task_1782098127186.)
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'dashboard/src'),
      'next/server': path.resolve(import.meta.dirname, 'dashboard/node_modules/next/server.js'),
    },
  },
  test: {
    globals: true,
    setupFiles: ['./tests/setup-env.ts'],
    // 72h/24h fake-time sims legitimately take longer than the default 10s; generous
    // in isolation (nothing contends to inflate them).
    testTimeout: 600000,
    // Run the sim files one at a time so they don't contend with EACH OTHER.
    fileParallelism: false,
    include: [
      'tests/integration/phase1-backtesting.test.ts',
      'tests/integration/phase2-backtesting.test.ts',
      'tests/integration/phase5-failure-modes.test.ts',
      'tests/integration/phase5-e2e-simulation.test.ts',
      'tests/integration/multi-agent-crons.test.ts',
    ],
  },
});
