import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PersistentReviewQueue } from '../../../src/skills/evolution/persistent-review-queue';
import { observeArtifact, sha256 } from '../../../src/skills/evolution/review-queue';

const dirs: string[] = [];
function tempDir(prefix = 'review-queue-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function manifest() {
  return {
    requestId: 'req-1', candidateSkill: 'revert-to-red-proof',
    producer: 'codex', consumer: 'atlas',
    artifacts: [{ path: 'candidate/SKILL.md', hash: sha256('candidate') }],
    createdAt: '2026-08-05T14:00:00.000Z',
  };
}

function observedCandidate() {
  return [observeArtifact('candidate/SKILL.md', () => 'candidate')];
}

describe('persistent review queue', () => {
  it('survives restart and does not treat producer completion as receipt', () => {
    const stateDir = tempDir();
    const first = new PersistentReviewQueue(stateDir);
    first.enqueue(manifest());
    first.recordNotification('req-1', 'msg-accepted');
    first.advanceProducerStage('req-1', 'completed');

    const restarted = new PersistentReviewQueue(stateDir);
    expect(restarted.get('req-1')).toMatchObject({
      stage: 'completed', notificationId: 'msg-accepted', receipt: null,
    });
    expect(restarted.pending()).toHaveLength(1);
  });

  it('persists a consumer-authored observed-hash receipt and advances exactly once after restart', () => {
    const stateDir = tempDir();
    const first = new PersistentReviewQueue(stateDir);
    first.enqueue(manifest());
    expect(first.acceptConsumerReceipt({
      requestId: 'req-1', consumer: 'atlas',
      receivedAt: '2026-08-05T14:05:00.000Z',
      observedArtifacts: observedCandidate(),
    }).accepted).toBe(true);

    const restarted = new PersistentReviewQueue(stateDir);
    expect(restarted.get('req-1')).toMatchObject({ stage: 'receipted' });
    expect(restarted.pending()).toEqual([]);
    expect(restarted.acceptConsumerReceipt({
      requestId: 'req-1', consumer: 'atlas',
      receivedAt: '2026-08-05T14:06:00.000Z', observedArtifacts: observedCandidate(),
    })).toMatchObject({ accepted: false, rejection: 'already-receipted' });
  });

  it('reconciles the same pending manifest after restart without duplicating the candidate', () => {
    const stateDir = tempDir();
    new PersistentReviewQueue(stateDir).enqueue(manifest());
    const restarted = new PersistentReviewQueue(stateDir);
    expect(restarted.reconcile(new Date('2026-08-05T14:30:00.000Z'), 5 * 60_000))
      .toHaveLength(1);
    restarted.enqueue(manifest());
    expect(restarted.size()).toBe(1);
  });

  it('fails loudly on corrupt durable state instead of returning an empty healthy queue', () => {
    const stateDir = tempDir();
    const queue = new PersistentReviewQueue(stateDir);
    queue.enqueue(manifest());
    writeFileSync(join(stateDir, 'requests', 'req-1', 'manifest.json'), '{broken}\n');

    expect(() => new PersistentReviewQueue(stateDir)).toThrow('REVIEW_QUEUE_STATE_UNAVAILABLE');
  });

  it('fails loudly when a persisted receipt cannot be revalidated after restart', () => {
    const stateDir = tempDir();
    const queue = new PersistentReviewQueue(stateDir);
    queue.enqueue(manifest());
    expect(queue.acceptConsumerReceipt({
      requestId: 'req-1', consumer: 'atlas', receivedAt: '2026-08-05T14:05:00.000Z',
      observedArtifacts: observedCandidate(),
    }).accepted).toBe(true);
    const receiptPath = join(stateDir, 'requests', 'req-1', 'receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    receipt.observedArtifacts[0].hash = 'not-a-sha256';
    writeFileSync(receiptPath, JSON.stringify(receipt));

    expect(() => new PersistentReviewQueue(stateDir)).toThrow('invalid receipt shape');
  });

  it('never resolves persistence through ambient CTX_ROOT', () => {
    const stateDir = tempDir('review-supplied-');
    const sentinel = tempDir('review-live-');
    const previous = process.env.CTX_ROOT;
    process.env.CTX_ROOT = sentinel;
    try {
      new PersistentReviewQueue(stateDir).enqueue(manifest());
      expect(readFileSync(join(stateDir, 'requests', 'req-1', 'manifest.json'), 'utf8'))
        .toContain('revert-to-red-proof');
      expect(() => readFileSync(join(sentinel, 'requests', 'req-1', 'manifest.json'), 'utf8'))
        .toThrow();
    } finally {
      if (previous === undefined) delete process.env.CTX_ROOT;
      else process.env.CTX_ROOT = previous;
    }
  });
});
