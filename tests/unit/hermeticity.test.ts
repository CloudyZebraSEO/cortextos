import { describe, it, expect } from 'vitest';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveEnv } from '../../src/utils/env.js';

/**
 * STANDING HERMETICITY GUARD — not a one-time proof.
 *
 * tests/setup-env.ts redirects CTX_ROOT to a throwaway temp dir so the suite
 * cannot reach the live instance root. That redirect is only correct while
 * resolveEnv() keeps consulting `process.env.CTX_ROOT` AHEAD of its fallbacks:
 *
 *   overrides?.ctxRoot || process.env.CTX_ROOT || envFile.CTX_ROOT
 *     || join(homedir(), '.cortextos', instanceId)
 *
 * The day someone reorders that chain — or "cleans up" the redirect into a
 * `delete process.env.CTX_ROOT` — resolution silently falls through to
 * join(homedir(), '.cortextos', 'default'), which is the LIVE root holding
 * every agent's real crons.json. The suite has previously attempted a 5 -> 0
 * overwrite of a live registry, so this is a demonstrated failure mode, not a
 * theoretical one.
 *
 * This asserts against what the code ACTUALLY RESOLVES, not against the env
 * var setup assigned — checking the var we set would only prove assignment
 * works, which is never what breaks.
 *
 * This lives in a test file rather than in setup-env.ts on purpose: setup runs
 * before per-test vi.mock() registration, so importing src/** from setup pulls
 * node:fs into the module graph early and defeats fs mocking elsewhere.
 */
describe('test-suite hermeticity', () => {
  const norm = (p: string) => resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  const LIVE_ROOT = join(homedir(), '.cortextos', process.env.CTX_INSTANCE_ID || 'default');

  it('does not resolve ctxRoot to the live instance root', () => {
    const resolved = resolveEnv().ctxRoot;
    expect(resolved, 'resolveEnv() returned an empty ctxRoot').toBeTruthy();
    expect(
      norm(resolved),
      `Tests resolved ctxRoot to the LIVE instance root (${LIVE_ROOT}). ` +
        `CTX_ROOT redirection is no longer effective — running the suite would risk ` +
        `overwriting real agent cron registries.`,
    ).not.toBe(norm(LIVE_ROOT));
  });

  it('resolves ctxRoot underneath the OS temp dir', () => {
    const resolved = resolveEnv().ctxRoot;
    expect(
      norm(resolved).startsWith(norm(tmpdir())),
      `Expected a temp dir under ${tmpdir()}, got ${resolved}`,
    ).toBe(true);
  });

  it('exposes the redirect through process.env for child processes', () => {
    // Suites that spawn the CLI inherit env; if this is unset, those children
    // re-resolve through the homedir fallback and reach the live tree.
    expect(process.env.CTX_ROOT, 'CTX_ROOT must be exported, not merely computed').toBeTruthy();
    expect(norm(process.env.CTX_ROOT as string)).not.toBe(norm(LIVE_ROOT));
  });
});
