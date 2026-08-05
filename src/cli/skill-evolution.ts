import { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import {
  collectJsonlRecords,
  commitRunAndCursor,
  evaluateSkillScoreRun,
  evaluateValidationTransition,
  extractSkillEvidence,
  materializeCandidate,
  normalizeSkillFrontmatter,
  runExternalSkillValidator,
  runStructuralSpecimenControl,
  validateSkillFile,
} from '../skills/evolution/index.js';
import type { SkillScoreObservation, TranscriptRuntime } from '../skills/evolution/types.js';

function printResult(result: unknown): void {
  console.log(JSON.stringify(result, null, 2));
}

function setFailureExit(state: string): void {
  if (state !== 'pass') process.exitCode = 1;
}

function readCursorOffset(stateDir: string): number {
  const path = join(stateDir, 'cursor.json');
  if (!existsSync(path)) return 0;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { offset?: unknown };
  if (!Number.isSafeInteger(parsed.offset) || (parsed.offset as number) < 0) {
    throw new Error(`Invalid cursor offset in ${path}`);
  }
  return parsed.offset as number;
}

export const skillEvolutionCommand = new Command('skill-evolution')
  .description('Canonical skill evidence, discrimination, and candidate adapters');

skillEvolutionCommand
  .command('structural-control')
  .description('Score the three ordered specimens and persist a discrimination artifact')
  .requiredOption('--fixture-root <path>', 'Directory containing bad/near-miss/good specimen folders')
  .requiredOption('--artifact <path>', 'Explicit output path for the durable run artifact')
  .requiredOption('--evaluator-version <version>', 'Version recorded with every score vector')
  .action((options: { fixtureRoot: string; artifact: string; evaluatorVersion: string }) => {
    try {
      const result = runStructuralSpecimenControl({
        fixtureRoot: options.fixtureRoot,
        artifactPath: options.artifact,
        evaluatorVersion: options.evaluatorVersion,
      });
      printResult(result);
      setFailureExit(result.state);
    } catch (error) {
      printResult({
        state: 'unavailable',
        code: 'STRUCTURAL_CONTROL_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
  });

skillEvolutionCommand
  .command('evidence')
  .requiredOption('--runtime <runtime>', 'Transcript runtime: claude or codex')
  .requiredOption('--transcript <path>', 'JSONL transcript path')
  .requiredOption('--target-path <path>', 'Resolved target SKILL.md path recorded in the invocation')
  .requiredOption('--target-hash <sha256>', 'Target SKILL.md SHA-256 recorded in the invocation')
  .requiredOption('--state-dir <path>', 'Explicit state directory; ambient CTX_ROOT is never used')
  .requiredOption('--run-id <id>', 'Idempotent run identifier')
  .action(async (options: {
    runtime: string; transcript: string; targetPath: string; targetHash: string;
    stateDir: string; runId: string;
  }) => {
    if (options.runtime !== 'claude' && options.runtime !== 'codex') {
      printResult({ state: 'fail', code: 'INVALID_RUNTIME', runtime: options.runtime });
      process.exitCode = 1;
      return;
    }
    let startOffset: number;
    try {
      startOffset = readCursorOffset(options.stateDir);
    } catch (error) {
      printResult({
        state: 'unavailable', code: 'CURSOR_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
      return;
    }
    const collected = await collectJsonlRecords({
      transcriptPath: options.transcript, startOffset,
    });
    if (collected.state !== 'pass') {
      printResult(collected);
      process.exitCode = 1;
      return;
    }
    const evidence = extractSkillEvidence({
      runtime: options.runtime as TranscriptRuntime,
      records: collected.records,
      targetPath: options.targetPath,
      targetHash: options.targetHash,
    });
    const artifact = {
      run_id: options.runId,
      transcript: options.transcript,
      start_offset: startOffset,
      end_offset: collected.nextOffset,
      target_path: options.targetPath,
      target_hash: options.targetHash,
      evidence,
    };
    const committed = commitRunAndCursor({
      stateDir: options.stateDir, runId: options.runId,
      cursor: { offset: collected.nextOffset }, artifact,
    });
    printResult({ ...artifact, transaction: committed });
    setFailureExit(evidence.state);
  });

skillEvolutionCommand
  .command('discriminate')
  .requiredOption('--observations <path>', 'JSON file containing per-skill score observations')
  .action((options: { observations: string }) => {
    let observations: SkillScoreObservation[];
    try {
      observations = JSON.parse(readFileSync(options.observations, 'utf8')) as SkillScoreObservation[];
    } catch (error) {
      const result = {
        state: 'unavailable', code: 'OBSERVATIONS_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      };
      printResult(result);
      process.exitCode = 1;
      return;
    }
    const result = evaluateSkillScoreRun(observations);
    printResult(result);
    setFailureExit(result.state);
  });

skillEvolutionCommand
  .command('materialize')
  .requiredOption('--source <path>', 'Baseline SKILL.md')
  .requiredOption('--candidate <path>', 'Candidate SKILL.md content file')
  .requiredOption('--workspace <path>', 'Atomic candidate workspace')
  .requiredOption('--validator <path>', 'skill-creator quick_validate.py path')
  .option('--python <path>', 'Python executable', 'python')
  .action((options: {
    source: string; candidate: string; workspace: string; validator: string; python: string;
  }) => {
    let candidateContent: string;
    try {
      candidateContent = readFileSync(options.candidate, 'utf8');
    } catch (error) {
      const result = {
        state: 'unavailable', code: 'CANDIDATE_SOURCE_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      };
      printResult(result);
      process.exitCode = 1;
      return;
    }
    const result = materializeCandidate({
      sourcePath: options.source,
      candidateContent,
      workspaceDir: options.workspace,
      validator: candidatePath => {
        const local = validateSkillFile(candidatePath);
        if (local.state !== 'pass') return local;
        return runExternalSkillValidator({
          pythonExecutable: options.python,
          validatorScript: options.validator,
          skillDir: dirname(candidatePath),
          timeoutMs: 30_000,
        });
      },
    });
    printResult(result);
    setFailureExit(result.state);
  });

skillEvolutionCommand
  .command('normalize-frontmatter')
  .description('Create an isolated candidate that migrates legacy root keys under metadata')
  .requiredOption('--source <path>', 'Legacy baseline SKILL.md')
  .requiredOption('--workspace <path>', 'Atomic candidate workspace')
  .requiredOption('--validator <path>', 'skill-creator quick_validate.py path')
  .option('--python <path>', 'Python executable', 'python')
  .action((options: { source: string; workspace: string; validator: string; python: string }) => {
    let baseline: string;
    try {
      baseline = readFileSync(options.source, 'utf8');
    } catch (error) {
      const result = {
        state: 'unavailable', code: 'CANDIDATE_SOURCE_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      };
      printResult(result);
      process.exitCode = 1;
      return;
    }
    const normalization = normalizeSkillFrontmatter(baseline);
    if (normalization.state !== 'pass' || normalization.candidateContent === undefined) {
      printResult({ ...normalization, normalization });
      process.exitCode = 1;
      return;
    }
    const normalizationSummary = {
      state: normalization.state,
      code: normalization.code,
      reason: normalization.reason,
      movedKeys: normalization.movedKeys,
    };
    const result = materializeCandidate({
      sourcePath: options.source,
      candidateContent: normalization.candidateContent,
      workspaceDir: options.workspace,
      transformation: normalizationSummary,
      validator: candidatePath => {
        const local = validateSkillFile(candidatePath);
        if (local.state !== 'pass') return local;
        return runExternalSkillValidator({
          pythonExecutable: options.python,
          validatorScript: options.validator,
          skillDir: dirname(candidatePath),
          timeoutMs: 30_000,
        });
      },
    });
    printResult({ ...result, normalization: normalizationSummary });
    setFailureExit(result.state);
  });

skillEvolutionCommand
  .command('evaluate-validation')
  .description('Compare baseline and candidate through the same real structural validator')
  .requiredOption('--workspace <path>', 'Candidate workspace containing baseline/ and candidate/')
  .requiredOption('--validator <path>', 'skill-creator quick_validate.py path')
  .option('--python <path>', 'Python executable', 'python')
  .action((options: { workspace: string; validator: string; python: string }) => {
    const result = evaluateValidationTransition({
      workspaceDir: options.workspace,
      validator: skillDir => runExternalSkillValidator({
        pythonExecutable: options.python,
        validatorScript: options.validator,
        skillDir,
        timeoutMs: 30_000,
      }),
    });
    printResult(result);
    setFailureExit(result.state);
  });
