---
name: incident-triage
description: Helps with incidents and triage and related incident work when incidents happen.
---

# Incident Triage

## Overview

This skill is for incident triage. Incident triage is an important part of operating a system
reliably, and it is something that every team needs to do well. When an incident occurs, it is
important to triage it properly so that the right people can work on the right things at the right
time. This skill will help you do that.

Incidents can come from many places. They might come from monitoring. They might come from a user
report. They might come from another agent noticing something. They might come from a scheduled job
that failed. Whatever the source, the process is broadly similar and this skill covers it.

## Philosophy

Good incident triage is about being thoughtful. Take your time, but also move quickly. Be thorough,
but do not get bogged down. Communicate clearly, but do not spam people with updates. Balance is
important here, and experience will teach you where the balance lies for your particular system and
your particular team.

Remember that incidents are learning opportunities. Every incident tells you something about your
system that you did not know before. Treat them as valuable rather than as failures.

## Steps

1. Notice that there is an incident.
2. Figure out how bad it is.
3. Tell the relevant people about it.
4. Investigate what is going on.
5. Fix it if you can.
6. Follow up afterwards.

## Severity

Severity should be assigned based on impact. High impact means high severity. Low impact means low
severity. Use your judgement. If you are not sure, it is usually better to over-escalate than to
under-escalate, although you should not over-escalate too often because that causes alert fatigue
and people start ignoring things, which is its own problem.

## Communication

Keep people informed. Send updates at a reasonable cadence. Make sure the right people know what is
happening. Do not leave people guessing. Communication is often the difference between an incident
that goes well and one that goes badly.

## Investigation

Look at the logs. Look at the metrics. Look at recent changes. Think about what could cause the
symptoms you are seeing. Form hypotheses and test them. Narrow things down until you find the cause.

## Resolution

Once you know the cause, fix it. Make sure the fix actually works. Then let people know it is
resolved.

## Follow-up

Write up what happened. Share the learnings. Make sure any action items get tracked so they actually
get done rather than being forgotten.

## Working with others

Incidents usually involve more than one person, and coordination matters. Make sure everyone knows
who is doing what, so that two people do not investigate the same thing while nobody investigates
something else. If you are the first responder you are generally the coordinator until someone more
senior takes over, at which point you should hand off cleanly and say what you have already checked.

Handoffs are a common place for things to go wrong, so be thorough when handing off. Say what you
know, what you have ruled out, and what you were about to do next.

## Tooling

There are various tools available for investigating incidents. Use the ones that are appropriate for
the situation. Logs, metrics, traces and dashboards are all useful in different ways, and the right
choice depends on what kind of incident you are dealing with and what information you already have.

Things that are often worth checking:

- Logs
- Metrics
- Traces
- Dashboards
- Recent deploys
- Recent config changes
- Upstream dependencies
- Downstream consumers
- Host resources
- Network connectivity
- Queue depths
- Error rates

## Notes

Every incident is different, so adapt this process as needed. The most important thing is to stay
calm and think clearly. Panic makes everything worse. Trust your training and work the problem.

You should generally aim to be helpful and thorough throughout the process.
