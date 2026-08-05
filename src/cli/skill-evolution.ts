import { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { dirname, isAbsolute, join, resolve } from 'path';
import {
  collectJsonlRecords,
  commitRunAndCursor,
  EVOLUTION_BUILD_FINGERPRINT,
  EVOLUTION_PROTOCOL_VERSION,
  evaluateSkillScoreRun,
  evaluateValidationTransition,
  extractSkillEvidence,
  materializeCandidate,
  normalizeSkillFrontmatter,
  observeArtifact,
  PersistentReviewQueue,
  runExternalSkillValidator,
  runStructuralSkillScore,
  runStructuralSkillTransition,
  runStructuralSpecimenControl,
  validateSkillFile,
} from '../skills/evolution/index.js';
import type { SkillScoreObservation, TranscriptRuntime } from '../skills/evolution/types.js';
import type { RequestManifest, RequestStage } from '../skills/evolution/review-queue.js';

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

function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export const skillEvolutionCommand = new Command('skill-evolution')
  .description('Canonical skill evidence, discrimination, and candidate adapters');

skillEvolutionCommand
  .command('fingerprint')
  .description('Prove the running canonical skill-evolution build matches the adapter expectation')
  .requiredOption('--expected <fingerprint>', 'Build fingerprint expected by the deployed adapter')
  .action((options: { expected: string }) => {
    const matches = options.expected === EVOLUTION_BUILD_FINGERPRINT;
    printResult({
      state: matches ? 'pass' : 'fail',
      code: matches ? 'BUILD_FINGERPRINT_MATCH' : 'BUILD_FINGERPRINT_MISMATCH',
      protocol_version: EVOLUTION_PROTOCOL_VERSION,
      expected: options.expected,
      actual: EVOLUTION_BUILD_FINGERPRINT,
    });
    if (!matches) process.exitCode = 1;
  });

skillEvolutionCommand
  .command('score')
  .description('Score one actual SKILL.md and persist artifact-bound evidence')
  .requiredOption('--skill-file <path>', 'Target SKILL.md path')
  .requiredOption('--artifact <path>', 'Explicit output path for the durable score artifact')
  .requiredOption('--evaluator-version <version>', 'Version recorded with the score vector')
  .action((options: { skillFile: string; artifact: string; evaluatorVersion: string }) => {
    try {
      const result = runStructuralSkillScore({
        skillFile: options.skillFile,
        artifactPath: options.artifact,
        evaluatorVersion: options.evaluatorVersion,
      });
      printResult(result);
      setFailureExit(result.state);
    } catch (error) {
      printResult({
        state: 'unavailable', code: 'SKILL_SCORE_UNAVAILABLE',
        build_fingerprint: EVOLUTION_BUILD_FINGERPRINT,
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
  });

skillEvolutionCommand
  .command('review-enqueue')
  .description('Persist an immutable producer manifest without claiming delivery')
  .requiredOption('--state-dir <path>', 'Explicit durable queue directory')
  .requiredOption('--manifest <path>', 'Immutable review manifest JSON')
  .action((options: { stateDir: string; manifest: string }) => {
    try {
      const manifest = readJsonFile<RequestManifest>(options.manifest);
      const queue = new PersistentReviewQueue(options.stateDir);
      const record = queue.enqueue({ ...manifest, artifacts: [...manifest.artifacts] });
      printResult({ state: 'pass', code: 'REVIEW_QUEUED', record });
    } catch (error) {
      printResult({
        state: 'unavailable', code: 'REVIEW_QUEUE_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
  });

skillEvolutionCommand
  .command('evaluate-structural')
  .description('Compare actual baseline/candidate skill bytes and persist the structural delta')
  .requiredOption('--baseline <path>', 'Baseline SKILL.md path')
  .requiredOption('--candidate <path>', 'Candidate SKILL.md path')
  .requiredOption('--artifact <path>', 'Explicit output path for the durable transition artifact')
  .requiredOption('--evaluator-version <version>', 'Version recorded with both score vectors')
  .action((options: {
    baseline: string; candidate: string; artifact: string; evaluatorVersion: string;
  }) => {
    try {
      const result = runStructuralSkillTransition({
        baselineFile: options.baseline,
        candidateFile: options.candidate,
        artifactPath: options.artifact,
        evaluatorVersion: options.evaluatorVersion,
      });
      printResult(result);
      setFailureExit(result.state);
    } catch (error) {
      printResult({
        state: 'unavailable', code: 'STRUCTURAL_TRANSITION_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
  });

skillEvolutionCommand
  .command('review-stage')
  .description('Record producer-side telemetry; this never proves consumer receipt')
  .requiredOption('--state-dir <path>', 'Explicit durable queue directory')
  .requiredOption('--request-id <id>', 'Existing request id')
  .requiredOption('--stage <stage>', 'queued, submitted, started, or completed')
  .option('--notification-id <id>', 'Advisory sender-side notification id')
  .action((options: {
    stateDir: string; requestId: string; stage: RequestStage; notificationId?: string;
  }) => {
    try {
      const queue = new PersistentReviewQueue(options.stateDir);
      const advanced = queue.advanceProducerStage(options.requestId, options.stage);
      if (!advanced) {
        printResult({
          state: 'fail', code: 'PRODUCER_STAGE_REJECTED',
          request_id: options.requestId, requested_stage: options.stage,
        });
        process.exitCode = 1;
        return;
      }
      if (options.notificationId) {
        queue.recordNotification(options.requestId, options.notificationId);
      }
      printResult({
        state: 'pass', code: 'PRODUCER_STAGE_RECORDED',
        record: queue.get(options.requestId),
        limitation: 'Producer telemetry is not consumer receipt and does not prove delivery.',
      });
    } catch (error) {
      printResult({
        state: 'unavailable', code: 'REVIEW_QUEUE_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
  });

skillEvolutionCommand
  .command('review-receive')
  .description('Consumer reads and hashes artifacts, then writes the only advancing receipt')
  .requiredOption('--state-dir <path>', 'Explicit durable queue directory')
  .requiredOption('--request-id <id>', 'Existing request id')
  .requiredOption('--artifact-root <path>', 'Base directory for relative manifest artifact paths')
  .action((options: { stateDir: string; requestId: string; artifactRoot: string }) => {
    try {
      const consumer = process.env.CTX_AGENT_NAME;
      if (!consumer) {
        printResult({ state: 'unavailable', code: 'CONSUMER_IDENTITY_UNAVAILABLE' });
        process.exitCode = 1;
        return;
      }
      const queue = new PersistentReviewQueue(options.stateDir);
      const record = queue.get(options.requestId);
      if (!record) {
        printResult({ state: 'fail', code: 'UNKNOWN_REVIEW_REQUEST', request_id: options.requestId });
        process.exitCode = 1;
        return;
      }
      if (record.manifest.consumer !== consumer) {
        printResult({
          state: 'fail', code: 'RECEIPT_CALLER_MISMATCH',
          expected_consumer: record.manifest.consumer, actual_consumer: consumer,
        });
        process.exitCode = 1;
        return;
      }
      const observedArtifacts = record.manifest.artifacts.map(artifact => {
        const observedPath = isAbsolute(artifact.path)
          ? artifact.path
          : resolve(options.artifactRoot, artifact.path);
        return observeArtifact(artifact.path, () => readFileSync(observedPath));
      });
      const receipt = {
        requestId: options.requestId,
        consumer,
        receivedAt: new Date().toISOString(),
        observedArtifacts,
      };
      const accepted = queue.acceptConsumerReceipt(receipt);
      if (!accepted.accepted) {
        printResult({ state: 'fail', code: 'CONSUMER_RECEIPT_REJECTED', ...accepted });
        process.exitCode = 1;
        return;
      }
      printResult({
        state: 'pass', code: 'CONSUMER_RECEIPT_RECORDED',
        receipt, record: queue.get(options.requestId),
      });
    } catch (error) {
      printResult({
        state: 'unavailable', code: 'REVIEW_QUEUE_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
  });

skillEvolutionCommand
  .command('review-pending')
  .description('List requests that still lack a consumer-authored receipt')
  .requiredOption('--state-dir <path>', 'Explicit durable queue directory')
  .option('--older-than-ms <ms>', 'Only reconcile requests older than this many milliseconds', '0')
  .action((options: { stateDir: string; olderThanMs: string }) => {
    try {
      const olderThanMs = Number(options.olderThanMs);
      if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
        printResult({ state: 'fail', code: 'INVALID_RECONCILE_AGE', value: options.olderThanMs });
        process.exitCode = 1;
        return;
      }
      const queue = new PersistentReviewQueue(options.stateDir);
      const pending = olderThanMs === 0
        ? queue.pending()
        : queue.reconcile(new Date(), olderThanMs);
      printResult({ state: 'pass', code: 'PENDING_REVIEWS_READ', count: pending.length, pending });
    } catch (error) {
      printResult({
        state: 'unavailable', code: 'REVIEW_QUEUE_UNAVAILABLE',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    }
  });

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
