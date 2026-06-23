/**
 * tests/integration/manage-cycle-cross-agent.test.ts
 *
 * Pins the manage-cycle cross-agent write anomaly.
 *
 * BUG (pre-fix): the `bus manage-cycle` CLI handler resolved the experiment
 * dir as `env.agentDir || process.cwd()` — always the CALLING agent's dir —
 * and never used the positional `<agent>` target. So when agent A ran
 * `manage-cycle create B ...`, the cycle was written to A's
 * experiments/config.json and B read [] (the params landed on the caller,
 * not the target). create/modify/remove/list all shared this resolution.
 *
 * FIX: resolve agentDir from the `<agent>` positional via the same
 * frameworkRoot/org logic the list-experiments & gather-context handlers
 * already use, so a cross-agent write lands on the TARGET's dir.
 *
 * The repro spawns the production CLI (`node dist/cli.js bus manage-cycle`)
 * with the CALLER's env (CTX_AGENT_NAME/CTX_AGENT_DIR = caller) and a
 * DIFFERENT target positional, then asserts the cycle landed on the TARGET
 * and NOT on the caller. Pre-fix this test fails (cycle lands on caller).
 *
 * NOTE: invokes the compiled `dist/cli.js`, so it assumes `npm run build`
 * ran beforehand (CI does this). If `dist/cli.js` is absent locally the
 * test is skipped with a clear message rather than failing on a missing file.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const REPO_ROOT = join(__dirname, '..', '..');
const DIST_CLI = join(REPO_ROOT, 'dist', 'cli.js');

const ORG = 'testorg';
const CALLER = 'caller-agent';
const TARGET = 'target-agent';

let tmpRoot: string;

function agentDir(agent: string): string {
  return join(tmpRoot, 'orgs', ORG, 'agents', agent);
}

function configPath(agent: string): string {
  return join(agentDir(agent), 'experiments', 'config.json');
}

function cycleNames(agent: string): string[] {
  const p = configPath(agent);
  if (!existsSync(p)) return [];
  const parsed = JSON.parse(readFileSync(p, 'utf-8'));
  return (parsed.cycles ?? []).map((c: { name: string }) => c.name);
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'manage-cycle-xagent-'));
  // Create both agent dirs under the framework root.
  mkdirSync(agentDir(CALLER), { recursive: true });
  mkdirSync(agentDir(TARGET), { recursive: true });
});

afterEach(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

// The CALLER agent's shell env. CTX_PROJECT_ROOT is set alongside
// CTX_FRAMEWORK_ROOT so the test fully controls path resolution and cannot
// lean on any inherited live-env behavior (e.g. a CI worktree's real install).
function callerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CTX_FRAMEWORK_ROOT: tmpRoot,
    CTX_PROJECT_ROOT: tmpRoot,
    CTX_ORG: ORG,
    CTX_AGENT_NAME: CALLER,
    CTX_AGENT_DIR: agentDir(CALLER), // caller's shell context — the bug's source
  };
}

// Run `manage-cycle <action> <target> ...` AS the caller agent (caller's env),
// pointed at a different target positional.
async function runManageCycle(action: string, target: string, extraArgs: string[]): Promise<void> {
  await execFileAsync(
    process.execPath,
    [DIST_CLI, 'bus', 'manage-cycle', action, target, ...extraArgs],
    { env: callerEnv() },
  );
}

describe.skipIf(!existsSync(DIST_CLI))('manage-cycle cross-agent write anomaly', () => {
  it('create for a DIFFERENT target writes to the TARGET dir, not the caller (pinned, fails pre-fix)', async () => {
    await runManageCycle('create', TARGET, [
      '--cycle', 'x-cross',
      '--metric', 'engagement_rate',
      '--metric-type', 'qualitative',
    ]);

    // The cycle must land on the TARGET...
    expect(cycleNames(TARGET)).toContain('x-cross');
    // ...and the CALLER must NOT have it (pre-fix it landed here).
    expect(cycleNames(CALLER)).not.toContain('x-cross');
  }, 30_000);

  it('list reads the TARGET dir, not the caller (pinned, fails pre-fix)', async () => {
    // Pre-seed a cycle on the TARGET's config directly (NOT via the CLI create
    // path), so this isolates the LIST read-path resolution. Pre-fix, `list TARGET`
    // read the caller's (empty) dir and returned [] — failing this assertion.
    mkdirSync(join(agentDir(TARGET), 'experiments'), { recursive: true });
    writeFileSync(
      configPath(TARGET),
      JSON.stringify({
        cycles: [{
          name: 'x-list',
          agent: TARGET,
          metric: 'ctr',
          metric_type: 'quantitative',
          direction: 'higher',
          window: '24h',
          measurement: '',
          surface: '',
          loop_interval: '24h',
          enabled: true,
          created_by: TARGET,
          created_at: '2026-06-23T00:00:00Z',
        }],
      }),
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'bus', 'manage-cycle', 'list', TARGET],
      { env: callerEnv() },
    );

    const listed = JSON.parse(stdout) as Array<{ name: string }>;
    expect(listed.map((c) => c.name)).toContain('x-list');
  }, 30_000);

  it('modify for a DIFFERENT target mutates the TARGET dir', async () => {
    await runManageCycle('create', TARGET, [
      '--cycle', 'x-modify',
      '--metric', 'ctr',
      '--metric-type', 'quantitative',
    ]);

    await runManageCycle('modify', TARGET, [
      '--cycle', 'x-modify',
      '--metric', 'bounce_rate',
      '--direction', 'lower',
    ]);

    // The modification must be reflected on the TARGET's config (pre-fix the
    // create+modify both hit the caller dir, so the target stayed empty).
    const target = JSON.parse(readFileSync(configPath(TARGET), 'utf-8'));
    const cycle = (target.cycles ?? []).find((c: { name: string }) => c.name === 'x-modify');
    expect(cycle).toBeTruthy();
    expect(cycle.metric).toBe('bounce_rate');
    expect(cycle.direction).toBe('lower');
    expect(cycleNames(CALLER)).not.toContain('x-modify');
  }, 30_000);

  it('remove for a DIFFERENT target mutates the TARGET dir', async () => {
    await runManageCycle('create', TARGET, [
      '--cycle', 'x-remove',
      '--metric', 'bounce',
      '--metric-type', 'qualitative',
    ]);
    expect(cycleNames(TARGET)).toContain('x-remove');

    await runManageCycle('remove', TARGET, ['--cycle', 'x-remove']);
    expect(cycleNames(TARGET)).not.toContain('x-remove');
  }, 30_000);

  // Path-traversal guard: the <agent> positional is interpolated into the
  // experiment dir, so an unvalidated '..\\..' / '../..' would escape the agents
  // tree and clobber an arbitrary config.json. validateAgentName must reject it
  // BEFORE any write. Assert BOTH: the CLI exits non-zero (throw) AND no file was
  // written outside the agents tree (escape paths stay ENOENT) — a throw that
  // fired only after a partial write would pass a throw-only check.
  for (const evil of ['../..', '..\\..']) {
    it(`rejects traversal agent '${evil}' with no escape-write`, async () => {
      // Candidate escape targets the buggy join could have produced.
      const escapePaths = [
        join(tmpRoot, 'orgs', 'experiments', 'config.json'),
        join(tmpRoot, 'experiments', 'config.json'),
        join(tmpRoot, 'orgs', ORG, 'experiments', 'config.json'),
      ];

      let threw = false;
      try {
        await runManageCycle('create', evil, [
          '--cycle', 'x-evil',
          '--metric', 'm',
          '--metric-type', 'qualitative',
        ]);
      } catch {
        threw = true; // non-zero exit from validateAgentName
      }

      expect(threw, 'traversal agent must be rejected (non-zero exit)').toBe(true);
      for (const p of escapePaths) {
        expect(existsSync(p), `no config.json should be written outside the agents tree: ${p}`).toBe(false);
      }
      // And nothing leaked into the legit agent dirs either (rejected before any write).
      expect(cycleNames(CALLER)).not.toContain('x-evil');
      expect(cycleNames(TARGET)).not.toContain('x-evil');
    }, 30_000);
  }
});
