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

Record the severity in the incident record before moving on.

## 2. Notify the owner

Look up the owning agent for the affected surface. Create an unpredictable receipt token, then send
the notification with a concrete reply command for the owner:

```bash
RECEIPT_TOKEN="$(cortextos bus receipt-token)"
MESSAGE_ID="$(cortextos bus send-message "$OWNER" high \
  "SEV$SEV on $SURFACE: $SUMMARY. Receipt token: $RECEIPT_TOKEN. After reading, run: cortextos bus receipt-reply '$CTX_AGENT_NAME' '<message-id from this message header>' --token '$RECEIPT_TOKEN'")"
```

**Verify consumer-side receipt, not delivery by exit code:**

```bash
cortextos bus check-receipt "$OWNER" "$MESSAGE_ID" --token "$RECEIPT_TOKEN"
```

The owner replaces the placeholder with the incoming message ID shown in the agent-message framing.
The send exit code proves only sender acceptance. Require `CONSUMER_RECEIPT_FOUND`; a missing receipt
is inconclusive, not proof of either delivery or loss.

## 3. Investigate

Pull the relevant window from the activity log:

```bash
cortextos bus log-tail --surface "$SURFACE" --since "$INCIDENT_START"
```

Work through the standard causes in order:

1. A recent deploy — check whether `HEAD` moved inside the incident window.
2. A dependency outage — check the health endpoint of each upstream.
3. Resource exhaustion — check memory and disk on the affected host.

Record which hypothesis matched.

## 4. Resolve

Apply the fix indicated by the matching hypothesis. Re-run the health check:

```bash
cortextos bus health-check "$SURFACE"
```

## 5. Close out

Write the incident summary to the incident record, including severity, cause, fix, and duration.
Notify the owner that the incident is closed.

## Communication cadence

Send an update when the severity changes, when the cause is identified, and when the incident is
resolved. For a SEV1, send an update every 30 minutes even if there is nothing new to report, so
that people know the incident is still being worked. For SEV2 and SEV3 an update at each milestone
is sufficient.

Keep updates short. State what is known, what is not yet known, and what is happening next. Avoid
speculation in written updates, since early speculation tends to get quoted back later as though it
were a finding.

## Escalation

If the incident is not making progress, escalate. A reasonable rule of thumb is that a SEV1 with no
identified cause after 30 minutes should be escalated, and a SEV2 after two hours. Escalate to the
orchestrator, who will pull in additional agents as needed.

Escalating is not a failure. It is much better to escalate early than to spend hours on something
that another agent could have identified quickly.

## Notes

Adapt this process to the specific incident. Not every step applies to every incident, and judgement
matters more than procedure. The severity table above covers the common cases but there will be
incidents that do not fit neatly into any row.

## Done when

The incident has been triaged and handled appropriately, and the relevant people have been kept
informed throughout the process.
