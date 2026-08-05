import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateSkillScoreRun,
  extractSkillEvidence,
  materializeCandidate,
  commitRunAndCursor,
  validateSkillFile,
  runExternalSkillValidator,
  normalizeSkillFrontmatter,
} from '../../../src/skills/evolution';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { homedir } from 'os';
import { join } from 'path';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('skill evolution evidence attribution', () => {
  it('does not turn a requested skill label into evidence', () => {
    const records = [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'No skill was opened.' }] } },
    ];

    const first = extractSkillEvidence({
      runtime: 'claude', records, targetPath: 'skills/heartbeat/SKILL.md', targetHash: 'hash-a',
    });
    const second = extractSkillEvidence({
      runtime: 'claude', records, targetPath: 'skills/memory/SKILL.md', targetHash: 'hash-b',
    });

    expect(first).toMatchObject({ state: 'fail', code: 'NO_SKILL_EVIDENCE' });
    expect(second).toMatchObject({ state: 'fail', code: 'NO_SKILL_EVIDENCE' });
  });

  it('attributes a Claude tool call/result span only to its exact path and hash', () => {
    const records = [
      { type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'call-1', name: 'Read',
        input: { path: 'skills/heartbeat/SKILL.md', expected_sha256: 'hash-heartbeat' },
      }] } },
      { type: 'user', message: { content: [{
        type: 'tool_result', tool_use_id: 'call-1', content: 'heartbeat instructions',
      }] } },
    ];

    const hit = extractSkillEvidence({
      runtime: 'claude', records, targetPath: 'skills/heartbeat/SKILL.md', targetHash: 'hash-heartbeat',
    });
    const miss = extractSkillEvidence({
      runtime: 'claude', records, targetPath: 'skills/memory/SKILL.md', targetHash: 'hash-memory',
    });

    expect(hit).toMatchObject({ state: 'pass', callId: 'call-1', startRecord: 0, endRecord: 1 });
    expect(hit.events.map(event => event.kind)).toEqual(['tool_call', 'tool_result']);
    expect(miss).toMatchObject({ state: 'fail', code: 'NO_SKILL_EVIDENCE' });
  });

  it('attributes a Codex custom tool call/output span by call_id', () => {
    const records = [
      { type: 'response_item', payload: {
        type: 'custom_tool_call', call_id: 'codex-1', name: 'read_file',
        input: JSON.stringify({ path: 'skills/memory/SKILL.md', expected_sha256: 'hash-memory' }),
      } },
      { type: 'response_item', payload: {
        type: 'custom_tool_call_output', call_id: 'codex-1', output: 'memory instructions',
      } },
    ];

    expect(extractSkillEvidence({
      runtime: 'codex', records, targetPath: 'skills/memory/SKILL.md', targetHash: 'hash-memory',
    })).toMatchObject({ state: 'pass', callId: 'codex-1', startRecord: 0, endRecord: 1 });
  });
});

describe('skill evolution four-state discrimination gate', () => {
  it('fails a complete run whose skill score vectors are all identical', () => {
    const result = evaluateSkillScoreRun([
      { skill: 'heartbeat', state: 'pass', vector: { trigger: 10, evidence: 8, output: 9 } },
      { skill: 'memory', state: 'pass', vector: { trigger: 10, evidence: 8, output: 9 } },
    ]);

    expect(result).toMatchObject({ state: 'fail', code: 'NON_DISCRIMINATING_RUN' });
  });

  it('passes only when complete observations differ by skill', () => {
    const result = evaluateSkillScoreRun([
      { skill: 'heartbeat', state: 'pass', vector: { trigger: 10, evidence: 8, output: 9 } },
      { skill: 'memory', state: 'pass', vector: { trigger: 7, evidence: 10, output: 8 } },
    ]);

    expect(result).toMatchObject({ state: 'pass', code: 'DISCRIMINATING_RUN' });
  });

  it('reports a dead reader as UNAVAILABLE instead of identical data', () => {
    const result = evaluateSkillScoreRun([
      { skill: 'heartbeat', state: 'unavailable', reason: 'reader returned null' },
      { skill: 'memory', state: 'unavailable', reason: 'reader returned null' },
    ]);

    expect(result).toMatchObject({ state: 'unavailable', code: 'SCORE_READER_UNAVAILABLE' });
  });
});

describe('skill evolution candidate workspace', () => {
  const baseline = `---\nname: example\ndescription: Baseline skill\n---\n\n# Baseline\n`;
  const candidate = `---\nname: example\ndescription: Improved skill\n---\n\n# Improved\n\nUse concrete evidence.\n`;

  it('retains the baseline and atomically materializes changed candidate bytes', () => {
    const root = tempDir('skill-candidate-');
    const source = join(root, 'source', 'SKILL.md');
    const workspace = join(root, 'workspace');
    mkdirSync(join(root, 'source'));
    writeFileSync(source, baseline);

    const result = materializeCandidate({
      sourcePath: source, candidateContent: candidate, workspaceDir: workspace,
      validator: validateSkillFile,
    });

    expect(result).toMatchObject({ state: 'pass', code: 'CANDIDATE_MATERIALIZED' });
    expect(readFileSync(join(workspace, 'baseline', 'SKILL.md'), 'utf8')).toBe(baseline);
    expect(readFileSync(join(workspace, 'candidate', 'SKILL.md'), 'utf8')).toBe(candidate);
    expect(result.baselineHash).not.toBe(result.candidateHash);
    expect(readFileSync(join(workspace, 'candidate.diff'), 'utf8')).toContain('-description: Baseline skill');
    expect(readFileSync(join(workspace, 'candidate.diff'), 'utf8')).toContain('+description: Improved skill');
    expect(JSON.parse(readFileSync(join(workspace, 'candidate-manifest.json'), 'utf8')))
      .toMatchObject({
        state: 'pass', code: 'CANDIDATE_MATERIALIZED',
        baseline_hash: result.baselineHash, candidate_hash: result.candidateHash,
        validation: { state: 'pass', code: 'VALID_SKILL' },
      });
  });

  it('rejects an invalid candidate through the real skill validator', () => {
    const root = tempDir('skill-invalid-');
    const source = join(root, 'SKILL.md');
    writeFileSync(source, baseline);

    const result = materializeCandidate({
      sourcePath: source,
      candidateContent: '# Missing frontmatter\n',
      workspaceDir: join(root, 'workspace'),
      validator: validateSkillFile,
    });

    expect(result).toMatchObject({ state: 'fail', code: 'INVALID_CANDIDATE' });
    expect(result.validation).toMatchObject({ state: 'fail', code: 'MISSING_FRONTMATTER' });
    expect(JSON.parse(readFileSync(join(root, 'workspace', 'candidate-manifest.json'), 'utf8')))
      .toMatchObject({
        state: 'fail', code: 'INVALID_CANDIDATE',
        validation: { state: 'fail', code: 'MISSING_FRONTMATTER' },
      });
  });

  it('validates a structurally valid CRLF skill instead of treating Windows newlines as missing frontmatter', () => {
    const root = tempDir('skill-crlf-validator-');
    const path = join(root, 'SKILL.md');
    writeFileSync(path, baseline.replace(/\n/g, '\r\n'));
    expect(validateSkillFile(path)).toMatchObject({ state: 'pass', code: 'VALID_SKILL' });
  });

  it('preserves baseline line endings so a behavioral diff does not become an all-file rewrite', () => {
    const root = tempDir('skill-line-endings-');
    const source = join(root, 'SKILL.md');
    const workspace = join(root, 'workspace');
    const crlfBaseline = baseline.replace(/\n/g, '\r\n');
    writeFileSync(source, crlfBaseline);
    const result = materializeCandidate({
      sourcePath: source,
      candidateContent: candidate,
      workspaceDir: workspace,
      validator: validateSkillFile,
    });

    expect(result.state).toBe('pass');
    const written = readFileSync(join(workspace, 'candidate', 'SKILL.md'), 'utf8');
    expect(written).toContain('\r\n');
    expect(written.replace(/\r\n/g, '\n')).toBe(candidate);
    const diff = readFileSync(join(workspace, 'candidate.diff'), 'utf8');
    expect(diff).not.toContain('\r');
    expect(diff.split('\n').filter(Boolean).every(line => !/[ \t]+$/.test(line))).toBe(true);
    expect((diff.match(/^-name:/gm) ?? [])).toHaveLength(0);
    expect(diff).toContain('-description: Baseline skill');
    expect(diff).toContain('+description: Improved skill');
  });

  it('invokes the shipped skill-creator validator and preserves its rejection reason', () => {
    const root = tempDir('skill-real-validator-');
    writeFileSync(join(root, 'SKILL.md'), `---\nname: bad_name\ndescription: Invalid name\n---\n`);
    const validatorScript = join(
      homedir(), '.codex', 'skills', '.system', 'skill-creator', 'scripts', 'quick_validate.py',
    );

    const result = runExternalSkillValidator({
      pythonExecutable: 'python', validatorScript, skillDir: root, timeoutMs: 10_000,
    });

    expect(result).toMatchObject({ state: 'fail', code: 'EXTERNAL_VALIDATION_FAILED', exitCode: 1 });
    expect(result.output).toContain('should be hyphen-case');
  });

  it('classifies a validator that cannot launch as UNAVAILABLE', () => {
    const root = tempDir('skill-validator-unavailable-');
    const result = runExternalSkillValidator({
      pythonExecutable: join(root, 'missing-python.exe'),
      validatorScript: join(root, 'missing-validator.py'), skillDir: root, timeoutMs: 1000,
    });

    expect(result).toMatchObject({ state: 'unavailable', code: 'EXTERNAL_VALIDATOR_UNAVAILABLE' });
  });

  it('fails when candidate bytes are identical to the baseline', () => {
    const root = tempDir('skill-identical-');
    const source = join(root, 'SKILL.md');
    writeFileSync(source, baseline);

    expect(materializeCandidate({
      sourcePath: source, candidateContent: baseline, workspaceDir: join(root, 'workspace'),
      validator: validateSkillFile,
    })).toMatchObject({ state: 'fail', code: 'MATERIALIZATION_UNCHANGED' });
  });

  it('creates a current-standard candidate by moving legacy root keys under metadata', () => {
    const legacy = `---\nname: example\ndescription: Example skill\ncreated: 2026-07-18\ncreated_by: auto\ntrigger: "Use for examples"\nstatus: draft\n---\n\n# Example\n`;
    const result = normalizeSkillFrontmatter(legacy);

    expect(result).toMatchObject({
      state: 'pass', code: 'FRONTMATTER_NORMALIZED',
      movedKeys: ['created', 'created_by', 'trigger', 'status'],
    });
    expect(result.candidateContent).toContain(
      'metadata:\n  created: 2026-07-18\n  created_by: auto\n  trigger: "Use for examples"\n  status: draft',
    );
    expect(result.candidateContent).toContain('\n---\n\n# Example\n');
  });

  it('does not fabricate a change for already-current frontmatter', () => {
    expect(normalizeSkillFrontmatter(baseline)).toMatchObject({
      state: 'fail', code: 'FRONTMATTER_ALREADY_CURRENT', movedKeys: [],
    });
  });

  it('returns INCONCLUSIVE instead of rewriting an existing metadata structure', () => {
    const existing = `---\nname: example\ndescription: Example\nmetadata:\n  owner: codex\nlegacy: value\n---\n`;
    expect(normalizeSkillFrontmatter(existing)).toMatchObject({
      state: 'inconclusive', code: 'EXISTING_METADATA_REQUIRES_YAML_PARSER',
    });
  });
});

describe('skill evolution cursor transaction', () => {
  it('writes the immutable run artifact before advancing the cursor and safely replays', () => {
    const stateDir = tempDir('skill-state-');
    expect(() => commitRunAndCursor({
      stateDir, runId: 'run-1', cursor: { offset: 42 }, artifact: { score: 37 },
      afterArtifact: () => { throw new Error('simulated crash'); },
    })).toThrow('simulated crash');

    expect(existsSync(join(stateDir, 'runs', 'run-1.json'))).toBe(true);
    expect(existsSync(join(stateDir, 'cursor.json'))).toBe(false);

    const replay = commitRunAndCursor({
      stateDir, runId: 'run-1', cursor: { offset: 42 }, artifact: { score: 37 },
    });
    expect(replay).toMatchObject({ state: 'pass', replayed: true });
    expect(JSON.parse(readFileSync(join(stateDir, 'cursor.json'), 'utf8'))).toEqual({ offset: 42 });
  });

  it('never resolves state through ambient CTX_ROOT', () => {
    const supplied = tempDir('skill-supplied-');
    const sentinel = tempDir('skill-live-sentinel-');
    const previous = process.env.CTX_ROOT;
    process.env.CTX_ROOT = sentinel;
    try {
      commitRunAndCursor({
        stateDir: supplied, runId: 'run-contained', cursor: { offset: 7 }, artifact: { ok: true },
      });
      expect(existsSync(join(supplied, 'runs', 'run-contained.json'))).toBe(true);
      expect(existsSync(join(sentinel, 'runs'))).toBe(false);
      expect(existsSync(join(sentinel, 'cursor.json'))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CTX_ROOT;
      else process.env.CTX_ROOT = previous;
    }
  });
});
