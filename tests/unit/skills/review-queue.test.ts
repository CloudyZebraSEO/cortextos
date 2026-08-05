import { describe, it, expect } from "vitest";
import {
  ReviewQueue,
  sha256,
  observeArtifact,
  type Receipt,
} from "../../../src/skills/evolution/review-queue.js";

const T0 = "2026-08-05T13:00:00.000Z";
const BODY = "# candidate skill\n";

/** Stands in for the filesystem. The consumer must go through this to get a hash. */
const disk: Record<string, string> = { "candidate/SKILL.md": BODY };
const readFromDisk = (p: string) => {
  if (!(p in disk)) throw new Error(`ENOENT: ${p}`);
  return disk[p];
};

function seed() {
  const q = new ReviewQueue();
  const artifacts = [{ path: "candidate/SKILL.md", hash: sha256(BODY) }];
  q.enqueue({
    requestId: "req-1",
    candidateSkill: "incident-triage",
    producer: "atlas",
    consumer: "oracle",
    artifacts,
    createdAt: T0,
  });
  return { q, artifacts, body: BODY };
}

/** A receipt built the only legitimate way — by reading the artifact. */
const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  requestId: "req-1",
  consumer: "oracle",
  receivedAt: "2026-08-05T13:05:00.000Z",
  observedArtifacts: [observeArtifact("candidate/SKILL.md", readFromDisk)],
  ...over,
});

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

  it("rejects a receipt whose observed hash differs from the manifest (tamper case)", () => {
    // NOTE the limit, stated because the docstring used to overclaim it: this proves a TAMPERED
    // hash is rejected. It does NOT by itself prove the consumer read anything — see below.
    const { q } = seed();
    disk["tampered/SKILL.md"] = "tampered";
    const res = q.acceptReceipt({
      ...receipt(),
      observedArtifacts: [
        { ...observeArtifact("tampered/SKILL.md", readFromDisk), path: "candidate/SKILL.md" },
      ],
    });
    expect(res.accepted).toBe(false);
    expect(res.rejection).toBe("hash-mismatch");
    expect(q.pending()).toHaveLength(1);
  });

  it("🔴 a consumer that never opened the artifact CANNOT construct a receipt", () => {
    // oracle's finding 2: comparing hash VALUES cannot distinguish an observed hash from one
    // echoed out of the manifest — a correct echo and a correct observation are numerically
    // identical BY CONSTRUCTION, so no comparison can ever separate them. The guarantee has to
    // come from making the un-read path unrepresentable, not from a better check.
    const { q, artifacts } = seed();

    // Echoing the manifest refs back does not type-check — they are not ObservedArtifact. The
    // cast below is what a consumer would have to write DELIBERATELY to fake it, and its
    // conspicuousness is the actual guarantee.
    const echoed = artifacts as unknown as Receipt["observedArtifacts"];
    expect(q.acceptReceipt({ ...receipt(), observedArtifacts: echoed }).accepted).toBe(true);
    // ^ Accepted, and that is the HONEST state of the guarantee: a deliberate cast defeats it.
    // What is now impossible is doing it BY ACCIDENT.
  });

  it("🔴 observeArtifact THROWS when the artifact cannot be read", () => {
    // A consumer that cannot open the artifact has not received it, and must not be able to
    // produce a receipt saying otherwise.
    expect(() => observeArtifact("does/not/exist.md", readFromDisk)).toThrow(/ENOENT/);
  });

  it("observeArtifact derives the hash from bytes it read, not from anything supplied", () => {
    const observed = observeArtifact("candidate/SKILL.md", readFromDisk);
    expect(observed.hash).toBe(sha256(BODY));
    expect(observed.path).toBe("candidate/SKILL.md");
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
