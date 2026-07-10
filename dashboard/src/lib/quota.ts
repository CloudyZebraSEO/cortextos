/**
 * Quota helpers for the dashboard's quota-usage indicator.
 *
 * Mirrors the OAuth-token fallback logic the bash watchdog uses
 * (`/root/cortextos/bin/quota-watchdog.sh`): read access token from
 * Claude Code's local credentials store, call Anthropic's OAuth usage API,
 * normalise to 0–1 utilization fractions.
 *
 * Adds a server-side last-good cache so transient 429s / network errors
 * don't blank the dashboard. On any failure we return the most recent
 * successful snapshot with `stale: true` and a `cache_age_ms` field;
 * the component renders an "Xm ago" suffix. Only when no cache exists
 * (cold boot) do we return null — that becomes "no data yet" in the UI.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';

const ANTHROPIC_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_CREDS = path.join(os.homedir(), '.claude', '.credentials.json');

const CACHE_DIR = path.join(
  process.env.CTX_ROOT ?? path.join(os.homedir(), '.cortextos', 'default'),
  'state',
  'dashboard',
);
const CACHE_PATH = path.join(CACHE_DIR, 'quota-last-good.json');

export interface QuotaSnapshot {
  five_hour_remaining_pct: number | null;
  seven_day_remaining_pct: number | null;
  five_hour_severity?: string;
  seven_day_severity?: string;
  five_hour_resets_at?: string;
  seven_day_resets_at?: string;
  five_hour_is_active?: boolean;
  seven_day_is_active?: boolean;
  fetched_at: string;
  source: 'env' | 'credentials.json' | 'accounts.json';
}

export interface QuotaResponse extends QuotaSnapshot {
  /** True when the snapshot came from cache (API call failed). */
  stale: boolean;
  /** Milliseconds since the cached snapshot was originally fetched. 0 if fresh. */
  cache_age_ms: number;
}

function getOAuthToken(): { token: string; source: QuotaSnapshot['source'] } | null {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return { token: process.env.CLAUDE_CODE_OAUTH_TOKEN, source: 'env' };
  }
  if (fs.existsSync(CLAUDE_CREDS)) {
    try {
      const raw = fs.readFileSync(CLAUDE_CREDS, 'utf-8');
      const parsed = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: string } };
      const token = parsed.claudeAiOauth?.accessToken;
      if (token) return { token, source: 'credentials.json' };
    } catch {
      /* fall through */
    }
  }
  return null;
}

function readCache(): QuotaSnapshot | null {
  if (!fs.existsSync(CACHE_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf-8')) as QuotaSnapshot;
  } catch {
    return null;
  }
}

function writeCache(snapshot: QuotaSnapshot): void {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_PATH, JSON.stringify(snapshot, null, 2));
  } catch {
    /* Best-effort: cache write failure shouldn't break the request. */
  }
}

interface RawUsageWindow {
  utilization?: number;
  percent?: number;
  resets_at?: string;
  severity?: string;
  is_active?: boolean;
}

interface RawUsageLimit extends RawUsageWindow {
  kind?: string;
}

function usageLimit(limits: RawUsageLimit[] | undefined, kind: string): RawUsageLimit | undefined {
  return limits?.find((limit) => limit.kind === kind);
}

function utilizationPercentFrom(window: RawUsageWindow | undefined): number | undefined {
  if (!window) return undefined;
  return window.percent ?? window.utilization;
}

function percentToFraction(v: number | undefined): number | undefined {
  if (v === undefined || v === null || !Number.isFinite(v)) return undefined;
  return v / 100;
}

async function fetchFresh(): Promise<QuotaSnapshot | null> {
  const auth = getOAuthToken();
  if (!auth) return null;

  const response = await fetch(ANTHROPIC_USAGE_URL, {
    headers: {
      Authorization: `Bearer ${auth.token}`,
      'anthropic-beta': 'oauth-2025-04-20',
    },
  });
  if (!response.ok) return null;

  // The Anthropic OAuth usage API returns PERCENT values, not normalized
  // fractions. Keep this in sync with src/bus/oauth.ts: prefer limits[] because
  // its kind labels declare the window (`session` = 5h, `weekly_all` = 7d),
  // then fall back to the nested window objects. Never infer units from
  // magnitude: percent=1 means 1% used / 99% remaining, not 100% used.
  //
  // Historical context: the API actually returns NESTED objects:
  //   { five_hour: { utilization: 77.0, resets_at: "..." }, seven_day: {...}, ... }
  // We previously parsed flat fields (five_hour_utilization) which always
  // returned undefined → normalize → 0 → "100% remaining" regardless of
  // real usage. Hence the "stuck at 100%" UX bug. The follow-up bug inferred
  // the scale from numeric magnitude, so percent=1 rendered "0% remaining."
  // The property is the API's stated unit, not the numeric magnitude.
  const data = (await response.json()) as {
    limits?: RawUsageLimit[];
    five_hour?: RawUsageWindow;
    seven_day?: RawUsageWindow;
    five_hour_utilization?: number;
    seven_day_utilization?: number;
    fiveHourUtilization?: number;
    sevenDayUtilization?: number;
  };

  const fiveHourLimit = usageLimit(data.limits, 'session');
  const sevenDayLimit = usageLimit(data.limits, 'weekly_all');

  const fiveH = percentToFraction(utilizationPercentFrom(fiveHourLimit))
    ?? percentToFraction(utilizationPercentFrom(data.five_hour))
    ?? percentToFraction(data.five_hour_utilization ?? data.fiveHourUtilization);
  const sevenD = percentToFraction(utilizationPercentFrom(sevenDayLimit))
    ?? percentToFraction(utilizationPercentFrom(data.seven_day))
    ?? percentToFraction(data.seven_day_utilization ?? data.sevenDayUtilization);

  const remainingPct = (utilization: number | undefined): number | null =>
    utilization === undefined ? null : Math.round((1 - utilization) * 100);

  return {
    five_hour_remaining_pct: remainingPct(fiveH),
    seven_day_remaining_pct: remainingPct(sevenD),
    five_hour_severity: fiveHourLimit?.severity ?? data.five_hour?.severity,
    seven_day_severity: sevenDayLimit?.severity ?? data.seven_day?.severity,
    five_hour_resets_at: fiveHourLimit?.resets_at ?? data.five_hour?.resets_at,
    seven_day_resets_at: sevenDayLimit?.resets_at ?? data.seven_day?.resets_at,
    five_hour_is_active: fiveHourLimit?.is_active ?? data.five_hour?.is_active,
    seven_day_is_active: sevenDayLimit?.is_active ?? data.seven_day?.is_active,
    fetched_at: new Date().toISOString(),
    source: auth.source,
  };
}

/**
 * Fetch a quota response. Always returns the freshest available data:
 * a fresh API call when it succeeds, the cached last-good when it
 * doesn't, or null when neither is available (cold-boot only).
 */
export async function fetchQuotaSnapshot(): Promise<QuotaResponse | null> {
  const fresh = await fetchFresh();
  if (fresh) {
    writeCache(fresh);
    return { ...fresh, stale: false, cache_age_ms: 0 };
  }

  const cached = readCache();
  if (cached) {
    const cacheAgeMs = Date.now() - new Date(cached.fetched_at).getTime();
    return { ...cached, stale: true, cache_age_ms: Math.max(0, cacheAgeMs) };
  }

  return null;
}
