import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-dashboard-test-'));
process.env.CTX_ROOT = tmpDir;
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-token';

let fetchQuotaSnapshot: typeof import('../quota')['fetchQuotaSnapshot'];
let originalToken: string | undefined;
const mockFetch = vi.fn();

beforeAll(async () => {
  originalToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  vi.stubGlobal('fetch', mockFetch);
  const mod = await import('../quota');
  fetchQuotaSnapshot = mod.fetchQuotaSnapshot;
});

beforeEach(() => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-token';
  mockFetch.mockReset();
  fs.rmSync(path.join(tmpDir, 'state', 'dashboard'), { recursive: true, force: true });
});

afterEach(() => {
  if (originalToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalToken;
});

function rawUsage(percent: number) {
  return {
    limits: [
      { kind: 'session', percent, severity: 'normal', is_active: false, resets_at: '2026-07-10T03:49:59Z' },
      { kind: 'weekly_all', percent, severity: 'normal', is_active: false, resets_at: '2026-07-16T14:00:00Z' },
    ],
    five_hour: { utilization: percent, resets_at: '2026-07-10T03:49:59Z' },
    seven_day: { utilization: percent, resets_at: '2026-07-16T14:00:00Z' },
  };
}

async function snapshotForPayload(payload: object) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    json: async () => payload,
  });
  const snapshot = await fetchQuotaSnapshot();
  expect(snapshot).not.toBeNull();
  return snapshot!;
}

async function snapshotFor(percent: number) {
  return snapshotForPayload(rawUsage(percent));
}

describe('fetchQuotaSnapshot — raw Anthropic usage percent scale', () => {
  it('treats raw API percent=1 as 99% remaining, not 0% remaining', async () => {
    const snapshot = await snapshotFor(1);
    expect(snapshot.five_hour_remaining_pct).toBe(99);
    expect(snapshot.seven_day_remaining_pct).toBe(99);
  });

  it('maps the full 0..100 raw percent band to remaining percent without magnitude inference', async () => {
    for (let percent = 0; percent <= 100; percent++) {
      const snapshot = await snapshotFor(percent);
      expect(snapshot.five_hour_remaining_pct).toBe(100 - percent);
      expect(snapshot.seven_day_remaining_pct).toBe(100 - percent);
    }
  });

  it('renders unknown when the API payload has no recognizable usage fields', async () => {
    const snapshot = await snapshotForPayload({});
    expect(snapshot.five_hour_remaining_pct).toBeNull();
    expect(snapshot.seven_day_remaining_pct).toBeNull();
  });

  it('renders unknown when the API renames both usage windows', async () => {
    const snapshot = await snapshotForPayload({
      session_window: { percent: 1 },
      weekly_window: { percent: 4 },
    });
    expect(snapshot.five_hour_remaining_pct).toBeNull();
    expect(snapshot.seven_day_remaining_pct).toBeNull();
  });
});
