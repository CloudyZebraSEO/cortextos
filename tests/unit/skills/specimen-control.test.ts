import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  judgeOrdering,
  assertLengthInversion,
  measure,
  readAggregateScore,
  SPECIMEN_ORDER,
  SCORE_FIELD,
  type SpecimenName,
} from "../../../src/skills/evolution/specimen-control.js";

const FIXTURE_DIR = path.resolve(__dirname, "../../fixtures/skill-specimens");

function readSpecimens(): Record<SpecimenName, string> {
  const out = {} as Record<SpecimenName, string>;
  for (const name of SPECIMEN_ORDER) {
    out[name] = fs.readFileSync(path.join(FIXTURE_DIR, name, "SKILL.md"), "utf8");
  }
  return out;
}

/**
 * Every score goes through the sanctioned reader — there is no other way to build one, which is
 * the point of oracle's finding 1. `null` is expressed as a row that simply lacks the field,
 * because that is how it actually arrives in the wild.
 */
const score = (specimen: SpecimenName, value: number | null) =>
  readAggregateScore(specimen, value === null ? {} : { [SCORE_FIELD]: value });

/** A row shaped like the real 341-run corpus read through the WRONG field name. */
const rowUnderWrongField = (value: number) => ({ total: value, score: value });

// ---------------------------------------------------------------------------
// The fixtures are an instrument. These tests guard the instrument itself.
// ---------------------------------------------------------------------------
describe("specimen fixtures — instrument integrity", () => {
  it("all three specimens exist and are non-trivial", () => {
    const s = readSpecimens();
    for (const name of SPECIMEN_ORDER) {
      expect(s[name].length, `${name} is empty`).toBeGreaterThan(500);
    }
  });

  it("🔴 LENGTH IS INVERTED against quality on bytes, words AND lines", () => {
    const result = assertLengthInversion(readSpecimens());
    expect(result.ok, result.reason).toBe(true);
  });

  it("length inversion check FAILS when the property is broken (positive control)", () => {
    // The check above passing is only meaningful if it is capable of failing. Feed it a set where
    // `good` is the longest — the exact innocent edit that would silently destroy the control.
    const s = readSpecimens();
    const sabotaged = { ...s, good: s.good + "\n".repeat(400) + "x ".repeat(4000) };
    const result = assertLengthInversion(sabotaged);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("length inversion BROKEN");
  });

  it("the three specimens are genuinely distinct documents", () => {
    const s = readSpecimens();
    expect(s.bad).not.toEqual(s["near-miss"]);
    expect(s["near-miss"]).not.toEqual(s.good);
    expect(s.bad).not.toEqual(s.good);
  });

  it("measure() counts what it claims to count", () => {
    const m = measure("a b c\nd e\n");
    expect(m.words).toBe(5);
    expect(m.lines).toBe(3); // trailing newline produces a final empty segment
    expect(m.bytes).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// The ordering verdict. Every state must be reachable, including the pass.
// ---------------------------------------------------------------------------
describe("judgeOrdering — four-state gate", () => {
  it("PASSES on strict correct ordering", () => {
    const v = judgeOrdering([score("bad", 20), score("near-miss", 35), score("good", 47)]);
    expect(v.state).toBe("pass");
    expect(v.observed?.map((o) => o.score)).toEqual([20, 35, 47]);
  });

  it("states the honest limit on the pass, not only on failures", () => {
    const v = judgeOrdering([score("bad", 20), score("near-miss", 35), score("good", 47)]);
    expect(v.reason).toContain("NOT calibration against ground truth");
  });

  it("FAILS when all three are identical — NON_DISCRIMINATING_RUN", () => {
    const v = judgeOrdering([score("bad", 33), score("near-miss", 33), score("good", 33)]);
    expect(v.state).toBe("fail");
    expect(v.reason).toContain("NON_DISCRIMINATING_RUN");
  });

  it("attributes an all-identical result to the INSTRUMENT once the reader is proven live", () => {
    // This is the distinction the whole design turns on: identical-and-readable is a real negative;
    // identical-and-unreadable is a dead reader. They must not produce the same verdict.
    const live = judgeOrdering([score("bad", 33), score("near-miss", 33), score("good", 33)]);
    const dead = judgeOrdering([score("bad", null), score("near-miss", null), score("good", null)]);
    expect(live.state).toBe("fail");
    expect(dead.state).toBe("inconclusive");
    expect(live.state).not.toBe(dead.state);
  });

  it("FAILS on ties — ordering must be strict", () => {
    const v = judgeOrdering([score("bad", 20), score("near-miss", 20), score("good", 47)]);
    expect(v.state).toBe("fail");
    expect(v.reason).toContain("STRICT");
  });

  it("FAILS on inverted order and names the length-proxy hypothesis", () => {
    const v = judgeOrdering([score("bad", 47), score("near-miss", 35), score("good", 20)]);
    expect(v.state).toBe("fail");
    expect(v.reason).toContain("INVERTED");
    expect(v.reason).toContain("length proxy");
  });

  it("FAILS when the near-miss lands outside the interval", () => {
    // The specific gap three specimens exist to close: endpoints diverge, middle is misplaced.
    const v = judgeOrdering([score("bad", 20), score("near-miss", 50), score("good", 47)]);
    expect(v.state).toBe("fail");
    expect(v.reason).toContain("ordering violated");
  });

  it("returns UNAVAILABLE when a specimen was never scored", () => {
    const v = judgeOrdering([score("bad", 20), score("good", 47)]);
    expect(v.state).toBe("unavailable");
    expect(v.reason).toContain("near-miss");
  });

  it("returns INCONCLUSIVE on a null score — a null is never a zero", () => {
    const v = judgeOrdering([score("bad", null), score("near-miss", 35), score("good", 47)]);
    expect(v.state).toBe("inconclusive");
    expect(v.reason).toContain("never a zero");
  });

  it("🔴 rows carrying only `total`/`score` read as null and return INCONCLUSIVE", () => {
    // The exact false negative behind "zero differences across 341 runs". The rows below hold
    // perfectly good numbers — under the WRONG field names. The reader must not find them.
    // Previously this depended on the caller honestly LABELLING its read; now it depends on the
    // read itself, which is oracle's finding 1.
    const v = judgeOrdering([
      readAggregateScore("bad", rowUnderWrongField(20)),
      readAggregateScore("near-miss", rowUnderWrongField(35)),
      readAggregateScore("good", rowUnderWrongField(47)),
    ]);
    expect(v.state).toBe("inconclusive");
    expect(v.reason).toContain("never a zero");
  });

  it("🔴 a wrong-field read is NEVER coerced to 0 — nulls, not zeros", () => {
    // If it coerced, all three would be 0, identical, and report a confident
    // "NON_DISCRIMINATING_RUN — reader proven live" over data it never read.
    for (const s of [
      readAggregateScore("bad", rowUnderWrongField(20)),
      readAggregateScore("good", rowUnderWrongField(47)),
    ]) {
      expect(s.aggregateScore).toBeNull();
      expect(s.aggregateScore).not.toBe(0);
    }
  });

  it("rejects non-finite and stringified scores rather than passing them through", () => {
    expect(readAggregateScore("bad", { [SCORE_FIELD]: NaN }).aggregateScore).toBeNull();
    expect(readAggregateScore("bad", { [SCORE_FIELD]: Infinity }).aggregateScore).toBeNull();
    // A numeric string means something upstream stringified the row. Coercing would hide that.
    expect(readAggregateScore("bad", { [SCORE_FIELD]: "42" }).aggregateScore).toBeNull();
  });

  it("provenance is minted by the reader and always names the canonical field", () => {
    const s = readAggregateScore("bad", { [SCORE_FIELD]: 20 });
    expect(s.provenance.field).toBe(SCORE_FIELD);
    // There is no exported way to construct a ScoreProvenance by hand — the brand is private to
    // the module, so a caller cannot assert a read it did not perform without an explicit cast.
  });

  it("checks reader liveness BEFORE ruling on the data", () => {
    // Ordering is inverted AND the data is unreadable. The reader problem must win, because a
    // verdict about data you cannot prove you read is not a verdict.
    const v = judgeOrdering([
      readAggregateScore("bad", rowUnderWrongField(47)),
      readAggregateScore("near-miss", rowUnderWrongField(35)),
      readAggregateScore("good", rowUnderWrongField(20)),
    ]);
    expect(v.state).toBe("inconclusive");
    expect(v.state).not.toBe("fail");
  });

  it("every one of the four states is reachable", () => {
    const states = new Set([
      judgeOrdering([score("bad", 20), score("near-miss", 35), score("good", 47)]).state,
      judgeOrdering([score("bad", 33), score("near-miss", 33), score("good", 33)]).state,
      judgeOrdering([score("bad", 20), score("good", 47)]).state,
      judgeOrdering([score("bad", null), score("near-miss", 35), score("good", 47)]).state,
    ]);
    expect(states).toEqual(new Set(["pass", "fail", "unavailable", "inconclusive"]));
  });

  it("only `pass` is ever a pass — no state coerces to truthy success", () => {
    // Guards the collapse this design exists to prevent: `unavailable` and `inconclusive` becoming
    // "not a fail" at some call site written as `if (!result.fail)`.
    for (const v of [
      judgeOrdering([score("bad", 20), score("good", 47)]),
      judgeOrdering([score("bad", null), score("near-miss", 35), score("good", 47)]),
      judgeOrdering([score("bad", 33), score("near-miss", 33), score("good", 33)]),
    ]) {
      expect(v.state === "pass").toBe(false);
    }
  });
});
