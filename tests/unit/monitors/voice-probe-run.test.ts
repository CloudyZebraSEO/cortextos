/**
 * tests/unit/monitors/voice-probe-run.test.ts
 *
 * RUNNER-SEAM tests. The pure core was innocent; the bug lived in the ORDERING of
 * saveState() vs alert(), with --dry-run gating only the alert.
 *
 * A DRY RUN THAT WRITES STATE IS NOT A DRY RUN. A dry run at DOWN used to persist
 * service:'down', so the next REAL outage was episode re-entry and went SILENT — and a
 * later heal would announce "recovery" from an outage nobody was ever told about.
 *
 * Also covers aurex's condition on the silent-heal rule: sub-threshold heals must be
 * REPORTED (daily rollup), not merely persisted. "The substrate exists" is a proxy for
 * "the number is reported".
 */
import { describe, it, expect, vi } from 'vitest';
import { runCycle } from '../../../scripts/voice-probe-run.mjs';
import { DEFAULTS, OBSERVED, initialProbeState } from '../../../scripts/voice-probe.mjs';

const T0 = Date.parse('2026-07-09T12:00:00.000Z');
const hr = (n: number) => n * 3_600_000;

function harness(initial = initialProbeState()) {
  const store = { state: initial };
  const saveState = vi.fn(async (s: object) => { store.state = s; });
  const loadState = vi.fn(async () => store.state);
  const alert = vi.fn(async () => {});
  return { store, saveState, loadState, alert };
}
const observing = (observed: string, ctx: object = {}) => async () => ({ observed, ctx });

describe('runCycle — --dry-run performs ZERO writes', () => {
  it('does not persist and does not alert, even when the tunnel is DOWN', async () => {
    const h = harness();
    const out = await runCycle({
      observe: observing(OBSERVED.DOWN, { detail: 'timeout', hubUp: true }),
      loadState: h.loadState, saveState: h.saveState, alert: h.alert, now: T0, dryRun: true,
    });
    expect(out.observed).toBe(OBSERVED.DOWN);
    expect(h.saveState).not.toHaveBeenCalled();
    expect(h.alert).not.toHaveBeenCalled();
    expect(out.persisted).toBe(false);
    expect(out.wouldNotify).toMatchObject({ kind: 'outage' });
    expect(h.store.state.service).toBe('up'); // untouched
  });
});

describe('runCycle — REGRESSION: a dry run must not swallow the next real outage', () => {
  it('dry-run at DOWN, then a REAL run at DOWN, still alerts (fails before the fix)', async () => {
    const h = harness();
    const deps = {
      observe: observing(OBSERVED.DOWN, { detail: 'timeout', hubUp: false }),
      loadState: h.loadState, saveState: h.saveState, alert: h.alert, now: T0,
    };
    await runCycle({ ...deps, dryRun: true });
    expect(h.alert).not.toHaveBeenCalled();

    const real = await runCycle({ ...deps, dryRun: false });
    expect(h.alert).toHaveBeenCalledTimes(1);           // <-- swallowed before the fix
    expect(real.notified).toMatchObject({ kind: 'outage' });
  });

  it('a dry run at DOWN never causes a phantom "recovery" for an unannounced outage', async () => {
    const h = harness();
    const base = { loadState: h.loadState, saveState: h.saveState, alert: h.alert, now: T0 };
    await runCycle({ ...base, observe: observing(OBSERVED.DOWN, { hubUp: true }), dryRun: true });
    // Tunnel comes back. Nothing was ever announced, so nothing should be "recovered".
    const back = await runCycle({ ...base, observe: observing(OBSERVED.UP, { status: 302 }), dryRun: false });
    expect(back.notified).toBeNull();
    expect(h.alert).not.toHaveBeenCalled();
  });
});

describe('runCycle — real runs keep state-change-only alerting', () => {
  it('alerts an outage once, then stays quiet while it persists', async () => {
    const h = harness();
    const deps = { observe: observing(OBSERVED.DOWN, { hubUp: true }), loadState: h.loadState, saveState: h.saveState, alert: h.alert, dryRun: false };
    await runCycle({ ...deps, now: T0 });
    await runCycle({ ...deps, now: T0 + 300_000 });
    expect(h.alert).toHaveBeenCalledTimes(1);
  });

  it('a transient heal is silent (the 5min-cadence fix)', async () => {
    const h = harness();
    const out = await runCycle({
      observe: observing(OBSERVED.HEALED, { status: 302 }),
      loadState: h.loadState, saveState: h.saveState, alert: h.alert, now: T0, dryRun: false,
    });
    expect(out.notified).toBeNull();
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.store.state.healsAt).toHaveLength(1);
  });
});

describe('runCycle — sub-threshold heals are REPORTED, not merely persisted', () => {
  const healDeps = (h: ReturnType<typeof harness>) => ({
    observe: observing(OBSERVED.HEALED, { status: 302 }),
    loadState: h.loadState, saveState: h.saveState, alert: h.alert, dryRun: false,
  });

  const rollupsOf = (h: ReturnType<typeof harness>) =>
    h.alert.mock.calls.filter((c) => String(c[0]).includes('24h rollup'));

  it('the FIRST transient heal never pages — the rollup clock is seeded, not overdue', async () => {
    const h = harness();
    await runCycle({ ...healDeps(h), now: T0 });
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.store.state.lastRollupAt).toBe(T0); // clock started
  });

  it('emits a 24h rollup for a tunnel that heals below the flap threshold forever', async () => {
    const h = harness();
    // ~1 heal every 2h — never crosses >3/hr, so no flap alert ever fires.
    let t = T0;
    for (let i = 0; i < 15; i++) {
      await runCycle({ ...healDeps(h), now: t });
      t += hr(2);
    }
    // No flapping alert was raised (sub-threshold the whole time)...
    expect(h.alert.mock.calls.every((c) => !String(c[0]).includes('FLAPPING'))).toBe(true);
    // ...but the rollup made the activity VISIBLE rather than merely persisted.
    const rollups = rollupsOf(h);
    expect(rollups.length).toBeGreaterThanOrEqual(1);
    expect(String(rollups[0][0])).toMatch(/self-healed \d+ time\(s\) in the last 24h/);
  });

  it('does not roll up more than once per rollupEveryMs', async () => {
    const h = harness();
    await runCycle({ ...healDeps(h), now: T0 });                          // seeds clock
    await runCycle({ ...healDeps(h), now: T0 + DEFAULTS.rollupEveryMs }); // due -> emits
    expect(rollupsOf(h)).toHaveLength(1);
    await runCycle({ ...healDeps(h), now: T0 + DEFAULTS.rollupEveryMs + hr(1) }); // not due
    expect(rollupsOf(h)).toHaveLength(1);
  });

  it('never rolls up when there is nothing to say (no heals)', async () => {
    const h = harness();
    await runCycle({
      observe: observing(OBSERVED.UP, { status: 302 }),
      loadState: h.loadState, saveState: h.saveState, alert: h.alert, now: T0 + hr(48), dryRun: false,
    });
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('a dry run emits no rollup and does not advance lastRollupAt', async () => {
    const h = harness();
    await runCycle({ ...healDeps(h), now: T0, dryRun: true });
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.store.state.lastRollupAt).toBe(0);
  });

  it('heals older than the retention window drop out of the 24h count', async () => {
    const h = harness();
    await runCycle({ ...healDeps(h), now: T0 });
    await runCycle({
      observe: observing(OBSERVED.UP, { status: 302 }),
      loadState: h.loadState, saveState: h.saveState, alert: h.alert,
      now: T0 + DEFAULTS.retentionMs + hr(1), dryRun: false,
    });
    expect(h.store.state.healsAt).toHaveLength(0);
  });
});
