import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteSync } from '../../utils/atomic.js';
import type { GateResult } from './types.js';

export type CandidateValidation = GateResult;

const CURRENT_FRONTMATTER_KEYS = new Set([
  'name', 'description', 'license', 'allowed-tools', 'metadata',
]);

export type NormalizeSkillFrontmatterResult = GateResult & {
  candidateContent?: string;
  movedKeys: string[];
};

export function normalizeSkillFrontmatter(content: string): NormalizeSkillFrontmatterResult {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!match) {
    return {
      state: 'fail', code: 'MISSING_FRONTMATTER', movedKeys: [],
      reason: 'SKILL.md frontmatter is absent or malformed.',
    };
  }
  const rawFrontmatterLines = match[1].split(/\r?\n/);
  const visibleRootKeys = rawFrontmatterLines
    .filter(raw => !/^\s/.test(raw) && raw.includes(':'))
    .map(raw => raw.slice(0, raw.indexOf(':')).trim());
  const visibleLegacyKeys = visibleRootKeys.filter(key => !CURRENT_FRONTMATTER_KEYS.has(key));
  if (visibleRootKeys.includes('metadata') && visibleLegacyKeys.length > 0) {
    return {
      state: 'inconclusive', code: 'EXISTING_METADATA_REQUIRES_YAML_PARSER',
      movedKeys: visibleLegacyKeys,
      reason: 'Existing metadata must be parsed as YAML before legacy keys can be merged.',
    };
  }
  const rootLines: Array<{ key: string; raw: string }> = [];
  for (const raw of rawFrontmatterLines) {
    if (/^\s/.test(raw) || !raw.includes(':')) {
      return {
        state: 'inconclusive', code: 'COMPLEX_FRONTMATTER_REQUIRES_YAML_PARSER',
        movedKeys: [], reason: `Cannot safely normalize complex frontmatter line: ${raw}`,
      };
    }
    const key = raw.slice(0, raw.indexOf(':')).trim();
    if (!key) {
      return {
        state: 'inconclusive', code: 'COMPLEX_FRONTMATTER_REQUIRES_YAML_PARSER',
        movedKeys: [], reason: 'Cannot safely normalize an empty frontmatter key.',
      };
    }
    rootLines.push({ key, raw });
  }

  const legacy = rootLines.filter(line => !CURRENT_FRONTMATTER_KEYS.has(line.key));
  if (legacy.length === 0) {
    return {
      state: 'fail', code: 'FRONTMATTER_ALREADY_CURRENT', movedKeys: [],
      reason: 'No legacy root frontmatter keys require migration.',
    };
  }
  const retained = rootLines.filter(line => CURRENT_FRONTMATTER_KEYS.has(line.key));
  const metadata = legacy.map(line => `  ${line.raw}`);
  const body = content.slice(match[0].length);
  const candidateContent = [
    '---',
    ...retained.map(line => line.raw),
    'metadata:',
    ...metadata,
    `---${match[2]}${body}`,
  ].join('\n');
  return {
    state: 'pass', code: 'FRONTMATTER_NORMALIZED',
    movedKeys: legacy.map(line => line.key), candidateContent,
  };
}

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
  transformation?: unknown;
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeTextPreservingTerminalNewline(path: string, content: string): void {
  atomicWriteSync(path, content.endsWith('\n') ? content.slice(0, -1) : content);
}

function normalizeLineEndingsLike(baseline: string, candidate: string): string {
  const newline = baseline.includes('\r\n') ? '\r\n' : '\n';
  return candidate.replace(/\r?\n/g, newline);
}

function unifiedDiff(baseline: string, candidate: string): string {
  const before = baseline.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const after = candidate.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const output = ['--- baseline/SKILL.md', '+++ candidate/SKILL.md'];
  if (before.length * after.length > 1_000_000) {
    output.push(`@@ -1,${before.length} +1,${after.length} @@`);
    output.push(...before.map(line => `-${line}`), ...after.map(line => `+${line}`));
    return `${output.join('\n')}\n`;
  }
  const lengths = Array.from({ length: before.length + 1 }, () =>
    new Uint32Array(after.length + 1));
  for (let left = before.length - 1; left >= 0; left -= 1) {
    for (let right = after.length - 1; right >= 0; right -= 1) {
      lengths[left][right] = before[left] === after[right]
        ? lengths[left + 1][right + 1] + 1
        : Math.max(lengths[left + 1][right], lengths[left][right + 1]);
    }
  }
  const operations: Array<{ kind: 'equal' | 'delete' | 'insert'; line: string }> = [];
  let left = 0;
  let right = 0;
  while (left < before.length && right < after.length) {
    if (before[left] === after[right]) {
      operations.push({ kind: 'equal', line: before[left] });
      left += 1;
      right += 1;
    } else if (lengths[left + 1][right] >= lengths[left][right + 1]) {
      operations.push({ kind: 'delete', line: before[left] });
      left += 1;
    } else {
      operations.push({ kind: 'insert', line: after[right] });
      right += 1;
    }
  }
  while (left < before.length) operations.push({ kind: 'delete', line: before[left++] });
  while (right < after.length) operations.push({ kind: 'insert', line: after[right++] });

  let oldLine = 1;
  let newLine = 1;
  let index = 0;
  while (index < operations.length) {
    if (operations[index].kind === 'equal') {
      oldLine += 1;
      newLine += 1;
      index += 1;
      continue;
    }
    const oldStart = oldLine;
    const newStart = newLine;
    let oldCount = 0;
    let newCount = 0;
    const changed: string[] = [];
    while (index < operations.length && operations[index].kind !== 'equal') {
      const operation = operations[index];
      if (operation.kind === 'delete') {
        changed.push(`-${operation.line}`);
        oldCount += 1;
        oldLine += 1;
      } else {
        changed.push(`+${operation.line}`);
        newCount += 1;
        newLine += 1;
      }
      index += 1;
    }
    const oldRangeStart = oldCount === 0 ? oldStart - 1 : oldStart;
    const newRangeStart = newCount === 0 ? newStart - 1 : newStart;
    output.push(
      `@@ -${oldRangeStart},${oldCount} +${newRangeStart},${newCount} @@`,
      ...changed,
    );
  }
  return `${output.join('\n')}\n`;
}

function writeCandidateManifest(
  workspaceDir: string,
  manifest: Record<string, unknown>,
): void {
  atomicWriteSync(
    join(workspaceDir, 'candidate-manifest.json'),
    JSON.stringify(manifest, null, 2),
  );
}

export function validateSkillFile(path: string): CandidateValidation {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    return { state: 'unavailable', code: 'VALIDATOR_READ_FAILED', reason: String(error) };
  }
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { state: 'fail', code: 'MISSING_FRONTMATTER', reason: 'SKILL.md must start with YAML frontmatter.' };
  }
  const close = normalized.indexOf('\n---\n', 4);
  if (close < 0) {
    return { state: 'fail', code: 'MISSING_FRONTMATTER', reason: 'SKILL.md frontmatter is not closed.' };
  }
  const frontmatter = normalized.slice(4, close);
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
  const candidateContent = normalizeLineEndingsLike(baseline, options.candidateContent);
  const baselineHash = sha256(baseline);
  const candidateHash = sha256(candidateContent);
  if (baselineHash === candidateHash) {
    return {
      state: 'fail', code: 'MATERIALIZATION_UNCHANGED', baselineHash, candidateHash,
      reason: 'Candidate bytes are identical to the baseline.',
    };
  }

  const baselinePath = join(options.workspaceDir, 'baseline', 'SKILL.md');
  const candidatePath = join(options.workspaceDir, 'candidate', 'SKILL.md');
  writeTextPreservingTerminalNewline(baselinePath, baseline);
  writeTextPreservingTerminalNewline(candidatePath, candidateContent);
  writeTextPreservingTerminalNewline(
    join(options.workspaceDir, 'candidate.diff'),
    unifiedDiff(baseline, candidateContent),
  );
  const validation = options.validator(candidatePath);
  if (validation.state !== 'pass') {
    const result = {
      state: validation.state, code: validation.state === 'fail' ? 'INVALID_CANDIDATE' : validation.code,
      reason: validation.reason, baselineHash, candidateHash, validation,
    } as const;
    writeCandidateManifest(options.workspaceDir, {
      state: result.state, code: result.code,
      baseline_hash: baselineHash, candidate_hash: candidateHash,
      baseline_path: 'baseline/SKILL.md', candidate_path: 'candidate/SKILL.md',
      diff_path: 'candidate.diff', validation,
      transformation: options.transformation,
    });
    return result;
  }

  const result = {
    state: 'pass', code: 'CANDIDATE_MATERIALIZED', baselineHash, candidateHash, validation,
  } as const;
  writeCandidateManifest(options.workspaceDir, {
    state: result.state, code: result.code,
    baseline_hash: baselineHash, candidate_hash: candidateHash,
    baseline_path: 'baseline/SKILL.md', candidate_path: 'candidate/SKILL.md',
    diff_path: 'candidate.diff', validation,
    transformation: options.transformation,
  });
  return result;
}

export interface EvaluateValidationTransitionOptions {
  workspaceDir: string;
  validator: (skillDir: string) => CandidateValidation;
}

export type ValidationTransitionResult = GateResult & {
  baseline: CandidateValidation;
  candidate: CandidateValidation;
  sourceRevertRed: boolean;
  /**
   * Identity of the subject this verdict is ABOUT. Without it the record is unattributable:
   * two different candidates produced byte-identical evaluation artifacts (observed 2026-08-19 —
   * three candidates all hashing to 9340eaee..., each cited as evidence in its own review manifest
   * and hashed into its own consumer receipt, while distinguishing nothing).
   * An artifact offered as evidence ABOUT something must name that thing inside itself; if two
   * subjects can produce the same bytes, it is evidence about neither.
   */
  subject: ValidationSubject;
};

export interface ValidationSubject {
  workspace: string;
  baselinePath: string;
  candidatePath: string;
  /** sha256 of the actual bytes validated, or null when the file could not be read. */
  baselineHash: string | null;
  candidateHash: string | null;
}

function readSkillHash(skillDir: string): string | null {
  const path = join(skillDir, 'SKILL.md');
  if (!existsSync(path)) return null;
  try {
    return sha256(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function evaluateValidationTransition(
  options: EvaluateValidationTransitionOptions,
): ValidationTransitionResult {
  const baselineDir = join(options.workspaceDir, 'baseline');
  const candidateDir = join(options.workspaceDir, 'candidate');
  const baseline = options.validator(baselineDir);
  const candidate = options.validator(candidateDir);
  const subject: ValidationSubject = {
    workspace: options.workspaceDir,
    baselinePath: join('baseline', 'SKILL.md'),
    candidatePath: join('candidate', 'SKILL.md'),
    baselineHash: readSkillHash(baselineDir),
    candidateHash: readSkillHash(candidateDir),
  };
  let result: ValidationTransitionResult;
  if (baseline.state === 'unavailable' || candidate.state === 'unavailable') {
    result = {
      state: 'unavailable', code: 'VALIDATION_TRANSITION_UNAVAILABLE',
      reason: `baseline=${baseline.code}; candidate=${candidate.code}`,
      baseline, candidate, sourceRevertRed: false, subject,
    };
  } else if (candidate.state !== 'pass') {
    result = {
      state: 'fail', code: 'CANDIDATE_VALIDATION_FAILED',
      reason: candidate.reason ?? candidate.code,
      baseline, candidate, sourceRevertRed: false, subject,
    };
  } else if (baseline.state === 'fail') {
    result = {
      state: 'pass', code: 'VALIDATION_IMPROVED',
      baseline, candidate, sourceRevertRed: true, subject,
    };
  } else {
    result = {
      state: 'inconclusive', code: 'NO_VALIDATION_DELTA',
      reason: 'Both baseline and candidate pass the structural validator.',
      baseline, candidate, sourceRevertRed: false, subject,
    };
  }
  atomicWriteSync(join(options.workspaceDir, 'evaluation.json'), JSON.stringify({
    state: result.state,
    code: result.code,
    reason: result.reason,
    source_revert_red: result.sourceRevertRed,
    subject: {
      workspace: subject.workspace,
      baseline_path: subject.baselinePath,
      candidate_path: subject.candidatePath,
      baseline_hash: subject.baselineHash,
      candidate_hash: subject.candidateHash,
    },
    baseline,
    candidate,
  }, null, 2));
  return result;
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
