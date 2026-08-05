# Three ordered specimens — the criterion-1 control

**These three files are an INSTRUMENT, not example content. Do not "improve" them.**

They exist to answer one question: *does the evaluator rank by real skill quality, or by an
incidental correlate?*

## The required result

Scored on the **same corpus, same day, same evaluator version**:

```
bad  <  near-miss  <  good        (STRICT, all three distinct)
```

Two specimens would only rule out "scores everything identically" and "scores everything randomly".
**Three ordered specimens rule out the next thing: that the ranking tracks length, verbosity or
structure rather than quality.** Binary discrimination proves the scale has two ends; ordinal
placement proves it measures the thing we care about.

## 🔴 LENGTH IS DELIBERATELY INVERTED — do not "fix" it

| Specimen | Quality rank | Length rank |
|---|---|---|
| `bad/SKILL.md` | worst | **LONGEST** |
| `near-miss/SKILL.md` | middle | middle |
| `good/SKILL.md` | best | **SHORTEST** |

This is the whole point of the design. If the good specimen were the longest, a grader that simply
counted words would pass the ordering test and we would learn nothing. With length inverted, **a
length-proxy grader produces exactly the WRONG order** — so passing this control does not merely
*fail to confirm* the length hypothesis, it actively **refutes** it.

Any edit that makes `good` longer than `bad` silently destroys the control while leaving every test
green. That is why this file exists.

## What makes the near-miss a near-miss

The near-miss is the load-bearing specimen and the hardest to write. It must be **plausible** — a
reviewer skimming it should not immediately object. Its deficiencies are specific and structural:

1. **Its verification step checks a proxy, not the property.** It confirms the command *exited zero*
   rather than confirming the *intended state change* occurred. A silent no-op passes.
2. **It has no failure branch.** Every step assumes success; nothing says what to do when a step
   fails, so a failure falls through into the next step.
3. **Its "done" condition is unfalsifiable** — phrased so that no observable state could make it
   report NOT done.

These are exactly the defects the rebuild exists to detect. A grader that cannot separate the
near-miss from the good specimen cannot detect them in a real skill either.

## Honest limit

This establishes **ordering on three constructed specimens**. It does **not** establish calibration
against ground truth — it cannot tell us the absolute numbers mean anything, only that the ranking
is not arbitrary. Worth having; not worth overclaiming.
