/**
 * tests/unit/voice/watchdog-grace.test.ts
 *
 * Pins the voice-tunnel watchdog post-heal grace window (2026-06-24 incident:
 * the single +31s probe fired while the pinned domain was still reconnecting and
 * logged a FALSE "heal failed" + alerted aurex; the tunnel was healthy moments
 * later). probeUntilUpOrTimeout() polls within a bounded window so:
 *  - a slow-but-successful reconnect resolves UP (no false alert), and
 *  - a genuinely sustained outage still resolves DOWN, bounded by maxWaitMs.
 *
 * Uses a fake clock + instant sleep so it is deterministic and timer-free.
 */

import { describe, it, expect } from 'vitest';
// @ts-expect-error — plain .mjs tool module, no type declarations (tests are excluded from tsc)
import { probeUntilUpOrTimeout } from '../../../scripts/probe-grace.mjs';

type ProbeResult = { up: boolean; status?: unknown; detail?: unknown };

// Virtual clock: sleep() advances time instantly, now() reads it. No real timers.
function fakeClock() {
  let t = 0;
  return {
    sleep: (ms: number) => { t += ms; return Promise.resolve(); },
    now: () => t,
    elapsed: () => t,
  };
}

const OPTS = { initialDelayMs: 25000, intervalMs: 5000, maxWaitMs: 50000 };

describe('probeUntilUpOrTimeout (voice watchdog post-heal grace)', () => {
  it('reports UP immediately when the first post-delay probe is already up', async () => {
    const clk = fakeClock();
    const probe = async (): Promise<ProbeResult> => ({ up: true, status: 302 });
    const res = await probeUntilUpOrTimeout({ probe, ...OPTS, sleep: clk.sleep, now: clk.now });
    expect(res.up).toBe(true);
    expect(res.status).toBe(302);
    // only the initial connect wait elapsed — no extra polling
    expect(clk.elapsed()).toBe(25000);
  });

  it('does NOT report down for a slow-but-successful reconnect (the false-alert case)', async () => {
    const clk = fakeClock();
    let calls = 0;
    // down for the first 3 probes (still reconnecting), then up within the window
    const probe = async (): Promise<ProbeResult> => {
      calls += 1;
      return calls <= 3 ? { up: false, status: 404 } : { up: true, status: 302 };
    };
    const res = await probeUntilUpOrTimeout({ probe, ...OPTS, sleep: clk.sleep, now: clk.now });
    expect(res.up).toBe(true);
    expect(res.status).toBe(302);
    expect(calls).toBe(4); // resolved as soon as it came up, not after the full window
  });

  it('reports DOWN for a sustained outage, bounded by maxWaitMs', async () => {
    const clk = fakeClock();
    let calls = 0;
    const probe = async (): Promise<ProbeResult> => {
      calls += 1;
      return { up: false, status: 'timeout' };
    };
    const res = await probeUntilUpOrTimeout({ probe, ...OPTS, sleep: clk.sleep, now: clk.now });
    expect(res.up).toBe(false);
    expect(res.status).toBe('timeout');
    // total post-heal wait is bounded (real outage not masked for long)
    expect(clk.elapsed()).toBeLessThanOrEqual(OPTS.maxWaitMs + OPTS.intervalMs);
    // a few polls, never an unbounded loop
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(calls).toBeLessThanOrEqual(8);
  });

  it('recognises an up that lands on the very last poll of the window', async () => {
    const clk = fakeClock();
    let calls = 0;
    // 25000 (initial) + n*5000; up exactly at t≈45000 (well within 50000)
    const probe = async (): Promise<ProbeResult> => {
      calls += 1;
      return clk.now() >= 45000 ? { up: true, status: 200 } : { up: false, status: 502 };
    };
    const res = await probeUntilUpOrTimeout({ probe, ...OPTS, sleep: clk.sleep, now: clk.now });
    expect(res.up).toBe(true);
  });
});
