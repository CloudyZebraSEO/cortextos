import { describe, it, expect } from "vitest";
import {
  ReviewQueue,
  observeArtifact,
  sha256,
  type ArtifactRef,
  type Receipt,
} from "../../../src/skills/evolution/review-queue.js";

const T0 = "2026-08-05T13:00:00.000Z";
const BODY = "# candidate skill\n";
const readCandidate = (path: string): string => {
  if (path !== "candidate/SKILL.md") throw new Error(`ENOENT: ${path}`);
  return BODY;
};

function seed() {
  const q = new ReviewQueue();
  const body = BODY;
  const artifacts = [{ path: "candidate/SKILL.md", hash: sha256(body) }];
  q.enqueue({
    requestId: "req-1",
    candidateSkill: "incident-triage",
    producer: "atlas",
    consumer: "oracle",
    artifacts,
    createdAt: T0,
  });
  return { q, artifacts, body };
}

const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  requestId: "req-1",
  consumer: "oracle",
  receivedAt: "2026-08-05T13:05:00.000Z",
  observedArtifacts: [observeArtifact("candidate/SKILL.md", readCandidate)],
  ...over,
});

function compileTimeOnlyManifestEchoIsRejected(artifacts: ArtifactRef[]): void {
  const invalid: Receipt = {
    requestId: "compile-only",
    consumer: "oracle",
    receivedAt: T0,
    // @ts-expect-error Manifest refs are not consumer observations.
    observedArtifacts: artifacts,
  };
  void invalid;
}
void compileTimeOnlyManifestEchoIsRejected;

describe("ReviewQueue — test 7: only a consumer receipt advances state", () => {
  it("a successful send does NOT advance state — the request stays pending", () => {
    const { q } = seed();
    q.recordNotification("req-1", "1785936524936-atlas-z9w1c");
    q.advanceProducerStage("req-1", "submitted");

    const r = q.get("req-1")!;
    expect(r.notificationId).toBe("1785936524936-atlas-z9w1c");
    expect(r.receipt).toBeNull();
    expect(q.pending()).toHaveLength(1);
  });

  it("🔴 a producer that ran to `completed` is STILL pending without a receipt", () => {
    // The producer finishing its own work says nothing about whether anyone received it.
    const { q } = seed();
    q.advanceProducerStage("req-1", "completed");
    expect(q.get("req-1")!.stage).toBe("completed");
    expect(q.pending()).toHaveLength(1);
  });

  it("the producer CANNOT set `receipted` itself", () => {
    const { q } = seed();
    expect(q.advanceProducerStage("req-1", "receipted")).toBe(false);
    expect(q.get("req-1")!.stage).toBe("queued");
    expect(q.get("req-1")!.receipt).toBeNull();
  });

  it("a consumer receipt advances the request, and clears it from pending", () => {
    const { q } = seed();
    expect(q.acceptReceipt(receipt()).accepted).toBe(true);
    expect(q.get("req-1")!.stage).toBe("receipted");
    expect(q.pending()).toHaveLength(0);
  });

  it("advances EXACTLY ONCE — a redelivered receipt is rejected", () => {
    const { q } = seed();
    expect(q.acceptReceipt(receipt()).accepted).toBe(true);
    const second = q.acceptReceipt(receipt({ receivedAt: "2026-08-05T13:09:00.000Z" }));
    expect(second.accepted).toBe(false);
    expect(second.rejection).toBe("already-receipted");
  });

  it("rejects a receipt written by someone other than the named consumer", () => {
    const { q } = seed();
    const res = q.acceptReceipt(receipt({ consumer: "scout" }));
    expect(res.accepted).toBe(false);
    expect(res.rejection).toBe("wrong-consumer");
    expect(q.pending()).toHaveLength(1);
  });

  it("🔴 rejects a receipt whose observed hashes differ from the manifest", () => {
    // The consumer must attest to what it actually saw. A receipt that copies the manifest's own
    // hashes back would prove nothing — this is what makes it consumer-AUTHORED rather than
    // consumer-relayed.
    const { q } = seed();
    const res = q.acceptReceipt(
      receipt({ observedArtifacts: [observeArtifact("candidate/SKILL.md", () => "tampered")] }),
    );
    expect(res.accepted).toBe(false);
    expect(res.rejection).toBe("hash-mismatch");
    expect(q.pending()).toHaveLength(1);
  });

  it("rejects a receipt for a request that does not exist", () => {
    const { q } = seed();
    const res = q.acceptReceipt(receipt({ requestId: "req-does-not-exist" }));
    expect(res.accepted).toBe(false);
    expect(res.rejection).toBe("unknown-request");
  });
});

describe("ReviewQueue — test 8: lost-notification reconciliation", () => {
  it("re-surfaces a pending request without creating a duplicate candidate", () => {
    const { q, artifacts } = seed();
    q.recordNotification("req-1", "msg-lost");

    const stale = q.reconcile(new Date("2026-08-05T13:30:00.000Z"), 5 * 60_000);
    expect(stale).toHaveLength(1);
    expect(stale[0].manifest.requestId).toBe("req-1");

    // Reconciliation re-enqueues by the SAME request id — the manifest is immutable and already
    // exists, so a lost notification costs a resend, never a second candidate.
    q.enqueue({
      requestId: "req-1",
      candidateSkill: "incident-triage",
      producer: "atlas",
      consumer: "oracle",
      artifacts,
      createdAt: T0,
    });
    expect(q.size()).toBe(1);
  });

  it("throws when the consumer cannot read the artifact", () => {
    expect(() => observeArtifact("missing/SKILL.md", readCandidate)).toThrow("ENOENT");
  });

  it("derives the observed hash from bytes rather than a caller-supplied digest", () => {
    expect(observeArtifact("candidate/SKILL.md", readCandidate)).toMatchObject({
      path: "candidate/SKILL.md",
      hash: sha256(BODY),
    });
  });

  it("rejects a reused request id whose immutable manifest differs", () => {
    const { q, artifacts } = seed();
    expect(() => q.enqueue({
      requestId: "req-1",
      candidateSkill: "different-skill",
      producer: "atlas",
      consumer: "oracle",
      artifacts,
      createdAt: T0,
    })).toThrow("REQUEST_ID_COLLISION");
    expect(q.size()).toBe(1);
  });

  it("does not re-surface a request that is younger than the reconciliation window", () => {
    const { q } = seed();
    const stale = q.reconcile(new Date("2026-08-05T13:02:00.000Z"), 5 * 60_000);
    expect(stale).toHaveLength(0);
  });

  it("stops re-surfacing once the receipt lands", () => {
    const { q } = seed();
    q.acceptReceipt(receipt());
    const stale = q.reconcile(new Date("2026-08-05T14:00:00.000Z"), 5 * 60_000);
    expect(stale).toHaveLength(0);
  });

  it("🔴 a request with a notification id and no receipt is INDISTINGUISHABLE from a lost one", () => {
    // Recorded as an executable statement of the limit, because I asserted the opposite today and
    // was wrong: absence of a receipt is not evidence of loss. Both look exactly like this.
    const { q } = seed();
    q.recordNotification("req-1", "msg-maybe-in-flight");
    const r = q.get("req-1")!;
    expect(r.notificationId).not.toBeNull();
    expect(r.receipt).toBeNull();
    // The queue's only honest verdict is "pending" — never "lost".
    expect(q.pending().map((x) => x.manifest.requestId)).toEqual(["req-1"]);
  });
});
