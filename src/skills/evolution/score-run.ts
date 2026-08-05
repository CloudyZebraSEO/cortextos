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
