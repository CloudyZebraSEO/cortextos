import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { validateSkillFile } from '../../../src/skills/evolution/candidate';

const ROOT = join(__dirname, '..', '..', '..');
const manifestPath = join(ROOT, 'reports', 'hermes-skill-pipeline', 'rollout-manifest.json');
const adapterPaths = [
  join(ROOT, 'templates', 'agent', '.claude', 'skills', 'skill-evolution', 'SKILL.md'),
  join(ROOT, 'templates', 'agent-codex', 'plugins', 'cortextos-agent-skills', 'skills', 'skill-evolution', 'SKILL.md'),
  join(ROOT, 'templates', 'analyst', '.claude', 'skills', 'skill-evolution', 'SKILL.md'),
  join(ROOT, 'templates', 'orchestrator', '.claude', 'skills', 'skill-evolution', 'SKILL.md'),
];

describe('skill evolution exact rollout', () => {
  it('targets exactly the six functioning agents with unique schedules', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    expect(manifest.agents.map((item: { agent: string }) => item.agent).sort()).toEqual([
      'atlas', 'aurex', 'codex', 'oracle', 'scout', 'scribe',
    ]);
    expect(manifest.excluded.sort()).toEqual(['designer', 'viral']);
    expect(new Set(manifest.agents.map((item: { schedule: string }) => item.schedule)).size).toBe(6);
    expect(manifest.acceptance.executed).toContain('fingerprinted run artifact from each named agent');
  });

  it('ships byte-identical, structurally valid thin adapters to every template type', () => {
    const contents = adapterPaths.map(path => readFileSync(path, 'utf8'));
    expect(new Set(contents).size).toBe(1);
    for (const path of adapterPaths) {
      expect(validateSkillFile(path)).toMatchObject({ state: 'pass' });
    }
    const adapter = contents[0];
    expect(adapter).toContain('hermes-skill-evolution-v2-2026-08-05');
    expect(adapter).toContain('NON_DISCRIMINATING_RUN');
    expect(adapter).toMatch(/Only the named\s+consumer may run `review-receive`/);
    expect(adapter).toContain('Promotion is a separate reviewed transition requiring explicit human approval');
    expect(adapter).not.toContain('grade-transcript.mjs');
  });

  it('pins every configured agent to a template that contains the adapter', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const covered = new Set(manifest.templates);
    for (const target of manifest.agents) expect(covered.has(target.template)).toBe(true);
    expect(covered).toEqual(new Set(['agent', 'agent-codex', 'analyst', 'orchestrator']));
  });
});
