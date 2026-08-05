import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteSync } from '../../utils/atomic.js';
import type { GateResult } from './types.js';

export type CandidateValidation = GateResult;

export interface ExternalSkillValidatorOptions {
  pythonExecutable: string;
  validatorScript: string;
  skillDir: string;
  timeoutMs: number;
}

export type ExternalSkillValidatorResult = GateResult & {
  exitCode?: number;
  output?: string;
};

export function runExternalSkillValidator(
  options: ExternalSkillValidatorOptions,
): ExternalSkillValidatorResult {
  if (!existsSync(options.validatorScript)) {
    return {
      state: 'unavailable', code: 'EXTERNAL_VALIDATOR_UNAVAILABLE',
      reason: `Validator script does not exist: ${options.validatorScript}`,
    };
  }
  try {
    const output = execFileSync(
      options.pythonExecutable,
      [options.validatorScript, options.skillDir],
      { encoding: 'utf8', timeout: options.timeoutMs, windowsHide: true, stdio: 'pipe' },
    ).trim();
    return { state: 'pass', code: 'EXTERNAL_VALIDATION_PASSED', exitCode: 0, output };
  } catch (error) {
    const processError = error as NodeJS.ErrnoException & {
      status?: number | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    const output = [processError.stdout, processError.stderr]
      .filter(value => value !== undefined && value !== null)
      .map(value => Buffer.isBuffer(value) ? value.toString('utf8') : String(value))
      .join('\n')
      .trim();
    if (typeof processError.status === 'number') {
      return {
        state: 'fail', code: 'EXTERNAL_VALIDATION_FAILED', exitCode: processError.status,
        output, reason: output || processError.message,
      };
    }
    return {
      state: 'unavailable', code: 'EXTERNAL_VALIDATOR_UNAVAILABLE', output,
      reason: `${processError.code ?? 'UNKNOWN'}: ${processError.message}`,
    };
  }
}

export interface MaterializeCandidateOptions {
  sourcePath: string;
  candidateContent: string;
  workspaceDir: string;
  validator: (path: string) => CandidateValidation;
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeTextPreservingTerminalNewline(path: string, content: string): void {
  atomicWriteSync(path, content.endsWith('\n') ? content.slice(0, -1) : content);
}

export function validateSkillFile(path: string): CandidateValidation {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    return { state: 'unavailable', code: 'VALIDATOR_READ_FAILED', reason: String(error) };
  }
  if (!content.startsWith('---\n')) {
    return { state: 'fail', code: 'MISSING_FRONTMATTER', reason: 'SKILL.md must start with YAML frontmatter.' };
  }
  const close = content.indexOf('\n---\n', 4);
  if (close < 0) {
    return { state: 'fail', code: 'MISSING_FRONTMATTER', reason: 'SKILL.md frontmatter is not closed.' };
  }
  const frontmatter = content.slice(4, close);
  if (!/^name:\s*\S+/m.test(frontmatter) || !/^description:\s*\S+/m.test(frontmatter)) {
    return {
      state: 'fail', code: 'INVALID_FRONTMATTER',
      reason: 'SKILL.md frontmatter requires non-empty name and description fields.',
    };
  }
  if (Buffer.byteLength(content, 'utf8') > 16_384) {
    return { state: 'fail', code: 'SKILL_TOO_LARGE', reason: 'SKILL.md exceeds 16 KiB.' };
  }
  return { state: 'pass', code: 'VALID_SKILL' };
}

export function materializeCandidate(options: MaterializeCandidateOptions): GateResult & {
  baselineHash?: string;
  candidateHash?: string;
  validation?: CandidateValidation;
} {
  const baseline = readFileSync(options.sourcePath, 'utf8');
  const baselineHash = sha256(baseline);
  const candidateHash = sha256(options.candidateContent);
  if (baselineHash === candidateHash) {
    return {
      state: 'fail', code: 'MATERIALIZATION_UNCHANGED', baselineHash, candidateHash,
      reason: 'Candidate bytes are identical to the baseline.',
    };
  }

  const baselinePath = join(options.workspaceDir, 'baseline', 'SKILL.md');
  const candidatePath = join(options.workspaceDir, 'candidate', 'SKILL.md');
  writeTextPreservingTerminalNewline(baselinePath, baseline);
  writeTextPreservingTerminalNewline(candidatePath, options.candidateContent);
  const validation = options.validator(candidatePath);
  if (validation.state !== 'pass') {
    return {
      state: validation.state, code: validation.state === 'fail' ? 'INVALID_CANDIDATE' : validation.code,
      reason: validation.reason, baselineHash, candidateHash, validation,
    };
  }

  return {
    state: 'pass', code: 'CANDIDATE_MATERIALIZED', baselineHash, candidateHash, validation,
  };
}

export interface CommitRunAndCursorOptions {
  stateDir: string;
  runId: string;
  cursor: unknown;
  artifact: unknown;
  afterArtifact?: () => void;
}

export function commitRunAndCursor(options: CommitRunAndCursorOptions): GateResult & { replayed: boolean } {
  const runPath = join(options.stateDir, 'runs', `${options.runId}.json`);
  const replayed = existsSync(runPath);
  if (!replayed) atomicWriteSync(runPath, JSON.stringify(options.artifact, null, 2));
  options.afterArtifact?.();
  atomicWriteSync(join(options.stateDir, 'cursor.json'), JSON.stringify(options.cursor, null, 2));
  return { state: 'pass', code: 'RUN_AND_CURSOR_COMMITTED', replayed };
}
