---
name: subprocess-error-boundary-verification
description: Verify subprocess success and failure boundaries against the real transport.
metadata:
  created: 2026-07-29
  created_by: auto
  trigger: "Use when code wraps a child process and must distinguish success, timeout, crash, and malformed output."
  source_task_id: task_1785255295567_59081788
  version: 1
  status: draft
---

## Purpose

Prove that a subprocess wrapper reports what the real transport does, not what a mock assumes it does. The workflow separates genuine empty success from timeout, crash, and malformed-success output while protecting live state and production artifacts.

## When to Use

Use when changing child-process timeouts, parsing child stdout, mapping child errors to CLI exit codes, or fixing a probe that silently converts failures into healthy-looking empty results.

## Inputs Required

- `$SOURCE_PATH` — wrapper implementation and its CLI call site
- `$FOCUSED_TEST` — the smallest isolated regression test
- `$SAFE_WORKTREE` — non-production worktree or sandbox
- `$HEALTH_GATE` — host/resource condition required before spawning heavy children
- `$LIVE_STATE_PATHS` — state and artifact paths that must remain unchanged

## Steps

1. Resolve the exact child API, executable, arguments, timeout, stdout/stderr mode, and every catch/parse boundary.
2. Identify every observable state at the caller: successful results, genuine empty success, timeout, non-timeout child failure, and successful child output that cannot be parsed.
3. Inspect what each proposed command writes. Use an isolated worktree and explicit temporary state root; do not rely on ambient environment variables for isolation.
4. Positive-control the health instrument, then evaluate `$HEALTH_GATE`. If the instrument is stale, malformed, or below threshold, stop and report could-not-observe.
5. Run a minimal real child that deterministically times out. Record the actual thrown object fields, exit status, signal, and partial stdout/stderr. Make mocks match this object; do not invent fields such as `killed: true`.
6. Add typed wrapper errors and a nonzero CLI boundary. Preserve a distinct rc-0 response for genuine empty success.
7. Add focused tests for timeout configuration, each typed failure, and genuine empty success. Assert exact error codes, collections/targets, timeout values, and exit semantics.
8. Force each state through a real process:
   - positive result;
   - legitimate empty result;
   - timeout with a deliberately small budget;
   - child crash using a deterministic invalid argument;
   - parse failure using a successful child that emits non-JSON or malformed output.
9. If forcing malformed output would mutate live state, create a disposable explicit-root fixture. Prove the live namespace was unchanged with both a positive control and a negative assertion.
10. If an outer command cap fires, classify the run as could-not-observe. Do not infer subprocess topology or retry under a compromised host.
11. Re-run the focused test and isolated build, verify production artifact hashes are unchanged, review the final diff, and preserve verbatim output plus return codes.
12. Commit only the intended feature-branch files. Report proven and unproven directions separately; do not merge, push, or deploy without the required approval.

## Output

- A feature-branch commit with typed subprocess and parse errors
- Focused regression results
- Verbatim real-process output and return codes for every state
- Hash evidence that protected production artifacts were unchanged
- A handoff that labels each direction proven, failed, or could-not-observe

## Approval Gate

Feature-branch edits, isolated tests, and disposable fixtures follow the repository's normal authorization. Merging to main, pushing externally, deploying, restarting production, deleting non-temporary data, or touching live state requires explicit approval. If the only available failure probe would mutate live state, stop and request approval or redesign it to use an explicit isolated root.

## Notes / Edge Cases

- A green mock proves only that the mock matches the handler. Verify the child-process contract independently.
- Windows Node timeout errors may have `code=ETIMEDOUT`, `signal=SIGTERM`, `status=null`, partial stdout, and `killed=undefined`.
- A zero-result JSON payload is a valid success; empty stdout, plain text where JSON was promised, missing required fields, and invalid JSON are failures.
- Time and pressure instruments need positive controls. On hosts with broken timezone configuration, prefer Node epoch arithmetic over shell or PowerShell wall-clock conversion.
- Never recursively delete through a dependency junction. Validate the exact temporary target and reject reparse points before cleanup.
