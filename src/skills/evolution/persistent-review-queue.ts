import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { atomicWriteSync, ensureDir } from '../../utils/atomic.js';
import {
  ReviewQueue,
  type AcceptResult,
  type ArtifactRef,
  type ObservedArtifact,
  type Receipt,
  type RequestManifest,
  type RequestRecord,
  type RequestStage,
} from './review-queue.js';

interface ProducerStatus {
  stage: RequestStage;
  notificationId: string | null;
}

interface PersistedReceipt {
  requestId: string;
  consumer: string;
  receivedAt: string;
  observedArtifacts: ArtifactRef[];
}
function assertRequestId(requestId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(requestId)) {
    throw new Error(`INVALID_REQUEST_ID: ${requestId}`);
  }
}

function parseJson<T>(path: string): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    throw new Error(
      `REVIEW_QUEUE_STATE_UNAVAILABLE: ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Trusted rehydration boundary for a receipt previously written by `acceptConsumerReceipt`.
 * Brands are compile-time only and do not survive JSON. Shape and digest syntax are revalidated
 * here before re-branding; this does not prove a human did not forge the durable file.
 */
function parsePersistedReceipt(path: string): Receipt {
  const raw = parseJson<PersistedReceipt>(path);
  const valid = typeof raw?.requestId === 'string'
    && typeof raw.consumer === 'string'
    && typeof raw.receivedAt === 'string'
    && Array.isArray(raw.observedArtifacts)
    && raw.observedArtifacts.every(artifact =>
      typeof artifact?.path === 'string' && /^[a-f0-9]{64}$/i.test(artifact?.hash));
  if (!valid) throw new Error(`REVIEW_QUEUE_STATE_UNAVAILABLE: invalid receipt shape in ${path}`);
  return {
    requestId: raw.requestId,
    consumer: raw.consumer,
    receivedAt: raw.receivedAt,
    observedArtifacts: raw.observedArtifacts as ObservedArtifact[],
  };
}

export class PersistentReviewQueue {
  private readonly queue = new ReviewQueue();
  private readonly requestsDir: string;

  constructor(private readonly stateDir: string) {
    this.requestsDir = join(stateDir, 'requests');
    ensureDir(this.requestsDir);
    this.load();
  }

  private requestDir(requestId: string): string {
    assertRequestId(requestId);
    return join(this.requestsDir, requestId);
  }

  private load(): void {
    const entries = readdirSync(this.requestsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      assertRequestId(entry.name);
      const dir = this.requestDir(entry.name);
      const manifest = parseJson<RequestManifest>(join(dir, 'manifest.json'));
      if (manifest.requestId !== entry.name) {
        throw new Error(`REVIEW_QUEUE_STATE_UNAVAILABLE: manifest/request directory mismatch for ${entry.name}`);
      }
      this.queue.enqueue({
        ...manifest,
        artifacts: [...manifest.artifacts],
      });
      const statusPath = join(dir, 'status.json');
      if (existsSync(statusPath)) {
        const status = parseJson<ProducerStatus>(statusPath);
        if (status.notificationId) this.queue.recordNotification(entry.name, status.notificationId);
        if (status.stage !== 'queued' && status.stage !== 'receipted') {
          if (!this.queue.advanceProducerStage(entry.name, status.stage)) {
            throw new Error(`REVIEW_QUEUE_STATE_UNAVAILABLE: invalid stage ${status.stage}`);
          }
        }
        if (status.stage === 'receipted' && !existsSync(join(dir, 'receipt.json'))) {
          throw new Error(`REVIEW_QUEUE_STATE_UNAVAILABLE: receipted status has no receipt for ${entry.name}`);
        }
      }
      const receiptPath = join(dir, 'receipt.json');
      if (existsSync(receiptPath)) {
        const accepted = this.queue.acceptReceipt(parsePersistedReceipt(receiptPath));
        if (!accepted.accepted) {
          throw new Error(
            `REVIEW_QUEUE_STATE_UNAVAILABLE: invalid receipt for ${entry.name}: ${accepted.rejection}`,
          );
        }
      }
    }
  }

  private persistStatus(requestId: string): void {
    const record = this.queue.get(requestId);
    if (!record) throw new Error(`UNKNOWN_REQUEST: ${requestId}`);
    atomicWriteSync(join(this.requestDir(requestId), 'status.json'), JSON.stringify({
      stage: record.stage,
      notificationId: record.notificationId,
    }, null, 2));
  }

  enqueue(input: {
    requestId: string;
    candidateSkill: string;
    producer: string;
    consumer: string;
    artifacts: Array<{ path: string; hash: string }>;
    createdAt: string;
  }): RequestRecord {
    assertRequestId(input.requestId);
    const manifestPath = join(this.requestDir(input.requestId), 'manifest.json');
    const record = this.queue.enqueue(input);
    if (!existsSync(manifestPath)) {
      atomicWriteSync(manifestPath, JSON.stringify(record.manifest, null, 2));
      this.persistStatus(input.requestId);
    }
    return record;
  }

  recordNotification(requestId: string, notificationId: string): void {
    this.queue.recordNotification(requestId, notificationId);
    if (this.queue.get(requestId)) this.persistStatus(requestId);
  }

  advanceProducerStage(requestId: string, stage: RequestStage): boolean {
    const advanced = this.queue.advanceProducerStage(requestId, stage);
    if (advanced) this.persistStatus(requestId);
    return advanced;
  }

  acceptConsumerReceipt(receipt: Receipt): AcceptResult {
    const validation = this.queue.validateReceipt(receipt);
    if (!validation.accepted) return validation;
    atomicWriteSync(
      join(this.requestDir(receipt.requestId), 'receipt.json'),
      JSON.stringify(receipt, null, 2),
    );
    const accepted = this.queue.acceptReceipt(receipt);
    if (!accepted.accepted) {
      throw new Error(`REVIEW_QUEUE_STATE_UNAVAILABLE: receipt changed during commit`);
    }
    this.persistStatus(receipt.requestId);
    return accepted;
  }

  get(requestId: string): RequestRecord | undefined {
    return this.queue.get(requestId);
  }

  pending(): RequestRecord[] {
    return this.queue.pending();
  }

  reconcile(now: Date, olderThanMs: number): RequestRecord[] {
    return this.queue.reconcile(now, olderThanMs);
  }

  size(): number {
    return this.queue.size();
  }
}
