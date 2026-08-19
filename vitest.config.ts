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
    // RAISED 2026-08-19 from 10000. Suites that spawn REAL SUBPROCESSES (the CLI via tsx, git)
    // pay process startup per invocation and sat at 6-11 s in isolation, leaving almost no margin
    // under the old 10 s limit. Under full-suite parallel contention individual tests tipped over
    // it, so the failure was LOAD-DEPENDENT: it moved between runs and looked like a different bug
    // each time, which is how a reproduced defect decays into 'intermittent noise'.
    //
    // SCOPE — this is the second attempt and the first one was wrong. I initially set the timeout
    // per-describe on the two files I had SEEN fail (review-queue-cli, evolution-cli). Those two
    // then passed and the very next full run failed check-receipt-cli and bus/system autoCommit —
    // both of which also spawn subprocesses, and both of which pass in isolation. THE OBSERVED
    // FAILURES WERE A SAMPLE, NOT THE POPULATION: fixing them just promoted the next-slowest
    // members of the same class. The class is 'tests that spawn real subprocesses', it spans
    // several files, and the honest scope is therefore global.
    //
    // VALUE — 60 s is ~6-10x the measured isolation times, deliberately NOT a tuned fit. A timeout
    // sized near observed runtime is a PERFORMANCE ASSERTION that fails whenever the machine is
    // busy; sized an order of magnitude above, it is a HANG DETECTOR, which is what a test timeout
    // is for. Fast unit tests run in ms, so hang detection is not meaningfully weakened.
    // Measured isolation baselines, so this constant carries its calibration rather than being a
    // bare guess: review-queue-cli 2 tests/6.24 s; evolution-cli 9 tests/10.79 s;
    // check-receipt-cli + bus/system 30 tests/24.45 s. Re-measure if these grow materially.
    testTimeout: 60000,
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
