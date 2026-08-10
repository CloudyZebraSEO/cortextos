import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const entry = join(ROOT, 'src', 'cli', 'index.ts');
const EXPERIMENT_ID = 'exp_1782561924_cli01';
const APPROVAL_ID = 'approval_1782561924_cli01';
// The child process has a 30s guard. Keep Vitest outside it, with 5s for
// framework, IPC, and process-spawn overhead measured far below that margin.
const CLI_TEST_TIMEOUT_MS = 35_000;

let frameworkRoot: string;
let instanceId: string;
let instanceDir: string;
let scoutDir: string;
let experimentFile: string;

function proposedExperiment() {
  return {
    id: EXPERIMENT_ID,
    agent: 'scout',
    metric: 'quality',
    hypothesis: 'CLI binding works',
    surface: '',
    direction: 'higher',
    window: '24h',
    measurement: 'review',
    status: 'proposed',
    baseline_value: 0,
    result_value: null,
    decision: null,
    learning: '',
    experiment_commit: null,
    tracking_commit: null,
    created_at: '2026-06-27T17:25:24Z',
    started_at: null,
    completed_at: null,
    changes_description: null,
  };
}

function resolvedApproval(overrides: Record<string, unknown> = {}) {
  return {
    id: APPROVAL_ID,
    title: 'Reject experiment',
    requesting_agent: 'scout',
    org: 'testorg',
    category: 'other',
    status: 'rejected',
    description: `Experiment ID: ${EXPERIMENT_ID}`,
    created_at: '2026-06-27T17:25:25Z',
    updated_at: '2026-06-27T17:29:39Z',
    resolved_at: '2026-06-27T17:29:39Z',
    resolved_by: 'Rejected by operating review.',
    ...overrides,
  };
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [tsxCli, entry, 'bus', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: {
      ...process.env,
      CTX_INSTANCE_ID: instanceId,
      CTX_AGENT_NAME: 'codex',
      CTX_ORG: 'testorg',
      CTX_FRAMEWORK_ROOT: frameworkRoot,
      CTX_AGENT_DIR: join(frameworkRoot, 'orgs', 'testorg', 'agents', 'codex'),
      CTX_PROJECT_ROOT: frameworkRoot,
    },
  });
}

function writeApproval(approval = resolvedApproval()): void {
  const dir = join(instanceDir, 'orgs', 'testorg', 'approvals', 'resolved');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${APPROVAL_ID}.json`), JSON.stringify(approval, null, 2));
}

beforeEach(() => {
  frameworkRoot = mkdtempSync(join(tmpdir(), 'reject-experiment-cli-framework-'));
  instanceId = `rejectcli-${process.pid}-${Date.now()}`;
  instanceDir = join(homedir(), '.cortextos', instanceId);
  expect(existsSync(instanceDir)).toBe(false);
  scoutDir = join(frameworkRoot, 'orgs', 'testorg', 'agents', 'scout');
  experimentFile = join(scoutDir, 'experiments', 'history', `${EXPERIMENT_ID}.json`);
  mkdirSync(join(scoutDir, 'experiments', 'history'), { recursive: true });
  writeFileSync(experimentFile, JSON.stringify(proposedExperiment(), null, 2));
});

afterEach(() => {
  rmSync(frameworkRoot, { recursive: true, force: true });
  rmSync(instanceDir, { recursive: true, force: true });
  expect(existsSync(frameworkRoot)).toBe(false);
  expect(existsSync(instanceDir)).toBe(false);
});

describe('bus reject-experiment', () => {
  it('rejects the validated cross-agent experiment through the resolved approval', () => {
    writeApproval();
    const result = runCli([
      'reject-experiment',
      EXPERIMENT_ID,
      '--approval-id',
      APPROVAL_ID,
      '--agent',
      'scout',
    ]);

    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.status).toBe('rejected');
    expect(output.approval_id).toBe(APPROVAL_ID);
    expect(typeof output.rejection_applied_at).toBe('string');
    expect(Number.isNaN(Date.parse(output.rejection_applied_at))).toBe(false);
    const persisted = JSON.parse(readFileSync(experimentFile, 'utf-8'));
    expect(persisted.status).toBe('rejected');
    expect(persisted.rejection_applied_at).toBe(output.rejection_applied_at);
  }, CLI_TEST_TIMEOUT_MS);

  it('requires --approval-id before touching experiment state', () => {
    const before = readFileSync(experimentFile, 'utf-8');
    const result = runCli(['reject-experiment', EXPERIMENT_ID, '--agent', 'scout']);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/approval-id/i);
    expect(readFileSync(experimentFile, 'utf-8')).toBe(before);
  }, CLI_TEST_TIMEOUT_MS);

  it('rejects a traversal target agent before touching experiment state', () => {
    writeApproval();
    const before = readFileSync(experimentFile, 'utf-8');
    const result = runCli([
      'reject-experiment',
      EXPERIMENT_ID,
      '--approval-id',
      APPROVAL_ID,
      '--agent',
      '..\\scout',
    ]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/Invalid agent name/i);
    expect(readFileSync(experimentFile, 'utf-8')).toBe(before);
  }, CLI_TEST_TIMEOUT_MS);

  it('does not write when the resolved approval fails target binding', () => {
    writeApproval(resolvedApproval({ requesting_agent: 'atlas' }));
    const before = readFileSync(experimentFile, 'utf-8');
    const result = runCli([
      'reject-experiment',
      EXPERIMENT_ID,
      '--approval-id',
      APPROVAL_ID,
      '--agent',
      'scout',
    ]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/requesting agent/i);
    expect(readFileSync(experimentFile, 'utf-8')).toBe(before);
  }, CLI_TEST_TIMEOUT_MS);
});
