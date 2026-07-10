import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const {
  loadAccounts,
  getActiveAccount,
  getAuthoritativeOAuthToken,
  readClaudeCredentialsToken,
  checkUsageApi,
  refreshOAuthToken,
  rotateOAuth,
  ALERT_5H,
  ALERT_7D,
} = await import('../../../src/bus/oauth.js');
const { evaluateUsage, LEVEL } = await import('../../../scripts/quota-monitor.mjs');

// Use 4h expiry to stay above the 2h refresh-before-use threshold
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

const SAMPLE_STORE = {
  active: 'primary',
  accounts: {
    primary: {
      label: 'Primary Account',
      access_token: 'tok_primary_abc',
      refresh_token: 'rtok_primary_xyz',
      expires_at: Date.now() + FOUR_HOURS_MS,
      last_refreshed: '2026-04-05T00:00:00Z',
      five_hour_utilization: 0.3,
      seven_day_utilization: 0.2,
    },
    secondary: {
      label: 'Secondary Account',
      access_token: 'tok_secondary_def',
      refresh_token: 'rtok_secondary_uvw',
      expires_at: Date.now() + FOUR_HOURS_MS,
      last_refreshed: '2026-04-05T00:00:00Z',
      five_hour_utilization: 0.1,
      seven_day_utilization: 0.05,
    },
  },
  rotation_log: [],
};

let tmpDir: string;
let originalClaudeToken: string | undefined;

function writeStore(store = SAMPLE_STORE) {
  const oauthDir = join(tmpDir, 'state', 'oauth');
  mkdirSync(oauthDir, { recursive: true });
  writeFileSync(join(oauthDir, 'accounts.json'), JSON.stringify(store, null, 2));
}

function credentialsPath(): string {
  return join(tmpDir, '.claude', '.credentials.json');
}

function writeCredentials(token = 'credentials_token_good') {
  const path = credentialsPath();
  mkdirSync(join(tmpDir, '.claude'), { recursive: true });
  writeFileSync(path, JSON.stringify({ claudeAiOauth: { accessToken: token } }, null, 2));
  return path;
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'cortextos-oauth-test-'));
  mockFetch.mockReset();
  originalClaudeToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
});

afterEach(() => {
  if (originalClaudeToken === undefined) {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  } else {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = originalClaudeToken;
  }
  try { rmSync(tmpDir, { recursive: true }); } catch { /* ignore */ }
});

describe('loadAccounts', () => {
  it('returns null when no accounts.json', () => {
    expect(loadAccounts(tmpDir)).toBeNull();
  });

  it('loads valid accounts.json', () => {
    writeStore();
    const store = loadAccounts(tmpDir);
    expect(store?.active).toBe('primary');
    expect(store?.accounts.primary.access_token).toBe('tok_primary_abc');
  });
});

describe('getActiveAccount', () => {
  it('returns null when no store', () => {
    expect(getActiveAccount(tmpDir)).toBeNull();
  });

  it('returns active account', () => {
    writeStore();
    const result = getActiveAccount(tmpDir);
    expect(result?.name).toBe('primary');
    expect(result?.account.access_token).toBe('tok_primary_abc');
  });
});

describe('readClaudeCredentialsToken', () => {
  it('returns null when credentials file is missing or invalid', () => {
    expect(readClaudeCredentialsToken(credentialsPath())).toBeNull();
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(credentialsPath(), 'not-json');
    expect(readClaudeCredentialsToken(credentialsPath())).toBeNull();
  });

  it('reads claudeAiOauth.accessToken from credentials.json', () => {
    const path = writeCredentials('credentials_token_good');
    expect(readClaudeCredentialsToken(path)).toBe('credentials_token_good');
  });
});

describe('getAuthoritativeOAuthToken', () => {
  it('prefers accounts.json over a stale process env token', () => {
    writeStore();
    writeCredentials('credentials_token_good');
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'stale-user-env-token';

    const result = getAuthoritativeOAuthToken(tmpDir, undefined, credentialsPath());
    expect(result).toEqual({
      accessToken: 'tok_primary_abc',
      accountName: 'primary',
      source: 'accounts.json',
    });
  });

  it('uses a named account from accounts.json before env', () => {
    writeStore();
    writeCredentials('credentials_token_good');
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'stale-user-env-token';

    const result = getAuthoritativeOAuthToken(tmpDir, 'secondary', credentialsPath());
    expect(result.accessToken).toBe('tok_secondary_def');
    expect(result.accountName).toBe('secondary');
    expect(result.source).toBe('accounts.json');
  });

  it('uses credentials.json when accounts.json is absent and ignores stale env', () => {
    writeCredentials('credentials_token_good');
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'stale-user-env-token';

    const result = getAuthoritativeOAuthToken(tmpDir, undefined, credentialsPath());
    expect(result).toEqual({
      accessToken: 'credentials_token_good',
      accountName: 'credentials-file',
      source: 'credentials-file',
    });
  });

  it('throws instead of falling back to process env when no file token exists', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'stale-user-env-token';
    expect(() => getAuthoritativeOAuthToken(tmpDir, undefined, credentialsPath())).toThrow('No OAuth token available');
  });
});

describe('checkUsageApi', () => {
  it('fetches and caches usage data', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ five_hour: { utilization: 42 }, seven_day: { utilization: 18 } }),
    });

    const result = await checkUsageApi(tmpDir);
    expect(result.five_hour_utilization).toBe(0.42);
    expect(result.seven_day_utilization).toBe(0.18);
    expect(result.cached).toBe(false);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('normalizes 0-100 values to 0.0-1.0', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ five_hour: { utilization: 42 }, seven_day: { utilization: 18 } }),
    });

    const result = await checkUsageApi(tmpDir, { force: true });
    expect(result.five_hour_utilization).toBeCloseTo(0.42);
    expect(result.seven_day_utilization).toBeCloseTo(0.18);
  });

  it('treats the raw API percent value 1 as 1%, not 100%, before evaluateUsage sees it', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        limits: [
          { kind: 'session', percent: 1, severity: 'normal', is_active: false, resets_at: '2026-07-10T03:49:59Z' },
          { kind: 'weekly_all', percent: 4, severity: 'normal', is_active: false, resets_at: '2026-07-16T14:00:00Z' },
        ],
        five_hour: { utilization: 1, resets_at: '2026-07-10T03:49:59Z' },
        seven_day: { utilization: 4, resets_at: '2026-07-16T14:00:00Z' },
      }),
    });

    const result = await checkUsageApi(tmpDir, { force: true });
    expect(result.five_hour_utilization).toBeCloseTo(0.01);
    expect(result.seven_day_utilization).toBeCloseTo(0.04);
    expect(result.five_hour_severity).toBe('normal');
    expect(result.seven_day_severity).toBe('normal');
    expect(result.five_hour_resets_at).toBe('2026-07-10T03:49:59Z');
    expect(result.seven_day_resets_at).toBe('2026-07-16T14:00:00Z');
    expect(result.five_hour_is_active).toBe(false);
    expect(result.seven_day_is_active).toBe(false);
    expect(evaluateUsage(result, Date.parse(result.fetched_at)).level).toBe(LEVEL.OK);
  });

  it('treats raw API percent 100 as the cap-hit fixture', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        limits: [
          { kind: 'session', percent: 100, severity: 'critical', is_active: true, resets_at: '2026-07-10T03:49:59Z' },
          { kind: 'weekly_all', percent: 4, severity: 'normal', is_active: false, resets_at: '2026-07-16T14:00:00Z' },
        ],
      }),
    });

    const result = await checkUsageApi(tmpDir, { force: true });
    expect(result.five_hour_utilization).toBeCloseTo(1);
    expect(result.five_hour_severity).toBe('critical');
    expect(result.five_hour_is_active).toBe(true);
    expect(evaluateUsage(result, Date.parse(result.fetched_at)).level).toBe(LEVEL.ALERT);
  });

  it('maps the full raw API percent band 0..100 to normalized utilization without magnitude inference', async () => {
    writeStore();
    for (let percent = 0; percent <= 100; percent++) {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          limits: [
            { kind: 'session', percent, severity: 'normal', is_active: false, resets_at: '2026-07-10T03:49:59Z' },
            { kind: 'weekly_all', percent, severity: 'normal', is_active: false, resets_at: '2026-07-16T14:00:00Z' },
          ],
        }),
      });

      const result = await checkUsageApi(tmpDir, { force: true });
      expect(result.five_hour_utilization).toBeCloseTo(percent / 100);
      expect(result.seven_day_utilization).toBeCloseTo(percent / 100);
    }
  });

  it('fails closed when the API payload has no recognizable usage fields', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({}),
    });

    const result = await checkUsageApi(tmpDir, { force: true });
    expect(result.five_hour_utilization).toBeUndefined();
    expect(result.seven_day_utilization).toBeUndefined();
    expect(evaluateUsage(result, Date.parse(result.fetched_at)).level).toBe(LEVEL.STALE);
  });

  it('fails closed when the API renames both usage windows', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        session_window: { percent: 1 },
        weekly_window: { percent: 4 },
      }),
    });

    const result = await checkUsageApi(tmpDir, { force: true });
    expect(result.five_hour_utilization).toBeUndefined();
    expect(result.seven_day_utilization).toBeUndefined();
    expect(evaluateUsage(result, Date.parse(result.fetched_at)).level).toBe(LEVEL.STALE);
  });

  it('returns cached result within TTL', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ five_hour: { utilization: 50 }, seven_day: { utilization: 30 } }),
    });

    await checkUsageApi(tmpDir); // prime cache
    const cached = await checkUsageApi(tmpDir); // should hit cache
    expect(cached.cached).toBe(true);
    expect(mockFetch).toHaveBeenCalledOnce(); // only one real fetch
  });

  it('bypasses cache with --force', async () => {
    writeStore();
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ five_hour: { utilization: 50 }, seven_day: { utilization: 30 } }),
    });

    await checkUsageApi(tmpDir);
    const fresh = await checkUsageApi(tmpDir, { force: true });
    expect(fresh.cached).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('throws on non-ok API response', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized',
    });

    await expect(checkUsageApi(tmpDir, { force: true })).rejects.toThrow('401');
  });

  it('uses Bearer token from active account', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ five_hour: { utilization: 10 }, seven_day: { utilization: 5 } }),
    });

    await checkUsageApi(tmpDir, { force: true });
    const call = mockFetch.mock.calls[0];
    expect(call[1].headers.Authorization).toBe('Bearer tok_primary_abc');
    expect(call[1].headers['anthropic-beta']).toBe('oauth-2025-04-20');
  });
});

describe('refreshOAuthToken', () => {
  it('throws when no accounts.json', async () => {
    await expect(refreshOAuthToken(tmpDir)).rejects.toThrow('No accounts.json');
  });

  it('refreshes active account and writes atomically', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        access_token: 'new_access_tok',
        refresh_token: 'new_refresh_tok',
        expires_in: 3600,
      }),
    });

    const result = await refreshOAuthToken(tmpDir);
    expect(result.account).toBe('primary');
    expect(result.expires_at).toBeGreaterThan(Date.now());

    // Verify accounts.json was rewritten with new tokens
    const store = loadAccounts(tmpDir)!;
    expect(store.accounts.primary.access_token).toBe('new_access_tok');
    expect(store.accounts.primary.refresh_token).toBe('new_refresh_tok');
  });

  it('refreshes named account', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        access_token: 'sec_new_tok',
        refresh_token: 'sec_new_rtok',
        expires_in: 3600,
      }),
    });

    await refreshOAuthToken(tmpDir, 'secondary');
    const store = loadAccounts(tmpDir)!;
    expect(store.accounts.secondary.access_token).toBe('sec_new_tok');
    // Primary should be unchanged
    expect(store.accounts.primary.access_token).toBe('tok_primary_abc');
  });

  it('throws on failed refresh', async () => {
    writeStore();
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () => 'invalid_grant',
    });

    await expect(refreshOAuthToken(tmpDir)).rejects.toThrow('400');
  });
});

describe('rotateOAuth', () => {
  const frameworkRoot = '/tmp/fw';

  it('does not rotate when utilization is low', async () => {
    writeStore(); // primary at 30%/20% — below thresholds
    const result = await rotateOAuth(tmpDir, frameworkRoot, 'acme');
    expect(result.rotated).toBe(false);
    expect(result.reason).toContain('within limits');
  });

  it('fails closed instead of reporting within limits when active 5h utilization is missing', async () => {
    const missingFiveHourStore = {
      ...SAMPLE_STORE,
      accounts: {
        ...SAMPLE_STORE.accounts,
        primary: {
          ...SAMPLE_STORE.accounts.primary,
          five_hour_utilization: undefined,
          seven_day_utilization: 0.2,
        },
      },
    };
    writeStore(missingFiveHourStore);

    const result = await rotateOAuth(tmpDir, frameworkRoot, 'acme');
    expect(result.rotated).toBe(false);
    expect(result.reason).toContain('Cannot decide');
    expect(result.reason).toContain('missing five_hour_utilization');
    expect(result.reason).not.toContain('within limits');
  });

  it('fails closed instead of reporting within limits when active 7d utilization is missing', async () => {
    const missingSevenDayStore = {
      ...SAMPLE_STORE,
      accounts: {
        ...SAMPLE_STORE.accounts,
        primary: {
          ...SAMPLE_STORE.accounts.primary,
          five_hour_utilization: 0.3,
          seven_day_utilization: undefined,
        },
      },
    };
    writeStore(missingSevenDayStore);

    const result = await rotateOAuth(tmpDir, frameworkRoot, 'acme');
    expect(result.rotated).toBe(false);
    expect(result.reason).toContain('Cannot decide');
    expect(result.reason).toContain('missing seven_day_utilization');
    expect(result.reason).not.toContain('within limits');
  });

  it('rotates when 5h utilization exceeds threshold', async () => {
    const highUtilStore = {
      ...SAMPLE_STORE,
      accounts: {
        ...SAMPLE_STORE.accounts,
        primary: { ...SAMPLE_STORE.accounts.primary, five_hour_utilization: 0.90 },
      },
    };
    writeStore(highUtilStore);

    // Preflight fetch for secondary
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ five_hour: { utilization: 10 }, seven_day: { utilization: 5 } }),
    });

    const result = await rotateOAuth(tmpDir, frameworkRoot, 'acme');
    expect(result.rotated).toBe(true);
    expect(result.from).toBe('primary');
    expect(result.to).toBe('secondary');

    // accounts.json should show secondary as active
    const store = loadAccounts(tmpDir)!;
    expect(store.active).toBe('secondary');
    expect(store.rotation_log).toHaveLength(1);
    expect(store.rotation_log[0].from).toBe('primary');
  });

  it('does not rotate when preflight fails', async () => {
    const highUtilStore = {
      ...SAMPLE_STORE,
      accounts: {
        ...SAMPLE_STORE.accounts,
        primary: { ...SAMPLE_STORE.accounts.primary, five_hour_utilization: 0.90 },
      },
    };
    writeStore(highUtilStore);

    // Preflight fails
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized',
    });

    const result = await rotateOAuth(tmpDir, frameworkRoot, 'acme');
    expect(result.rotated).toBe(false);
    expect(result.reason).toContain('Preflight failed');

    // accounts.json active should be unchanged
    const store = loadAccounts(tmpDir)!;
    expect(store.active).toBe('primary');
  });

  it('force-rotates regardless of utilization', async () => {
    writeStore(); // low utilization

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ five_hour: { utilization: 10 }, seven_day: { utilization: 5 } }),
    });

    const result = await rotateOAuth(tmpDir, frameworkRoot, 'acme', { force: true });
    expect(result.rotated).toBe(true);
  });

  it('returns error when no alternate accounts', async () => {
    const singleAccountStore = {
      active: 'primary',
      accounts: { primary: SAMPLE_STORE.accounts.primary },
      rotation_log: [],
    };
    writeStore(singleAccountStore);
    const store = loadAccounts(tmpDir)!;
    store.accounts.primary.five_hour_utilization = 0.90;
    const { mkdirSync, writeFileSync } = require('fs');
    const oauthDir = join(tmpDir, 'state', 'oauth');
    mkdirSync(oauthDir, { recursive: true });
    writeFileSync(join(oauthDir, 'accounts.json'), JSON.stringify(store, null, 2));

    const result = await rotateOAuth(tmpDir, frameworkRoot, 'acme', { force: true });
    expect(result.rotated).toBe(false);
    expect(result.reason).toContain('No alternate accounts');
  });
});

describe('alert thresholds', () => {
  it('ALERT_5H is 0.80', () => {
    expect(ALERT_5H).toBe(0.80);
  });
  it('ALERT_7D is 0.70', () => {
    expect(ALERT_7D).toBe(0.70);
  });
});
