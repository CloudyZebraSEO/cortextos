/**
 * tests/unit/monitors/voice-probe.test.ts
 *
 * Pins the alerting policy for the shell-only voice-tunnel probe (Steve GO 2026-07-09).
 *
 * The behavioural change that matters: the old agent-cron watchdog alerted on EVERY
 * auto-heal. That was survivable at a 30min cadence and would spam at 5min. The new
 * policy is state-change-only, with transient self-heals SILENT and a single
 * FLAPPING announcement when heals exceed the >3/hr rule.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULTS,
  OBSERVED,
  nextProbeState,
  initialProbeState,
  formatProbeNotification,
} from '../../../scripts/voice-probe.mjs';

const T0 = Date.parse('2026-07-09T12:00:00.000Z');
const min = (n: number) => n * 60_000;

describe('nextProbeState — state-change only', () => {
  it('a healthy probe on a healthy tunnel is silent', () => {
    const r = nextProbeState(initialProbeState(), OBSERVED.UP, T0);
    expect(r.notify).toBeNull();
    expect(r.state.service).toBe('up');
  });

  it('alerts ONCE when a failed heal takes the service down', () => {
    const first = nextProbeState(initialProbeState(), OBSERVED.DOWN, T0);
    expect(first.notify).toMatchObject({ kind: 'outage' });
    // ongoing outage: no re-alert every cycle
    const second = nextProbeState(first.state, OBSERVED.DOWN, T0 + min(5));
    expect(second.notify).toBeNull();
  });

  it('alerts recovery once when the tunnel comes back after an announced outage', () => {
    const down = nextProbeState(initialProbeState(), OBSERVED.DOWN, T0).state;
    const back = nextProbeState(down, OBSERVED.UP, T0 + min(10));
    expect(back.notify).toMatchObject({ kind: 'recovered' });
    expect(nextProbeState(back.state, OBSERVED.UP, T0 + min(15)).notify).toBeNull();
  });

  it('a heal that follows an ANNOUNCED outage still reports recovery', () => {
    const down = nextProbeState(initialProbeState(), OBSERVED.DOWN, T0).state;
    const healed = nextProbeState(down, OBSERVED.HEALED, T0 + min(5));
    expect(healed.notify).toMatchObject({ kind: 'recovered' });
    expect(healed.state.service).toBe('up');
  });
});

describe('nextProbeState — transient self-heals are silent (the 5min-cadence fix)', () => {
  it('a drop that self-heals inside one cycle raises NO alert', () => {
    const r = nextProbeState(initialProbeState(), OBSERVED.HEALED, T0);
    expect(r.notify).toBeNull();
    expect(r.state.service).toBe('up');
    expect(r.state.healsAt).toHaveLength(1);
  });

  it('heals below the flap threshold stay silent', () => {
    let s = initialProbeState();
    for (let i = 0; i < DEFAULTS.flapThreshold; i++) {
      const r = nextProbeState(s, OBSERVED.HEALED, T0 + min(i * 10));
      expect(r.notify).toBeNull();
      s = r.state;
    }
    expect(s.healsAt).toHaveLength(DEFAULTS.flapThreshold);
  });
});

describe('nextProbeState — flap detection (>3 heals/hr), announced once', () => {
  it('announces FLAPPING when heals exceed the threshold inside the window', () => {
    let s = initialProbeState();
    let last;
    for (let i = 0; i <= DEFAULTS.flapThreshold; i++) {
      last = nextProbeState(s, OBSERVED.HEALED, T0 + min(i * 5));
      s = last.state;
    }
    expect(last!.notify).toMatchObject({ kind: 'flapping' });
    expect(last!.notify!.healCount).toBe(DEFAULTS.flapThreshold + 1);
  });

  it('does not repeat the flapping announcement while it keeps flapping', () => {
    let s = initialProbeState();
    for (let i = 0; i <= DEFAULTS.flapThreshold; i++) s = nextProbeState(s, OBSERVED.HEALED, T0 + min(i * 5)).state;
    expect(s.flapAnnounced).toBe(true);
    const again = nextProbeState(s, OBSERVED.HEALED, T0 + min(30));
    expect(again.notify).toBeNull();
  });

  it('the flap latch releases once the FLAP window drains (heals stay for the 24h rollup)', () => {
    let s = initialProbeState();
    for (let i = 0; i <= DEFAULTS.flapThreshold; i++) s = nextProbeState(s, OBSERVED.HEALED, T0 + min(i * 5)).state;
    expect(s.flapAnnounced).toBe(true);

    // Quiet past the FLAP window: latch releases. Heals are RETAINED (24h) so the
    // rollup can still report sub-threshold activity — retention != flap window.
    const quiet = nextProbeState(s, OBSERVED.UP, T0 + DEFAULTS.flapWindowMs + min(60));
    expect(quiet.state.healsAt.length).toBeGreaterThan(0);
    expect(quiet.state.flapAnnounced).toBe(false);

    // A fresh burst can announce again.
    let s2 = quiet.state;
    let last;
    const base = T0 + DEFAULTS.flapWindowMs + min(61);
    for (let i = 0; i <= DEFAULTS.flapThreshold; i++) {
      last = nextProbeState(s2, OBSERVED.HEALED, base + min(i));
      s2 = last.state;
    }
    expect(last!.notify).toMatchObject({ kind: 'flapping' });
  });

  it('flapping outranks a routine recovery notice (it is the underlying signal)', () => {
    let s = initialProbeState();
    for (let i = 0; i < DEFAULTS.flapThreshold; i++) s = nextProbeState(s, OBSERVED.HEALED, T0 + min(i)).state;
    s = { ...s, service: 'down' }; // an outage was announced
    const r = nextProbeState(s, OBSERVED.HEALED, T0 + min(DEFAULTS.flapThreshold));
    expect(r.notify).toMatchObject({ kind: 'flapping' });
  });
});

describe('formatProbeNotification', () => {
  it('an outage names the hub state and promises no re-alert until recovery', () => {
    const text = formatProbeNotification({ kind: 'outage' }, { domain: 'd', detail: 'timeout', hubUp: false, hubPort: 8790 });
    expect(text).toMatch(/VOICE DOWN/);
    expect(text).toMatch(/hub :8790 is also DOWN/);
    expect(text).toMatch(/next alert is on RECOVERY/i);
  });

  it('a flapping notice points at the network path, not the tunnel', () => {
    const text = formatProbeNotification({ kind: 'flapping', healCount: 4 }, { domain: 'd' });
    expect(text).toMatch(/FLAPPING/);
    expect(text).toMatch(/4 times/);
    expect(text).toMatch(/network path/i);
  });
});
