import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import type { BusPaths, CronDefinition } from '../../../src/types/index.js';

vi.mock('child_process', () => ({ execFile: vi.fn() }));
vi.mock('../../../src/daemon/agent-process.js', () => ({
  AgentProcess: class {},
}));

const { AgentManager } = await import('../../../src/daemon/agent-manager.js');
const { FastChecker } = await import('../../../src/daemon/fast-checker.js');

const FIRED_AT = '2026-07-18T07:30:00.000Z';

function createPaths(root: string): BusPaths {
  const paths: BusPaths = {
    ctxRoot: root,
    inbox: join(root, 'inbox'),
    inflight: join(root, 'inflight'),
    processed: join(root, 'processed'),
    logDir: join(root, 'logs'),
    stateDir: join(root, 'state'),
    taskDir: join(root, 'tasks'),
    approvalDir: join(root, 'approvals'),
    analyticsDir: join(root, 'analytics'),
    heartbeatDir: join(root, 'heartbeats'),
  };
  for (const dir of Object.values(paths)) {
    mkdirSync(dir, { recursive: true });
  }
  return paths;
}

function createAgent(name = 'alice') {
  return {
    name,
    isBootstrapped: vi.fn().mockReturnValue(true),
    getConfig: vi.fn().mockReturnValue({ cron_delivery_v2_enabled: true }),
    getAgentDir: vi.fn().mockReturnValue(join(tmpdir(), name)),
    getSessionStartTime: vi.fn().mockReturnValue(Date.now() - 60_000),
    injectMessageDetailed: vi.fn().mockReturnValue({ ok: true }),
    injectMessage: vi.fn().mockReturnValue(true),
    write: vi.fn(),
  } as any;
}

function cron(name: string, prompt: string): CronDefinition {
  return {
    name,
    schedule: '1h',
    prompt,
    enabled: true,
  } as CronDefinition;
}

describe('flag-gated durable cron delivery v2', () => {
  let testDir: string;
  let ctxRoot: string;
  let frameworkRoot: string;
  let previousCtxRoot: string | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIRED_AT));
    testDir = mkdtempSync(join(tmpdir(), 'cortextos-cron-delivery-v2-'));
    ctxRoot = join(testDir, 'instance');
    frameworkRoot = join(testDir, 'framework');
    mkdirSync(join(ctxRoot, 'config'), { recursive: true });
    mkdirSync(join(frameworkRoot, 'orgs', 'acme', 'agents', 'alice'), { recursive: true });
    previousCtxRoot = process.env.CTX_ROOT;
    process.env.CTX_ROOT = ctxRoot;
  });

  afterEach(() => {
    if (previousCtxRoot === undefined) {
      delete process.env.CTX_ROOT;
    } else {
      process.env.CTX_ROOT = previousCtxRoot;
    }
    vi.useRealTimers();
    rmSync(testDir, { recursive: true, force: true });
  });

  function createProductionPath(cronDeliveryV2Enabled = true) {
    const paths = createPaths(ctxRoot);
    const agent = createAgent();
    const checker = new FastChecker(agent, paths, frameworkRoot);
    const processConfig = {
      runtime: undefined,
      cron_delivery_v2_enabled: cronDeliveryV2Enabled,
    };
    const fakeProcess = {
      config: processConfig,
      getConfig: vi.fn().mockReturnValue(processConfig),
    } as any;
    const manager = new AgentManager('test-instance', ctxRoot, frameworkRoot, 'acme');
    (manager as any).agents.set('alice', { process: fakeProcess, checker });
    (manager as any).startAgentCronScheduler('alice');
    const scheduler = (manager as any).cronSchedulers.get('alice');
    const onFire = (scheduler as any).onFire as (definition: CronDefinition) => Promise<void>;
    return { agent, checker, scheduler, onFire };
  }

  it('uses the real producer and preserves exact boundaries for same-instant cron prompts', async () => {
    const { agent, checker, scheduler, onFire } = createProductionPath();

    try {
      await onFire(cron('voice-tunnel-watchdog', 'run\n\n'));
      await onFire(cron('experiment-code_merge_velocity', 'run loop'));
      await (checker as any).pollCycle();

      expect(agent.injectMessageDetailed).toHaveBeenCalledTimes(1);
      expect(agent.injectMessageDetailed.mock.calls[0][0]).toBe(
        `[CRON FIRED ${FIRED_AT}] voice-tunnel-watchdog: run\n` +
        `[CRON FIRED ${FIRED_AT}] experiment-code_merge_velocity: run loop\n`,
      );
    } finally {
      scheduler.stop();
    }
  });

  it('fails the producer when durable persistence fails and does not queue a memory-only prompt', async () => {
    const { checker, scheduler, onFire } = createProductionPath();
    vi.spyOn(checker as any, 'flushPendingCron').mockReturnValue(false);

    try {
      await expect(onFire(cron('heartbeat', 'ping'))).rejects.toThrow(
        'failed to persist cron prompt for agent "alice"',
      );
      expect((checker as any).cronMessages).toEqual([]);
      expect((checker as any).pendingCronDurable.size).toBe(0);
    } finally {
      scheduler.stop();
    }
  });

  it('queues exactly one prompt when a scheduler retry persists successfully', async () => {
    const { checker, scheduler, onFire } = createProductionPath();
    vi.spyOn(checker as any, 'flushPendingCron')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);

    try {
      await expect(onFire(cron('heartbeat', 'ping'))).rejects.toThrow(
        'failed to persist cron prompt for agent "alice"',
      );
      await expect(onFire(cron('heartbeat', 'ping'))).resolves.toBeUndefined();

      expect((checker as any).cronMessages).toHaveLength(1);
      expect((checker as any).pendingCronDurable.size).toBe(1);
    } finally {
      scheduler.stop();
    }
  });

  it('preserves legacy memory-only enqueue while the rollout flag is off', async () => {
    const { checker, scheduler, onFire } = createProductionPath(false);
    vi.spyOn(checker as any, 'flushPendingCron').mockReturnValue(false);

    try {
      await expect(onFire(cron('heartbeat', 'ping'))).resolves.toBeUndefined();
      expect((checker as any).cronMessages).toHaveLength(1);
    } finally {
      scheduler.stop();
    }
  });
});
