import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Path-aware fs mocks. existsSync is the one we actually drive per-test:
// it returns true for any path EXCEPT the MMRAG_CONFIG one (when the test
// wants to simulate a missing config) so loadSecretsEnv and other path
// lookups still work normally inside the module under test.
const fsMocks = {
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  mkdirSync: vi.fn(),
};

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: (...args: Parameters<typeof fsMocks.existsSync>) => fsMocks.existsSync(...args),
    readFileSync: (...args: Parameters<typeof fsMocks.readFileSync>) => fsMocks.readFileSync(...args),
    mkdirSync: (...args: Parameters<typeof fsMocks.mkdirSync>) => fsMocks.mkdirSync(...args),
  };
});

// Mock execFileSync so we can assert whether it was called (and optionally
// simulate a successful python response).
const execFileSyncMock = vi.fn();
vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => execFileSyncMock(...args),
  };
});

// Mock normalizeOrgName to a passthrough identity — we are not testing org
// normalization here, that has its own dedicated test file.
vi.mock('../../../src/utils/org.js', () => ({
  normalizeOrgName: (_root: string, org: string) => org,
}));

const { KBQueryError, queryKnowledgeBase, ingestKnowledgeBase } = await import('../../../src/bus/knowledge-base.js');

// Minimal BusPaths stub — knowledge-base.ts doesn't actually USE the paths
// object at call time, just the options/env it constructs.
const dummyPaths = {
  stateDir: '/tmp/agent/state',
  logDir: '/tmp/agent/logs',
  ctxRoot: '/tmp/agent',
  instanceId: 'test',
  agentName: 'tester',
  org: 'TestOrg',
  inboxDir: '/tmp/agent/inbox',
  inflightDir: '/tmp/agent/inflight',
  processedDir: '/tmp/agent/processed',
  outboxDir: '/tmp/agent/outbox',
} as any;

const baseOptions = {
  org: 'TestOrg',
  agent: 'tester',
  frameworkRoot: '/home/test/cortextOS',
  instanceId: 'test',
};

let warnLog: string[] = [];
let originalWarn: typeof console.warn;
let logLog: string[] = [];
let originalLog: typeof console.log;
let originalQueryTimeout: string | undefined;

beforeEach(() => {
  fsMocks.existsSync.mockReset();
  fsMocks.readFileSync.mockReset().mockReturnValue('');
  fsMocks.mkdirSync.mockReset();
  execFileSyncMock.mockReset();

  warnLog = [];
  logLog = [];
  originalWarn = console.warn;
  originalLog = console.log;
  originalQueryTimeout = process.env.KB_QUERY_TIMEOUT_MS;
  delete process.env.KB_QUERY_TIMEOUT_MS;
  console.warn = (...args: unknown[]) => {
    warnLog.push(args.map((a) => String(a)).join(' '));
  };
  console.log = (...args: unknown[]) => {
    logLog.push(args.map((a) => String(a)).join(' '));
  };
});

afterEach(() => {
  console.warn = originalWarn;
  console.log = originalLog;
  if (originalQueryTimeout === undefined) {
    delete process.env.KB_QUERY_TIMEOUT_MS;
  } else {
    process.env.KB_QUERY_TIMEOUT_MS = originalQueryTimeout;
  }
});

/**
 * Helper: make existsSync return false ONLY for paths that end with
 * knowledge-base/config.json (i.e. the MMRAG_CONFIG file), true for everything
 * else. Simulates a freshly-created agent with no KB configured yet.
 */
function mockMissingKbConfig(): void {
  fsMocks.existsSync.mockImplementation((p: any) => {
    // Normalize backslashes to forward-slash so the suffix check works on
    // Windows, where node path-resolution returns 'C:\...\knowledge-base\config.json'.
    const path = String(p).replace(/\\/g, '/');
    if (path.endsWith('/knowledge-base/config.json')) return false;
    return true;
  });
}

/**
 * Helper: make existsSync return true for everything, simulating a fully
 * configured KB with config.json present on disk.
 */
function mockConfiguredKb(): void {
  fsMocks.existsSync.mockImplementation(() => true);
}

function captureThrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected operation to throw');
}

describe('ingestKnowledgeBase — graceful missing-config', () => {
  it('missing config: warn + return cleanly, execFileSync NEVER called', () => {
    mockMissingKbConfig();

    // Must NOT throw. Previously this path threw an unhandled execFileSync
    // error that dumped a Node stack trace on top of the python stderr.
    expect(() =>
      ingestKnowledgeBase(['/some/file.md'], baseOptions),
    ).not.toThrow();

    expect(execFileSyncMock).not.toHaveBeenCalled();
    // Warn must include the org name AND an actionable hint ("run setup").
    expect(warnLog.some((m) => m.includes('TestOrg') && /run setup/i.test(m))).toBe(true);
    // Warn must carry the [kb] prefix so operators can filter log lines.
    expect(warnLog.some((m) => m.includes('[kb]'))).toBe(true);
  });

  it('config present: execFileSync IS called with the mmrag ingest args', () => {
    mockConfiguredKb();
    execFileSyncMock.mockReturnValue('');

    ingestKnowledgeBase(['/some/file.md'], baseOptions);

    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    // First positional arg is the python path, second is the argv array.
    const [pythonPath, argv] = execFileSyncMock.mock.calls[0] as [string, string[], object];
    expect(String(pythonPath)).toMatch(/python/);
    expect(argv).toEqual(expect.arrayContaining(['ingest', '/some/file.md']));
    // Happy path emits no [kb] warning.
    expect(warnLog.filter((m) => m.includes('[kb]'))).toHaveLength(0);
  });
});

describe('queryKnowledgeBase — graceful missing-config', () => {
  it('missing config: warn + return empty KBQueryResponse, execFileSync NEVER called', () => {
    mockMissingKbConfig();

    const result = queryKnowledgeBase(dummyPaths, 'what is cortextos?', baseOptions);

    expect(execFileSyncMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      results: [],
      total: 0,
      query: 'what is cortextos?',
      collection: 'shared-TestOrg',
    });
    expect(warnLog.some((m) => m.includes('TestOrg') && /run setup/i.test(m))).toBe(true);
    expect(warnLog.some((m) => m.includes('[kb]'))).toBe(true);
  });

  it('config present: execFileSync IS called, happy-path query returns results', () => {
    mockConfiguredKb();
    // Mock mmrag.py --json output: a JSON blob with one result.
    execFileSyncMock.mockReturnValue(
      JSON.stringify({
        results: [
          { content: 'hit', similarity: 0.9, source: 'foo.md', type: 'markdown' },
        ],
      }),
    );

    const result = queryKnowledgeBase(dummyPaths, 'test query', baseOptions);

    expect(execFileSyncMock).toHaveBeenCalledTimes(2);
    for (const call of execFileSyncMock.mock.calls) {
      const [, , execOptions] = call as [string, string[], { timeout: number }];
      expect(execOptions.timeout).toBe(300_000);
    }
    expect(result.total).toBeGreaterThan(0);
    expect(result.results[0].content).toBe('hit');
    // Happy path emits no [kb] warning.
    expect(warnLog.filter((m) => m.includes('[kb]'))).toHaveLength(0);
  });

  it('uses KB_QUERY_TIMEOUT_MS with a one-second floor', () => {
    mockConfiguredKb();
    process.env.KB_QUERY_TIMEOUT_MS = '1';
    execFileSyncMock.mockReturnValue(JSON.stringify({ results: [] }));

    queryKnowledgeBase(dummyPaths, 'test query', {
      ...baseOptions,
      scope: 'shared',
    });

    const [, , execOptions] = execFileSyncMock.mock.calls[0] as [string, string[], { timeout: number }];
    expect(execOptions.timeout).toBe(1_000);
  });

  it('uses a valid KB_QUERY_TIMEOUT_MS override', () => {
    mockConfiguredKb();
    process.env.KB_QUERY_TIMEOUT_MS = '420000';
    execFileSyncMock.mockReturnValue(JSON.stringify({ results: [] }));

    queryKnowledgeBase(dummyPaths, 'test query', {
      ...baseOptions,
      scope: 'shared',
    });

    const [, , execOptions] = execFileSyncMock.mock.calls[0] as [string, string[], { timeout: number }];
    expect(execOptions.timeout).toBe(420_000);
  });

  it('preserves the queried private collection on a legitimate empty result', () => {
    mockConfiguredKb();
    execFileSyncMock.mockReturnValue(JSON.stringify({ results: [] }));

    const result = queryKnowledgeBase(dummyPaths, 'test query', {
      ...baseOptions,
      agent: 'codex',
      scope: 'private',
    });

    expect(result).toEqual({
      results: [],
      total: 0,
      query: 'test query',
      collection: 'agent-codex',
    });
  });

  it('timeout is a typed failure, not an empty result set', () => {
    mockConfiguredKb();
    execFileSyncMock.mockImplementation(() => {
      throw Object.assign(new Error('spawnSync ETIMEDOUT'), {
        code: 'ETIMEDOUT',
        signal: 'SIGTERM',
        status: null,
        stdout: 'partial-output',
        stderr: '',
      });
    });

    const thrown = captureThrown(() =>
      queryKnowledgeBase(dummyPaths, 'test query', {
        ...baseOptions,
        scope: 'shared',
      }),
    );

    expect(thrown).toBeInstanceOf(KBQueryError);
    expect(thrown).toMatchObject({
      name: 'KBQueryError',
      code: 'KB_QUERY_TIMEOUT',
      collection: 'shared-TestOrg',
    });
    expect(String((thrown as Error).message)).toMatch(/timed out/i);
  });

  it('subprocess crash is a typed failure, not an empty result set', () => {
    mockConfiguredKb();
    execFileSyncMock.mockImplementation(() => {
      throw Object.assign(new Error('child failed'), { status: 1 });
    });

    const thrown = captureThrown(() =>
      queryKnowledgeBase(dummyPaths, 'test query', {
        ...baseOptions,
        scope: 'shared',
      }),
    );

    expect(thrown).toBeInstanceOf(KBQueryError);
    expect(thrown).toMatchObject({
      name: 'KBQueryError',
      code: 'KB_QUERY_SUBPROCESS_FAILED',
      collection: 'shared-TestOrg',
    });
  });

  it('empty child output is a typed failure, not an empty result set', () => {
    mockConfiguredKb();
    execFileSyncMock.mockReturnValue('');

    const thrown = captureThrown(() =>
      queryKnowledgeBase(dummyPaths, 'test query', {
        ...baseOptions,
        scope: 'shared',
      }),
    );

    expect(thrown).toBeInstanceOf(KBQueryError);
    expect(thrown).toMatchObject({
      name: 'KBQueryError',
      code: 'KB_QUERY_INVALID_OUTPUT',
      collection: 'shared-TestOrg',
    });
  });

  it('invalid JSON is a typed failure, not an empty result set', () => {
    mockConfiguredKb();
    execFileSyncMock.mockReturnValue('not-json');

    const thrown = captureThrown(() =>
      queryKnowledgeBase(dummyPaths, 'test query', {
        ...baseOptions,
        scope: 'shared',
      }),
    );

    expect(thrown).toBeInstanceOf(KBQueryError);
    expect(thrown).toMatchObject({
      name: 'KBQueryError',
      code: 'KB_QUERY_INVALID_OUTPUT',
      collection: 'shared-TestOrg',
    });
  });
});

describe('--collection override — documented memory-{agent} collection', () => {
  it('ingest: explicit collection overrides the scope-computed name', () => {
    mockConfiguredKb();
    execFileSyncMock.mockReturnValue('');

    ingestKnowledgeBase(['/mem.md'], {
      ...baseOptions,
      scope: 'private',
      collection: 'memory-tester',
    });

    const [, argv] = execFileSyncMock.mock.calls[0] as [string, string[], object];
    // Honors the explicit collection...
    expect(argv).toEqual(expect.arrayContaining(['--collection', 'memory-tester']));
    // ...and does NOT fall back to the scope-private default (agent-tester).
    expect(argv).not.toContain('agent-tester');
  });

  it('ingest: without --collection, scope private still maps to agent-{agent}', () => {
    mockConfiguredKb();
    execFileSyncMock.mockReturnValue('');

    ingestKnowledgeBase(['/mem.md'], { ...baseOptions, scope: 'private' });

    const [, argv] = execFileSyncMock.mock.calls[0] as [string, string[], object];
    expect(argv).toEqual(expect.arrayContaining(['--collection', 'agent-tester']));
  });

  it('query: explicit collection overrides scope and targets exactly that collection', () => {
    mockConfiguredKb();
    execFileSyncMock.mockReturnValue(JSON.stringify({ results: [] }));

    queryKnowledgeBase(dummyPaths, 'recall', {
      ...baseOptions,
      scope: 'all',
      collection: 'memory-tester',
    });

    // Exactly one query call, against the overridden collection only — not the
    // scope=all pair (shared-TestOrg + agent-tester).
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    const [, argv] = execFileSyncMock.mock.calls[0] as [string, string[], object];
    expect(argv).toEqual(expect.arrayContaining(['--collection', 'memory-tester']));
    expect(argv).not.toContain('shared-TestOrg');
    expect(argv).not.toContain('agent-tester');
  });
});

describe('kb warn messages — UX invariants', () => {
  it('both warn messages name the org and suggest "run setup"', () => {
    // Drive ingest path
    mockMissingKbConfig();
    ingestKnowledgeBase(['/f.md'], { ...baseOptions, org: 'SpecificOrg' });
    // Drive query path
    mockMissingKbConfig();
    queryKnowledgeBase(dummyPaths, 'q', { ...baseOptions, org: 'SpecificOrg' });

    // At least one warn per call site, each containing the org name + hint
    const specificOrgWarns = warnLog.filter((m) => m.includes('SpecificOrg'));
    expect(specificOrgWarns.length).toBeGreaterThanOrEqual(2);
    expect(specificOrgWarns.every((m) => /run setup/i.test(m))).toBe(true);
  });
});
