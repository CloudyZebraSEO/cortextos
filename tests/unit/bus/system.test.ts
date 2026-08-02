import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync, execSync, spawnSync } from 'child_process';
import { createRequire } from 'module';
import { selfRestart, hardRestart, autoCommit, checkGoalStaleness, postActivity } from '../../../src/bus/system';
import type { BusPaths } from '../../../src/types';

function makePaths(testDir: string, agent: string = 'test-agent'): BusPaths {
  return {
    ctxRoot: testDir,
    inbox: join(testDir, 'inbox', agent),
    inflight: join(testDir, 'inflight', agent),
    processed: join(testDir, 'processed', agent),
    logDir: join(testDir, 'logs', agent),
    stateDir: join(testDir, 'state', agent),
    taskDir: join(testDir, 'tasks'),
    approvalDir: join(testDir, 'approvals'),
    analyticsDir: join(testDir, 'analytics'),
    heartbeatDir: join(testDir, 'heartbeats'),
  };
}

function expectActionableGitRemedy(remedy: string | undefined): void {
  // Scope limit: this proves only that guidance is non-empty and command-shaped.
  // Three distinct but semantically wrong Git commands can still pass; each command's
  // fitness for its specific failure mode remains a reviewer responsibility.
  expect(remedy).toEqual(expect.any(String));
  expect(remedy!.trim().length).toBeGreaterThan(0);
  expect(remedy).toMatch(/`git (?:commit|restore|status)\b[^`]*`/);
}

describe('Bus System', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cortextos-system-test-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('selfRestart', () => {
    it('creates marker file and appends to restarts.log', () => {
      const paths = makePaths(testDir);
      selfRestart(paths, 'test-agent', 'config reload needed');

      // Check marker file
      const markerPath = join(paths.stateDir, '.restart-planned');
      expect(existsSync(markerPath)).toBe(true);
      const markerContent = readFileSync(markerPath, 'utf-8').trim();
      expect(markerContent).toBe('config reload needed');

      // Check restarts.log
      const logPath = join(paths.logDir, 'restarts.log');
      expect(existsSync(logPath)).toBe(true);
      const logContent = readFileSync(logPath, 'utf-8');
      expect(logContent).toContain('SELF-RESTART: config reload needed');
      expect(logContent).toMatch(/\[\d{4}-\d{2}-\d{2}T/);
    });

    it('uses default reason when none provided', () => {
      const paths = makePaths(testDir);
      selfRestart(paths, 'test-agent');

      const logPath = join(paths.logDir, 'restarts.log');
      const logContent = readFileSync(logPath, 'utf-8');
      expect(logContent).toContain('SELF-RESTART: no reason specified');
    });
  });

  describe('hardRestart', () => {
    it('creates .force-fresh and .restart-planned markers', () => {
      const paths = makePaths(testDir);
      hardRestart(paths, 'test-agent', 'context handoff');

      expect(existsSync(join(paths.stateDir, '.force-fresh'))).toBe(true);
      expect(existsSync(join(paths.stateDir, '.restart-planned'))).toBe(true);
      const logContent = readFileSync(join(paths.logDir, 'restarts.log'), 'utf-8');
      expect(logContent).toContain('HARD-RESTART: context handoff');
    });

    it('uses default reason when none provided', () => {
      const paths = makePaths(testDir);
      hardRestart(paths, 'test-agent');
      const logContent = readFileSync(join(paths.logDir, 'restarts.log'), 'utf-8');
      expect(logContent).toContain('HARD-RESTART: no reason specified');
    });
  });

  describe('autoCommit', () => {
    let gitDir: string;

    // These tests shell out to real `git` subprocesses (init/add/commit/diff) — ~1.5s
    // EACH in isolation. Under full-suite CPU contention each balloons past the 10s
    // default and times out (same timeout-BUDGET class as the heavy sims, not a bug).
    // Give the tests + the git-heavy beforeEach generous headroom, restore defaults
    // after so the bump stays scoped to this describe. (CI-watch task_1782098127186.)
    beforeAll(() => {
      vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
    });
    afterAll(() => {
      vi.setConfig({ testTimeout: 10000, hookTimeout: 10000 });
    });

    beforeEach(() => {
      gitDir = mkdtempSync(join(tmpdir(), 'cortextos-autocommit-test-'));
      execSync('git init', { cwd: gitDir, stdio: 'pipe' });
      execSync('git config user.email "test@test.com"', { cwd: gitDir, stdio: 'pipe' });
      execSync('git config user.name "Test"', { cwd: gitDir, stdio: 'pipe' });
      // Create initial commit so git status works properly
      writeFileSync(join(gitDir, '.gitkeep'), '');
      execSync('git add .gitkeep && git commit -m "init"', { cwd: gitDir, stdio: 'pipe' });
    });

    afterEach(() => {
      rmSync(gitDir, { recursive: true, force: true });
    });

    it('filters out .env files', () => {
      writeFileSync(join(gitDir, 'app.env'), 'SECRET=abc');
      writeFileSync(join(gitDir, 'safe.txt'), 'hello');

      const report = autoCommit(gitDir, true);
      expect(report.status).toBe('dry_run');
      expect(report.staged).toContain('safe.txt');
      expect(report.blocked.some(b => b.includes('app.env'))).toBe(true);
    });

    it('filters out files with credential patterns', () => {
      writeFileSync(join(gitDir, 'config.json'), '{"token=abc123"}');
      writeFileSync(join(gitDir, 'readme.md'), 'just a readme');

      const report = autoCommit(gitDir, true);
      expect(report.blocked.some(b => b.includes('config.json') && b.includes('credential'))).toBe(true);
      expect(report.staged).toContain('readme.md');
    });

    it('allows script files even with credential-like patterns', () => {
      writeFileSync(join(gitDir, 'deploy.sh'), '#!/bin/bash\ntoken=get_from_env');
      writeFileSync(join(gitDir, 'app.py'), 'password=input("Enter:")');
      writeFileSync(join(gitDir, 'main.js'), 'const secret=process.env.SECRET');

      const report = autoCommit(gitDir, true);
      expect(report.staged).toContain('deploy.sh');
      expect(report.staged).toContain('app.py');
      expect(report.staged).toContain('main.js');
    });

    it('filters out binary/temp files', () => {
      writeFileSync(join(gitDir, 'output.log'), 'log data');
      writeFileSync(join(gitDir, 'cache.tmp'), 'temp');
      writeFileSync(join(gitDir, 'app.pid'), '12345');

      const report = autoCommit(gitDir, true);
      expect(report.blocked.some(b => b.includes('output.log'))).toBe(true);
      expect(report.blocked.some(b => b.includes('cache.tmp'))).toBe(true);
      expect(report.blocked.some(b => b.includes('app.pid'))).toBe(true);
    });

    it('dry-run does not stage files', () => {
      writeFileSync(join(gitDir, 'newfile.txt'), 'content');

      const report = autoCommit(gitDir, true);
      expect(report.status).toBe('dry_run');

      // Verify nothing is staged
      const staged = execSync('git diff --cached --name-only', { cwd: gitDir, encoding: 'utf-8' });
      expect(staged.trim()).toBe('');
    });

    it('returns clean when no changes', () => {
      const report = autoCommit(gitDir);
      expect(report.status).toBe('clean');
    });

    it('stages safe files when not dry-run', () => {
      writeFileSync(join(gitDir, 'newfile.txt'), 'content');

      const report = autoCommit(gitDir, false);
      expect(report.status).toBe('staged');
      expect(report.staged).toContain('newfile.txt');

      // Verify file is actually staged
      const staged = execSync('git diff --cached --name-only', { cwd: gitDir, encoding: 'utf-8' });
      expect(staged.trim()).toContain('newfile.txt');
    });

    it('returns nothing_to_stage when all files blocked', () => {
      writeFileSync(join(gitDir, 'secrets.env'), 'API_KEY=123');

      const report = autoCommit(gitDir);
      expect(report.status).toBe('nothing_to_stage');
      expect(report.blocked.length).toBeGreaterThan(0);
    });

    it('blocks tracked code/build/config from a clean index (reviewed-merge-only)', () => {
      mkdirSync(join(gitDir, 'src'), { recursive: true });
      mkdirSync(join(gitDir, 'tests'), { recursive: true });
      mkdirSync(join(gitDir, 'dashboard', 'src'), { recursive: true });
      mkdirSync(join(gitDir, 'templates'), { recursive: true });
      mkdirSync(join(gitDir, 'community'), { recursive: true });
      writeFileSync(join(gitDir, 'src', 'foo.ts'), 'export const x = 1;');
      writeFileSync(join(gitDir, 'tests', 'foo.test.ts'), 'test');
      writeFileSync(join(gitDir, 'dashboard', 'src', 'page.tsx'), 'jsx');
      writeFileSync(join(gitDir, 'templates', 't.md'), 'tmpl');
      writeFileSync(join(gitDir, 'community', 'c.md'), 'comm');
      writeFileSync(join(gitDir, 'package.json'), '{"name":"x"}');
      writeFileSync(join(gitDir, 'package-lock.json'), '{}');
      writeFileSync(join(gitDir, 'tsconfig.json'), '{}');
      writeFileSync(join(gitDir, 'vitest.config.ts'), 'export default {}');
      writeFileSync(join(gitDir, 'ecosystem.config.cjs'), 'module.exports = {}');
      writeFileSync(join(gitDir, 'NOTES.md'), 'plain notes');

      // Establish tracked files, then modify them with a clean index so this
      // invocation owns every path it stages.
      execFileSync('git', ['add', '-A'], { cwd: gitDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'guardrail baseline'], { cwd: gitDir, stdio: 'pipe' });
      writeFileSync(join(gitDir, 'src', 'foo.ts'), 'export const x = 2;');
      writeFileSync(join(gitDir, 'tests', 'foo.test.ts'), 'changed test');
      writeFileSync(join(gitDir, 'dashboard', 'src', 'page.tsx'), 'changed jsx');
      writeFileSync(join(gitDir, 'templates', 't.md'), 'changed tmpl');
      writeFileSync(join(gitDir, 'community', 'c.md'), 'changed comm');
      writeFileSync(join(gitDir, 'package.json'), '{"name":"changed"}');
      writeFileSync(join(gitDir, 'package-lock.json'), '{"changed":true}');
      writeFileSync(join(gitDir, 'tsconfig.json'), '{"changed":true}');
      writeFileSync(join(gitDir, 'vitest.config.ts'), 'export default { changed: true }');
      writeFileSync(join(gitDir, 'ecosystem.config.cjs'), 'module.exports = { changed: true }');
      writeFileSync(join(gitDir, 'NOTES.md'), 'changed plain notes');

      const report = autoCommit(gitDir, false);

      const dirBlocked = ['src/foo.ts', 'tests/foo.test.ts', 'dashboard/src/page.tsx', 'templates/t.md', 'community/c.md'];
      for (const f of dirBlocked) {
        expect(report.blocked).toContain(`${f}:excluded_directory`);
        expect(report.staged).not.toContain(f);
      }
      const fileBlocked = ['package.json', 'package-lock.json', 'tsconfig.json', 'vitest.config.ts', 'ecosystem.config.cjs'];
      for (const f of fileBlocked) {
        expect(report.blocked).toContain(`${f}:tracked_code_review_required`);
        expect(report.staged).not.toContain(f);
      }
      expect(report.staged).toContain('NOTES.md');
      const actuallyStaged = execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: gitDir,
        encoding: 'utf-8',
      }).trim().split(/\r?\n/).filter(Boolean);
      expect(actuallyStaged).toEqual(['NOTES.md']);
    });

    it('refuses a guarded inherited index without changing staging intent', () => {
      mkdirSync(join(gitDir, 'src'), { recursive: true });
      writeFileSync(join(gitDir, 'src', 'guarded.ts'), 'export const guarded = true;');
      writeFileSync(join(gitDir, 'safe.txt'), 'safe but not staged yet');
      execFileSync('git', ['add', '--', 'src/guarded.ts'], { cwd: gitDir, stdio: 'pipe' });

      const before = execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: gitDir,
        encoding: 'utf-8',
      });
      const report = autoCommit(gitDir, false);
      const after = execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: gitDir,
        encoding: 'utf-8',
      });

      expect(report.status).toBe('guarded_index_conflict');
      expect(report.preexisting_staged).toEqual(['src/guarded.ts']);
      expect(report.blocked).toEqual(['src/guarded.ts:excluded_directory']);
      expectActionableGitRemedy(report.remedy);
      expect(report.remedy).toMatch(/policy|deliberate/i);
      expect(report.staged).toEqual([]);
      expect(after).toBe(before);
      expect(after.trim()).toBe('src/guarded.ts');
    });

    it('returns a nonzero CLI exit for a guarded inherited index', () => {
      mkdirSync(join(gitDir, 'src'), { recursive: true });
      writeFileSync(join(gitDir, 'src', 'guarded.ts'), 'export const guarded = true;');
      execFileSync('git', ['add', '--', 'src/guarded.ts'], { cwd: gitDir, stdio: 'pipe' });

      const before = execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: gitDir,
        encoding: 'utf-8',
      });
      const require = createRequire(import.meta.url);
      const tsxCli = require.resolve('tsx/cli');
      const cliEntry = join(process.cwd(), 'src', 'cli', 'index.ts');
      const agentDir = join(gitDir, 'agents', 'test-agent');
      const result = spawnSync(process.execPath, [tsxCli, cliEntry, 'bus', 'auto-commit'], {
        cwd: gitDir,
        env: {
          ...process.env,
          CTX_ROOT: join(gitDir, '.ctx'),
          CTX_FRAMEWORK_ROOT: gitDir,
          CTX_PROJECT_ROOT: gitDir,
          CTX_AGENT_DIR: agentDir,
          CTX_AGENT_NAME: 'test-agent',
          CTX_ORG: '',
          CTX_INSTANCE_ID: 'test',
        },
        encoding: 'utf-8',
        windowsHide: true,
      });
      const after = execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: gitDir,
        encoding: 'utf-8',
      });
      const reportLine = result.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(line => line.startsWith('{') && line.endsWith('}'));

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(reportLine).toBeDefined();
      const cliReport = JSON.parse(reportLine!);
      expect(cliReport).toMatchObject({
        status: 'guarded_index_conflict',
        preexisting_staged: ['src/guarded.ts'],
      });
      expectActionableGitRemedy(cliReport.remedy);
      expect(after).toBe(before);
      expect(after.trim()).toBe('src/guarded.ts');
    });

    it('refuses an unguarded inherited index without staging additional files', () => {
      writeFileSync(join(gitDir, 'human-notes.md'), 'deliberately staged');
      execFileSync('git', ['add', '--', 'human-notes.md'], { cwd: gitDir, stdio: 'pipe' });
      writeFileSync(join(gitDir, 'later-safe.txt'), 'must remain unstaged');

      const before = execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: gitDir,
        encoding: 'utf-8',
      });
      const report = autoCommit(gitDir, false);
      const after = execFileSync('git', ['diff', '--cached', '--name-only'], {
        cwd: gitDir,
        encoding: 'utf-8',
      });

      expect(report.status).toBe('inherited_index_conflict');
      expect(report.preexisting_staged).toEqual(['human-notes.md']);
      expect(report.blocked).toEqual([]);
      expectActionableGitRemedy(report.remedy);
      expect(report.staged).toEqual([]);
      expect(after).toBe(before);
      expect(after.trim()).toBe('human-notes.md');
    });

    it('emits pairwise-distinct actionable remedies for all index failure classes', () => {
      mkdirSync(join(gitDir, 'src'), { recursive: true });
      writeFileSync(join(gitDir, 'src', 'guarded.ts'), 'export const guarded = true;');
      execFileSync('git', ['add', '--', 'src/guarded.ts'], { cwd: gitDir, stdio: 'pipe' });
      const guarded = autoCommit(gitDir, false);

      // Resolve the first fixture explicitly, then create an ordinary inherited index.
      execFileSync('git', ['restore', '--staged', '--', 'src/guarded.ts'], { cwd: gitDir, stdio: 'pipe' });
      writeFileSync(join(gitDir, 'human-notes.md'), 'deliberately staged');
      execFileSync('git', ['add', '--', 'human-notes.md'], { cwd: gitDir, stdio: 'pipe' });
      const inherited = autoCommit(gitDir, false);

      // Positive-control the could-not-observe arm against real Git: rev-parse still
      // identifies the repository, but reading the deliberately-corrupt index fails.
      writeFileSync(join(gitDir, '.git', 'index'), 'not a git index');
      const inspection = autoCommit(gitDir, false);

      expect(guarded.status).toBe('guarded_index_conflict');
      expect(guarded.preexisting_staged).toEqual(['src/guarded.ts']);
      expect(inherited.status).toBe('inherited_index_conflict');
      expect(inherited.preexisting_staged).toEqual(['human-notes.md']);
      expect(inspection.status).toBe('index_inspection_failed');

      const remedies = [guarded.remedy, inherited.remedy, inspection.remedy];
      expect(new Set(remedies).size).toBe(3);
      remedies.forEach(expectActionableGitRemedy);
    });

    it('detects a guarded inherited index on a real unborn repository', () => {
      const unbornDir = mkdtempSync(join(tmpdir(), 'cortextos-autocommit-unborn-'));
      try {
        execFileSync('git', ['init'], { cwd: unbornDir, stdio: 'pipe' });
        mkdirSync(join(unbornDir, 'src'), { recursive: true });
        writeFileSync(join(unbornDir, 'src', 'first.ts'), 'export const first = true;');
        execFileSync('git', ['add', '--', 'src/first.ts'], { cwd: unbornDir, stdio: 'pipe' });

        const report = autoCommit(unbornDir, false);
        const cached = execFileSync('git', ['ls-files', '--cached'], {
          cwd: unbornDir,
          encoding: 'utf-8',
        });

        expect(report.status).toBe('guarded_index_conflict');
        expect(report.preexisting_staged).toEqual(['src/first.ts']);
        expect(report.blocked).toEqual(['src/first.ts:excluded_directory']);
        expect(cached.trim()).toBe('src/first.ts');
      } finally {
        rmSync(unbornDir, { recursive: true, force: true });
      }
    });
  });

  describe('checkGoalStaleness', () => {
    it('identifies stale goals', () => {
      // Create org/agent structure with old timestamp
      const agentDir = join(testDir, 'orgs', 'myorg', 'agents', 'worker');
      mkdirSync(agentDir, { recursive: true });

      const oldDate = new Date(Date.now() - 10 * 86400 * 1000).toISOString();
      writeFileSync(join(agentDir, 'GOALS.md'), `# Goals\n\n## Updated\n${oldDate}\n\nSome goal`);

      const report = checkGoalStaleness(testDir, 7);
      expect(report.summary.total).toBe(1);
      expect(report.summary.stale).toBe(1);
      expect(report.agents[0].status).toBe('stale');
      expect(report.agents[0].agent).toBe('worker');
      expect(report.agents[0].org).toBe('myorg');
      expect(report.agents[0].stale).toBe(true);
    });

    it('identifies fresh goals', () => {
      const agentDir = join(testDir, 'orgs', 'myorg', 'agents', 'worker');
      mkdirSync(agentDir, { recursive: true });

      const recentDate = new Date().toISOString();
      writeFileSync(join(agentDir, 'GOALS.md'), `# Goals\n\n## Updated\n${recentDate}\n\nSome goal`);

      const report = checkGoalStaleness(testDir, 7);
      expect(report.summary.fresh).toBe(1);
      expect(report.agents[0].status).toBe('fresh');
      expect(report.agents[0].stale).toBe(false);
    });

    it('handles missing GOALS.md', () => {
      const agentDir = join(testDir, 'orgs', 'myorg', 'agents', 'worker');
      mkdirSync(agentDir, { recursive: true });
      // No GOALS.md created

      const report = checkGoalStaleness(testDir);
      expect(report.agents[0].status).toBe('missing');
      expect(report.agents[0].stale).toBe(true);
      expect(report.agents[0].reason).toContain('no GOALS.md');
    });

    it('handles missing timestamp in GOALS.md', () => {
      const agentDir = join(testDir, 'orgs', 'myorg', 'agents', 'worker');
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, 'GOALS.md'), '# Goals\n\nJust some text without updated section');

      const report = checkGoalStaleness(testDir);
      expect(report.agents[0].status).toBe('no_timestamp');
      expect(report.agents[0].stale).toBe(true);
    });

    it('handles unparseable timestamp', () => {
      const agentDir = join(testDir, 'orgs', 'myorg', 'agents', 'worker');
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, 'GOALS.md'), '# Goals\n\n## Updated\nnot-a-date\n');

      const report = checkGoalStaleness(testDir);
      expect(report.agents[0].status).toBe('parse_error');
      expect(report.agents[0].stale).toBe(true);
    });

    it('returns empty report when no orgs directory', () => {
      const report = checkGoalStaleness(testDir);
      expect(report.summary.total).toBe(0);
      expect(report.agents).toEqual([]);
    });

    it('scans multiple orgs and agents', () => {
      // Create two orgs with agents
      for (const org of ['org1', 'org2']) {
        const agentDir = join(testDir, 'orgs', org, 'agents', 'bot');
        mkdirSync(agentDir, { recursive: true });
        const date = new Date().toISOString();
        writeFileSync(join(agentDir, 'GOALS.md'), `# Goals\n\n## Updated\n${date}\n`);
      }

      const report = checkGoalStaleness(testDir);
      expect(report.summary.total).toBe(2);
    });
  });

  describe('postActivity', () => {
    it('returns false when not configured', async () => {
      const result = await postActivity(
        join(testDir, 'nonexistent'),
        testDir,
        'myorg',
        'hello',
      );
      expect(result).toBe(false);
    });

    it('returns false when env file has no token', async () => {
      const orgDir = join(testDir, 'orgdir');
      mkdirSync(orgDir, { recursive: true });
      writeFileSync(join(orgDir, 'activity-channel.env'), 'ACTIVITY_CHAT_ID=123\n');

      const result = await postActivity(orgDir, testDir, 'myorg', 'hello');
      expect(result).toBe(false);
    });

    it('returns false when env file has no chat ID', async () => {
      const orgDir = join(testDir, 'orgdir');
      mkdirSync(orgDir, { recursive: true });
      writeFileSync(join(orgDir, 'activity-channel.env'), 'ACTIVITY_BOT_TOKEN=abc123\n');

      const result = await postActivity(orgDir, testDir, 'myorg', 'hello');
      expect(result).toBe(false);
    });
  });
});
