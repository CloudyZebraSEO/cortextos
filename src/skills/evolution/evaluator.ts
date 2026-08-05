import type { GateResult } from './types.js';

export interface JudgeIdentity {
  id: string;
  version: string;
}

export interface EvaluationProvenance {
  promptVersion: string;
  model: string;
  rubricVersion: string;
  caseSetVersion: string;
}

export interface RunVersionedEvaluatorOptions {
  judge: JudgeIdentity;
  provenance: EvaluationProvenance;
  primary: () => Promise<Record<string, number>>;
  fallback?: {
    judge: JudgeIdentity;
    provenance: EvaluationProvenance;
    evaluate: () => Promise<Record<string, number>>;
  };
}

export type VersionedEvaluatorResult = GateResult & {
  judge: JudgeIdentity;
  provenance: EvaluationProvenance;
  fallbackUsed: boolean;
  fallbackReason?: string;
  vector?: Record<string, number>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runVersionedEvaluator(
  options: RunVersionedEvaluatorOptions,
): Promise<VersionedEvaluatorResult> {
  try {
    return {
      state: 'pass', code: 'EVALUATED_WITH_PRIMARY', judge: options.judge,
      provenance: options.provenance, fallbackUsed: false, vector: await options.primary(),
    };
  } catch (primaryError) {
    const fallbackReason = `Primary evaluator failed: ${errorMessage(primaryError)}`;
    if (!options.fallback) {
      return {
        state: 'unavailable', code: 'EVALUATOR_UNAVAILABLE', judge: options.judge,
        provenance: options.provenance, fallbackUsed: false, reason: fallbackReason,
      };
    }
    try {
      return {
        state: 'pass', code: 'EVALUATED_WITH_FALLBACK', judge: options.fallback.judge,
        provenance: options.fallback.provenance,
        fallbackUsed: true, fallbackReason, vector: await options.fallback.evaluate(),
      };
    } catch (fallbackError) {
      return {
        state: 'unavailable', code: 'EVALUATOR_AND_FALLBACK_UNAVAILABLE',
        judge: options.fallback.judge, fallbackUsed: true, fallbackReason,
        provenance: options.fallback.provenance,
        reason: `Fallback evaluator failed: ${errorMessage(fallbackError)}`,
      };
    }
  }
}

export interface EvaluateCandidateOptions {
  structuralGates: Array<() => GateResult>;
  evaluator: RunVersionedEvaluatorOptions;
}

export type CandidateEvaluationResult = GateResult & {
  phase: 'structural' | 'judge';
  judgeInvoked: boolean;
  structuralResults: GateResult[];
  judge?: VersionedEvaluatorResult;
  provenance?: EvaluationProvenance;
};

export async function evaluateCandidate(
  options: EvaluateCandidateOptions,
): Promise<CandidateEvaluationResult> {
  const structuralResults: GateResult[] = [];
  for (const gate of options.structuralGates) {
    let result: GateResult;
    try {
      result = gate();
    } catch (error) {
      result = {
        state: 'unavailable', code: 'STRUCTURAL_GATE_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    structuralResults.push(result);
    if (result.state !== 'pass') {
      return {
        ...result, phase: 'structural', judgeInvoked: false, structuralResults,
      };
    }
  }

  const judge = await runVersionedEvaluator(options.evaluator);
  return {
    state: judge.state,
    code: judge.code,
    reason: judge.reason,
    phase: 'judge',
    judgeInvoked: true,
    structuralResults,
    judge,
    provenance: judge.provenance,
  };
}

export interface EvaluatePairedShiftOptions {
  baseline: number[];
  candidate: number[];
  minimumPairs: number;
  criticalValue?: number;
}

export type PairedShiftResult = GateResult & {
  pairs: number;
  meanShift: number;
  minimumDetectableShift: number;
};

function baseResult(
  state: GateResult['state'], code: string, pairs: number,
  meanShift = Number.NaN, minimumDetectableShift = Number.POSITIVE_INFINITY,
  reason?: string,
): PairedShiftResult {
  return { state, code, pairs, meanShift, minimumDetectableShift, reason };
}

export function evaluatePairedShift(options: EvaluatePairedShiftOptions): PairedShiftResult {
  if (options.baseline.length !== options.candidate.length) {
    return baseResult(
      'inconclusive', 'UNPAIRED_SAMPLE_LENGTHS', Math.min(options.baseline.length, options.candidate.length),
      Number.NaN, Number.POSITIVE_INFINITY, 'Baseline and candidate observations must be paired.',
    );
  }
  const pairs = options.baseline.length;
  if (pairs < options.minimumPairs) {
    return baseResult(
      'inconclusive', 'INSUFFICIENT_PAIRED_SAMPLES', pairs,
      Number.NaN, Number.POSITIVE_INFINITY,
      `Observed ${pairs} paired samples; requires at least ${options.minimumPairs}.`,
    );
  }
  if (!options.baseline.every(Number.isFinite) || !options.candidate.every(Number.isFinite)) {
    return baseResult(
      'unavailable', 'NON_FINITE_PAIRED_SAMPLE', pairs,
      Number.NaN, Number.POSITIVE_INFINITY, 'Every paired score must be finite.',
    );
  }

  const differences = options.candidate.map((value, index) => value - options.baseline[index]);
  const meanShift = differences.reduce((sum, value) => sum + value, 0) / pairs;
  const variance = pairs > 1
    ? differences.reduce((sum, value) => sum + (value - meanShift) ** 2, 0) / (pairs - 1)
    : Number.POSITIVE_INFINITY;
  const standardError = Math.sqrt(variance / pairs);
  const minimumDetectableShift = (options.criticalValue ?? 1.96) * standardError;

  if (Math.abs(meanShift) <= minimumDetectableShift) {
    return baseResult(
      'inconclusive', 'SHIFT_BELOW_DETECTION', pairs, meanShift, minimumDetectableShift,
      'Observed paired shift is no larger than the estimated detection boundary.',
    );
  }
  if (meanShift < 0) {
    return baseResult(
      'fail', 'CANDIDATE_REGRESSED', pairs, meanShift, minimumDetectableShift,
      'Candidate scores show a detectable paired regression.',
    );
  }
  return baseResult('pass', 'CANDIDATE_IMPROVED', pairs, meanShift, minimumDetectableShift);
}
