/**
 * tests/unit/monitors/quota-monitor-run.test.ts
 *
 * RUNNER-SEAM tests. The pure core was innocent: all 23 core tests passed while the
 * runner silently swallowed the first real alert. The bug lived in the ORDERING of
 * saveState() vs notify(), and in `--dry-run` gating only the alert.
 *
 * A DRY RUN THAT WRITES STATE IS NOT A DRY RUN. The flag names a property — no side
 * effects — that the code must actually have. These tests assert the property, not
 * the proxy ("did we send a message").
 *
 * The load-bearing case is `dry-run at ALERT, then a REAL run at ALERT still alerts`.
 * Before the fix that regression FAILS (the dry run advanced the episode to alert, so
 * the real run computed notify=null). It must never regress silently again.
 */
import { describe, it, expect, vi } from 'vitest';
import { runCycle } from '../../../scripts/quota-monitor-run.mjs';
import { initialEpisodeState } from '../../../scripts/quota-monitor.mjs';

const NOW = Date.parse('2026-07-09T22:00:00.000Z');
const snap = (over: Record<string, unknown> = {}) => ({
  account: 'credentials-file',
  five_hour_utilization: 0.05,
  seven_day_utilization: 0.02,
  fetched_at: new Date(NOW - 10_000).toISOString(),
  cached: true,
  ...over,
});
const AT_ALERT = snap({ seven_day_utilization: 0.995 });

/** In-memory persistence so we can assert on writes without touching disk. */
function harness(initial = initialEpisodeState()) {
  const store = { state: initial };
  const saveState = vi.fn(async (s: object) => { store.state = s; });
  const loadState = vi.fn(async () => store.state);
  const notify = vi.fn(async () => {});
  return { store, saveState, loadState, notify };
}

describe('runCycle — --dry-run performs ZERO writes (property, not proxy)', () => {
  it('does not persist state and does not alert, even at ALERT', async () => {
    const h = harness();
    const out = await runCycle({
      fetchUsage: async () => AT_ALERT, loadState: h.loadState, saveState: h.saveState,
      notify: h.notify, now: NOW, dryRun: true,
    });

    expect(out.result.level).toBe('alert');
    expect(h.saveState).not.toHaveBeenCalled();   // the bug: this used to be called
    expect(h.notify).not.toHaveBeenCalled();
    expect(out.persisted).toBe(false);
    expect(out.wouldNotify).toMatchObject({ kind: 'escalation', level: 'alert' });
    // episode state must be untouched
    expect(h.store.state).toEqual(initialEpisodeState());
  });

  it('does not persist state on a BLIND (failed-read) dry run either', async () => {
    const h = harness();
    const out = await runCycle({
      fetchUsage: async () => { throw new Error('network down'); },
      loadState: h.loadState, saveState: h.saveState, notify: h.notify, now: NOW, dryRun: true,
    });
    expect(out.result.level).toBe('stale');
    expect(h.saveState).not.toHaveBeenCalled();
    expect(h.store.state.staleStreak).toBe(0);
  });
});

describe('runCycle — REGRESSION: a dry run must not swallow the next real first-hit alert', () => {
  it('dry-run at ALERT, then a REAL run at ALERT, still alerts (fails before the fix)', async () => {
    const h = harness();
    const deps = { fetchUsage: async () => AT_ALERT, loadState: h.loadState, saveState: h.saveState, notify: h.notify, now: NOW };

    await runCycle({ ...deps, dryRun: true });   // operator safely "tests" the alerter
    expect(h.notify).not.toHaveBeenCalled();

    const real = await runCycle({ ...deps, dryRun: false }); // the cap actually gets hit
    expect(h.notify).toHaveBeenCalledTimes(1);               // <-- swallowed before the fix
    expect(real.notified).toMatchObject({ kind: 'escalation', level: 'alert' });
    expect(h.saveState).toHaveBeenCalledTimes(1);
  });

  it('dry-run at WARN then real WARN still alerts', async () => {
    const h = harness();
    const deps = { fetchUsage: async () => snap({ seven_day_utilization: 0.95 }), loadState: h.loadState, saveState: h.saveState, notify: h.notify, now: NOW };
    await runCycle({ ...deps, dryRun: true });
    await runCycle({ ...deps, dryRun: false });
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('dry-run repeated many times never advances the episode', async () => {
    const h = harness();
    const deps = { fetchUsage: async () => AT_ALERT, loadState: h.loadState, saveState: h.saveState, notify: h.notify, now: NOW, dryRun: true };
    for (let i = 0; i < 5; i++) await runCycle(deps);
    expect(h.saveState).not.toHaveBeenCalled();
    expect(h.store.state).toEqual(initialEpisodeState());
  });
});

describe('runCycle — real runs keep alert-once-per-episode', () => {
  it('alerts once, then stays quiet at the same level', async () => {
    const h = harness();
    const deps = { fetchUsage: async () => AT_ALERT, loadState: h.loadState, saveState: h.saveState, notify: h.notify, now: NOW, dryRun: false };
    await runCycle(deps);
    await runCycle(deps);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('alerts recovery after returning to ok', async () => {
    const h = harness();
    const base = { loadState: h.loadState, saveState: h.saveState, notify: h.notify, now: NOW, dryRun: false };
    await runCycle({ ...base, fetchUsage: async () => AT_ALERT });
    await runCycle({ ...base, fetchUsage: async () => snap() });
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(h.store.state.level).toBe('ok');
  });

  it('a failed read is BLIND, never "ok" — silence must not read as health', async () => {
    const h = harness();
    const base = { loadState: h.loadState, saveState: h.saveState, notify: h.notify, now: NOW, dryRun: false };
    const out = await runCycle({ ...base, fetchUsage: async () => { throw new Error('boom'); } });
    expect(out.result.level).toBe('stale');
    expect(h.store.state.staleStreak).toBe(1);
    expect(h.notify).not.toHaveBeenCalled(); // not yet — announced after staleNotifyAfter
  });

  it('announces BLIND after repeated failed reads without needing a fabricated zero snapshot', async () => {
    const h = harness();
    const base = { loadState: h.loadState, saveState: h.saveState, notify: h.notify, now: NOW, dryRun: false };

    for (let i = 0; i < 3; i++) {
      await runCycle({ ...base, fetchUsage: async () => { throw new Error('boom'); } });
    }

    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0][0]).toContain('QUOTA MONITOR BLIND');
    expect(h.notify.mock.calls[0][0]).toContain('cannot read usage API');
    expect(h.notify.mock.calls[0][0]).not.toContain('0.0%');
  });
});
