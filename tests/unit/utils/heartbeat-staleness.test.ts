import { describe, expect, it } from 'vitest';
import type { CronDefinition } from '../../../src/types/index.js';
import {
  HEARTBEAT_STALENESS_FLOOR_MS,
  evaluateHeartbeatStaleness,
  scheduleCadenceMs,
} from '../../../src/utils/heartbeat-staleness.js';

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.parse('2026-08-18T12:00:00.000Z');

function cron(overrides: Partial<CronDefinition> = {}): CronDefinition {
  return {
    name: 'heartbeat',
    prompt: 'heartbeat',
    schedule: '4h',
    enabled: true,
    created_at: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

function heartbeatAge(hours: number): string {
  return new Date(NOW_MS - hours * HOUR_MS).toISOString();
}

describe('scheduleCadenceMs', () => {
  it('parses simple interval schedules', () => {
    expect(scheduleCadenceMs('30m')).toBe(30 * 60_000);
    expect(scheduleCadenceMs('12h')).toBe(12 * HOUR_MS);
    expect(scheduleCadenceMs('2d')).toBe(48 * HOUR_MS);
  });

  it('uses the maximum gap for an irregular cron expression', () => {
    expect(scheduleCadenceMs('13 1,5,9,13,17,21 * * *')).toBe(4 * HOUR_MS);
    expect(scheduleCadenceMs('0 1,23 * * *')).toBe(22 * HOUR_MS);
    expect(scheduleCadenceMs('0 9-17 * * *')).toBe(16 * HOUR_MS);
  });

  it('supports weekly schedules and Sunday 7 alias', () => {
    expect(scheduleCadenceMs('0 9 * * 1')).toBe(7 * 24 * HOUR_MS);
    expect(scheduleCadenceMs('0 9 * * 7')).toBe(7 * 24 * HOUR_MS);
  });

  it.each([
    ['13 1,5,9,13,17,21 * * *', 4 * HOUR_MS],
    ['33 2,6,10,14,18,22 * * *', 4 * HOUR_MS],
    ['53 3,7,11,15,19,23 * * *', 4 * HOUR_MS],
    ['13 0,4,8,12,16,20 * * *', 4 * HOUR_MS],
    ['0 8 * * *', 24 * HOUR_MS],
    ['0 */6 * * *', 6 * HOUR_MS],
    ['*/15 * * * *', 0.25 * HOUR_MS],
  ])('matches the fleet checker cadence vector for %s', (schedule, expected) => {
    expect(scheduleCadenceMs(schedule)).toBe(expected);
  });

  it('rejects unsupported, zero, and too-sparse schedules', () => {
    expect(scheduleCadenceMs('0h')).toBeNull();
    expect(scheduleCadenceMs('0 0 L * *')).toBeNull();
    expect(scheduleCadenceMs('0 0 * * MON')).toBeNull();
    expect(scheduleCadenceMs('0 8 * *')).toBeNull();
    expect(scheduleCadenceMs('0 8 * * * *')).toBeNull();
    expect(scheduleCadenceMs('0 99 * * *')).toBeNull();
    expect(scheduleCadenceMs('0 0 1 1 *')).toBeNull();
  });
});

describe('evaluateHeartbeatStaleness', () => {
  it('keeps a 12h agent healthy at 7.1h with a calibrated 24h bar', () => {
    const result = evaluateHeartbeatStaleness({
      lastHeartbeat: heartbeatAge(7.1),
      crons: [cron({ schedule: '12h' })],
      nowMs: NOW_MS,
    });
    expect(result).toMatchObject({
      stale: false,
      reason: 'ok',
      cadenceMs: 12 * HOUR_MS,
      thresholdMs: 24 * HOUR_MS,
    });
  });

  it('marks the same 12h agent stale only after its 24h bar', () => {
    const result = evaluateHeartbeatStaleness({
      lastHeartbeat: heartbeatAge(24.01),
      crons: [cron({ schedule: '12h' })],
      nowMs: NOW_MS,
    });
    expect(result.stale).toBe(true);
    expect(result.reason).toBe('heartbeat_stale');
  });

  it('treats equality with the bar as healthy', () => {
    const result = evaluateHeartbeatStaleness({
      lastHeartbeat: heartbeatAge(24),
      crons: [cron({ schedule: '12h' })],
      nowMs: NOW_MS,
    });
    expect(result.stale).toBe(false);
  });

  it('applies the five-hour floor to short schedules', () => {
    const result = evaluateHeartbeatStaleness({
      lastHeartbeat: heartbeatAge(4.9),
      crons: [cron({ schedule: '1h' })],
      nowMs: NOW_MS,
    });
    expect(result.thresholdMs).toBe(HEARTBEAT_STALENESS_FLOOR_MS);
    expect(result.stale).toBe(false);
  });

  it.each([
    ['missing heartbeat', undefined, [cron()], false, 'heartbeat_missing_or_unparseable'],
    ['malformed heartbeat', 'not-a-date', [cron()], false, 'heartbeat_missing_or_unparseable'],
    ['unreadable registry', heartbeatAge(0.1), [cron()], true, 'cron_registry_unreadable'],
    ['missing cron', heartbeatAge(0.1), [], false, 'heartbeat_cron_missing'],
    ['disabled cron', heartbeatAge(0.1), [cron({ enabled: false })], false, 'heartbeat_cron_disabled'],
    ['unparseable schedule', heartbeatAge(0.1), [cron({ schedule: '0 0 L * *' })], false, 'heartbeat_schedule_unparseable'],
  ])('fails closed for %s', (_label, lastHeartbeat, crons, cronRegistryUnreadable, reason) => {
    const result = evaluateHeartbeatStaleness({
      lastHeartbeat,
      crons: crons as CronDefinition[],
      cronRegistryUnreadable: cronRegistryUnreadable as boolean,
      nowMs: NOW_MS,
    });
    expect(result.stale).toBe(true);
    expect(result.reason).toBe(reason);
  });
});
