/**
 * tests/unit/monitors/quota-monitor.test.ts
 *
 * Pins the design-of-record for the Claude usage-cap detector (Steve GO 2026-07-09).
 * The cases that matter are the ones that encode *why* the naive detector was wrong:
 *
 *   - `cached` must NEVER influence the verdict (provenance != freshness). The usage
 *     cache is shared across processes, so cached:true is the NORMAL case.
 *   - staleness must be the AGE of fetched_at.
 *   - a stale/failed read must resolve to STALE, never to "ok" and never to "capped".
 *   - both windows are independent; the 5h cap bites separately from the weekly.
 *   - a monitor that cannot see must say so (blind announcement).
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULTS,
  LEVEL,
  evaluateUsage,
  nextEpisodeState,
  initialEpisodeState,
  formatNotification,
} from '../../../scripts/quota-monitor.mjs';

const NOW = Date.parse('2026-07-09T22:00:00.000Z');
const fresh = (over: Record<string, unknown> = {}) => ({
  account: 'credentials-file',
  five_hour_utilization: 0.09,
  seven_day_utilization: 0.02,
  fetched_at: new Date(NOW - 20_000).toISOString(), // 20s old
  cached: true, // the NORMAL case for a non-first caller
  ...over,
});

describe('evaluateUsage — freshness is the age of fetched_at, never the cached flag', () => {
  it('treats cached:true with a fresh fetched_at as perfectly good data', () => {
    const r = evaluateUsage(fresh({ cached: true }), NOW);
    expect(r.level).toBe(LEVEL.OK);
  });

  it('treats cached:false with a STALE fetched_at as stale (cached is not consulted)', () => {
    const snap = fresh({ cached: false, fetched_at: new Date(NOW - DEFAULTS.maxAgeMs - 1_000).toISOString() });
    const r = evaluateUsage(snap, NOW);
    expect(r.level).toBe(LEVEL.STALE);
  });

  it('verdict is identical regardless of the cached flag, all else equal', () => {
    const a = evaluateUsage(fresh({ cached: true, seven_day_utilization: 0.95 }), NOW);
    const b = evaluateUsage(fresh({ cached: false, seven_day_utilization: 0.95 }), NOW);
    expect(a.level).toBe(b.level);
    expect(a.level).toBe(LEVEL.WARN);
  });

  it('a reading older than maxAgeMs is STALE — never "ok"', () => {
    const snap = fresh({ fetched_at: new Date(NOW - DEFAULTS.maxAgeMs - 1).toISOString() });
    expect(evaluateUsage(snap, NOW).level).toBe(LEVEL.STALE);
  });

  it('unparseable or missing fetched_at is STALE', () => {
    expect(evaluateUsage(fresh({ fetched_at: 'not-a-date' }), NOW).level).toBe(LEVEL.STALE);
    expect(evaluateUsage(fresh({ fetched_at: undefined }), NOW).level).toBe(LEVEL.STALE);
  });

  it('missing/invalid utilization is STALE, not ok (cannot assert "we are fine")', () => {
    expect(evaluateUsage(fresh({ seven_day_utilization: undefined }), NOW).level).toBe(LEVEL.STALE);
    expect(evaluateUsage(fresh({ five_hour_utilization: 'x' }), NOW).level).toBe(LEVEL.STALE);
  });

  it('a clock-skewed reading from the future is usable, not stale', () => {
    const snap = fresh({ fetched_at: new Date(NOW + 60_000).toISOString() });
    expect(evaluateUsage(snap, NOW).level).toBe(LEVEL.OK);
  });

  it('a null snapshot (failed read) is STALE', () => {
    expect(evaluateUsage(null, NOW).level).toBe(LEVEL.STALE);
  });
});

describe('evaluateUsage — both windows are independent; alert on either', () => {
  it('warns when seven_day crosses 0.94 while five_hour is low', () => {
    const r = evaluateUsage(fresh({ seven_day_utilization: 0.94 }), NOW);
    expect(r.level).toBe(LEVEL.WARN);
    expect(r.windows.map((w: { window: string }) => w.window)).toEqual(['seven_day']);
  });

  it('warns when five_hour crosses 0.94 while seven_day is low (5h bites independently)', () => {
    const r = evaluateUsage(fresh({ five_hour_utilization: 0.96 }), NOW);
    expect(r.level).toBe(LEVEL.WARN);
    expect(r.windows.map((w: { window: string }) => w.window)).toEqual(['five_hour']);
  });

  it('alerts at/above the alert threshold', () => {
    expect(evaluateUsage(fresh({ seven_day_utilization: 0.99 }), NOW).level).toBe(LEVEL.ALERT);
    expect(evaluateUsage(fresh({ five_hour_utilization: 0.995 }), NOW).level).toBe(LEVEL.ALERT);
  });

  it('alert on one window outranks warn on the other', () => {
    const r = evaluateUsage(fresh({ five_hour_utilization: 0.99, seven_day_utilization: 0.95 }), NOW);
    expect(r.level).toBe(LEVEL.ALERT);
    expect(r.windows).toHaveLength(2);
  });

  it('the live production baseline (5h 0.09, 7d 0.02) is ok', () => {
    expect(evaluateUsage(fresh(), NOW).level).toBe(LEVEL.OK);
  });
});

describe('nextEpisodeState — alert-once-per-episode, reset on recovery', () => {
  it('notifies once on escalation and stays quiet while the level holds', () => {
    let s = initialEpisodeState();
    let r = nextEpisodeState(s, LEVEL.WARN);
    expect(r.notify).toMatchObject({ kind: 'escalation', level: LEVEL.WARN });
    r = nextEpisodeState(r.state, LEVEL.WARN);
    expect(r.notify).toBeNull();
  });

  it('notifies again when warn escalates to alert', () => {
    const warned = nextEpisodeState(initialEpisodeState(), LEVEL.WARN).state;
    const r = nextEpisodeState(warned, LEVEL.ALERT);
    expect(r.notify).toMatchObject({ kind: 'escalation', level: LEVEL.ALERT });
  });

  it('does not re-notify on de-escalation alert -> warn (still bad, would be noise)', () => {
    const alerted = nextEpisodeState(initialEpisodeState(), LEVEL.ALERT).state;
    expect(nextEpisodeState(alerted, LEVEL.WARN).notify).toBeNull();
  });

  it('notifies recovery exactly once when returning to ok', () => {
    const alerted = nextEpisodeState(initialEpisodeState(), LEVEL.ALERT).state;
    const rec = nextEpisodeState(alerted, LEVEL.OK);
    expect(rec.notify).toMatchObject({ kind: 'recovery' });
    expect(nextEpisodeState(rec.state, LEVEL.OK).notify).toBeNull();
  });

  it('never notifies recovery when it was ok all along', () => {
    expect(nextEpisodeState(initialEpisodeState(), LEVEL.OK).notify).toBeNull();
  });
});

describe('nextEpisodeState — a check that cannot see must say so', () => {
  it('announces BLIND after staleNotifyAfter consecutive stale reads, exactly once', () => {
    let s = initialEpisodeState();
    for (let i = 1; i < DEFAULTS.staleNotifyAfter; i++) {
      const r = nextEpisodeState(s, LEVEL.STALE);
      expect(r.notify).toBeNull();
      s = r.state;
    }
    const blind = nextEpisodeState(s, LEVEL.STALE);
    expect(blind.notify).toMatchObject({ kind: 'blind' });
    // and does not repeat
    expect(nextEpisodeState(blind.state, LEVEL.STALE).notify).toBeNull();
  });

  it('a successful read clears the blind condition and the stale streak', () => {
    let s = initialEpisodeState();
    for (let i = 0; i < DEFAULTS.staleNotifyAfter; i++) s = nextEpisodeState(s, LEVEL.STALE).state;
    expect(s.blindAnnounced).toBe(true);
    const ok = nextEpisodeState(s, LEVEL.OK);
    expect(ok.state.blindAnnounced).toBe(false);
    expect(ok.state.staleStreak).toBe(0);
  });

  it('staleness does NOT silently reset a live alert episode', () => {
    const alerted = nextEpisodeState(initialEpisodeState(), LEVEL.ALERT).state;
    const stale = nextEpisodeState(alerted, LEVEL.STALE);
    expect(stale.state.level).toBe(LEVEL.ALERT);
    // returning to alert must not re-notify — the episode never ended
    expect(nextEpisodeState(stale.state, LEVEL.ALERT).notify).toBeNull();
  });
});

describe('formatNotification', () => {
  it('an alert carries the do-NOT-restart guidance (restarting cannot help; cap is account-wide)', () => {
    const snap = fresh({ seven_day_utilization: 0.995 });
    const result = evaluateUsage(snap, NOW);
    const text = formatNotification({ kind: 'escalation', level: LEVEL.ALERT }, result, snap);
    expect(text).toMatch(/do not restart/i);
    expect(text).toMatch(/resets 10am ET/i);
  });

  it('a blind notice refuses to assert either ok or capped', () => {
    const text = formatNotification(
      { kind: 'blind', level: LEVEL.STALE },
      { level: LEVEL.STALE, reason: 'usage API read failed', ageMs: null, windows: [] },
      fresh(),
    );
    expect(text).toMatch(/BLIND/);
    expect(text).toMatch(/Not asserting ok or capped/i);
  });
});
