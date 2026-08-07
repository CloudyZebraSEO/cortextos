import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadResolvedApproval } from '../../../src/bus/approval';
import {
  gatherContext,
  listExperiments,
  rejectExperiment,
  type Experiment,
} from '../../../src/bus/experiment';
import type { Approval, BusPaths } from '../../../src/types';

const EXPERIMENT_ID = 'exp_1782561924_abcde';
const APPROVAL_ID = 'approval_1782561924_abcde';
const RESOLVED_AT = '2026-06-27T17:29:39Z';
const APPLIED_AT = '2026-08-07T13:30:00.365Z';
const LATER_APPLIED_AT = '2026-08-07T14:30:00.365Z';
const SKEWED_APPLIED_AT = '2026-06-27T17:00:00.000Z';
const REASON = 'Proposal rejected by the operating review.';
const RealDate = Date;

let root: string;
let agentDir: string;
let paths: BusPaths;
let dateConstructorCalls: number;

function stubLocalClock(iso: string): void {
  const fixedMs = RealDate.parse(iso);
  class StubDate extends RealDate {
    constructor(value?: string | number) {
      if (arguments.length === 0) {
        dateConstructorCalls += 1;
        super(fixedMs);
      } else {
        super(value!);
      }
    }

    static override now(): number {
      return fixedMs;
    }
  }
  vi.stubGlobal('Date', StubDate as DateConstructor);
  expect(Date.parse(RESOLVED_AT)).toBe(RealDate.parse(RESOLVED_AT));
}

function mkPaths(ctxRoot: string): BusPaths {
  return {
    ctxRoot,
    inbox: join(ctxRoot, 'inbox'),
    inflight: join(ctxRoot, 'inflight'),
    processed: join(ctxRoot, 'processed'),
    logDir: join(ctxRoot, 'logs'),
    stateDir: join(ctxRoot, 'state'),
    taskDir: join(ctxRoot, 'tasks'),
    approvalDir: join(ctxRoot, 'orgs', 'aunnix', 'approvals'),
    analyticsDir: join(ctxRoot, 'analytics'),
    heartbeatDir: join(ctxRoot, 'heartbeats'),
  };
}

function proposedExperiment(overrides: Partial<Experiment> = {}): Experiment {
  return {
    id: EXPERIMENT_ID,
    agent: 'scout',
    metric: 'discovery_quality',
    hypothesis: 'A narrower search improves discovery quality.',
    surface: 'experiments/surfaces/discovery/current.md',
    direction: 'higher',
    window: '24h',
    measurement: 'independent review score',
    status: 'proposed',
    baseline_value: 7,
    result_value: null,
    decision: null,
    learning: '',
    experiment_commit: null,
    tracking_commit: null,
    created_at: '2026-06-27T17:25:24Z',
    started_at: null,
    completed_at: null,
    changes_description: null,
    ...overrides,
  };
}

function rejectedApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: APPROVAL_ID,
    title: 'Run experiment: discovery quality',
    requesting_agent: 'scout',
    org: 'aunnix',
    category: 'other',
    status: 'rejected',
    description: `Experiment ID: ${EXPERIMENT_ID}\nMetric: discovery_quality`,
    created_at: '2026-06-27T17:25:25Z',
    updated_at: RESOLVED_AT,
    resolved_at: RESOLVED_AT,
    resolved_by: REASON,
    ...overrides,
  };
}

function historyPath(): string {
  return join(agentDir, 'experiments', 'history', `${EXPERIMENT_ID}.json`);
}

function writeExperiment(experiment = proposedExperiment()): void {
  mkdirSync(join(agentDir, 'experiments', 'history'), { recursive: true });
  writeFileSync(historyPath(), JSON.stringify(experiment, null, 2));
}

function writeResolvedApproval(approval = rejectedApproval(), fileId = APPROVAL_ID): void {
  const dir = join(paths.approvalDir, 'resolved');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${fileId}.json`), JSON.stringify(approval, null, 2));
}

function reject(approval = rejectedApproval()): Experiment {
  return rejectExperiment(agentDir, EXPERIMENT_ID, {
    approval,
    targetAgent: 'scout',
    targetOrg: 'aunnix',
  });
}

beforeEach(() => {
  dateConstructorCalls = 0;
  root = mkdtempSync(join(tmpdir(), 'cortextos-reject-experiment-'));
  agentDir = join(root, 'framework', 'orgs', 'aunnix', 'agents', 'scout');
  paths = mkPaths(join(root, 'runtime'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
  expect(existsSync(root)).toBe(false);
});

describe('loadResolvedApproval', () => {
  it('loads a resolved record only through a path-safe approval id', () => {
    writeResolvedApproval();
    expect(loadResolvedApproval(paths, APPROVAL_ID)).toEqual(rejectedApproval());
    expect(() => loadResolvedApproval(paths, '../approval_escape')).toThrow(/Invalid approval id/);
  });

  it('fails loudly for missing, corrupt, and record-id-mismatched files', () => {
    expect(() => loadResolvedApproval(paths, APPROVAL_ID)).toThrow(/not found/i);

    writeResolvedApproval();
    writeFileSync(join(paths.approvalDir, 'resolved', `${APPROVAL_ID}.json`), '{broken');
    expect(() => loadResolvedApproval(paths, APPROVAL_ID)).toThrow(/invalid JSON/i);

    writeResolvedApproval(rejectedApproval({ id: 'approval_1782561924_other' }));
    expect(() => loadResolvedApproval(paths, APPROVAL_ID)).toThrow(/record id/i);
  });

  it('rejects parseable records that are missing required structural fields', () => {
    const { description: _description, ...malformed } = rejectedApproval();
    const dir = join(paths.approvalDir, 'resolved');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${APPROVAL_ID}.json`), JSON.stringify(malformed, null, 2));

    expect(() => loadResolvedApproval(paths, APPROVAL_ID)).toThrow(/description/i);
  });
});

describe('rejectExperiment', () => {
  it('atomically transitions proposed to rejected with approval-derived provenance only', () => {
    stubLocalClock(APPLIED_AT);
    const original = proposedExperiment();
    writeExperiment(original);

    const rejected = reject();
    const persisted = JSON.parse(readFileSync(historyPath(), 'utf-8')) as Experiment;

    expect(rejected).toEqual(persisted);
    expect(persisted).toEqual({
      ...original,
      status: 'rejected',
      approval_id: APPROVAL_ID,
      rejected_at: RESOLVED_AT,
      rejection_applied_at: APPLIED_AT,
      rejection_reason: REASON,
    });
    expect(dateConstructorCalls).toBe(1);
    expect(persisted.result_value).toBeNull();
    expect(persisted.decision).toBeNull();
    expect(persisted.started_at).toBeNull();
    expect(persisted.completed_at).toBeNull();
  });

  it('does not touch active.json, results.tsv, or learnings.md', () => {
    writeExperiment();
    const expDir = join(agentDir, 'experiments');
    mkdirSync(expDir, { recursive: true });
    const active = join(expDir, 'active.json');
    const results = join(expDir, 'results.tsv');
    const learnings = join(expDir, 'learnings.md');
    writeFileSync(active, '{"id":"unrelated"}\n');
    writeFileSync(results, 'sentinel-results\n');
    writeFileSync(learnings, 'sentinel-learnings\n');

    reject();

    expect(readFileSync(active, 'utf-8')).toBe('{"id":"unrelated"}\n');
    expect(readFileSync(results, 'utf-8')).toBe('sentinel-results\n');
    expect(readFileSync(learnings, 'utf-8')).toBe('sentinel-learnings\n');
  });

  it('makes an exact retry a no-write idempotent read', () => {
    stubLocalClock(APPLIED_AT);
    writeExperiment();
    const first = reject();
    const bytes = readFileSync(historyPath(), 'utf-8');
    const beforeStat = statSync(historyPath());
    expect(beforeStat.ino).not.toBe(0);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    dateConstructorCalls = 0;
    stubLocalClock(LATER_APPLIED_AT);

    const second = reject();

    expect(second).toEqual(first);
    expect(second.rejection_applied_at).toBe(APPLIED_AT);
    expect(dateConstructorCalls).toBe(0);
    expect(readFileSync(historyPath(), 'utf-8')).toBe(bytes);
    const afterStat = statSync(historyPath());
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.ino).toBe(beforeStat.ino);
  });

  it('accepts a legacy exact retry without backfilling application time or writing', () => {
    writeExperiment(
      proposedExperiment({
        status: 'rejected',
        approval_id: APPROVAL_ID,
        rejected_at: RESOLVED_AT,
        rejection_reason: REASON,
      }),
    );
    const bytes = readFileSync(historyPath(), 'utf-8');
    const beforeStat = statSync(historyPath());
    expect(beforeStat.ino).not.toBe(0);
    stubLocalClock(LATER_APPLIED_AT);

    const retried = reject();

    expect(retried.rejection_applied_at).toBeUndefined();
    expect(dateConstructorCalls).toBe(0);
    expect(readFileSync(historyPath(), 'utf-8')).toBe(bytes);
    const afterStat = statSync(historyPath());
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.ino).toBe(beforeStat.ino);
  });

  it('preserves clock skew instead of fabricating monotonic timestamp order', () => {
    stubLocalClock(SKEWED_APPLIED_AT);
    writeExperiment();

    const rejected = reject();

    expect(Date.parse(rejected.rejection_applied_at!)).toBeLessThan(Date.parse(rejected.rejected_at!));
    expect(rejected.rejection_applied_at).toBe(SKEWED_APPLIED_AT);
    expect(rejected.rejected_at).toBe(RESOLVED_AT);
  });

  it('rejects conflicting retry, running, completed, and unknown states without writes', () => {
    writeExperiment();
    reject();
    const rejectedBytes = readFileSync(historyPath(), 'utf-8');
    expect(() => reject(rejectedApproval({ resolved_by: 'different reason' }))).toThrow(/conflict/i);
    expect(readFileSync(historyPath(), 'utf-8')).toBe(rejectedBytes);

    writeExperiment(proposedExperiment({ status: 'running', started_at: '2026-06-27T18:00:00Z' }));
    const runningBytes = readFileSync(historyPath(), 'utf-8');
    expect(() => reject()).toThrow(/expected 'proposed'/);
    expect(readFileSync(historyPath(), 'utf-8')).toBe(runningBytes);

    writeExperiment(proposedExperiment({ status: 'completed', completed_at: '2026-06-28T18:00:00Z' }));
    const completedBytes = readFileSync(historyPath(), 'utf-8');
    expect(() => reject()).toThrow(/expected 'proposed'/);
    expect(readFileSync(historyPath(), 'utf-8')).toBe(completedBytes);

    rmSync(historyPath());
    expect(() => reject()).toThrow(/not found/i);
  });

  it.each([
    ['approval status', rejectedApproval({ status: 'approved' }), /status.*rejected/i],
    ['org', rejectedApproval({ org: 'otherorg' }), /org/i],
    ['requesting agent', rejectedApproval({ requesting_agent: 'atlas' }), /requesting agent/i],
    ['missing binding', rejectedApproval({ description: 'Metric: discovery_quality' }), /missing Experiment ID/i],
    [
      'duplicate binding',
      rejectedApproval({ description: `Experiment ID: ${EXPERIMENT_ID}\nExperiment ID: ${EXPERIMENT_ID}` }),
      /multiple Experiment ID/i,
    ],
    [
      'mismatched binding',
      rejectedApproval({ description: 'Experiment ID: exp_1782561924_other' }),
      /does not match/i,
    ],
    ['missing reason', rejectedApproval({ resolved_by: '   ' }), /rejection reason/i],
    ['missing resolved timestamp', rejectedApproval({ resolved_at: null }), /resolved_at/i],
    ['invalid resolved timestamp', rejectedApproval({ resolved_at: 'not-a-date' }), /resolved_at/i],
  ])('rejects invalid %s provenance before writing', (_label, approval, error) => {
    writeExperiment();
    const before = readFileSync(historyPath(), 'utf-8');
    expect(() => reject(approval)).toThrow(error);
    expect(readFileSync(historyPath(), 'utf-8')).toBe(before);
  });

  it('rejects invalid experiment identifiers before path construction', () => {
    writeExperiment();
    expect(() =>
      rejectExperiment(agentDir, '../exp_escape', {
        approval: rejectedApproval(),
        targetAgent: 'scout',
        targetOrg: 'aunnix',
      }),
    ).toThrow(/Invalid experiment id/);
  });

  it('surfaces rejected rows without changing completed-only keep-rate', () => {
    writeExperiment();
    reject();

    const rejectedRows = listExperiments(agentDir, { status: 'rejected' });
    expect(rejectedRows).toHaveLength(1);
    expect(rejectedRows[0].id).toBe(EXPERIMENT_ID);
    expect(rejectedRows[0].rejection_applied_at).toBeDefined();

    const context = gatherContext(agentDir, 'scout');
    expect(context.total_experiments).toBe(1);
    expect(context.keeps).toBe(0);
    expect(context.discards).toBe(0);
    expect(context.keep_rate).toBe(0);
    expect(context.results_tsv).toBe('');
    expect(context.learnings).toBe('');
  });
});
