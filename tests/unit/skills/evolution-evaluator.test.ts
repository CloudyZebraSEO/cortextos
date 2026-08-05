import { describe, expect, it } from 'vitest';
import {
  evaluateCandidate,
  evaluatePairedShift,
  runVersionedEvaluator,
} from '../../../src/skills/evolution';

const provenance = {
  promptVersion: 'prompt-v3',
  model: 'judge-model-2026-08',
  rubricVersion: 'rubric-v2',
  caseSetVersion: 'cases-2026-08-05',
};

describe('skill evolution evaluator boundary', () => {
  it('makes primary evaluator failure loud when no fallback exists', async () => {
    const result = await runVersionedEvaluator({
      judge: { id: 'primary-judge', version: '2026-08-05' },
      provenance,
      primary: async () => { throw new Error('primary offline'); },
    });

    expect(result).toMatchObject({
      state: 'unavailable', code: 'EVALUATOR_UNAVAILABLE',
      judge: { id: 'primary-judge', version: '2026-08-05' },
      fallbackUsed: false,
      provenance,
    });
    expect(result.reason).toContain('primary offline');
  });

  it('records fallback identity and the primary failure instead of silently degrading', async () => {
    const result = await runVersionedEvaluator({
      judge: { id: 'primary-judge', version: '2026-08-05' },
      provenance,
      primary: async () => { throw new Error('rate limited'); },
      fallback: {
        judge: { id: 'offline-judge', version: 'fixture-v1' },
        provenance: { ...provenance, model: 'offline-judge' },
        evaluate: async () => ({ trigger: 7, evidence: 9 }),
      },
    });

    expect(result).toMatchObject({
      state: 'pass', code: 'EVALUATED_WITH_FALLBACK', fallbackUsed: true,
      judge: { id: 'offline-judge', version: 'fixture-v1' },
      provenance: { ...provenance, model: 'offline-judge' },
    });
    expect(result.fallbackReason).toContain('rate limited');
    expect(result.vector).toEqual({ trigger: 7, evidence: 9 });
  });

  it('runs deterministic structural gates before the judge and never invokes judge on a failed gate', async () => {
    let judgeCalls = 0;
    const result = await evaluateCandidate({
      structuralGates: [
        () => ({ state: 'pass', code: 'VALID_SKILL' }),
        () => ({ state: 'fail', code: 'MATERIALIZATION_UNCHANGED' }),
      ],
      evaluator: {
        judge: { id: 'primary-judge', version: '2026-08-05' },
        provenance,
        primary: async () => {
          judgeCalls += 1;
          return { quality: 10 };
        },
      },
    });

    expect(result).toMatchObject({
      state: 'fail', code: 'MATERIALIZATION_UNCHANGED',
      phase: 'structural', judgeInvoked: false,
    });
    expect(judgeCalls).toBe(0);
  });

  it('persists complete provenance when structural gates pass and the judge runs', async () => {
    const result = await evaluateCandidate({
      structuralGates: [() => ({ state: 'pass', code: 'VALID_SKILL' })],
      evaluator: {
        judge: { id: 'primary-judge', version: '2026-08-05' },
        provenance,
        primary: async () => ({ quality: 9 }),
      },
    });

    expect(result).toMatchObject({
      state: 'pass', phase: 'judge', judgeInvoked: true,
      provenance,
      structuralResults: [{ state: 'pass', code: 'VALID_SKILL' }],
    });
  });

  it('reports insufficient paired samples as INCONCLUSIVE, not no-effect', () => {
    expect(evaluatePairedShift({
      baseline: [6, 7], candidate: [8, 9], minimumPairs: 3,
    })).toMatchObject({ state: 'inconclusive', code: 'INSUFFICIENT_PAIRED_SAMPLES' });
  });

  it('reports the measured shift and minimum detectable shift for a powered improvement', () => {
    const result = evaluatePairedShift({
      baseline: [4, 5, 5, 6, 5],
      candidate: [8, 8, 9, 9, 9],
      minimumPairs: 5,
    });

    expect(result).toMatchObject({ state: 'pass', code: 'CANDIDATE_IMPROVED', pairs: 5 });
    expect(result.meanShift).toBeGreaterThan(3);
    expect(result.minimumDetectableShift).toBeGreaterThan(0);
    expect(result.meanShift).toBeGreaterThan(result.minimumDetectableShift);
  });

  it('does not promote when the observed shift is smaller than detectable noise', () => {
    const result = evaluatePairedShift({
      baseline: [5, 8, 4, 9, 6],
      candidate: [6, 7, 5, 8, 7],
      minimumPairs: 5,
    });

    expect(result).toMatchObject({ state: 'inconclusive', code: 'SHIFT_BELOW_DETECTION' });
    expect(Math.abs(result.meanShift)).toBeLessThanOrEqual(result.minimumDetectableShift);
  });

  it('fails a statistically detectable regression', () => {
    const result = evaluatePairedShift({
      baseline: [9, 9, 8, 9, 8],
      candidate: [4, 5, 4, 5, 4],
      minimumPairs: 5,
    });

    expect(result).toMatchObject({ state: 'fail', code: 'CANDIDATE_REGRESSED' });
  });
});
