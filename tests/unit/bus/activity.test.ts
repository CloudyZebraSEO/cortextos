import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readActivity } from '../../../src/bus/activity';

describe('readActivity — cross-agent group board', () => {
  let dir: string;
  let analyticsDir: string;

  const writeEvents = (agent: string, day: string, events: Array<Record<string, unknown>>) => {
    const d = join(analyticsDir, 'events', agent);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `${day}.jsonl`), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  };

  const ev = (agent: string, timestamp: string, event = 'task_completed') => ({
    id: `${timestamp}-${agent}`, agent, org: 'testorg', timestamp,
    category: 'action', event, severity: 'info', metadata: {},
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cortextos-activity-'));
    analyticsDir = join(dir, 'analytics');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('merges events across agents, most recent first', () => {
    writeEvents('alpha', '2026-08-05', [ev('alpha', '2026-08-05T10:00:00Z')]);
    writeEvents('beta', '2026-08-05', [ev('beta', '2026-08-05T11:00:00Z')]);

    const r = readActivity(analyticsDir);
    expect(r.events.map(e => e.agent)).toEqual(['beta', 'alpha']);
    expect(r.agentsRead.sort()).toEqual(['alpha', 'beta']);
    expect(r.totalMatched).toBe(2);
    expect(r.truncated).toBe(false);
  });

  it('restricts to one agent when --agent is given', () => {
    writeEvents('alpha', '2026-08-05', [ev('alpha', '2026-08-05T10:00:00Z')]);
    writeEvents('beta', '2026-08-05', [ev('beta', '2026-08-05T11:00:00Z')]);

    const r = readActivity(analyticsDir, { agent: 'alpha' });
    expect(r.events).toHaveLength(1);
    expect(r.events[0].agent).toBe('alpha');
  });

  it('returns only events STRICTLY newer than since', () => {
    writeEvents('alpha', '2026-08-05', [
      ev('alpha', '2026-08-05T10:00:00Z'),
      ev('alpha', '2026-08-05T11:00:00Z'),
      ev('alpha', '2026-08-05T12:00:00Z'),
    ]);
    const r = readActivity(analyticsDir, { since: '2026-08-05T11:00:00Z' });
    // The boundary event itself is excluded — otherwise polling with the last-seen timestamp
    // re-returns the event you already have, forever.
    expect(r.events.map(e => e.timestamp)).toEqual(['2026-08-05T12:00:00Z']);
  });

  it('does NOT skip a same-day file whose events fall after since', () => {
    // REGRESSION GUARD on my own optimization: readActivity skips whole day-files older than
    // since's DATE. Skipping the same day would silently drop the newest events — the exact
    // records a caller polling with `since` is asking for, and it would look like "no activity".
    writeEvents('alpha', '2026-08-05', [
      ev('alpha', '2026-08-05T08:00:00Z'),
      ev('alpha', '2026-08-05T23:00:00Z'),
    ]);
    const r = readActivity(analyticsDir, { since: '2026-08-05T09:00:00Z' });
    expect(r.events.map(e => e.timestamp)).toEqual(['2026-08-05T23:00:00Z']);
  });

  it('skips strictly-earlier day files but still reads the current one', () => {
    writeEvents('alpha', '2026-08-01', [ev('alpha', '2026-08-01T10:00:00Z')]);
    writeEvents('alpha', '2026-08-05', [ev('alpha', '2026-08-05T10:00:00Z')]);
    const r = readActivity(analyticsDir, { since: '2026-08-05T00:00:00Z' });
    expect(r.events).toHaveLength(1);
    expect(r.events[0].timestamp).toBe('2026-08-05T10:00:00Z');
  });

  it('reports truncation as a number rather than capping silently', () => {
    writeEvents('alpha', '2026-08-05', [
      ev('alpha', '2026-08-05T10:00:00Z'),
      ev('alpha', '2026-08-05T11:00:00Z'),
      ev('alpha', '2026-08-05T12:00:00Z'),
    ]);
    const r = readActivity(analyticsDir, { limit: 2 });
    expect(r.events).toHaveLength(2);
    expect(r.totalMatched).toBe(3);
    expect(r.truncated).toBe(true);
    // A caller must be able to tell "these are all of them" from "these are the first 2 of 3".
    expect(r.events.length < r.totalMatched).toBe(true);
  });

  it('counts unparseable lines instead of silently dropping them', () => {
    const d = join(analyticsDir, 'events', 'alpha');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '2026-08-05.jsonl'),
      JSON.stringify(ev('alpha', '2026-08-05T10:00:00Z')) + '\n{broken json\n');

    const r = readActivity(analyticsDir);
    expect(r.events).toHaveLength(1);
    expect(r.unparseableLines).toBe(1);
  });

  it('is NON-CONSUMING — every file byte-identical and unmoved after reading', () => {
    writeEvents('alpha', '2026-08-05', [ev('alpha', '2026-08-05T10:00:00Z')]);
    writeEvents('beta', '2026-08-05', [ev('beta', '2026-08-05T11:00:00Z')]);
    const file = join(analyticsDir, 'events', 'alpha', '2026-08-05.jsonl');

    const before = readFileSync(file, 'utf-8');
    const beforeMtime = statSync(file).mtimeMs;
    const beforeListing = readdirSync(join(analyticsDir, 'events')).sort();

    readActivity(analyticsDir);
    readActivity(analyticsDir, { agent: 'alpha' });

    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(statSync(file).mtimeMs).toBe(beforeMtime);
    expect(readdirSync(join(analyticsDir, 'events')).sort()).toEqual(beforeListing);
  });

  it('returns a clean empty result when no events directory exists, rather than throwing', () => {
    expect(readActivity(join(dir, 'nonexistent'))).toEqual({
      events: [], agentsRead: [], totalMatched: 0, truncated: false, unparseableLines: 0,
    });
  });
});
