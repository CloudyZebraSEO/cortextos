/**
 * Test runner env scrubbing + CTX_ROOT redirection.
 *
 * When tests run inside an active cortextOS agent shell, env vars like
 * CTX_AGENT_DIR and CTX_PROJECT_ROOT are inherited from the running agent.
 * Several test suites override CTX_FRAMEWORK_ROOT to a temp dir but do not
 * scrub the inherited paths, which trips the env-subordination canary in
 * src/utils/env.ts:resolveEnv() (added in commit fe39493). Result: tests
 * that pass on a clean CI shell explode inside a live agent session.
 *
 * Scrub these at vitest setup so tests start from a known-empty baseline.
 * Tests that legitimately want them (sprint7-environment.test.ts,
 * hooks.test.ts) already set them per-test.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * CTX_ROOT: REDIRECT, NEVER DELETE.
 *
 * Deleting CTX_ROOT does NOT isolate the suite — it lands on the live tree.
 * resolveEnv() (src/utils/env.ts:29-33) resolves ctxRoot from four sources:
 *
 *   overrides?.ctxRoot || process.env.CTX_ROOT || envFile.CTX_ROOT
 *     || join(homedir(), '.cortextos', instanceId)
 *
 * with instanceId itself defaulting to the literal 'default'. So with
 * CTX_ROOT unset, the final fallback yields the LIVE instance root holding
 * every agent's real crons.json. A `delete process.env.CTX_ROOT` would change
 * nothing except the reader's confidence — the var gone, the resolution
 * identical, and the scrub sitting here as evidence of a safety that does not
 * exist. `envFile.CTX_ROOT` is a third source: a stray `.cortextos-env` in
 * process.cwd() re-supplies the live path even with process.env scrubbed.
 *
 * A POSITIVE REDIRECT beats all of them at once, because process.env.CTX_ROOT
 * is consulted BEFORE envFile and before the homedir fallback.
 *
 * Concretely: this suite has previously attempted a 5 -> 0 overwrite of a live
 * agent's cron registry. There are 10 live registries.
 *
 * ⚠️ DO NOT import from `../src/**` in this file. Setup runs before per-test
 * `vi.mock()` registration, so importing app source pulls `node:fs` into the
 * module graph early and silently DEFEATS fs mocking in suites that rely on it
 * (proven: importing src/utils/env.js here made both cases in
 * tests/unit/utils/atomic-rename-retry.test.ts fail). The resolver-level
 * assertion therefore lives in tests/unit/hermeticity.test.ts, not here.
 *
 * NO TEARDOWN. The temp dir is deliberately left on disk. A cleanup step here
 * would be a delete primitive whose target is computed from env — and if that
 * computation ever returned empty or fell back, it would delete the live root.
 * Leaked temp dirs are free; a wrong delete is not.
 */
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';

delete process.env.CTX_AGENT_DIR;
delete process.env.CTX_PROJECT_ROOT;

const TEST_CTX_ROOT = mkdtempSync(join(tmpdir(), 'cortextos-test-ctx-'));
process.env.CTX_ROOT = TEST_CTX_ROOT;

const norm = (p: string) => resolve(p).replace(/[\\/]+$/, '').toLowerCase();
const LIVE_ROOT = join(homedir(), '.cortextos', process.env.CTX_INSTANCE_ID || 'default');

if (norm(TEST_CTX_ROOT) === norm(LIVE_ROOT) || !norm(TEST_CTX_ROOT).startsWith(norm(tmpdir()))) {
  throw new Error(
    `[setup-env] REFUSING TO RUN: temp CTX_ROOT is not isolated.\n` +
      `  CTX_ROOT : ${TEST_CTX_ROOT}\n  live root: ${LIVE_ROOT}\n  tmpdir   : ${tmpdir()}`,
  );
}

if (!existsSync(TEST_CTX_ROOT)) {
  throw new Error(`[setup-env] temp CTX_ROOT was not created: ${TEST_CTX_ROOT}`);
}

export const __TEST_CTX_ROOT = TEST_CTX_ROOT;
