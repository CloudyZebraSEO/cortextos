import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';

const ROOT = join(__dirname, '..', '..', '..');
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const entry = join(ROOT, 'src', 'cli', 'index.ts');
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'skill-evolution-cli-'));
  dirs.push(dir);
  return dir;
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [tsxCli, entry, 'bus', 'skill-evolution', ...args], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('skill evolution real CLI boundary', () => {
  it('fails loudly when a deployed adapter expects a stale build fingerprint', () => {
    const stale = runCli(['fingerprint', '--expected', 'stale-build']);
    expect(stale.status).toBe(1);
    expect(JSON.parse(stale.stdout)).toMatchObject({
      state: 'fail', code: 'BUILD_FINGERPRINT_MISMATCH', expected: 'stale-build',
    });

    const current = runCli([
      'fingerprint', '--expected', 'hermes-skill-evolution-v2-2026-08-05',
    ]);
    expect(current.status, current.stderr).toBe(0);
    expect(JSON.parse(current.stdout)).toMatchObject({
      state: 'pass', code: 'BUILD_FINGERPRINT_MATCH', protocol_version: '2.0.0',
    });
  });

  it('scores one actual skill and persists its build-bound vector', () => {
    const root = tempDir();
    const artifact = join(root, 'score.json');
    const skillFile = join(ROOT, 'tests', 'fixtures', 'skill-specimens', 'good', 'SKILL.md');
    const result = runCli([
      'score', '--skill-file', skillFile, '--artifact', artifact,
      '--evaluator-version', 'structural-v1',
    ]);
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({
      state: 'pass', code: 'SKILL_STRUCTURAL_SCORE_RECORDED',
      build_fingerprint: 'hermes-skill-evolution-v2-2026-08-05',
      score: { aggregateScore: 50 },
    });
    expect(JSON.parse(readFileSync(artifact, 'utf8'))).toEqual(output);
  });

  it('persists a behavioural structural delta from actual baseline and candidate bytes', () => {
    const root = tempDir();
    const baseline = join(ROOT, 'tests', 'fixtures', 'skill-specimens', 'near-miss', 'SKILL.md');
    const candidate = join(root, 'SKILL.md');
    const artifact = join(root, 'transition.json');
    const content = readFileSync(baseline, 'utf8').replace(
      /\*\*Verify the notification was sent:\*\*[\s\S]*?An exit code of `0` confirms the notification was delivered to the owner\./,
      '**Verify consumer-side receipt, not delivery by exit code:**\n\n```bash\ncortextos bus check-receipt "$OWNER" "$MESSAGE_ID"\n```\n\nThe send exit code proves only sender acceptance. Require the consumer-side receipt before claiming delivery.',
    );
    expect(content).not.toEqual(readFileSync(baseline, 'utf8'));
    writeFileSync(candidate, content);

    const result = runCli([
      'evaluate-structural', '--baseline', baseline, '--candidate', candidate,
      '--artifact', artifact, '--evaluator-version', 'structural-v1',
    ]);
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({
      state: 'pass', code: 'STRUCTURAL_TRANSITION_IMPROVED', aggregate_delta: 5,
      changed_dimensions: ['verification_discipline', 'evidence_discipline'],
      baseline: { score: { aggregateScore: 17 } },
      candidate: { score: { aggregateScore: 22 } },
    });
    expect(output.baseline.hash).not.toBe(output.candidate.hash);
    expect(output.limitation).toContain('independent review');
    expect(JSON.parse(readFileSync(artifact, 'utf8'))).toEqual(output);
  });

  it('collects exact evidence and commits the explicit cursor through the real CLI', () => {
    const root = tempDir();
    const transcript = join(root, 'transcript.jsonl');
    const stateDir = join(root, 'state');
    const records = [
      { type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'call-1', name: 'Read',
        input: { path: 'skills/memory/SKILL.md', expected_sha256: 'abc123' },
      }] } },
      { type: 'user', message: { content: [{
        type: 'tool_result', tool_use_id: 'call-1', content: 'instructions',
      }] } },
    ];
    writeFileSync(transcript, `${records.map(record => JSON.stringify(record)).join('\n')}\n`);

    const result = runCli([
      'evidence', '--runtime', 'claude', '--transcript', transcript,
      '--target-path', 'skills/memory/SKILL.md', '--target-hash', 'abc123',
      '--state-dir', stateDir, '--run-id', 'cli-run-1',
    ]);

    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.evidence).toMatchObject({ state: 'pass', callId: 'call-1' });
    expect(JSON.parse(readFileSync(join(stateDir, 'cursor.json'), 'utf8')).offset)
      .toBe(Buffer.byteLength(readFileSync(transcript)));
  });

  it('returns nonzero when a same-day run is non-discriminating', () => {
    const root = tempDir();
    const observations = join(root, 'observations.json');
    writeFileSync(observations, JSON.stringify([
      { skill: 'heartbeat', state: 'pass', vector: { trigger: 10, output: 7 } },
      { skill: 'memory', state: 'pass', vector: { trigger: 10, output: 7 } },
    ]));

    const result = runCli(['discriminate', '--observations', observations]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: 'fail', code: 'NON_DISCRIMINATING_RUN',
    });
  });

  it('persists a real three-specimen discrimination artifact through the CLI', () => {
    const root = tempDir();
    const artifact = join(root, 'structural-control.json');
    const fixtures = join(ROOT, 'tests', 'fixtures', 'skill-specimens');

    const result = runCli([
      'structural-control', '--fixture-root', fixtures,
      '--artifact', artifact, '--evaluator-version', 'structural-v1',
    ]);

    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({
      state: 'pass', code: 'STRUCTURAL_CONTROL_PASSED',
      evaluator: { id: 'deterministic-structural', version: 'structural-v1' },
      ordering: {
        state: 'pass',
        observed: [
          { specimen: 'bad', score: 8 },
          { specimen: 'near-miss', score: 17 },
          { specimen: 'good', score: 50 },
        ],
      },
    });
    expect(JSON.parse(readFileSync(artifact, 'utf8'))).toEqual(output);
  });

  it('reports an unavailable control loudly when fixture input cannot be read', () => {
    const root = tempDir();
    const result = runCli([
      'structural-control', '--fixture-root', join(root, 'missing'),
      '--artifact', join(root, 'never-written.json'), '--evaluator-version', 'structural-v1',
    ]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: 'unavailable', code: 'STRUCTURAL_CONTROL_UNAVAILABLE',
    });
  });

  it('materializes and invokes the shipped validator through the real CLI', () => {
    const root = tempDir();
    const source = join(root, 'baseline.md');
    const candidate = join(root, 'candidate.md');
    const workspace = join(root, 'workspace');
    const validator = join(
      homedir(), '.codex', 'skills', '.system', 'skill-creator', 'scripts', 'quick_validate.py',
    );
    writeFileSync(source, `---\nname: example\ndescription: Baseline\n---\n\n# Baseline\n`);
    writeFileSync(candidate, `---\nname: example\ndescription: Improved\n---\n\n# Improved\n`);

    const result = runCli([
      'materialize', '--source', source, '--candidate', candidate,
      '--workspace', workspace, '--validator', validator,
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: 'pass', code: 'CANDIDATE_MATERIALIZED',
      validation: { state: 'pass', code: 'EXTERNAL_VALIDATION_PASSED' },
    });
  });

  it('normalizes legacy frontmatter into an isolated validated candidate', () => {
    const root = tempDir();
    const source = join(root, 'SKILL.md');
    const workspace = join(root, 'workspace');
    const validator = join(
      homedir(), '.codex', 'skills', '.system', 'skill-creator', 'scripts', 'quick_validate.py',
    );
    writeFileSync(source, `---\nname: legacy-skill\ndescription: Legacy\ncreated: 2026-07-18\nstatus: draft\n---\n\n# Legacy\n`);

    const result = runCli([
      'normalize-frontmatter', '--source', source,
      '--workspace', workspace, '--validator', validator,
    ]);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: 'pass', code: 'CANDIDATE_MATERIALIZED',
      normalization: { state: 'pass', movedKeys: ['created', 'status'] },
      validation: { state: 'pass', code: 'EXTERNAL_VALIDATION_PASSED' },
    });
    expect(JSON.parse(readFileSync(join(workspace, 'candidate-manifest.json'), 'utf8')))
      .toMatchObject({ transformation: { movedKeys: ['created', 'status'] } });
    expect(readFileSync(join(workspace, 'candidate-manifest.json'), 'utf8'))
      .not.toContain('candidateContent');

    const evaluation = runCli([
      'evaluate-validation', '--workspace', workspace, '--validator', validator,
    ]);
    expect(evaluation.status, evaluation.stderr).toBe(0);
    expect(JSON.parse(evaluation.stdout)).toMatchObject({
      state: 'pass', code: 'VALIDATION_IMPROVED', sourceRevertRed: true,
      baseline: { state: 'fail', code: 'EXTERNAL_VALIDATION_FAILED' },
      candidate: { state: 'pass', code: 'EXTERNAL_VALIDATION_PASSED' },
    });
    expect(JSON.parse(readFileSync(join(workspace, 'evaluation.json'), 'utf8')))
      .toMatchObject({ state: 'pass', source_revert_red: true });
  });
});
