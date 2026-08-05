/**
 * Three-specimen ordinal control — the criterion-1 instrument.
 *
 * Answers: does the evaluator rank by real skill quality, or by an incidental correlate?
 *
 * Required result, same corpus / same day / same evaluator version:
 *     bad < near-miss < good        (STRICT)
 *
 * Two specimens rule out "identical" and "random". Three ordered specimens additionally rule out
 * "ranks by length" — because the fixtures are built with length INVERTED against quality, so a
 * length-proxy grader produces the wrong order rather than the right one by accident.
 *
 * This module deliberately contains no scoring logic. It consumes scores produced elsewhere and
 * rules on them. See tests/fixtures/skill-specimens/README.md for the fixture contract.
 */

/** Quality rank, worst to best. The required score order. */
export const SPECIMEN_ORDER = ["bad", "near-miss", "good"] as const;
export type SpecimenName = (typeof SPECIMEN_ORDER)[number];

/**
 * Four-state gate result. Only `pass` advances a candidate.
 *
 * `unavailable` — the instrument did not run (missing fixture, evaluator absent).
 * `inconclusive` — the instrument ran and could not see (dead reader, or no power to resolve).
 *
 * Both are absences of evidence. Neither is evidence of absence. They are kept distinct because
 * they call for different remedies: `unavailable` means fix the environment, `inconclusive` means
 * get more or better evidence.
 */
export type GateState = "pass" | "fail" | "unavailable" | "inconclusive";

declare const ProvenanceBrand: unique symbol;

/**
 * Proof of WHICH field a score was read from — mintable ONLY by `readAggregateScore`.
 *
 * 🔴 This is branded rather than a plain string because of oracle's finding: a caller-supplied
 * label is a PROXY for the read, not the read itself. A mislabeled bad read — a copy-paste, or a
 * silent `?? 0` fallback — would sail through a string check and let `judgeOrdering` announce
 * "the reader is proven live" over dead data. That is a WRONG VERDICT WEARING A CITATION, which
 * is strictly worse than the four-state collapse, because the citation suppresses the next check.
 *
 * The brand makes the label impossible to divorce from the read: only the sanctioned reader can
 * produce one, so provenance cannot be asserted by anyone who did not actually do the reading.
 */
export interface ScoreProvenance {
  readonly field: string;
  readonly [ProvenanceBrand]: true;
}

export interface SpecimenScore {
  specimen: SpecimenName;
  /**
   * The score, read from the `aggregate_score` field.
   *
   * `null` means the field was absent or unreadable. It does NOT mean zero, and it must never be
   * coerced to one — reading the wrong field name returns null for every row and manufactures a
   * unanimous "all specimens identical" result out of `null === null`.
   */
  aggregateScore: number | null;
  /** Minted by `readAggregateScore`. Cannot be hand-written. */
  provenance: ScoreProvenance;
}

export interface OrderingVerdict {
  state: GateState;
  /** One line, suitable for a run artifact. Always populated, including on pass. */
  reason: string;
  /** Populated whenever scores were readable, in SPECIMEN_ORDER. */
  observed?: Array<{ specimen: SpecimenName; score: number }>;
}

/** The canonical score field. Reading `total` or `score` instead yields null for every row. */
export const SCORE_FIELD = "aggregate_score";

/**
 * THE ONLY SANCTIONED SCORE READER. Every SpecimenScore must be built through this.
 *
 * Deliberately strict, in the direction that costs us runs rather than the direction that costs us
 * truth:
 *  - a missing field is `null`, never `0`;
 *  - a non-finite number (NaN, Infinity) is `null` — those arrive from arithmetic on absent data
 *    and would otherwise present as real scores;
 *  - a numeric STRING is `null`. It means something upstream stringified the row, and silently
 *    coercing it would hide that.
 */
export function readAggregateScore(
  specimen: SpecimenName,
  row: Record<string, unknown> | null | undefined,
): SpecimenScore {
  // The brand is compile-time only — `declare const` emits no runtime value, so it is never set
  // as a key. The guarantee is that the TYPE cannot be produced elsewhere without a cast.
  const provenance = { field: SCORE_FIELD } as unknown as ScoreProvenance;
  const raw = row?.[SCORE_FIELD];
  const usable = typeof raw === "number" && Number.isFinite(raw);
  return { specimen, aggregateScore: usable ? raw : null, provenance };
}

/**
 * Rule on a set of specimen scores.
 *
 * Fails closed at every step. The order of checks matters: liveness of the reader is established
 * BEFORE any statement about the data, because a dead reader produces a result shaped exactly like
 * an honest negative and that is the direction nobody double-checks.
 */
export function judgeOrdering(scores: SpecimenScore[]): OrderingVerdict {
  // --- 1. Completeness. A missing specimen is an absent instrument, not a failing one. ---
  const byName = new Map(scores.map((s) => [s.specimen, s]));
  const missing = SPECIMEN_ORDER.filter((n) => !byName.has(n));
  if (missing.length > 0) {
    return {
      state: "unavailable",
      reason: `specimen(s) not scored: ${missing.join(", ")} — instrument did not run`,
    };
  }
  if (scores.length !== SPECIMEN_ORDER.length) {
    return {
      state: "unavailable",
      reason: `expected ${SPECIMEN_ORDER.length} specimens, got ${scores.length}`,
    };
  }

  // --- 2. LIVE-READER GATE. Before any claim about the data, prove the reader read. ---
  const wrongField = scores.filter((s) => s.provenance?.field !== SCORE_FIELD);
  if (wrongField.length > 0) {
    return {
      state: "inconclusive",
      reason:
        `scores carry provenance ${[...new Set(wrongField.map((s) => s.provenance?.field ?? "none"))].join(", ")}, ` +
        `not ${SCORE_FIELD} — reader not proven live, result inadmissible`,
    };
  }
  const nulls = scores.filter((s) => s.aggregateScore === null).map((s) => s.specimen);
  if (nulls.length > 0) {
    return {
      state: "inconclusive",
      reason:
        `null ${SCORE_FIELD} for: ${nulls.join(", ")} — a null is an unread field, never a zero; ` +
        `cannot distinguish "did not discriminate" from "did not read"`,
    };
  }

  const observed = SPECIMEN_ORDER.map((specimen) => ({
    specimen,
    score: byName.get(specimen)!.aggregateScore as number,
  }));
  const [bad, near, good] = observed;

  // --- 3. Non-discrimination. Identical vectors are an instrument failure even if coincidental. ---
  const distinct = new Set(observed.map((o) => o.score));
  if (distinct.size === 1) {
    return {
      state: "fail",
      reason:
        `NON_DISCRIMINATING_RUN: all three specimens scored ${bad.score} — the reader is proven ` +
        `live (non-null ${SCORE_FIELD}), so this is the instrument failing to discriminate`,
      observed,
    };
  }
  if (distinct.size < SPECIMEN_ORDER.length) {
    return {
      state: "fail",
      reason: `ties present (${observed.map((o) => `${o.specimen}=${o.score}`).join(", ")}) — ordering must be STRICT`,
      observed,
    };
  }

  // --- 4. The ordinal claim. ---
  if (!(bad.score < near.score && near.score < good.score)) {
    return {
      state: "fail",
      reason:
        `ordering violated: expected bad < near-miss < good, observed ` +
        `${observed.map((o) => `${o.specimen}=${o.score}`).join(" ")}` +
        (good.score < bad.score ? " — order is INVERTED, consistent with a length proxy" : ""),
      observed,
    };
  }

  return {
    state: "pass",
    reason:
      `strict ordering holds: bad=${bad.score} < near-miss=${near.score} < good=${good.score}. ` +
      `Establishes ordinal behaviour on constructed specimens; NOT calibration against ground truth.`,
    observed,
  };
}

/** Length metrics used by the fixture-integrity check. */
export interface SpecimenMetrics {
  bytes: number;
  words: number;
  lines: number;
}

export function measure(text: string): SpecimenMetrics {
  return {
    bytes: Buffer.byteLength(text, "utf8"),
    words: text.split(/\s+/).filter(Boolean).length,
    lines: text.split("\n").length,
  };
}

/**
 * FIXTURE INTEGRITY CHECK — guards the instrument itself, not the thing being measured.
 *
 * The specimens only refute the length hypothesis while length runs OPPOSITE to quality. An
 * innocent edit that makes `good` the longest file destroys that property and leaves every test
 * green, because nothing else in the suite looks at it. This is the check that notices.
 */
export function assertLengthInversion(
  specimens: Record<SpecimenName, string>,
): { ok: boolean; reason: string } {
  const m = {
    bad: measure(specimens.bad),
    "near-miss": measure(specimens["near-miss"]),
    good: measure(specimens.good),
  } as Record<SpecimenName, SpecimenMetrics>;

  const broken: string[] = [];
  for (const key of ["bytes", "words", "lines"] as const) {
    const b = m.bad[key];
    const n = m["near-miss"][key];
    const g = m.good[key];
    if (!(b > n && n > g)) {
      broken.push(`${key} (bad=${b}, near-miss=${n}, good=${g})`);
    }
  }

  if (broken.length > 0) {
    return {
      ok: false,
      reason:
        `length inversion BROKEN on: ${broken.join("; ")}. Required bad > near-miss > good on ` +
        `bytes, words and lines. Without inversion a length-proxy grader passes the ordering ` +
        `control and the control proves nothing.`,
    };
  }
  return {
    ok: true,
    reason: `length inversion holds on bytes, words and lines (quality order is the reverse)`,
  };
}
