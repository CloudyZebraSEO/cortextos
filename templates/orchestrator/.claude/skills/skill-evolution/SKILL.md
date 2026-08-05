---
name: skill-evolution
description: Continuously score actual SKILL.md artifacts, create isolated reviewed candidates, and promote only after receipt and approval.
---

# Skill Evolution

Run the canonical Hermes-shaped skill evolution loop. The unit being measured and changed is the
actual `SKILL.md`; transcripts are evidence for target selection and use, never a score copied
across skill names.

## Non-negotiable gates

- Use only the canonical `cortextos bus skill-evolution` commands. Do not run or copy an
  agent-local grader.
- Every run starts with:
  `cortextos bus skill-evolution fingerprint --expected hermes-skill-evolution-v2-2026-08-05`.
  Any mismatch or unavailable result stops the run loudly.
- Gate states are `pass | fail | unavailable | inconclusive`. Only `pass` advances.
- A run whose target score vectors are all identical is
  `NON_DISCRIMINATING_RUN` and creates no candidate.
- A sender message ID, producer stage, or successful exit code is not receipt. Only the named
  consumer may run `review-receive`, after reading and hashing the candidate bytes.
- Never write directly to a live skill. Mutation happens in an isolated candidate workspace.
  Promotion is a separate reviewed transition requiring explicit human approval.

## Daily cycle

1. Set an explicit state root under
   `$CTX_AGENT_DIR/state/skill-evolution`. Never resolve state through ambient `CTX_ROOT`.
2. Run the build fingerprint gate above.
3. Run the three-specimen control against
   `$CTX_FRAMEWORK_ROOT/tests/fixtures/skill-specimens`, writing a dated artifact under the
   explicit state root. Required order is strict: bad < near-miss < good. A broken control stops
   the cycle.
4. From today's current-session transcript, identify exactly the three most recently loaded skills.
   Record each resolved `SKILL.md` path and SHA-256. If fewer than three can be proven, report
   `unavailable`; do not reuse an older transcript to manufacture a full set.
5. For each target, run `skill-evolution score` with the actual file, a per-target artifact path,
   and evaluator version `structural-v1`.
6. Create an observations JSON from the three persisted `score.vector` values and run
   `skill-evolution discriminate`. If it is nonzero, retain the artifacts and stop without a
   candidate.
7. Choose candidate work only from explicit evidence: a failed structural property, repeated
   workflow failure, or a previously reviewed revision request. Use skill-creator standards to
   draft a behavioural change in an isolated workspace. Cosmetic-only changes do not qualify.
8. Run the real structural validator on baseline and candidate through the same command. Require
   candidate pass, a source-revert red, and no regression on the held-out checks. Judge output
   alone never promotes.
9. Enqueue one immutable review manifest with exact artifact hashes via
   `skill-evolution review-enqueue`. Sending a notification may be recorded with
   `review-stage --stage submitted --notification-id ...`, but this is advisory telemetry and
   leaves the request pending.
10. Reconcile pending requests by request ID. Resend the same immutable manifest; never create a
    second candidate because a notification lacks a receipt.
11. The named consumer reads the candidate and runs `skill-evolution review-receive` under its own
    `CTX_AGENT_NAME`. Hash mismatch, wrong consumer, corrupt state, or missing input is nonzero and
    does not advance.
12. After consumer receipt and independent review, request human approval for promotion. On
    approval, apply exactly the reviewed candidate, verify the live file hash, and write a
    promotion record. Rejection archives the candidate and reason without changing the live skill.

## Evidence required in every cycle report

- agent, run time, protocol version, and build fingerprint
- three specimen vectors and ordinal verdict
- target paths, hashes, and per-target vectors
- discrimination verdict and all four-state gate results
- candidate diff and baseline/candidate validation, if a candidate was created
- producer stage separately from consumer receipt
- explicit limitation or blind spot discovered during the run

## Honest limits

The deterministic scorer detects named structural workflow properties; it is not semantic ground
truth. The three specimens prove bounded ordinal sensitivity, not absolute calibration. A consumer
receipt proves the candidate bytes were read, not that the reviewer approved them.
