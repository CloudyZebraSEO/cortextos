import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { atomicWriteSync } from '../../utils/atomic.js';
import { scoreSkillStructure } from './structural-scorer.js';
import { EVOLUTION_BUILD_FINGERPRINT } from './version.js';

export function runStructuralSkillScore(options: {
  skillFile: string;
  artifactPath: string;
  evaluatorVersion: string;
  now?: Date;
}) {
  const skillFile = resolve(options.skillFile);
  const content = readFileSync(skillFile, 'utf8');
  const score = scoreSkillStructure(content);
  const artifact = {
    state: score.state,
    code: score.state === 'pass' ? 'SKILL_STRUCTURAL_SCORE_RECORDED' : score.code,
    build_fingerprint: EVOLUTION_BUILD_FINGERPRINT,
    evaluator: { id: 'deterministic-structural' as const, version: options.evaluatorVersion },
    run_at: (options.now ?? new Date()).toISOString(),
    skill_file: skillFile,
    skill_hash: createHash('sha256').update(content).digest('hex'),
    score,
    limitation:
      'Structural scoring detects named workflow properties; it does not replace behavioural evaluation on held-out cases.',
  };
  atomicWriteSync(resolve(options.artifactPath), JSON.stringify(artifact, null, 2));
  return artifact;
}

export function runStructuralSkillTransition(options: {
  baselineFile: string;
  candidateFile: string;
  artifactPath: string;
  evaluatorVersion: string;
  now?: Date;
}) {
  const readSide = (input: string) => {
    const file = resolve(input);
    const content = readFileSync(file, 'utf8');
    return {
      file,
      hash: createHash('sha256').update(content).digest('hex'),
      score: scoreSkillStructure(content),
    };
  };
  const baseline = readSide(options.baselineFile);
  const candidate = readSide(options.candidateFile);
  const readable = baseline.score.state === 'pass' && candidate.score.state === 'pass';
  let dimensions: string[] = [];
  let delta: number | null = null;
  if (baseline.score.state === 'pass' && candidate.score.state === 'pass') {
    const baselineVector = baseline.score.vector;
    const candidateVector = candidate.score.vector;
    dimensions = Object.keys(baselineVector).filter(key =>
      baselineVector[key as keyof typeof baselineVector]
        !== candidateVector[key as keyof typeof candidateVector]);
    delta = candidate.score.aggregateScore - baseline.score.aggregateScore;
  }
  const state = !readable ? 'unavailable' : delta! > 0 && dimensions.length > 0 ? 'pass' : delta! < 0 ? 'fail' : 'inconclusive';
  const code = !readable
    ? 'STRUCTURAL_TRANSITION_UNAVAILABLE'
    : state === 'pass'
      ? 'STRUCTURAL_TRANSITION_IMPROVED'
      : state === 'fail'
        ? 'STRUCTURAL_TRANSITION_REGRESSED'
        : 'STRUCTURAL_TRANSITION_NO_DELTA';
  const artifact = {
    state,
    code,
    build_fingerprint: EVOLUTION_BUILD_FINGERPRINT,
    evaluator: { id: 'deterministic-structural' as const, version: options.evaluatorVersion },
    run_at: (options.now ?? new Date()).toISOString(),
    baseline,
    candidate,
    aggregate_delta: delta,
    changed_dimensions: dimensions,
    limitation:
      'A positive structural delta proves the named detector moved on this diff; independent review must still verify the behavioural change is real and not keyword gaming.',
  };
  atomicWriteSync(resolve(options.artifactPath), JSON.stringify(artifact, null, 2));
  return artifact;
}
