/**
 * OAuth token rotation system for cortextOS.
 *
 * Manages multi-account Claude OAuth credentials with automatic rotation
 * based on utilization thresholds.
 *
 * Key invariants:
 * - Refresh tokens are one-time use — always write accounts.json atomically
 *   BEFORE any preflight that could fail
 * - CLAUDE_CODE_OAUTH_TOKEN is a bare access token string (not JSON blob)
 * - accounts.json lives at state/oauth/accounts.json (per-instance, not per-org)
 * - Usage cache TTL = 3 minutes (API rate limit ~5 req/token)
 */

import { existsSync, readFileSync, chmodSync } from 'fs';
import { join } from 'path';
import { atomicWriteSync, ensureDir } from '../utils/atomic.js';
import { claudeCredentialsPath, readClaudeCredentialsToken } from '../utils/credentials.js';

// Re-exported so existing importers (and tests) can keep sourcing the single
// shared credential-store reader from this module.
export { readClaudeCredentialsToken } from '../utils/credentials.js';

// --- Types ---

export interface OAuthAccount {
  label: string;
  access_token: string;
  refresh_token: string;
  expires_at: number; // Unix ms
  last_refreshed: string; // ISO 8601
  five_hour_utilization?: number; // 0.0–1.0 when known; absent means cannot decide
  seven_day_utilization?: number; // 0.0–1.0 when known; absent means cannot decide
}

export interface AccountsStore {
  active: string;
  accounts: Record<string, OAuthAccount>;
  rotation_log: RotationLogEntry[];
}

export interface RotationLogEntry {
  timestamp: string;
  from: string;
  to: string;
  reason: string;
  five_hour_util?: number;
  seven_day_util?: number;
}

export interface UsageSnapshot {
  account: string;
  five_hour_utilization?: number;
  seven_day_utilization?: number;
  five_hour_severity?: string;
  seven_day_severity?: string;
  five_hour_resets_at?: string;
  seven_day_resets_at?: string;
  five_hour_is_active?: boolean;
  seven_day_is_active?: boolean;
  fetched_at: string;
}

export interface UsageCache {
  snapshot: UsageSnapshot;
  expires_at: number; // Unix ms
}

export interface CheckUsageResult {
  account: string;
  five_hour_utilization?: number;
  seven_day_utilization?: number;
  five_hour_severity?: string;
  seven_day_severity?: string;
  five_hour_resets_at?: string;
  seven_day_resets_at?: string;
  five_hour_is_active?: boolean;
  seven_day_is_active?: boolean;
  cached: boolean;
  fetched_at: string;
}

export interface OAuthTokenSource {
  accessToken: string;
  accountName: string;
  source: 'accounts.json' | 'credentials-file';
}

export interface RotateResult {
  rotated: boolean;
  reason: string;
  from?: string;
  to?: string;
}

const CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes
const ROTATION_LOG_MAX = 50;

// Utilization thresholds for rotation trigger
const THRESHOLD_5H = 0.85;
const THRESHOLD_7D = 0.80;
// Alert thresholds (warn before rotating)
export const ALERT_5H = 0.80;
export const ALERT_7D = 0.70;

// --- Path helpers ---

function oauthDir(ctxRoot: string): string {
  return join(ctxRoot, 'state', 'oauth');
}

function accountsPath(ctxRoot: string): string {
  return join(oauthDir(ctxRoot), 'accounts.json');
}

function usageDir(ctxRoot: string): string {
  return join(ctxRoot, 'state', 'usage');
}

function usageCachePath(ctxRoot: string): string {
  return join(usageDir(ctxRoot), 'cache.json');
}

function usageLatestPath(ctxRoot: string): string {
  return join(usageDir(ctxRoot), 'latest.json');
}

function usageDailyPath(ctxRoot: string): string {
  const today = new Date().toISOString().split('T')[0];
  return join(usageDir(ctxRoot), `${today}.jsonl`);
}

// --- Account store helpers ---

export function loadAccounts(ctxRoot: string): AccountsStore | null {
  const path = accountsPath(ctxRoot);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as AccountsStore;
  } catch {
    return null;
  }
}

function saveAccounts(ctxRoot: string, store: AccountsStore): void {
  ensureDir(oauthDir(ctxRoot));
  const path = accountsPath(ctxRoot);
  atomicWriteSync(path, JSON.stringify(store, null, 2));
  try { chmodSync(path, 0o600); } catch { /* ignore */ }
}

export function getActiveAccount(ctxRoot: string): { name: string; account: OAuthAccount } | null {
  const store = loadAccounts(ctxRoot);
  if (!store) return null;
  const account = store.accounts[store.active];
  if (!account) return null;
  return { name: store.active, account };
}

export function getAuthoritativeOAuthToken(
  ctxRoot: string,
  account?: string,
  credentialsFilePath = claudeCredentialsPath(),
): OAuthTokenSource {
  if (account) {
    const store = loadAccounts(ctxRoot);
    const acct = store?.accounts[account];
    if (!acct) throw new Error(`Account "${account}" not found in accounts.json`);
    return { accessToken: acct.access_token, accountName: account, source: 'accounts.json' };
  }

  const active = getActiveAccount(ctxRoot);
  if (active) {
    return {
      accessToken: active.account.access_token,
      accountName: active.name,
      source: 'accounts.json',
    };
  }

  const credentialsToken = readClaudeCredentialsToken(credentialsFilePath);
  if (credentialsToken) {
    return {
      accessToken: credentialsToken,
      accountName: 'credentials-file',
      source: 'credentials-file',
    };
  }

  throw new Error(
    'No OAuth token available (no accounts.json active token and no ~/.claude/.credentials.json claudeAiOauth.accessToken)',
  );
}

// --- Usage cache helpers ---

function loadCache(ctxRoot: string): UsageCache | null {
  const path = usageCachePath(ctxRoot);
  if (!existsSync(path)) return null;
  try {
    const cache = JSON.parse(readFileSync(path, 'utf-8')) as UsageCache;
    return cache;
  } catch {
    return null;
  }
}

function saveCache(ctxRoot: string, snapshot: UsageSnapshot): void {
  ensureDir(usageDir(ctxRoot));
  const cache: UsageCache = {
    snapshot,
    expires_at: Date.now() + CACHE_TTL_MS,
  };
  atomicWriteSync(usageCachePath(ctxRoot), JSON.stringify(cache, null, 2));
  atomicWriteSync(usageLatestPath(ctxRoot), JSON.stringify(snapshot, null, 2));

  // Append to daily JSONL log
  const { appendFileSync } = require('fs');
  try {
    appendFileSync(usageDailyPath(ctxRoot), JSON.stringify(snapshot) + '\n');
  } catch { /* ignore */ }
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

function percentToFraction(v: number | undefined): number | undefined {
  if (v === undefined || !Number.isFinite(v)) return undefined;
  return v / 100;
}

function utilizationPercentFrom(window: RawUsageWindow | undefined): number | undefined {
  if (!window) return undefined;
  return window.percent ?? window.utilization;
}

function usageLimit(limits: RawUsageLimit[] | undefined, kind: string): RawUsageLimit | undefined {
  return limits?.find((limit) => limit.kind === kind);
}

// --- check-usage-api ---

/**
 * Fetch utilization from Anthropic usage API for the active account.
 * Respects 3-minute TTL cache to avoid hitting rate limits.
 */
export async function checkUsageApi(
  ctxRoot: string,
  opts: { force?: boolean; account?: string } = {},
): Promise<CheckUsageResult> {
  // Check cache first (unless force)
  if (!opts.force) {
    const cache = loadCache(ctxRoot);
    if (cache && cache.expires_at > Date.now()) {
      return { ...cache.snapshot, cached: true };
    }
  }

  const { accessToken, accountName } = getAuthoritativeOAuthToken(ctxRoot, opts.account);

  const response = await fetch('https://api.anthropic.com/api/oauth/usage', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
    },
  });

  if (!response.ok) {
    throw new Error(`Usage API returned ${response.status}: ${await response.text()}`);
  }

  // The Anthropic OAuth usage API returns PERCENT values, not normalized
  // fractions. Prefer limits[] because its kind labels declare the window:
  //   session    → 5h cap
  //   weekly_all → 7d cap
  // Fallback to nested five_hour/seven_day utilization only as a percent field.
  // Never infer the unit from magnitude: percent=1 means 1%, not 100%.
  //
  // Historical context: the API also returns NESTED objects:
  //   { five_hour: { utilization, resets_at }, seven_day: {...}, ... }
  // The earlier flat-only parsing always returned undefined → normalize → 0
  // → "100% remaining" regardless of real usage. That made the watchdog
  // blind to real burn (it tripped only on ccusage's heuristic) and
  // hid Sondre's actual quota in the dashboard. Flat fallbacks are still raw
  // API fields, so they are treated as percent too. Keep dashboard/src/lib/quota.ts
  // in sync with this source-unit parsing.
  const data = await response.json() as {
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

  const fiveHour = percentToFraction(utilizationPercentFrom(fiveHourLimit))
    ?? percentToFraction(utilizationPercentFrom(data.five_hour))
    ?? percentToFraction(data.five_hour_utilization ?? data.fiveHourUtilization);
  const sevenDay = percentToFraction(utilizationPercentFrom(sevenDayLimit))
    ?? percentToFraction(utilizationPercentFrom(data.seven_day))
    ?? percentToFraction(data.seven_day_utilization ?? data.sevenDayUtilization);
  const fetchedAt = new Date().toISOString();

  const snapshot: UsageSnapshot = {
    account: accountName,
    five_hour_utilization: fiveHour,
    seven_day_utilization: sevenDay,
    five_hour_severity: fiveHourLimit?.severity ?? data.five_hour?.severity,
    seven_day_severity: sevenDayLimit?.severity ?? data.seven_day?.severity,
    five_hour_resets_at: fiveHourLimit?.resets_at ?? data.five_hour?.resets_at,
    seven_day_resets_at: sevenDayLimit?.resets_at ?? data.seven_day?.resets_at,
    five_hour_is_active: fiveHourLimit?.is_active ?? data.five_hour?.is_active,
    seven_day_is_active: sevenDayLimit?.is_active ?? data.seven_day?.is_active,
    fetched_at: fetchedAt,
  };

  // Update cache and accounts.json utilization fields
  saveCache(ctxRoot, snapshot);

  const store = loadAccounts(ctxRoot);
  if (store && store.accounts[accountName]) {
    if (fiveHour !== undefined) store.accounts[accountName].five_hour_utilization = fiveHour;
    if (sevenDay !== undefined) store.accounts[accountName].seven_day_utilization = sevenDay;
    saveAccounts(ctxRoot, store);
  }

  return { ...snapshot, cached: false };
}

// --- refresh-oauth-token ---

/**
 * Refresh an OAuth token for the given account.
 * CRITICAL: writes accounts.json atomically BEFORE returning.
 * Refresh tokens are one-time use — the write must never be deferred.
 */
export async function refreshOAuthToken(
  ctxRoot: string,
  accountName?: string,
): Promise<{ account: string; expires_at: number }> {
  const store = loadAccounts(ctxRoot);
  if (!store) throw new Error('No accounts.json found. Cannot refresh.');

  const name = accountName || store.active;
  const account = store.accounts[name];
  if (!account) throw new Error(`Account "${name}" not found in accounts.json`);
  if (!account.refresh_token) throw new Error(`Account "${name}" has no refresh_token`);

  const response = await fetch('https://console.anthropic.com/v1/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: account.refresh_token,
    }),
  });

  if (!response.ok) {
    throw new Error(`Token refresh failed (${response.status}): ${await response.text()}`);
  }

  const tokens = await response.json() as {
    access_token: string;
    refresh_token: string;
    expires_in?: number;
  };

  if (!tokens.access_token || !tokens.refresh_token) {
    throw new Error('Token refresh response missing access_token or refresh_token');
  }

  const expiresAt = Date.now() + (tokens.expires_in ?? 3600) * 1000;

  // ATOMIC WRITE — must happen before any further use of the new tokens
  store.accounts[name] = {
    ...account,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: expiresAt,
    last_refreshed: new Date().toISOString(),
  };
  saveAccounts(ctxRoot, store);

  return { account: name, expires_at: expiresAt };
}

// --- rotate-oauth ---

/**
 * Rotate the active OAuth account based on utilization thresholds.
 *
 * Two-phase write:
 *   Phase 1: accounts.json (permanent, written after refresh)
 *   Phase 2: agent .env files (conditional on preflight passing)
 */
export async function rotateOAuth(
  ctxRoot: string,
  frameworkRoot: string,
  org: string,
  opts: { reason?: string; agent?: string; force?: boolean } = {},
): Promise<RotateResult> {
  const store = loadAccounts(ctxRoot);
  if (!store) return { rotated: false, reason: 'No accounts.json found' };

  const currentName = store.active;
  const current = store.accounts[currentName];
  if (!current) return { rotated: false, reason: `Active account "${currentName}" not found` };

  if (!opts.force && !hasCompleteUtilization(current)) {
    return {
      rotated: false,
      reason: `Cannot decide whether to rotate account "${currentName}": ${missingUtilizationReason(current)}`,
    };
  }

  // Check utilization thresholds (or force flag)
  const needsRotation = opts.force ||
    (hasCompleteUtilization(current) &&
      (current.five_hour_utilization >= THRESHOLD_5H ||
        current.seven_day_utilization >= THRESHOLD_7D));

  if (!needsRotation) {
    return {
      rotated: false,
      reason: `Utilization within limits (5h: ${pct(current.five_hour_utilization)}, 7d: ${pct(current.seven_day_utilization)})`,
    };
  }

  // Find the next account with lowest 5h utilization
  const candidates = Object.entries(store.accounts)
    .filter(([name]) => name !== currentName)
    .sort(([, a], [, b]) => utilizationSortValue(a) - utilizationSortValue(b));

  if (candidates.length === 0) {
    return { rotated: false, reason: 'No alternate accounts available for rotation' };
  }

  let [nextName, nextAccount] = candidates[0];

  // Refresh next account token if expiring within 2 hours
  if (nextAccount.expires_at - Date.now() < 2 * 60 * 60 * 1000) {
    await refreshOAuthToken(ctxRoot, nextName);
    // Reload after refresh (accounts.json was rewritten)
    const refreshed = loadAccounts(ctxRoot)!;
    nextAccount = refreshed.accounts[nextName];
  }

  // PREFLIGHT: verify next account's token works
  let preflight: CheckUsageResult;
  try {
    preflight = await checkUsageApi(ctxRoot, { force: true, account: nextName });
  } catch (err) {
    // Preflight failed — do NOT write .env files
    return {
      rotated: false,
      reason: `Preflight failed for account "${nextName}": ${err}`,
    };
  }

  // PHASE 1: Update accounts.json (active + rotation_log)
  const reloaded = loadAccounts(ctxRoot)!;
  reloaded.active = nextName;
  if (preflight.five_hour_utilization !== undefined) {
    reloaded.accounts[nextName].five_hour_utilization = preflight.five_hour_utilization;
  }
  if (preflight.seven_day_utilization !== undefined) {
    reloaded.accounts[nextName].seven_day_utilization = preflight.seven_day_utilization;
  }

  const logEntry: RotationLogEntry = {
    timestamp: new Date().toISOString(),
    from: currentName,
    to: nextName,
    reason: opts.reason || (opts.force ? 'Forced OAuth rotation' : buildRotationReason(current)),
    five_hour_util: current.five_hour_utilization,
    seven_day_util: current.seven_day_utilization,
  };
  reloaded.rotation_log = [logEntry, ...reloaded.rotation_log].slice(0, ROTATION_LOG_MAX);
  saveAccounts(ctxRoot, reloaded);

  // PHASE 2: Write bare access token to agent .env files
  const finalStore = loadAccounts(ctxRoot)!;
  const newToken = finalStore.accounts[nextName].access_token;
  writeTokenToAgents(frameworkRoot, org, newToken, opts.agent);

  return {
    rotated: true,
    reason: logEntry.reason,
    from: currentName,
    to: nextName,
  };
}

// --- Helpers ---

function buildRotationReason(account: OAuthAccount): string {
  if (!hasCompleteUtilization(account)) {
    return `Cannot decide OAuth rotation: ${missingUtilizationReason(account)}`;
  }
  if (account.five_hour_utilization >= THRESHOLD_5H) {
    return `5h utilization at ${pct(account.five_hour_utilization)} (threshold: ${pct(THRESHOLD_5H)})`;
  }
  return `7d utilization at ${pct(account.seven_day_utilization)} (threshold: ${pct(THRESHOLD_7D)})`;
}

function hasCompleteUtilization(
  account: OAuthAccount,
): account is OAuthAccount & Required<Pick<OAuthAccount, 'five_hour_utilization' | 'seven_day_utilization'>> {
  return isKnownUtilization(account.five_hour_utilization) && isKnownUtilization(account.seven_day_utilization);
}

function missingUtilizationReason(account: OAuthAccount): string {
  const missing: string[] = [];
  if (!isKnownUtilization(account.five_hour_utilization)) missing.push('missing five_hour_utilization');
  if (!isKnownUtilization(account.seven_day_utilization)) missing.push('missing seven_day_utilization');
  return missing.join(', ');
}

function utilizationSortValue(account: OAuthAccount): number {
  return isKnownUtilization(account.five_hour_utilization)
    ? account.five_hour_utilization
    : Number.POSITIVE_INFINITY;
}

function isKnownUtilization(v: number | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function pct(v: number | undefined): string {
  if (!isKnownUtilization(v)) return 'unknown';
  return `${Math.round(v * 100)}%`;
}

/**
 * Write the bare access token to agent .env files.
 * Writes CLAUDE_CODE_OAUTH_TOKEN=<token> — bare string, not JSON.
 * Scoped to a specific agent if opts.agent is set, otherwise all agents in org.
 */
function writeTokenToAgents(
  frameworkRoot: string,
  org: string,
  token: string,
  targetAgent?: string,
): void {
  const agentsBase = join(frameworkRoot, 'orgs', org, 'agents');
  if (!existsSync(agentsBase)) return;

  const { readdirSync, writeFileSync } = require('fs');

  let agentNames: string[];
  if (targetAgent) {
    agentNames = [targetAgent];
  } else {
    try {
      agentNames = readdirSync(agentsBase, { withFileTypes: true })
        .filter((d: { isDirectory(): boolean }) => d.isDirectory())
        .map((d: { name: string }) => d.name);
    } catch {
      return;
    }
  }

  for (const name of agentNames) {
    const envPath = join(agentsBase, name, '.env');
    if (!existsSync(envPath)) continue;

    try {
      let content = readFileSync(envPath, 'utf-8');

      if (content.includes('CLAUDE_CODE_OAUTH_TOKEN=')) {
        // Replace existing line
        content = content.replace(
          /^CLAUDE_CODE_OAUTH_TOKEN=.*$/m,
          `CLAUDE_CODE_OAUTH_TOKEN=${token}`,
        );
      } else {
        // Append new line
        content = content.trimEnd() + `\nCLAUDE_CODE_OAUTH_TOKEN=${token}\n`;
      }

      atomicWriteSync(envPath, content);
      try { chmodSync(envPath, 0o600); } catch { /* ignore */ }
    } catch { /* skip agents whose .env we can't write */ }
  }
}
