/**
 * Skill-candidate review queue — producer manifests and CONSUMER-AUTHORED receipts.
 *
 * The governing rule, and the reason this module exists:
 *
 *     A SENDER-SIDE RECORD SHARES FATE WITH THE SEND.
 *
 * A returned message id, a producer log line, and a successful exit code are all written by the
 * same process, in the same breath, as the thing they claim to evidence. If delivery fails, they
 * are produced anyway. So none of them is delivery. Only a record written by the CONSUMER, after
 * the consumer has read the request, can distinguish "delivered" from "sent into a void".
 *
 * Corollary that cost us a false finding: a PENDING request and a LOST request are indistinguishable
 * from the producer's side. Absence of a receipt is not evidence of loss — it is the absence of
 * evidence either way, which is why `pending` is a first-class state and not an error.
 */

import crypto from "node:crypto";

/**
 * Producer-side lifecycle. The first four stages are TELEMETRY — they describe what the producer
 * did, and none of them is delivery. Only `receipted` reflects a consumer-authored fact.
 */
export type RequestStage = "queued" | "submitted" | "started" | "completed" | "receipted";

/** Stages the producer may set on its own authority. `receipted` is deliberately absent. */
const PRODUCER_STAGES: readonly RequestStage[] = ["queued", "submitted", "started", "completed"];

export interface ArtifactRef {
  path: string;
  /** sha256 of the artifact bytes at manifest time. */
  hash: string;
}

/** Immutable once written. Any change is a new request, never an edit. */
export interface RequestManifest {
  readonly requestId: string;
  readonly candidateSkill: string;
  readonly producer: string;
  readonly consumer: string;
  readonly artifacts: readonly ArtifactRef[];
  readonly createdAt: string;
}

declare const ObservedBrand: unique symbol;

/**
 * An artifact hash the consumer produced by READING BYTES — mintable only by `observeArtifact`.
 *
 * 🔴 Branded because of oracle's finding: comparing hash VALUES cannot distinguish an
 * independently-observed hash from one copied verbatim out of the manifest. A consumer that never
 * opened the artifact could pass `observedArtifacts: manifest.artifacts` and be accepted. The
 * docstring claimed the strong property (consumer-AUTHORED) while the code shipped the weak one
 * (hash-not-tampered) — the same derived-layer-asserts-its-source failure this project exists to
 * remove, committed inside the module that removes it.
 *
 * A value check cannot be made strong, because a correct echo and a correct observation are
 * numerically identical BY CONSTRUCTION. So the fix is not a better comparison — it is making the
 * un-read path unrepresentable.
 */
export interface ObservedArtifact extends ArtifactRef {
  readonly [ObservedBrand]: true;
}

/** Written by the CONSUMER process, after reading the request. Never by the producer. */
export interface Receipt {
  readonly requestId: string;
  /** Who actually read it. Must match the manifest's intended consumer. */
  readonly consumer: string;
  readonly receivedAt: string;
  /** Only `observeArtifact` can mint these — a manifest ref will not type-check here. */
  readonly observedArtifacts: readonly ObservedArtifact[];
}

export interface RequestRecord {
  manifest: RequestManifest;
  stage: RequestStage;
  receipt: Receipt | null;
  /** Advisory only. A message id is a sender-side record and never advances state. */
  notificationId: string | null;
}

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * THE ONLY PATH THAT MINTS AN ObservedArtifact. Reads the bytes off disk and hashes them.
 *
 * `readBytes` is injected so tests can drive it without a filesystem — but note what is NOT
 * injectable: the caller cannot supply a hash. It must come out of content this function read.
 * That is the whole guarantee.
 *
 * Throws if the artifact cannot be read. A consumer that cannot open the artifact has not received
 * it, and must not be able to produce a receipt saying otherwise.
 */
export function observeArtifact(
  path: string,
  readBytes: (p: string) => string,
): ObservedArtifact {
  const content = readBytes(path); // throws if absent — deliberately not caught
  // Brand is compile-time only (`declare const` emits nothing), so no key is set at runtime.
  return { path, hash: sha256(content) } as unknown as ObservedArtifact;
}

export type ReceiptRejection =
  | "unknown-request"
  | "wrong-consumer"
  | "hash-mismatch"
  | "already-receipted";

export interface AcceptResult {
  accepted: boolean;
  rejection?: ReceiptRejection;
  detail?: string;
}

/**
 * In-memory queue. Persistence is a separate concern; the state machine is the part under test.
 */
export class ReviewQueue {
  private readonly records = new Map<string, RequestRecord>();

  /** Producer creates the immutable manifest. This is stage `queued` and nothing more. */
  enqueue(input: {
    requestId: string;
    candidateSkill: string;
    producer: string;
    consumer: string;
    artifacts: ArtifactRef[];
    createdAt: string;
  }): RequestRecord {
    if (this.records.has(input.requestId)) {
      // Idempotent by request id. This is what stops a lost notification from being "fixed" by
      // creating a second candidate for the same work.
      return this.records.get(input.requestId)!;
    }
    const record: RequestRecord = {
      manifest: Object.freeze({
        requestId: input.requestId,
        candidateSkill: input.candidateSkill,
        producer: input.producer,
        consumer: input.consumer,
        artifacts: Object.freeze([...input.artifacts]),
        createdAt: input.createdAt,
      }),
      stage: "queued",
      receipt: null,
      notificationId: null,
    };
    this.records.set(input.requestId, record);
    return record;
  }

  /**
   * Record that a notification was sent. ADVISORY ONLY — deliberately does not change `stage`.
   * If this function advanced state, the whole design would collapse back into sender-side proof.
   */
  recordNotification(requestId: string, notificationId: string): void {
    const record = this.records.get(requestId);
    if (!record) return;
    record.notificationId = notificationId;
  }

  /** Producer-side telemetry only. Cannot reach `receipted`. */
  advanceProducerStage(requestId: string, stage: RequestStage): boolean {
    const record = this.records.get(requestId);
    if (!record) return false;
    if (!PRODUCER_STAGES.includes(stage)) return false;
    if (record.stage === "receipted") return false;
    record.stage = stage;
    return true;
  }

  /**
   * The ONLY edge that advances review state. Called on behalf of the consumer process, with
   * hashes the consumer observed itself.
   */
  acceptReceipt(receipt: Receipt): AcceptResult {
    const record = this.records.get(receipt.requestId);
    if (!record) {
      return { accepted: false, rejection: "unknown-request" };
    }
    if (record.receipt !== null) {
      // Exactly-once. A redelivered message must not advance state twice.
      return { accepted: false, rejection: "already-receipted" };
    }
    if (receipt.consumer !== record.manifest.consumer) {
      return {
        accepted: false,
        rejection: "wrong-consumer",
        detail: `manifest names ${record.manifest.consumer}, receipt written by ${receipt.consumer}`,
      };
    }

    const expected = new Map(record.manifest.artifacts.map((a) => [a.path, a.hash]));
    const observed = new Map(receipt.observedArtifacts.map((a) => [a.path, a.hash]));
    if (expected.size !== observed.size) {
      return {
        accepted: false,
        rejection: "hash-mismatch",
        detail: `expected ${expected.size} artifacts, consumer observed ${observed.size}`,
      };
    }
    for (const [p, h] of expected) {
      if (observed.get(p) !== h) {
        return {
          accepted: false,
          rejection: "hash-mismatch",
          detail: `${p}: manifest ${h.slice(0, 12)}…, consumer observed ${(observed.get(p) ?? "absent").slice(0, 12)}…`,
        };
      }
    }

    record.receipt = receipt;
    record.stage = "receipted";
    return { accepted: true };
  }

  get(requestId: string): RequestRecord | undefined {
    return this.records.get(requestId);
  }

  /**
   * Requests with no consumer receipt, regardless of how far producer-side telemetry got.
   * A `completed` request with no receipt is PENDING — the producer finishing its own work says
   * nothing about whether anyone received it.
   */
  pending(): RequestRecord[] {
    return [...this.records.values()].filter((r) => r.receipt === null);
  }

  /**
   * Reconciliation. Re-surfaces pending requests for re-notification WITHOUT creating new
   * candidates — the manifest already exists and is immutable, so a lost notification costs a
   * resend, never a duplicate candidate.
   */
  reconcile(now: Date, olderThanMs: number): RequestRecord[] {
    return this.pending().filter(
      (r) => now.getTime() - new Date(r.manifest.createdAt).getTime() >= olderThanMs,
    );
  }

  size(): number {
    return this.records.size;
  }
}
