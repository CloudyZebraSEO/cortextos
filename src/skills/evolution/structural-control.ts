import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { atomicWriteSync } from '../../utils/atomic.js';
import {
  SPECIMEN_ORDER,
  SCORE_FIELD,
  assertLengthInversion,
  judgeOrdering,
  measure,
  readAggregateScore,
  type GateState,
  type SpecimenName,
} from './specimen-control.js';
import { scoreSkillStructure } from './structural-scorer.js';
import { EVOLUTION_BUILD_FINGERPRINT } from './version.js';

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface StructuralControlArtifact {
  state: GateState;
  code: string;
  evaluator: { id: 'deterministic-structural'; version: string };
  build_fingerprint: string;
  run_at: string;
  fixture_root: string;
  length_control: ReturnType<typeof assertLengthInversion>;
  ordering: ReturnType<typeof judgeOrdering> | null;
  specimens: Array<{
    specimen: SpecimenName;
    path: string;
    hash: string;
    metrics: ReturnType<typeof measure>;
    score: ReturnType<typeof scoreSkillStructure>;
    score_provenance: { field: string };
  }>;
  limitation: string;
}

export type StructuralControlLoadResult =
  | { state: 'pass'; code: 'STRUCTURAL_ARTIFACT_LOADED'; artifact: StructuralControlArtifact }
  | { state: 'inconclusive'; code: 'STRUCTURAL_ARTIFACT_PROVENANCE_MISSING'; reason: string }
  | { state: 'unavailable'; code: 'STRUCTURAL_ARTIFACT_UNAVAILABLE'; reason: string };

/**
 * The sanctioned read boundary for persisted structural-control artifacts. A pre-fix score without
 * field provenance is inadmissible rather than silently trusted. Callers can still bypass this
 * function with raw JSON.parse; the guarantee is an existing checked path, not access control.
 */
export function loadStructuralControlArtifact(path: string): StructuralControlLoadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolve(path), 'utf8')) as unknown;
  } catch (error) {
    return {
      state: 'unavailable', code: 'STRUCTURAL_ARTIFACT_UNAVAILABLE',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const candidate = parsed as Partial<StructuralControlArtifact>;
  if (!Array.isArray(candidate.specimens)) {
    return {
      state: 'unavailable', code: 'STRUCTURAL_ARTIFACT_UNAVAILABLE',
      reason: 'specimens array is absent or unreadable',
    };
  }
  const missing = candidate.specimens
    .filter(item => item?.score_provenance?.field !== SCORE_FIELD)
    .map(item => item?.specimen ?? 'unknown');
  if (missing.length > 0) {
    return {
      state: 'inconclusive', code: 'STRUCTURAL_ARTIFACT_PROVENANCE_MISSING',
      reason: `persisted score provenance absent or non-canonical for: ${missing.join(', ')}`,
    };
  }
  return { state: 'pass', code: 'STRUCTURAL_ARTIFACT_LOADED', artifact: candidate as StructuralControlArtifact };
}

export function runStructuralSpecimenControl(options: {
  fixtureRoot: string;
  artifactPath: string;
  evaluatorVersion: string;
  now?: Date;
}): StructuralControlArtifact {
  const fixtureRoot = resolve(options.fixtureRoot);
  const contents = Object.fromEntries(SPECIMEN_ORDER.map(specimen => [
    specimen,
    readFileSync(join(fixtureRoot, specimen, 'SKILL.md'), 'utf8'),
  ])) as Record<SpecimenName, string>;
  const specimens = SPECIMEN_ORDER.map(specimen => {
    const content = contents[specimen];
    const path = join(fixtureRoot, specimen, 'SKILL.md');
    return {
      specimen,
      path,
      hash: sha256(content),
      metrics: measure(content),
      score: scoreSkillStructure(content),
    };
  });
  const lengthControl = assertLengthInversion(contents);
  const unreadable = specimens.filter(item => item.score.state !== 'pass');
  const scoreRows = specimens.map(item => readAggregateScore(item.specimen, {
    aggregate_score: item.score.aggregateScore,
  }));
  const ordering = unreadable.length === 0
    ? judgeOrdering(scoreRows)
    : null;

  let state: GateState;
  let code: string;
  if (!lengthControl.ok) {
    state = 'fail';
    code = 'LENGTH_INVERSION_BROKEN';
  } else if (unreadable.length > 0) {
    state = 'fail';
    code = 'SPECIMEN_SCORING_FAILED';
  } else {
    state = ordering!.state;
    code = ordering!.state === 'pass' ? 'STRUCTURAL_CONTROL_PASSED' : 'STRUCTURAL_CONTROL_FAILED';
  }

  const artifact: StructuralControlArtifact = {
    state,
    code,
    evaluator: { id: 'deterministic-structural', version: options.evaluatorVersion },
    build_fingerprint: EVOLUTION_BUILD_FINGERPRINT,
    run_at: (options.now ?? new Date()).toISOString(),
    fixture_root: fixtureRoot,
    length_control: lengthControl,
    ordering,
    specimens: specimens.map((item, index) => ({
      ...item,
      score_provenance: { field: scoreRows[index].provenance.field },
    })),
    limitation:
      'This establishes ordinal behaviour on three constructed specimens only; it does not establish absolute calibration or general semantic quality.',
  };
  atomicWriteSync(resolve(options.artifactPath), JSON.stringify(artifact, null, 2));
  return artifact;
}
