import { afterEach, describe, expect, it } from 'vitest';
import { collectJsonlRecords } from '../../../src/skills/evolution';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'skill-jsonl-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('skill evolution streaming transcript collector', () => {
  it('advances only through complete newline-terminated records', async () => {
    const path = join(tempDir(), 'rollout.jsonl');
    const first = `${JSON.stringify({ id: 1 })}\n${JSON.stringify({ id: 2 })}\n`;
    writeFileSync(path, `${first}{"id":`);

    const initial = await collectJsonlRecords({ transcriptPath: path, startOffset: 0 });
    expect(initial).toMatchObject({ state: 'pass', code: 'TRANSCRIPT_READ', nextOffset: Buffer.byteLength(first) });
    expect(initial.records).toEqual([{ id: 1 }, { id: 2 }]);

    appendFileSync(path, '3}\n');
    const resumed = await collectJsonlRecords({
      transcriptPath: path, startOffset: initial.nextOffset,
    });
    expect(resumed).toMatchObject({ state: 'pass', nextOffset: Buffer.byteLength(`${first}{"id":3}\n`) });
    expect(resumed.records).toEqual([{ id: 3 }]);
  });

  it('reports complete malformed records as INCONCLUSIVE and does not disguise them as empty', async () => {
    const path = join(tempDir(), 'malformed.jsonl');
    writeFileSync(path, '{not-json}\n');

    const result = await collectJsonlRecords({ transcriptPath: path, startOffset: 0 });
    expect(result).toMatchObject({ state: 'inconclusive', code: 'TRANSCRIPT_PARSE_ERRORS' });
    expect(result.records).toEqual([]);
    expect(result.parseErrors).toHaveLength(1);
    expect(result.parseErrors[0]).toMatchObject({ line: 1, raw: '{not-json}' });
  });

  it('reports a missing transcript as UNAVAILABLE', async () => {
    const path = join(tempDir(), 'missing.jsonl');
    const result = await collectJsonlRecords({ transcriptPath: path, startOffset: 0 });
    expect(result).toMatchObject({ state: 'unavailable', code: 'TRANSCRIPT_UNAVAILABLE' });
    expect(result.records).toEqual([]);
  });
});
