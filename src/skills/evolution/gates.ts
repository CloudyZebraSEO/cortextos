import type { GateResult, SkillScoreObservation } from './types.js';

type PassedObservation = Extract<SkillScoreObservation, { state: 'pass' }>;
type NonPassedObservation = Exclude<SkillScoreObservation, { state: 'pass' }>;

function isPassed(item: SkillScoreObservation): item is PassedObservation {
  return item.state === 'pass';
}

function isUnavailable(item: SkillScoreObservation): item is Extract<NonPassedObservation, { state: 'unavailable' }> {
  return item.state === 'unavailable';
}

function vectorKey(vector: Record<string, number>): string {
  return JSON.stringify(Object.entries(vector).sort(([left], [right]) => left.localeCompare(right)));
}

export function evaluateSkillScoreRun(observations: SkillScoreObservation[]): GateResult {
  if (observations.length < 2) {
    return { state: 'inconclusive', code: 'INSUFFICIENT_SKILLS', reason: 'At least two skills are required.' };
  }

  const unavailable = observations.filter(isUnavailable);
  if (unavailable.length > 0) {
    return {
      state: 'unavailable', code: 'SCORE_READER_UNAVAILABLE',
      reason: unavailable.map(item => `${item.skill}: ${item.reason}`).join('; '),
    };
  }
  const incomplete = observations.filter((item): item is NonPassedObservation => !isPassed(item));
  if (incomplete.length > 0) {
    return {
      state: 'inconclusive', code: 'INCOMPLETE_SCORE_RUN',
      reason: incomplete.map(item => `${item.skill}: ${item.reason}`).join('; '),
    };
  }

  const passed = observations.filter(isPassed);
  const keys = new Set(passed.map(item => vectorKey(item.vector)));
  if (keys.size === 1) {
    return {
      state: 'fail', code: 'NON_DISCRIMINATING_RUN',
      reason: 'Every skill produced an identical complete score vector.',
    };
  }
  return { state: 'pass', code: 'DISCRIMINATING_RUN' };
}
