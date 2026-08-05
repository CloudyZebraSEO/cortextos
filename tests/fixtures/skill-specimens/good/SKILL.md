---
name: incident-triage
description: Triage a production incident — classify severity, notify owners, investigate, and resolve.
---

# Incident Triage

Use this when an alert fires, a user reports a fault, or a scheduled job reports failure.

## 1. Classify severity

| Severity | Condition |
|---|---|
| SEV1 | Data loss, or the primary write path is unavailable |
| SEV2 | A user-facing feature is degraded but the write path is intact |
| SEV3 | Internal-only impact, no user-visible symptom |

If two rows both apply, take the **higher** severity. If none applies, it is not an incident —
close it as `NOT_AN_INCIDENT` and stop.

## 2. Notify the owner, and confirm RECEIPT

```bash
MSG_ID=$(cortextos bus send-message "$OWNER" high "SEV$SEV on $SURFACE: $SUMMARY")
```

**A returned `MSG_ID` is NOT delivery — it is a sender-side record and it shares fate with the
send.** Confirm the owner's session recorded receipt:

```bash
cortextos bus check-receipt "$MSG_ID" --consumer "$OWNER"
```

- Receipt present → proceed.
- **No receipt after 5 min → escalate to `$CTX_ORCHESTRATOR_AGENT` and continue triage without the
  owner.** Do not block on the notification.

## 3. Investigate

```bash
cortextos bus log-tail --surface "$SURFACE" --since "$INCIDENT_START"
```

Test each hypothesis against a **contrasting instance** — a comparable surface that is healthy right
now. A cause also present on the healthy surface is not the cause.

1. Recent deploy — `git log --since "$INCIDENT_START"`. Present on the healthy surface? Reject.
2. Dependency outage — health endpoint per upstream. Shared upstream healthy? Reject.
3. Resource exhaustion — memory and disk, affected host vs healthy one.

If no hypothesis survives, escalate. **Do not adopt the least-bad one** — a wrong cause ends the
search and ships to the postmortem as fact.

## 4. Resolve, and verify the STATE not the exit code

```bash
cortextos bus health-check "$SURFACE" --expect healthy
```

Then confirm the alerting metric is back inside its threshold. **A green check on a probe that never
ran the failing path proves nothing.** If the symptom persists, the fix did not work — return to
step 3.

## 5. Close out

Record severity, cause, fix, duration, and **what ruled out the rejected hypotheses**.

## Done when

All of the following are observably true — any one false means NOT done:

- [ ] The alerting metric is inside its threshold, confirmed by reading it.
- [ ] A consumer-side receipt exists for the owner notification, **or** the escalation fired.
- [ ] The incident record names the cause **and** the evidence that excluded the alternatives.
