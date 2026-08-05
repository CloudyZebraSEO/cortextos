import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { commitRunAndCursor } from './candidate.js';
import { extractSkillEvidence, type SkillEvidenceResult } from './evidence.js';
import { evaluateSkillScoreRun } from './gates.js';
import { collectJsonlRecords } from './transcript.js';
import type {
  GateResult,
  GateState,
  SkillScoreObservation,
  TranscriptRuntime,
} from './types.js';
import { EVOLUTION_BUILD_FINGERPRINT } from './version.js';

export interface EvolutionTarget {
  skill: string;
  path: string;
  hash: string;
}

export type TargetScore =
  | { state: 'pass'; vector: Record<string, number> }
  | { state: 'fail' | 'unavailable' | 'inconclusive'; reason: string };

export interface CandidateRequest {
  skill: string;
  targetHash: string;
  reason: 'triggered';
}

export interface RunEvolutionCycleOptions {
  stateDir: string;
  runId: string;
  runtime: TranscriptRuntime;
  transcriptPath: string;
  targets: EvolutionTarget[];
  scoreEvidence: (target: EvolutionTarget, evidence: SkillEvidenceResult) => Promise<TargetScore>;
  shouldCreateCandidate: (observation: SkillScoreObservation) => boolean;
}

export interface EvolutionCycleResult {
  buildFingerprint: string;
  state: GateState;
  code: string;
  reason?: string;
  runGate: GateResult;
  observations: SkillScoreObservation[];
  candidateRequests: CandidateRequest[];
  targets: Array<{
    target: EvolutionTarget;
    evidence: SkillEvidenceResult;
    observation: SkillScoreObservation;
  }>;
  startOffset: number;
  endOffset: number;
  replayed: boolean;
}

function unavailable(code: string, reason: string): EvolutionCycleResult {
  const runGate = { state: 'unavailable' as const, code, reason };
  return {
    ...runGate, buildFingerprint: EVOLUTION_BUILD_FINGERPRINT,
    runGate, observations: [], candidateRequests: [], targets: [],
    startOffset: 0, endOffset: 0, replayed: false,
  };
}

function readCursor(stateDir: string, transcriptPath: string): GateResult & { offset?: number } {
  const cursorPath = join(stateDir, 'cursor.json');
  if (!existsSync(cursorPath)) return { state: 'pass', code: 'CURSOR_NEW', offset: 0 };
  try {
    const cursor = JSON.parse(readFileSync(cursorPath, 'utf8')) as {
      offset?: unknown;
      transcript?: unknown;
    };
    if (cursor.transcript !== transcriptPath) {
      return {
        state: 'unavailable', code: 'CURSOR_SOURCE_MISMATCH',
        reason: `Cursor belongs to ${String(cursor.transcript)}, not ${transcriptPath}.`,
      };
    }
    if (!Number.isSafeInteger(cursor.offset) || (cursor.offset as number) < 0) {
      return { state: 'unavailable', code: 'CURSOR_UNAVAILABLE', reason: 'Cursor offset is invalid.' };
    }
    return { state: 'pass', code: 'CURSOR_READ', offset: cursor.offset as number };
  } catch (error) {
    return {
      state: 'unavailable', code: 'CURSOR_UNAVAILABLE',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function scoreError(skill: string, state: Exclude<GateState, 'pass'>, reason: string): SkillScoreObservation {
  if (state === 'fail') return { skill, state, reason };
  if (state === 'unavailable') return { skill, state, reason };
  return { skill, state, reason };
}

export async function runEvolutionCycle(
  options: RunEvolutionCycleOptions,
): Promise<EvolutionCycleResult> {
  const runPath = join(options.stateDir, 'runs', `${options.runId}.json`);
  if (existsSync(runPath)) {
    try {
      const artifact = JSON.parse(readFileSync(runPath, 'utf8')) as EvolutionCycleResult & {
        transcriptPath: string;
      };
      if (artifact.buildFingerprint !== EVOLUTION_BUILD_FINGERPRINT) {
        return unavailable(
          'RUN_BUILD_MISMATCH',
          `Existing run used ${String(artifact.buildFingerprint)}, current build is ${EVOLUTION_BUILD_FINGERPRINT}.`,
        );
      }
      if (artifact.transcriptPath !== options.transcriptPath) {
        return unavailable('RUN_ID_COLLISION', 'Existing run ID belongs to a different transcript.');
      }
      commitRunAndCursor({
        stateDir: options.stateDir,
        runId: options.runId,
        cursor: { transcript: options.transcriptPath, offset: artifact.endOffset },
        artifact,
      });
      return { ...artifact, replayed: true };
    } catch (error) {
      return unavailable(
        'RUN_ARTIFACT_UNAVAILABLE', error instanceof Error ? error.message : String(error),
      );
    }
  }

  const cursor = readCursor(options.stateDir, options.transcriptPath);
  if (cursor.state !== 'pass' || cursor.offset === undefined) {
    return unavailable(cursor.code, cursor.reason ?? 'Cursor could not be read.');
  }
  const collected = await collectJsonlRecords({
    transcriptPath: options.transcriptPath,
    startOffset: cursor.offset,
  });
  if (collected.state !== 'pass') {
    return unavailable(collected.code, collected.reason ?? 'Transcript could not be read.');
  }

  const targetResults: EvolutionCycleResult['targets'] = [];
  const observations: SkillScoreObservation[] = [];
  for (const target of options.targets) {
    const evidence = extractSkillEvidence({
      runtime: options.runtime,
      records: collected.records,
      targetPath: target.path,
      targetHash: target.hash,
    });
    let observation: SkillScoreObservation;
    if (evidence.state !== 'pass') {
      observation = { skill: target.skill, state: 'fail', reason: evidence.reason ?? evidence.code };
    } else {
      try {
        const score = await options.scoreEvidence(target, evidence);
        observation = score.state === 'pass'
          ? { skill: target.skill, state: 'pass', vector: score.vector }
          : scoreError(target.skill, score.state, score.reason);
      } catch (error) {
        observation = {
          skill: target.skill, state: 'unavailable',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    observations.push(observation);
    targetResults.push({ target, evidence, observation });
  }

  let runGate = evaluateSkillScoreRun(observations);
  const candidateRequests: CandidateRequest[] = [];
  if (runGate.state === 'pass') {
    try {
      for (const observation of observations) {
        if (options.shouldCreateCandidate(observation)) {
          const target = options.targets.find(item => item.skill === observation.skill)!;
          candidateRequests.push({ skill: observation.skill, targetHash: target.hash, reason: 'triggered' });
        }
      }
    } catch (error) {
      runGate = {
        state: 'unavailable', code: 'CANDIDATE_TRIGGER_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      };
      candidateRequests.length = 0;
    }
  }

  const result: EvolutionCycleResult & { transcriptPath: string } = {
    state: 'pass', code: 'EVOLUTION_CYCLE_RECORDED',
    buildFingerprint: EVOLUTION_BUILD_FINGERPRINT, runGate,
    observations, candidateRequests, targets: targetResults,
    startOffset: cursor.offset, endOffset: collected.nextOffset, replayed: false,
    transcriptPath: options.transcriptPath,
  };
  commitRunAndCursor({
    stateDir: options.stateDir, runId: options.runId,
    cursor: { transcript: options.transcriptPath, offset: collected.nextOffset },
    artifact: result,
  });
  return result;
}
