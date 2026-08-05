import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';

const ROOT = join(__dirname, '..', '..', '..');
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const entry = join(ROOT, 'src', 'cli', 'index.ts');
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'review-queue-cli-'));
  dirs.push(dir);
  return dir;
}

function runCli(args: string[], agent = 'codex') {
  return spawnSync(process.execPath, [tsxCli, entry, 'bus', 'skill-evolution', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, CTX_AGENT_NAME: agent },
  });
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('review queue real CLI boundary', () => {
  it('stays pending through producer completion and advances only on consumer-observed bytes', () => {
    const root = tempDir();
    const stateDir = join(root, 'state');
    const artifactRoot = join(root, 'artifacts');
    const artifactPath = join(artifactRoot, 'candidate', 'SKILL.md');
    const manifestPath = join(root, 'manifest.json');
    const content = '# reviewed candidate\n';
    mkdirSync(join(artifactRoot, 'candidate'), { recursive: true });
    writeFileSync(artifactPath, content, { encoding: 'utf8', flag: 'wx' });
    writeFileSync(manifestPath, JSON.stringify({
      requestId: 'worked-example-1',
      candidateSkill: 'revert-to-red-proof',
      producer: 'codex',
      consumer: 'atlas',
      artifacts: [{ path: 'candidate/SKILL.md', hash: sha256(content) }],
      createdAt: '2026-08-05T14:50:00.000Z',
    }));

    const queued = runCli([
      'review-enqueue', '--state-dir', stateDir, '--manifest', manifestPath,
    ]);
    expect(queued.status, queued.stderr).toBe(0);
    expect(JSON.parse(queued.stdout)).toMatchObject({ state: 'pass', code: 'REVIEW_QUEUED' });

    const completed = runCli([
      'review-stage', '--state-dir', stateDir, '--request-id', 'worked-example-1',
      '--stage', 'completed', '--notification-id', 'sender-accepted-only',
    ]);
    expect(completed.status, completed.stderr).toBe(0);
    expect(JSON.parse(completed.stdout)).toMatchObject({
      state: 'pass', code: 'PRODUCER_STAGE_RECORDED',
      record: { stage: 'completed', receipt: null },
    });

    const stillPending = runCli(['review-pending', '--state-dir', stateDir]);
    expect(JSON.parse(stillPending.stdout)).toMatchObject({ count: 1 });

    const wrongConsumer = runCli([
      'review-receive', '--state-dir', stateDir, '--request-id', 'worked-example-1',
      '--artifact-root', artifactRoot,
    ], 'codex');
    expect(wrongConsumer.status).toBe(1);
    expect(JSON.parse(wrongConsumer.stdout)).toMatchObject({
      state: 'fail', code: 'RECEIPT_CALLER_MISMATCH',
      expected_consumer: 'atlas', actual_consumer: 'codex',
    });

    const received = runCli([
      'review-receive', '--state-dir', stateDir, '--request-id', 'worked-example-1',
      '--artifact-root', artifactRoot,
    ], 'atlas');
    expect(received.status, received.stderr).toBe(0);
    expect(JSON.parse(received.stdout)).toMatchObject({
      state: 'pass', code: 'CONSUMER_RECEIPT_RECORDED',
      receipt: {
        requestId: 'worked-example-1', consumer: 'atlas',
        observedArtifacts: [{ path: 'candidate/SKILL.md', hash: sha256(content) }],
      },
      record: { stage: 'receipted' },
    });
    expect(JSON.parse(readFileSync(
      join(stateDir, 'requests', 'worked-example-1', 'receipt.json'), 'utf8',
    ))).toMatchObject({ consumer: 'atlas' });

    const noLongerPending = runCli(['review-pending', '--state-dir', stateDir]);
    expect(JSON.parse(noLongerPending.stdout)).toMatchObject({ count: 0, pending: [] });
  });

  it('rejects changed artifact bytes without writing a receipt', () => {
    const root = tempDir();
    const stateDir = join(root, 'state');
    const artifactRoot = join(root, 'artifacts');
    const artifactPath = join(artifactRoot, 'candidate.md');
    const manifestPath = join(root, 'manifest.json');
    mkdirSync(artifactRoot, { recursive: true });
    writeFileSync(artifactPath, 'baseline');
    writeFileSync(manifestPath, JSON.stringify({
      requestId: 'tampered-1', candidateSkill: 'example', producer: 'codex', consumer: 'atlas',
      artifacts: [{ path: 'candidate.md', hash: sha256('baseline') }],
      createdAt: '2026-08-05T14:50:00.000Z',
    }));
    expect(runCli([
      'review-enqueue', '--state-dir', stateDir, '--manifest', manifestPath,
    ]).status).toBe(0);
    writeFileSync(artifactPath, 'changed');

    const result = runCli([
      'review-receive', '--state-dir', stateDir, '--request-id', 'tampered-1',
      '--artifact-root', artifactRoot,
    ], 'atlas');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: 'fail', code: 'CONSUMER_RECEIPT_REJECTED', rejection: 'hash-mismatch',
    });
    expect(() => readFileSync(
      join(stateDir, 'requests', 'tampered-1', 'receipt.json'), 'utf8',
    )).toThrow();
  });
});
