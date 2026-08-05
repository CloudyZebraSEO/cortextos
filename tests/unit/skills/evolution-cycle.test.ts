import { afterEach, describe, expect, it } from 'vitest';
import { runEvolutionCycle } from '../../../src/skills/evolution';
import { EVOLUTION_BUILD_FINGERPRINT } from '../../../src/skills/evolution/version';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'skill-cycle-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeTranscript(root: string): string {
  const path = join(root, 'transcript.jsonl');
  const records = [
    { type: 'assistant', message: { content: [{
      type: 'tool_use', id: 'heartbeat-call', name: 'Read',
      input: { path: 'skills/heartbeat/SKILL.md', expected_sha256: 'heartbeat-hash' },
    }] } },
    { type: 'user', message: { content: [{
      type: 'tool_result', tool_use_id: 'heartbeat-call', content: 'heartbeat instructions',
    }] } },
    { type: 'assistant', message: { content: [{
      type: 'tool_use', id: 'memory-call', name: 'Read',
      input: { path: 'skills/memory/SKILL.md', expected_sha256: 'memory-hash' },
    }] } },
    { type: 'user', message: { content: [{
      type: 'tool_result', tool_use_id: 'memory-call', content: 'memory instructions',
    }] } },
  ];
  writeFileSync(path, `${records.map(record => JSON.stringify(record)).join('\n')}\n`);
  return path;
}

const targets = [
  { skill: 'heartbeat', path: 'skills/heartbeat/SKILL.md', hash: 'heartbeat-hash' },
  { skill: 'memory', path: 'skills/memory/SKILL.md', hash: 'memory-hash' },
];

describe('continuous skill evolution cycle', () => {
  it('creates bounded candidate requests only after a discriminating run passes', async () => {
    const root = tempDir();
    const transcriptPath = writeTranscript(root);
    const result = await runEvolutionCycle({
      stateDir: join(root, 'state'), runId: 'cycle-1', runtime: 'claude',
      transcriptPath, targets,
      scoreEvidence: async target => target.skill === 'heartbeat'
        ? { state: 'pass', vector: { trigger: 10, output: 6 } }
        : { state: 'pass', vector: { trigger: 7, output: 9 } },
      shouldCreateCandidate: observation => observation.skill === 'heartbeat',
    });

    expect(result).toMatchObject({ state: 'pass', code: 'EVOLUTION_CYCLE_RECORDED' });
    expect(result.buildFingerprint).toBe(EVOLUTION_BUILD_FINGERPRINT);
    expect(result.runGate).toMatchObject({ state: 'pass', code: 'DISCRIMINATING_RUN' });
    expect(result.candidateRequests).toEqual([
      { skill: 'heartbeat', targetHash: 'heartbeat-hash', reason: 'triggered' },
    ]);
    const artifact = JSON.parse(readFileSync(join(root, 'state', 'runs', 'cycle-1.json'), 'utf8'));
    expect(artifact.targets[0].evidence).toMatchObject({ callId: 'heartbeat-call' });
    expect(artifact.targets[1].evidence).toMatchObject({ callId: 'memory-call' });
  });

  it('records but does not trigger candidates when every skill scores identically', async () => {
    const root = tempDir();
    const transcriptPath = writeTranscript(root);
    const result = await runEvolutionCycle({
      stateDir: join(root, 'state'), runId: 'cycle-identical', runtime: 'claude',
      transcriptPath, targets,
      scoreEvidence: async () => ({ state: 'pass', vector: { trigger: 10, output: 7 } }),
      shouldCreateCandidate: () => true,
    });

    expect(result.runGate).toMatchObject({ state: 'fail', code: 'NON_DISCRIMINATING_RUN' });
    expect(result.candidateRequests).toEqual([]);
    expect(JSON.parse(readFileSync(join(root, 'state', 'cursor.json'), 'utf8')))
      .toMatchObject({ transcript: transcriptPath });
  });

  it('makes scorer failure unavailable rather than fabricating a score', async () => {
    const root = tempDir();
    const result = await runEvolutionCycle({
      stateDir: join(root, 'state'), runId: 'cycle-offline', runtime: 'claude',
      transcriptPath: writeTranscript(root), targets,
      scoreEvidence: async target => {
        if (target.skill === 'heartbeat') throw new Error('judge offline');
        return { state: 'pass', vector: { trigger: 7, output: 9 } };
      },
      shouldCreateCandidate: () => true,
    });

    expect(result.observations[0]).toMatchObject({
      skill: 'heartbeat', state: 'unavailable', reason: 'judge offline',
    });
    expect(result.runGate).toMatchObject({ state: 'unavailable', code: 'SCORE_READER_UNAVAILABLE' });
    expect(result.candidateRequests).toEqual([]);
  });

  it('refuses to reuse a cursor from a different transcript', async () => {
    const root = tempDir();
    const stateDir = join(root, 'state');
    const firstTranscript = writeTranscript(root);
    await runEvolutionCycle({
      stateDir, runId: 'cycle-first', runtime: 'claude', transcriptPath: firstTranscript, targets,
      scoreEvidence: async target => ({ state: 'pass', vector: { score: target.skill === 'heartbeat' ? 1 : 2 } }),
      shouldCreateCandidate: () => false,
    });
    const secondTranscript = join(root, 'other.jsonl');
    writeFileSync(secondTranscript, '{}\n');

    const result = await runEvolutionCycle({
      stateDir, runId: 'cycle-wrong-source', runtime: 'claude', transcriptPath: secondTranscript, targets,
      scoreEvidence: async () => ({ state: 'pass', vector: { score: 1 } }),
      shouldCreateCandidate: () => false,
    });

    expect(result).toMatchObject({ state: 'unavailable', code: 'CURSOR_SOURCE_MISMATCH' });
  });

  it('replays an artifact after cursor loss without invoking the scorer again', async () => {
    const root = tempDir();
    const stateDir = join(root, 'state');
    const transcriptPath = writeTranscript(root);
    let scoreCalls = 0;
    const options = {
      stateDir, runId: 'cycle-replay', runtime: 'claude' as const, transcriptPath, targets,
      scoreEvidence: async (target: (typeof targets)[number]) => {
        scoreCalls += 1;
        return { state: 'pass' as const, vector: { score: target.skill === 'heartbeat' ? 1 : 2 } };
      },
      shouldCreateCandidate: () => false,
    };
    await runEvolutionCycle(options);
    expect(scoreCalls).toBe(2);
    rmSync(join(stateDir, 'cursor.json'));

    const replay = await runEvolutionCycle({
      ...options,
      scoreEvidence: async () => { throw new Error('must not be called during replay'); },
    });

    expect(replay.replayed).toBe(true);
    expect(scoreCalls).toBe(2);
    expect(JSON.parse(readFileSync(join(stateDir, 'cursor.json'), 'utf8')))
      .toEqual({ transcript: transcriptPath, offset: replay.endOffset });
  });

  it('refuses to replay a run artifact from a different build fingerprint', async () => {
    const root = tempDir();
    const stateDir = join(root, 'state');
    const transcriptPath = writeTranscript(root);
    const options = {
      stateDir, runId: 'cycle-stale-build', runtime: 'claude' as const, transcriptPath, targets,
      scoreEvidence: async (target: (typeof targets)[number]) => ({
        state: 'pass' as const, vector: { score: target.skill === 'heartbeat' ? 1 : 2 },
      }),
      shouldCreateCandidate: () => false,
    };
    await runEvolutionCycle(options);
    const runPath = join(stateDir, 'runs', 'cycle-stale-build.json');
    const artifact = JSON.parse(readFileSync(runPath, 'utf8'));
    artifact.buildFingerprint = 'stale-build';
    writeFileSync(runPath, JSON.stringify(artifact));

    const replay = await runEvolutionCycle(options);
    expect(replay).toMatchObject({
      state: 'unavailable', code: 'RUN_BUILD_MISMATCH',
      buildFingerprint: EVOLUTION_BUILD_FINGERPRINT,
    });
  });
});
