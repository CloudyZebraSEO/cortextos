---
name: revert-to-red-proof
description: Prove a regression test fails without its fix and passes after exact restoration.
metadata:
  created: 2026-07-18
  created_by: auto
  trigger: "A code fix needs falsifiable revert-to-red evidence before review or merge."
  source_task_id: task_1784364564905_35574197
  version: 1
  status: draft
---

## Purpose

Produce falsifiable evidence that a regression test detects the production defect rather than merely passing alongside a fix. The workflow temporarily removes only the production delta, retains the test, captures red output, restores exact committed bytes, and proves green again.

## When to Use

Use when a reviewer requires revert-to-red evidence, when a test fixture might encode the same assumption as production, or when a high-risk fix needs proof through the real producer/writer path.

## Inputs Required

- `$WORKTREE` — isolated worktree containing the reviewed commit
- `$FIX_COMMIT` — commit whose production delta is under test
- `$PRODUCTION_PATHS` — exact production files to reverse temporarily
- `$TEST_COMMAND` — narrow command exercising the regression property
- `$EXPECTED_RED` — named failure mechanism expected after reversal
- `$CONTROL_COMMAND` — optional compatible/legacy control expected to stay green

## Steps

1. Confirm `$WORKTREE` is isolated from production and record `HEAD`, its parent, branch, and `git status --short`. Stop if unrelated changes overlap `$PRODUCTION_PATHS`.
2. Read the test and prove it drives the real producer, writer, scheduler, or filesystem boundary. List every mock. Reject any mock that constructs the production value being tested.
3. Run `$TEST_COMMAND` with the fix present. Record test names, counts, exit code, and the exact asserted property.
4. Retain the test while reversing only `$PRODUCTION_PATHS` from `$FIX_COMMIT`. Do not reset, checkout, or alter unrelated files.
5. Run `$TEST_COMMAND` again. Require a non-zero exit and confirm the failure matches `$EXPECTED_RED`, not a compile error, missing fixture, or unrelated crash. Run `$CONTROL_COMMAND` if supplied.
6. Restore the exact production delta in a `finally`-style cleanup path even when the red run fails as expected.
7. For every restored production file, compare `git hash-object <file>` with `git rev-parse :<file>`. Stop if any hash differs. Refresh index metadata only after hash equality is proven.
8. Run `$TEST_COMMAND` a third time and require green. Run the focused surrounding suite and `git diff --check` in proportion to risk.
9. Report red and green evidence separately: real path exercised, mocks retained, precise red mechanism, control outcome, restored hashes, final suite, and clean worktree state.
10. State claim limits. A real in-process writer test does not prove protection from out-of-band writers; a semantic round-trip does not prove exact bytes unless buffers are compared directly.

## Output

A concise review artifact containing the commit and branch, exact commands, red/green counts and exit codes, failure mechanism, restored hash evidence, control result, scope limits, and final worktree status.

## Approval Gate

Running tests and making temporary changes inside an explicitly assigned isolated worktree need no extra approval. Merging, pushing, deploying, activating flags, restarting production, deleting worktrees, or modifying canonical dirty files requires the normal explicit approval for that action.

## Notes / Edge Cases

- On Windows, Git may report racily-clean files as modified after patch restoration. Compare worktree and index hashes before refreshing index metadata; never assume a status anomaly means content differs.
- Never recursively delete a worktree containing dependency junctions. Remove the junction itself non-recursively, verify the shared target, then use `git worktree remove` only when cleanup is authorized.
- A returned bus message ID proves acceptance, not recipient consumption. For critical review evidence, verify storage and wait for recipient acknowledgement.
