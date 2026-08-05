import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  loadStructuralControlArtifact,
  runStructuralSpecimenControl,
} from '../../../src/skills/evolution/structural-control';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('durable structural specimen control', () => {
  it('records exact distinct vectors and the honest ordinal limit', () => {
    const outputDir = mkdtempSync(join(tmpdir(), 'structural-control-'));
    dirs.push(outputDir);
    const artifactPath = join(outputDir, 'run.json');
    const result = runStructuralSpecimenControl({
      fixtureRoot: join(__dirname, '..', '..', 'fixtures', 'skill-specimens'),
      artifactPath,
      evaluatorVersion: 'structural-v1',
      now: new Date('2026-08-05T14:45:00.000Z'),
    });

    expect(result).toMatchObject({
      state: 'pass',
      code: 'STRUCTURAL_CONTROL_PASSED',
      evaluator: { id: 'deterministic-structural', version: 'structural-v1' },
      ordering: { state: 'pass' },
      length_control: { ok: true },
    });
    const totals = result.specimens.map(item => item.score.aggregateScore);
    expect(totals[0]).toBeLessThan(totals[1] as number);
    expect(totals[1]).toBeLessThan(totals[2] as number);
    expect(new Set(totals).size).toBe(3);
    expect(result.specimens.map(item => item.score_provenance.field))
      .toEqual(['aggregate_score', 'aggregate_score', 'aggregate_score']);
    expect(result.specimens[0].metrics.bytes).toBeGreaterThan(result.specimens[2].metrics.bytes);
    expect(result.limitation).toContain('does not establish absolute calibration');

    const persisted = JSON.parse(readFileSync(artifactPath, 'utf8'));
    expect(persisted).toEqual(result);
    expect(persisted.specimens.every((item: any) => item.score_provenance.field === 'aggregate_score'))
      .toBe(true);
    expect(loadStructuralControlArtifact(artifactPath)).toMatchObject({
      state: 'pass', code: 'STRUCTURAL_ARTIFACT_LOADED', artifact: result,
    });
  });

  it('loads a pre-fix-shaped persisted score as INCONCLUSIVE, never as trusted numbers', () => {
    const outputDir = mkdtempSync(join(tmpdir(), 'structural-control-legacy-'));
    dirs.push(outputDir);
    const artifactPath = join(outputDir, 'legacy.json');
    const currentPath = join(outputDir, 'current.json');
    runStructuralSpecimenControl({
      fixtureRoot: join(__dirname, '..', '..', 'fixtures', 'skill-specimens'),
      artifactPath: currentPath,
      evaluatorVersion: 'structural-v1',
    });
    const legacy = JSON.parse(readFileSync(currentPath, 'utf8'));
    for (const specimen of legacy.specimens) delete specimen.score_provenance;
    writeFileSync(artifactPath, JSON.stringify(legacy));

    const loaded = loadStructuralControlArtifact(artifactPath);
    expect(loaded).toMatchObject({
      state: 'inconclusive', code: 'STRUCTURAL_ARTIFACT_PROVENANCE_MISSING',
    });
    expect(loaded).not.toHaveProperty('artifact');
  });

  it('reports malformed persisted state as unavailable rather than an empty healthy artifact', () => {
    const outputDir = mkdtempSync(join(tmpdir(), 'structural-control-corrupt-'));
    dirs.push(outputDir);
    const artifactPath = join(outputDir, 'corrupt.json');
    writeFileSync(artifactPath, '{broken');
    expect(loadStructuralControlArtifact(artifactPath)).toMatchObject({
      state: 'unavailable', code: 'STRUCTURAL_ARTIFACT_UNAVAILABLE',
    });
  });
});
