import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { basename, join } from 'path';
import { tmpdir } from 'os';

const execFileMock = vi.fn();
vi.mock('child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

import {
  readMaxCrashesPerDay,
  notifyAgents,
  resolveCrashAlertRoute,
  formatCrashAlertRoutingUnavailable,
  classifyFromMarkers,
  detectClaudeApiTransientInLog,
} from '../../../src/hooks/hook-crash-alert';
import { clearEndMarkers } from '../../../src/bus/heartbeat';

function busArgs(callIndex = 0): string[] {
  const args = execFileMock.mock.calls[callIndex][1] as string[];
  const busIdx = args.indexOf('bus');
  return busIdx >= 0 ? args.slice(busIdx) : args;
}

describe('resolveCrashAlertRoute', () => {
  let tmp: string;
  let projectRoot: string;
  let ctxRoot: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'crash-route-'));
    projectRoot = join(tmp, 'framework');
    ctxRoot = join(tmp, 'runtime');
    mkdirSync(join(projectRoot, 'orgs', 'aunnix'), { recursive: true });
    mkdirSync(join(ctxRoot, 'config'), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function writeContext(value: unknown, bom = false): void {
    const text = JSON.stringify(value);
    writeFileSync(join(projectRoot, 'orgs', 'aunnix', 'context.json'), `${bom ? '\uFEFF' : ''}${text}`, 'utf-8');
  }

  function writeRegistry(value: unknown, bom = false): void {
    const text = JSON.stringify(value);
    writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), `${bom ? '\uFEFF' : ''}${text}`, 'utf-8');
  }

  function resolve() {
    return resolveCrashAlertRoute({ projectRoot, ctxRoot, org: 'aunnix' });
  }

  it('fails closed when canonical root or org identity is unavailable or unsafe', () => {
    expect(resolveCrashAlertRoute({ projectRoot: '', ctxRoot, org: 'aunnix' }))
      .toEqual({ status: 'unavailable', reason: 'project_root_missing' });
    expect(resolveCrashAlertRoute({ projectRoot, ctxRoot, org: '' }))
      .toEqual({ status: 'unavailable', reason: 'org_missing' });
    expect(resolveCrashAlertRoute({ projectRoot, ctxRoot, org: '../aunnix' }))
      .toEqual({ status: 'unavailable', reason: 'org_invalid' });
  });

  it('accepts the canonical orchestrator only when context and enabled registry agree', () => {
    writeContext({ orchestrator: 'aurex' }, true);
    writeRegistry({ aurex: { enabled: true, org: 'aunnix' } }, true);
    expect(resolve()).toEqual({ status: 'ready', recipients: ['aurex'] });
  });

  it('fails closed when canonical context is missing', () => {
    writeRegistry({ aurex: { enabled: true, org: 'aunnix' } });
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'context_missing' });
  });

  it('fails closed when canonical context is malformed', () => {
    writeFileSync(join(projectRoot, 'orgs', 'aunnix', 'context.json'), '{bad', 'utf-8');
    writeRegistry({ aurex: { enabled: true, org: 'aunnix' } });
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'context_malformed' });
    writeContext([]);
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'context_malformed' });
  });

  it('fails closed when the canonical orchestrator is missing or invalid', () => {
    writeContext({ timezone: 'UTC' });
    writeRegistry({ aurex: { enabled: true, org: 'aunnix' } });
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'orchestrator_missing' });
    writeContext({ orchestrator: '../aurex' });
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'orchestrator_invalid' });
  });

  it('fails closed when the enabled-agent registry is missing', () => {
    writeContext({ orchestrator: 'aurex' });
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'registry_missing' });
  });

  it('fails closed when the enabled-agent registry is malformed or the wrong shape', () => {
    writeContext({ orchestrator: 'aurex' });
    writeFileSync(join(ctxRoot, 'config', 'enabled-agents.json'), '{bad', 'utf-8');
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'registry_malformed' });
    writeRegistry([]);
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'registry_malformed' });
  });

  it('fails closed when the canonical orchestrator is absent or disabled', () => {
    writeContext({ orchestrator: 'aurex' });
    writeRegistry({ scout: { enabled: true, org: 'aunnix' } });
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'orchestrator_absent' });
    writeRegistry({ aurex: { enabled: false, org: 'aunnix' } });
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'orchestrator_disabled' });
  });

  it('fails closed when the canonical orchestrator belongs to another org', () => {
    writeContext({ orchestrator: 'aurex' });
    writeRegistry({ aurex: { enabled: true, org: 'other' } });
    expect(resolve()).toEqual({ status: 'unavailable', reason: 'orchestrator_org_mismatch' });
  });

  it('does not revive the legacy chief or analyst recipients', () => {
    writeContext({ orchestrator: 'aurex' });
    writeRegistry({
      aurex: { enabled: true, org: 'aunnix' },
      chief: { enabled: true, org: 'aunnix' },
      analyst: { enabled: true, org: 'aunnix' },
    });
    expect(resolve()).toEqual({ status: 'ready', recipients: ['aurex'] });
  });
});

describe('formatCrashAlertRoutingUnavailable', () => {
  it('renders a typed append-only diagnostic for the exact unavailable reason', () => {
    expect(formatCrashAlertRoutingUnavailable({
      timestamp: '2026-08-19T09:00:00.000Z',
      agentName: 'scout',
      endType: 'crash',
      reason: 'registry_malformed',
    })).toBe(
      '2026-08-19T09:00:00.000Z type=crash-alert-routing status=unavailable ' +
      'reason=registry_malformed agent=scout end_type=crash\n',
    );
  });
});

describe('readMaxCrashesPerDay', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'crashalert-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('returns null when agentDir is undefined', () => {
    expect(readMaxCrashesPerDay(undefined)).toBeNull();
  });

  it('returns null when config.json is missing', () => {
    expect(readMaxCrashesPerDay(tmp)).toBeNull();
  });

  it('returns null when config.json is malformed', () => {
    writeFileSync(join(tmp, 'config.json'), '{ not valid json', 'utf-8');
    expect(readMaxCrashesPerDay(tmp)).toBeNull();
  });

  it('returns null when max_crashes_per_day is missing', () => {
    writeFileSync(join(tmp, 'config.json'), JSON.stringify({ agent_name: 'x' }), 'utf-8');
    expect(readMaxCrashesPerDay(tmp)).toBeNull();
  });

  it('returns the configured number when present', () => {
    writeFileSync(join(tmp, 'config.json'), JSON.stringify({ max_crashes_per_day: 10 }), 'utf-8');
    expect(readMaxCrashesPerDay(tmp)).toBe(10);
  });

  it('returns null when max_crashes_per_day is not a number', () => {
    writeFileSync(join(tmp, 'config.json'), JSON.stringify({ max_crashes_per_day: 'ten' }), 'utf-8');
    expect(readMaxCrashesPerDay(tmp)).toBeNull();
  });
});

describe('notifyAgents', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('sends one bus send-message per recipient', () => {
    notifyAgents({
      agentName: 'dev',
      endType: 'crash',
      reason: 'uncaught exception',
      lastTask: 'building hooks',
      crashCount: 2,
      restartAttempted: true,
      recipients: ['chief', 'analyst'],
    });
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('uses cortextos bus send-message with priority high', () => {
    notifyAgents({
      agentName: 'dev',
      endType: 'crash',
      reason: 'r',
      lastTask: 't',
      crashCount: 1,
      restartAttempted: true,
      recipients: ['chief'],
    });
    const [cmd] = execFileMock.mock.calls[0];
    expect(cmd === 'cortextos' || basename(cmd) === 'node.exe' || basename(cmd) === 'node').toBe(true);
    expect(busArgs().slice(0, 4)).toEqual(['bus', 'send-message', 'chief', 'high']);
  });

  it('body includes all required fields', () => {
    notifyAgents({
      agentName: 'dev',
      endType: 'daemon-crashed',
      reason: 'PTY null write',
      lastTask: 'idle',
      crashCount: 3,
      restartAttempted: false,
      recipients: ['analyst'],
    });
    const body: string = busArgs()[4];
    expect(body).toContain('agent=dev');
    expect(body).toContain('type=daemon-crashed');
    expect(body).toContain('reason: PTY null write');
    expect(body).toContain('last status: idle');
    expect(body).toContain('crashes today: 3');
    expect(body).toContain('restart attempted: no');
  });

  it('marks restart attempted yes when crashCount under limit', () => {
    notifyAgents({
      agentName: 'dev',
      endType: 'crash',
      reason: '',
      lastTask: '',
      crashCount: 1,
      restartAttempted: true,
      recipients: ['chief'],
    });
    expect(busArgs()[4]).toContain('restart attempted: yes');
  });

  it('uses fallback strings when reason and lastTask are empty', () => {
    notifyAgents({
      agentName: 'dev',
      endType: 'crash',
      reason: '',
      lastTask: '',
      crashCount: 1,
      restartAttempted: true,
      recipients: ['chief'],
    });
    const body: string = busArgs()[4];
    expect(body).toContain('reason: none');
    expect(body).toContain('last status: unknown');
  });

  it('does not throw when execFile throws synchronously', () => {
    execFileMock.mockImplementationOnce(() => { throw new Error('exec failed'); });
    expect(() => notifyAgents({
      agentName: 'dev',
      endType: 'crash',
      reason: '',
      lastTask: '',
      crashCount: 1,
      restartAttempted: true,
      recipients: ['chief', 'analyst'],
    })).not.toThrow();
    // Second recipient still attempted
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });
});

describe('classifyFromMarkers', () => {
  let tmp: string;
  const MARKERS = [
    { file: '.restart-planned', type: 'planned-restart' },
    { file: '.session-refresh', type: 'session-refresh' },
    { file: '.user-restart', type: 'user-restart' },
    { file: '.user-stop', type: 'user-stop' },
  ];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'crashalert-markers-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('no marker present → endType crash', () => {
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('crash');
  });

  it('fresh marker → classified by type, with its reason', () => {
    writeFileSync(join(tmp, '.restart-planned'), 'planned reboot', 'utf-8');
    const r = classifyFromMarkers(tmp, MARKERS);
    expect(r.endType).toBe('planned-restart');
    expect(r.reason).toBe('planned reboot');
  });

  it('does NOT consume the marker — both firings of a restart see it', () => {
    writeFileSync(join(tmp, '.session-refresh'), 'rollover', 'utf-8');
    // Firing #1 — the dying PTY's SessionEnd.
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('session-refresh');
    // Firing #2 — the next PTY's fresh-launch cleanup. Marker must still be
    // there: this is the FP that the old unlink-on-read code produced.
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('session-refresh');
    expect(existsSync(join(tmp, '.session-refresh'))).toBe(true);
  });

  it('marker older than the TTL → treated as stale: ignored AND lazy-unlinked', () => {
    const markerPath = join(tmp, '.restart-planned');
    writeFileSync(markerPath, 'stale planned restart', 'utf-8');
    // Simulate a marker whose first-heartbeat clear never fired (failed
    // start): classify with a "now" well past the 5-minute TTL.
    const farFuture = Date.now() + 10 * 60 * 1000;
    const r = classifyFromMarkers(tmp, MARKERS, farFuture);
    expect(r.endType).toBe('crash'); // stale marker must NOT mask a real crash
    expect(existsSync(markerPath)).toBe(false); // lazy-unlinked
  });

  it('first matching marker wins (precedence order preserved)', () => {
    writeFileSync(join(tmp, '.restart-planned'), 'planned', 'utf-8');
    writeFileSync(join(tmp, '.user-stop'), 'stopped', 'utf-8');
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('planned-restart');
  });
});

describe('detectClaudeApiTransientInLog', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'crashalert-api-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function writeLog(text: string): string {
    const logPath = join(tmp, 'stdout.log');
    writeFileSync(logPath, text, 'utf-8');
    return logPath;
  }

  it('classifies Claude 502/Bad Gateway as transient provider failure', () => {
    const reason = detectClaudeApiTransientInLog(writeLog('API Error: 502 Bad Gateway'));
    expect(reason).toBe('claude api transient 5xx detected in stdout.log');
  });

  it('classifies socket-closed failures as transient provider failure', () => {
    const reason = detectClaudeApiTransientInLog(writeLog('API Error: 401 The socket connection was closed unexpectedly.'));
    expect(reason).toBe('claude api socket closed unexpectedly in stdout.log');
  });

  it('does not suppress plain invalid OAuth credentials', () => {
    const reason = detectClaudeApiTransientInLog(writeLog('Please run /login · API Error: 401 Invalid authentication credentials'));
    expect(reason).toBeNull();
  });

  it('ignores stale transient errors outside the final exit window', () => {
    const stale = 'API Error: 502 Bad Gateway\n';
    const recoveredWork = 'normal work continued after recovery\n'.repeat(400);
    const reason = detectClaudeApiTransientInLog(writeLog(stale + recoveredWork + 'native process exited unexpectedly\n'));
    expect(reason).toBeNull();
  });

  it('returns null for a missing log', () => {
    expect(detectClaudeApiTransientInLog(join(tmp, 'missing.log'))).toBeNull();
  });
});

describe('clearEndMarkers (via heartbeat)', () => {
  let tmp: string;
  const ALL = ['.restart-planned', '.session-refresh', '.user-restart', '.user-stop', '.daemon-stop'];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'crashalert-clear-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('a post-grace heartbeat removes every pending end-type marker', () => {
    for (const f of ALL) writeFileSync(join(tmp, f), 'x', 'utf-8');
    // nowMs well past the grace window — the markers are no longer in-flight.
    clearEndMarkers(tmp, Date.now() + 10 * 60 * 1000);
    for (const f of ALL) expect(existsSync(join(tmp, f))).toBe(false);
  });

  it('leaves a fresh (within-grace) marker in place — an in-flight restart', () => {
    for (const f of ALL) writeFileSync(join(tmp, f), 'x', 'utf-8');
    // nowMs ≈ marker mtime → every marker is within the grace window.
    clearEndMarkers(tmp);
    for (const f of ALL) expect(existsSync(join(tmp, f))).toBe(true);
  });

  it('is a no-op when no markers are present', () => {
    expect(() => clearEndMarkers(tmp)).not.toThrow();
  });
});

describe('marker lifecycle (classify → clearEndMarkers → classify)', () => {
  let tmp: string;
  const MARKERS = [
    { file: '.restart-planned', type: 'planned-restart' },
    { file: '.session-refresh', type: 'session-refresh' },
    { file: '.user-restart', type: 'user-restart' },
    { file: '.user-stop', type: 'user-stop' },
  ];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'crashalert-lifecycle-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('both restart firings classify, a post-grace heartbeat clears, then a real crash classifies as crash', () => {
    writeFileSync(join(tmp, '.restart-planned'), 'planned reboot', 'utf-8');
    // Firing #1 and #2 of the dying restart — both must see the marker.
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('planned-restart');
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('planned-restart');
    // Post-restart session heartbeats past the grace window → marker cleared.
    clearEndMarkers(tmp, Date.now() + 10 * 60 * 1000);
    expect(existsSync(join(tmp, '.restart-planned'))).toBe(false);
    // A genuine crash AFTER the clear must classify as crash — not be masked.
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('crash');
  });

  it('a heartbeat DURING the in-flight restart (within grace) does NOT wipe the marker — firing#2 still classifies', () => {
    // This is the Finding-1 race: a fast-booting successor heartbeats before
    // the dying restart's second SessionEnd firing lands.
    writeFileSync(join(tmp, '.session-refresh'), 'rollover', 'utf-8');
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('session-refresh'); // firing #1
    clearEndMarkers(tmp); // successor's first heartbeat — marker still within grace
    expect(existsSync(join(tmp, '.session-refresh'))).toBe(true);
    expect(classifyFromMarkers(tmp, MARKERS).endType).toBe('session-refresh'); // firing #2 — no false crash
  });
});
