import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('child_process', () => ({ execFile: vi.fn() }));
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { FastChecker, planInboundCycle } from '../../../src/daemon/fast-checker';
import { sendMessage } from '../../../src/bus/message';
import type { BusPaths } from '../../../src/types';

/**
 * REACHABILITY of the `held` inject-log outcome.
 *
 * 🔴 This test exists because the original instrumentation was in a branch this path never
 * reaches. `planInboundCycle` returns hold=true for the primary hold case, and pollCycle RETURNS
 * on hold before the injection branch — where the `held` entry was being written. The result:
 * agents held messages for hundreds of poll cycles while every inject log read `held=0`, and the
 * fleet read that zero as "holding is not happening".
 *
 * An outcome that has never been observed and an outcome that is unreachable produce the same
 * zero. Only a test that drives the branch can tell them apart — which is why this is the control
 * that should have shipped with the instrument.
 */
describe('held inject-log outcome — reachability', () => {
  let testDir: string;
  let paths: BusPaths;
  let senderPaths: BusPaths;

  const mkAgent = () => ({
    name: 'test-agent',
    isBootstrapped: vi.fn().mockReturnValue(true),
    getConfig: vi.fn().mockReturnValue({}),
    getAgentDir: vi.fn().mockReturnValue(join(tmpdir(), 'mock-agent-dir')),
    getSessionStartTime: vi.fn().mockReturnValue(Date.now() - 60_000),
    getOutputBuffer: vi.fn().mockReturnValue({ getRecent: vi.fn().mockReturnValue('') }),
    injectMessageDetailed: vi.fn().mockReturnValue({ ok: true }),
    injectMessage: vi.fn().mockReturnValue(true),
    sessionRefresh: vi.fn().mockResolvedValue(undefined),
    write: vi.fn(),
  } as any);

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cortextos-held-'));
    mkdirSync(join(testDir, 'config'), { recursive: true });
    writeFileSync(join(testDir, 'config', 'bus-signing-key'), 'test-key');
    paths = {
      ctxRoot: testDir,
      // sendMessage writes to <ctxRoot>/inbox/<to>, so the checker's inbox must be the same
      // directory or the fixture and the code under test look at different places.
      inbox: join(testDir, 'inbox', 'test-agent'),
      inflight: join(testDir, 'inflight'),
      processed: join(testDir, 'processed'),
      logDir: join(testDir, 'logs'),
      stateDir: join(testDir, 'state'),
      taskDir: join(testDir, 'tasks'),
      approvalDir: join(testDir, 'approvals'),
      analyticsDir: join(testDir, 'analytics'),
      heartbeatDir: join(testDir, 'heartbeats'),
    };
    for (const d of Object.values(paths)) if (d !== testDir) mkdirSync(d, { recursive: true });
    senderPaths = { ...paths, inbox: join(testDir, 'sender-inbox') };
    mkdirSync(senderPaths.inbox, { recursive: true });
  });

  afterEach(() => rmSync(testDir, { recursive: true, force: true }));

  const readLog = () => {
    const f = join(paths.logDir, 'inbox-inject.jsonl');
    if (!existsSync(f)) return [];
    return readFileSync(f, 'utf-8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  };

  it('planInboundCycle sends the PRIMARY hold case down the early-return path', () => {
    // agent mid-turn, background traffic only, something queued — the exact case the whole
    // delivery investigation is about.
    expect(planInboundCycle(true, 0, 1)).toEqual({ hold: true, injectInbox: false });
    // hold=true short-circuits pollCycle, so any logging placed in the injectInbox branch below
    // is unreachable for this case BY CONSTRUCTION, not by chance.
    // The narrow case that DOES reach that branch, for contrast:
    expect(planInboundCycle(true, 1, 1)).toEqual({ hold: false, injectInbox: false });
    // And the idle case, which pulls normally:
    expect(planInboundCycle(false, 0, 1)).toEqual({ hold: false, injectInbox: true });
  });

  it('writes a held entry with the real message id when the agent is mid-turn', async () => {
    const id = sendMessage(senderPaths, 'sender', 'test-agent', 'normal', 'background traffic');

    const checker = new FastChecker(mkAgent(), paths, '/tmp/framework');
    (checker as any).isAgentActive = () => true; // mid-turn
    // Assert the precondition rather than assuming the override took: if this is false the
    // hold branch is never entered and every assertion below fails for the wrong reason.
    expect((checker as any).isAgentActive()).toBe(true);
    await (checker as any).pollCycle();

    const held = readLog().filter(e => e.outcome === 'held');
    expect(held).toHaveLength(1);
    expect(held[0].messageIds).toContain(id);
    expect(held[0].queuedCount).toBe(1);
    expect(held[0].oldestQueuedMs).toBeGreaterThanOrEqual(0);
    // The id must be msg.id form, not the filename stem.
    expect(held[0].messageIds[0]).not.toMatch(/-from-/);
  });

  it('does NOT consume the held message — it is still queued for the next idle cycle', async () => {
    const id = sendMessage(senderPaths, 'sender', 'test-agent', 'normal', 'still mine');
    const checker = new FastChecker(mkAgent(), paths, '/tmp/framework');
    (checker as any).isAgentActive = () => true;

    await (checker as any).pollCycle();

    // Logging the hold must not drain the queue the daemon will later inject from.
    const { peekInbox } = await import('../../../src/bus/message');
    expect(peekInbox(paths).ids).toContain(id);
  });

  it('throttles: one entry at episode start, not one per poll cycle', async () => {
    sendMessage(senderPaths, 'sender', 'test-agent', 'normal', 'held repeatedly');
    const checker = new FastChecker(mkAgent(), paths, '/tmp/framework');
    (checker as any).isAgentActive = () => true;

    for (let i = 0; i < 5; i++) await (checker as any).pollCycle();

    // Five cycles of the same hold episode must not write five entries — a message held for
    // hundreds of cycles would otherwise bury the signal the log exists to carry.
    expect(readLog().filter(e => e.outcome === 'held')).toHaveLength(1);
  });

  it('writes NO held entry when the agent is idle — the message is injected instead', async () => {
    sendMessage(senderPaths, 'sender', 'test-agent', 'normal', 'deliver me');
    const checker = new FastChecker(mkAgent(), paths, '/tmp/framework');
    (checker as any).isAgentActive = () => false; // idle

    await (checker as any).pollCycle();

    const log = readLog();
    expect(log.filter(e => e.outcome === 'held')).toHaveLength(0);
    // NEGATIVE CONTROL for the test itself: if nothing at all were logged, the assertion above
    // would pass vacuously. Something must have happened on the idle path.
    expect(log.filter(e => e.outcome === 'injected').length).toBeGreaterThan(0);
  });
});
