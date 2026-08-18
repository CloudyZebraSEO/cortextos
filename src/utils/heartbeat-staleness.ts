import type { CronDefinition } from '../types/index.js';

export const HEARTBEAT_STALENESS_FLOOR_MS = 5 * 60 * 60 * 1000;
export const HEARTBEAT_STALENESS_MULTIPLIER = 2;

const WINDOW_START_MS = Date.UTC(2026, 0, 1);
const WINDOW_DAYS = 371;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type HeartbeatStalenessReason =
  | 'ok'
  | 'heartbeat_missing_or_unparseable'
  | 'cron_registry_unreadable'
  | 'heartbeat_cron_missing'
  | 'heartbeat_cron_disabled'
  | 'heartbeat_schedule_unparseable'
  | 'heartbeat_stale';

export interface HeartbeatStalenessResult {
  stale: boolean;
  reason: HeartbeatStalenessReason;
  ageMs: number | null;
  cadenceMs: number | null;
  thresholdMs: number | null;
}

export interface EvaluateHeartbeatStalenessOptions {
  lastHeartbeat: unknown;
  crons: CronDefinition[];
  cronRegistryUnreadable?: boolean;
  nowMs?: number;
}

/**
 * Derive the longest legitimate silent interval for a recurring schedule.
 *
 * Simple duration schedules are exact. Five-field cron expressions are
 * enumerated over a deterministic 53-week window so irregular schedules use
 * their maximum gap rather than their minimum or average. Unsupported syntax
 * returns null; callers must fail closed rather than inventing a fallback.
 */
export function scheduleCadenceMs(schedule: string): number | null {
  const simple = parseInterval(schedule);
  if (simple !== null) return simple;

  const fires = cronFireTimes(schedule);
  if (fires === null || fires.length < 3) return null;

  let maxGap = 0;
  for (let i = 1; i < fires.length; i++) {
    maxGap = Math.max(maxGap, fires[i] - fires[i - 1]);
  }
  return maxGap > 0 ? maxGap : null;
}

/**
 * Evaluate heartbeat freshness against the owning agent's enabled heartbeat
 * cron. Missing evidence is stale: a fresh heartbeat cannot prove that its
 * recurring writer is still configured and readable.
 */
export function evaluateHeartbeatStaleness(
  options: EvaluateHeartbeatStalenessOptions,
): HeartbeatStalenessResult {
  const nowMs = options.nowMs ?? Date.now();
  const heartbeatMs = typeof options.lastHeartbeat === 'string'
    ? Date.parse(options.lastHeartbeat)
    : NaN;

  if (!Number.isFinite(heartbeatMs)) {
    return unavailable('heartbeat_missing_or_unparseable');
  }

  const ageMs = nowMs - heartbeatMs;
  if (options.cronRegistryUnreadable) {
    return unavailable('cron_registry_unreadable', ageMs);
  }

  const heartbeatCrons = options.crons.filter(cron => /heartbeat/i.test(cron.name));
  if (heartbeatCrons.length === 0) {
    return unavailable('heartbeat_cron_missing', ageMs);
  }

  const enabledHeartbeat = heartbeatCrons.find(cron => cron.enabled);
  if (!enabledHeartbeat) {
    return unavailable('heartbeat_cron_disabled', ageMs);
  }

  const cadenceMs = scheduleCadenceMs(enabledHeartbeat.schedule);
  if (cadenceMs === null) {
    return unavailable('heartbeat_schedule_unparseable', ageMs);
  }

  const thresholdMs = Math.max(
    HEARTBEAT_STALENESS_FLOOR_MS,
    HEARTBEAT_STALENESS_MULTIPLIER * cadenceMs,
  );
  const stale = ageMs > thresholdMs;
  return {
    stale,
    reason: stale ? 'heartbeat_stale' : 'ok',
    ageMs,
    cadenceMs,
    thresholdMs,
  };
}

function unavailable(
  reason: Exclude<HeartbeatStalenessReason, 'ok' | 'heartbeat_stale'>,
  ageMs: number | null = null,
): HeartbeatStalenessResult {
  return { stale: true, reason, ageMs, cadenceMs: null, thresholdMs: null };
}

function parseInterval(schedule: string): number | null {
  const match = /^(\d+)\s*([mhd])$/.exec(schedule.trim());
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const multiplier = match[2] === 'm' ? MINUTE_MS : match[2] === 'h' ? HOUR_MS : DAY_MS;
  return value * multiplier;
}

function parseField(spec: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>();
  for (const rawPart of spec.split(',')) {
    const part = rawPart.trim();
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match) return null;

    const step = match[3] === undefined ? 1 : Number(match[3]);
    if (!Number.isSafeInteger(step) || step < 1) return null;

    let low: number;
    let high: number;
    if (match[1] === '*') {
      if (match[2] !== undefined) return null;
      low = min;
      high = max;
    } else {
      low = Number(match[1]);
      high = match[2] !== undefined
        ? Number(match[2])
        : match[3] !== undefined ? max : low;
    }

    if (
      !Number.isSafeInteger(low) ||
      !Number.isSafeInteger(high) ||
      low < min ||
      high > max ||
      low > high
    ) {
      return null;
    }

    for (let value = low; value <= high; value += step) values.add(value);
  }
  return values.size > 0 ? values : null;
}

function cronFireTimes(schedule: string): number[] | null {
  const fields = schedule.trim().split(/\s+/);
  if (fields.length !== 5) return null;

  const minutes = parseField(fields[0], 0, 59);
  const hours = parseField(fields[1], 0, 23);
  const daysOfMonth = parseField(fields[2], 1, 31);
  const months = parseField(fields[3], 1, 12);
  const rawDaysOfWeek = parseField(fields[4], 0, 7);
  if (!minutes || !hours || !daysOfMonth || !months || !rawDaysOfWeek) return null;

  const daysOfWeek = new Set([...rawDaysOfWeek].map(day => day === 7 ? 0 : day));
  const dayOfMonthRestricted = !/^\*(\/1)?$/.test(fields[2].trim());
  const dayOfWeekRestricted = !/^\*(\/1)?$/.test(fields[4].trim());
  const sortedHours = [...hours].sort((a, b) => a - b);
  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  const fires: number[] = [];

  for (let dayIndex = 0; dayIndex < WINDOW_DAYS; dayIndex++) {
    const day = new Date(WINDOW_START_MS + dayIndex * DAY_MS);
    if (!months.has(day.getUTCMonth() + 1)) continue;

    const dayOfMonthMatches = daysOfMonth.has(day.getUTCDate());
    const dayOfWeekMatches = daysOfWeek.has(day.getUTCDay());
    const dayMatches = dayOfMonthRestricted && dayOfWeekRestricted
      ? dayOfMonthMatches || dayOfWeekMatches
      : dayOfMonthMatches && dayOfWeekMatches;
    if (!dayMatches) continue;

    for (const hour of sortedHours) {
      for (const minute of sortedMinutes) {
        fires.push(day.getTime() + hour * HOUR_MS + minute * MINUTE_MS);
      }
    }
  }

  return fires;
}
