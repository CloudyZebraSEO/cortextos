import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, mkdirSync, writeFileSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { sendMessage, checkInbox, peekInbox } from '../../../src/bus/message';
import type { BusPaths } from '../../../src/types';

/**
 * peekInbox exists because checkInbox is NOT a peek — it renames inbox/ -> inflight/,
 * and the CLI and daemon resolve the same directory, so a manual sweep pulls messages
 * out of the queue the daemon injects from.
 *
 * The load-bearing test here is the DIFFERENTIAL: peek preserves, check consumes, run
 * against the same fixture. Asserting only that peek preserves would pass just as well
 * against a fixture nothing could consume — checkInbox is the positive control that
 * proves these messages were consumable all along.
 */
describe('peekInbox — non-consuming inbox depth probe', () => {
  let testDir: string;
  let senderPaths: BusPaths;
  let receiverPaths: BusPaths;

  const mkPaths = (dir: string, agent: string): BusPaths => ({
    ctxRoot: dir,
    inbox: join(dir, 'inbox', agent),
    inflight: join(dir, 'inflight', agent),
    processed: join(dir, 'processed', agent),
    logDir: join(dir, 'logs', agent),
    stateDir: join(dir, 'state', agent),
    taskDir: join(dir, 'tasks'),
    approvalDir: join(dir, 'approvals'),
    analyticsDir: join(dir, 'analytics'),
    heartbeatDir: join(dir, 'heartbeats'),
  });

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cortextos-peek-test-'));
    mkdirSync(join(testDir, 'config'), { recursive: true });
    writeFileSync(join(testDir, 'config', 'bus-signing-key'), 'test-bus-signing-key');
    senderPaths = mkPaths(testDir, 'sender');
    receiverPaths = mkPaths(testDir, 'receiver');
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  const inboxCount = () => {
    try {
      return readdirSync(receiverPaths.inbox).filter(f => f.endsWith('.json')).length;
    } catch {
      return 0;
    }
  };

  it('reports depth and ids WITHOUT consuming, while checkInbox on the same fixture DOES consume', () => {
    const id1 = sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'first');
    const id2 = sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'second');
    expect(inboxCount()).toBe(2);

    // Peek twice — an observer must not mutate, and must not mutate on repetition either.
    const peek1 = peekInbox(receiverPaths);
    const peek2 = peekInbox(receiverPaths);

    expect(peek1.count).toBe(2);
    expect(peek1.ids).toHaveLength(2);
    expect(peek1.ids).toEqual(expect.arrayContaining([id1, id2]));
    expect(peek2.count).toBe(2);
    expect(inboxCount()).toBe(2); // still queued after two peeks

    // POSITIVE CONTROL: the same messages ARE consumable. Without this, "peek preserved
    // them" is indistinguishable from a fixture that could never be drained at all.
    const consumed = checkInbox(receiverPaths);
    expect(consumed).toHaveLength(2);
    expect(inboxCount()).toBe(0);

    // And peek now honestly reports the drained state rather than a cached count.
    expect(peekInbox(receiverPaths).count).toBe(0);
  });

  it('reports the SAME ids checkInbox reports — not filename stems', () => {
    // REGRESSION. peekInbox originally derived ids from the filename, which is
    // `{priority}-{epochMs}-from-{sender}-{rand}.json`. Its stem is not msg.id.
    // Nothing threw and no test failed; the daemon's `held` entries simply carried ids that
    // could never match the `injected` entries, so "was this message held before it arrived?"
    // would have returned no matches while looking like a clean negative.
    const sent = [
      sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'a'),
      sendMessage(senderPaths, 'sender', 'receiver', 'high', 'b'),
    ];

    const peeked = peekInbox(receiverPaths);
    expect(peeked.unreadable).toBe(0);

    // Tie to the AUTHORITATIVE source rather than to a hand-written expectation: whatever
    // checkInbox calls these messages is what peek must call them.
    const authoritative = checkInbox(receiverPaths).map(m => m.id);
    expect([...peeked.ids].sort()).toEqual([...authoritative].sort());
    expect([...peeked.ids].sort()).toEqual([...sent].sort());

    // And the stem form must NOT appear — the specific shape of the original defect.
    for (const id of peeked.ids) expect(id).not.toMatch(/-from-/);
  });

  it('counts an unparseable file toward depth and reports it as unreadable rather than silently dropping it', () => {
    sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'good');
    writeFileSync(join(receiverPaths.inbox, '2-9999999999999-from-sender-bad.json'), '{not json');

    const peek = peekInbox(receiverPaths);
    // Depth stays honest: something IS waiting, even if we cannot name it.
    expect(peek.count).toBe(2);
    expect(peek.ids).toHaveLength(1);
    expect(peek.unreadable).toBe(1);
    // ids.length < count is explained by a number, not left as a silent discrepancy.
    expect(peek.ids.length + peek.unreadable).toBe(peek.count);
  });

  it('returns a clean zero for an empty inbox', () => {
    mkdirSync(receiverPaths.inbox, { recursive: true });
    expect(peekInbox(receiverPaths)).toEqual({
      count: 0, ids: [], oldestAgeMs: null, unreadable: 0,
    });
  });

  it('returns a clean zero when the inbox directory does not exist, rather than throwing', () => {
    // A probe that throws on a missing dir is worse than useless: callers wrap it in
    // try/catch and a real depth becomes indistinguishable from an absent directory.
    expect(peekInbox(mkPaths(testDir, 'never-existed'))).toEqual({
      count: 0, ids: [], oldestAgeMs: null, unreadable: 0,
    });
  });

  it('reports oldestAgeMs as a non-negative number once a message is queued', () => {
    sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'aged');
    const peek = peekInbox(receiverPaths);
    expect(peek.count).toBe(1);
    expect(peek.oldestAgeMs).not.toBeNull();
    expect(peek.oldestAgeMs as number).toBeGreaterThanOrEqual(0);
  });

  it('clamps a filesystem mtime ahead of the wall clock to zero age', () => {
    sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'future-mtime');
    const [messageFile] = readdirSync(receiverPaths.inbox);
    const future = new Date(Date.now() + 1000);
    utimesSync(join(receiverPaths.inbox, messageFile), future, future);

    expect(peekInbox(receiverPaths).oldestAgeMs).toBe(0);
  });

  it('leaves inflight untouched — peeking must not recover stale inflight the way checkInbox does', () => {
    sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'queued');
    mkdirSync(receiverPaths.inflight, { recursive: true });
    writeFileSync(join(receiverPaths.inflight, 'stale-message.json'), '{"id":"stale"}');

    peekInbox(receiverPaths);

    // The stale inflight entry must still be there: recovery is a mutation, and an
    // observer that silently repairs state is no longer an observer.
    expect(readdirSync(receiverPaths.inflight)).toContain('stale-message.json');
    expect(inboxCount()).toBe(1);
  });
});
