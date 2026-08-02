import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AgentProcess } from '../../../src/daemon/agent-process.js';
import { FastChecker } from '../../../src/daemon/fast-checker.js';
import { MESSAGE_SUBMIT } from '../../../src/pty/inject.js';
import type { BusPaths, CtxEnv } from '../../../src/types/index.js';

function createPaths(root: string): BusPaths {
  const paths: BusPaths = {
    ctxRoot: root,
    inbox: join(root, 'inbox', 'receiver'),
    inflight: join(root, 'inflight', 'receiver'),
    processed: join(root, 'processed', 'receiver'),
    logDir: join(root, 'logs', 'receiver'),
    stateDir: join(root, 'state', 'receiver'),
    taskDir: join(root, 'tasks'),
    approvalDir: join(root, 'approvals'),
    analyticsDir: join(root, 'analytics'),
    heartbeatDir: join(root, 'heartbeats'),
    deliverablesDir: join(root, 'deliverables'),
  };
  for (const dir of Object.values(paths)) {
    if (dir !== root) mkdirSync(dir, { recursive: true });
  }
  return paths;
}

describe('agent-message delivery seam observability', () => {
  let root: string;

  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(join(tmpdir(), 'cortextos-delivery-seam-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('records a correlated skipped submit after FastChecker has already archived the attempt', async () => {
    const paths = createPaths(root);
    const logs: string[] = [];
    const env: CtxEnv = {
      instanceId: 'test',
      ctxRoot: root,
      frameworkRoot: root,
      agentName: 'receiver',
      agentDir: root,
      org: 'test',
      projectRoot: root,
    };
    const agent = new AgentProcess('receiver', env, {} as never, (line) => logs.push(line));

    let accepting = true;
    let pasteWrites = 0;
    let submitWrites = 0;
    const fakePty = {
      isAlive: () => accepting,
      write: (data: string) => {
        if (!accepting) return;
        if (data === MESSAGE_SUBMIT) submitWrites += 1;
        else pasteWrites += 1;
      },
    };
    (agent as unknown as { pty: typeof fakePty }).pty = fakePty;
    (agent as unknown as { status: string }).status = 'running';

    const checker = new FastChecker(agent, paths, root, { log: (line) => logs.push(line) });
    const messageId = '1785706000000-atlas-seam1';
    const filename = `2-1785706000000-from-atlas-seam1.json`;
    writeFileSync(join(paths.inbox, filename), JSON.stringify({
      id: messageId,
      from: 'atlas',
      to: 'receiver',
      priority: 'normal',
      timestamp: '2026-08-02T21:30:00.000Z',
      text: 'delivery seam probe',
      reply_to: null,
    }));

    // This crosses the real FastChecker -> AgentProcess -> injectMessage path.
    // The paste is attempted synchronously and the inbox file is already ACKed,
    // while the actual submit is still waiting on injectMessage's 300 ms timer.
    await (checker as unknown as { pollCycle(): Promise<void> }).pollCycle();
    expect(pasteWrites).toBe(1);
    expect(submitWrites).toBe(0);
    expect(readdirSync(paths.processed).filter((f) => f.endsWith('.json'))).toEqual([filename]);

    // Tear down acceptance before Enter. Delivery behavior remains the current one:
    // the submit is skipped and the file stays archived. The new contract is that
    // the skip must be observable and correlated to the original bus message id.
    accepting = false;
    await vi.advanceTimersByTimeAsync(300);
    expect(submitWrites).toBe(0);

    const outcome = logs.find((line) => line.includes('deferred_submit'));
    expect(outcome).toBeDefined();
    expect(outcome).toContain('outcome=skipped');
    expect(outcome).toContain(`message_ids=${messageId}`);
    const scheduled = logs.find((line) => line.includes('Inbound injection scheduled'));
    expect(scheduled).toContain(`message_ids=${messageId}`);
    expect(scheduled).toMatch(/attempt_id=[0-9a-f-]{36}/);

    // Processed attempts are outside stale-inflight recovery permanently.
    accepting = true;
    await vi.advanceTimersByTimeAsync(301_000);
    await (checker as unknown as { pollCycle(): Promise<void> }).pollCycle();
    expect(pasteWrites).toBe(1);
    expect(readdirSync(paths.processed).filter((f) => f.endsWith('.json'))).toEqual([filename]);
  });
});
