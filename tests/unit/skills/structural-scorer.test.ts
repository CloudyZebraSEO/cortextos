import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { scoreSkillStructure } from '../../../src/skills/evolution/structural-scorer';
import { judgeOrdering, readAggregateScore, type SpecimenName } from '../../../src/skills/evolution/specimen-control';

const fixtureRoot = join(__dirname, '..', '..', 'fixtures', 'skill-specimens');
const names: SpecimenName[] = ['bad', 'near-miss', 'good'];

describe('real structural scorer specimen control', () => {
  it('produces three distinct scores in strict quality order from artifact bytes', () => {
    const scored = names.map(specimen => {
      const content = readFileSync(join(fixtureRoot, specimen, 'SKILL.md'), 'utf8');
      const result = scoreSkillStructure(content);
      expect(result.state).toBe('pass');
      return readAggregateScore(specimen, { aggregate_score: result.aggregateScore });
    });

    expect(judgeOrdering(scored)).toMatchObject({ state: 'pass' });
    expect(new Set(scored.map(item => item.aggregateScore)).size).toBe(3);
  });

  it('ranks the deliberately longest bad specimen below the shortest good specimen', () => {
    const bad = readFileSync(join(fixtureRoot, 'bad', 'SKILL.md'), 'utf8');
    const good = readFileSync(join(fixtureRoot, 'good', 'SKILL.md'), 'utf8');
    expect(Buffer.byteLength(bad)).toBeGreaterThan(Buffer.byteLength(good));
    expect(scoreSkillStructure(bad).aggregateScore)
      .toBeLessThan(scoreSkillStructure(good).aggregateScore);
  });

  it('returns typed evidence for every scored dimension', () => {
    const good = readFileSync(join(fixtureRoot, 'good', 'SKILL.md'), 'utf8');
    const result = scoreSkillStructure(good);
    expect(result.vector).toEqual({
      trigger_specificity: 10,
      verification_discipline: 10,
      failure_handling: 10,
      completion_contract: 10,
      evidence_discipline: 10,
    });
    expect(result.evidence.verification_discipline.length).toBeGreaterThan(0);
  });

  it('fails loudly on a skill whose frontmatter cannot be read', () => {
    expect(scoreSkillStructure('# no frontmatter\n')).toMatchObject({
      state: 'fail', code: 'STRUCTURAL_SCORE_INVALID_SKILL', aggregateScore: null,
    });
  });
});
