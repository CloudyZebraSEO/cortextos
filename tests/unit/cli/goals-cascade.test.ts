/**
 * tests/unit/cli/goals-cascade.test.ts
 *
 * Covers the 7 spec test cases for `cortextos goals cascade`
 * (orgs/aunnix/agents/oracle/proposals/cycle-15-h1/goals-cascade-command-spec.md):
 * happy path, omitted-agent fail, unknown agent, missing goals, dry-run,
 * idempotent re-run, and atomicity / zero-writes-on-failure.
 *
 * Tests runCascade() directly (the process.exit-free core) against a temp
 * framework root, so exit codes + on-disk state are asserted without spawning.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { checkCascadeReceipt, runCascade } from '../../../src/cli/goals';
import type { StandingTaskEntry } from '../../../src/cli/goals';
import type { BusPaths, Task } from '../../../src/types';

const ORG = 'testorg';
let root: string;

function agentDir(name: string): string { return join(root, 'orgs', ORG, 'agents', name); }

/** Create a roster agent (IDENTITY.md makes it count). Optionally seed a stale goals.json + GOALS.md. */
function addAgent(name: string, stale = false): void {
  const d = agentDir(name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'IDENTITY.md'), `# ${name}\n`);
  if (stale) {
    writeFileSync(join(d, 'goals.json'), JSON.stringify({ focus: 'old', goals: ['old'], updated_at: '2020-01-01T00:00:00Z', updated_by: 'seed' }));
    writeFileSync(join(d, 'GOALS.md'), '# Goals\n(old)\n');
    const old = new Date('2020-01-01T00:00:00Z');
    utimesSync(join(d, 'goals.json'), old, old);
    utimesSync(join(d, 'GOALS.md'), old, old);
  }
}

function writeStaging(obj: unknown): string {
  const p = join(root, 'staging.json');
  writeFileSync(p, JSON.stringify(obj));
  return p;
}

function happyStaging(agents: string[]): unknown {
  const a: Record<string, unknown> = {};
  for (const n of agents) a[n] = { focus: `focus ${n}`, goals: [`g1 ${n}`, `g2 ${n}`], bottleneck: '' };
  return { daily_focus: 'ship the thing today', agents: a };
}

function makePaths(agent = 'oracle'): BusPaths {
  return {
    ctxRoot: root,
    inbox: join(root, 'inbox', agent),
    inflight: join(root, 'inflight', agent),
    processed: join(root, 'processed', agent),
    logDir: join(root, 'logs', agent),
    stateDir: join(root, 'state', agent),
    taskDir: join(root, 'orgs', ORG, 'tasks'),
    approvalDir: join(root, 'orgs', ORG, 'approvals'),
    analyticsDir: join(root, 'orgs', ORG, 'analytics'),
    deliverablesDir: join(root, 'orgs', ORG, 'deliverables'),
  };
}

function makeTask(id: string, title: string, assignedTo: string, status: Task['status'] = 'in_progress'): Task {
  return {
    id,
    title,
    description: '',
    type: 'agent',
    needs_approval: false,
    status,
    assigned_to: assignedTo,
    created_by: 'aurex',
    org: ORG,
    priority: 'normal',
    project: '',
    kpi_key: null,
    created_at: '2026-08-18T12:00:00Z',
    updated_at: '2026-08-18T12:00:00Z',
    completed_at: null,
    due_date: null,
    archived: false,
  };
}

function makeStanding(
  taskId: string,
  lastReaffirmed = new Date().toISOString(),
  addedOn = lastReaffirmed,
  renewalCount = 0,
  keepReason?: string,
): StandingTaskEntry {
  return {
    task_id: taskId,
    added_on: addedOn,
    last_reaffirmed: lastReaffirmed,
    renewal_count: renewalCount,
    ...(keepReason ? { keep_reason: keepReason, keep_reason_at: lastReaffirmed } : {}),
  };
}

function readEvents(paths: BusPaths, agent: string): Array<Record<string, any>> {
  const dir = join(paths.analyticsDir, 'events', agent);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf-8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cortextos-cascade-'));
  mkdirSync(join(root, 'orgs', ORG), { recursive: true });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('goals cascade — runCascade', () => {
  it('1. happy path: all roster agents staged → written, regen, verify all-fresh, exit 0', () => {
    const roster = ['aurex', 'oracle', 'codex'];
    roster.forEach((n) => addAgent(n));
    const input = writeStaging(happyStaging(roster));

    const r = runCascade(root, { input, org: ORG, trackedTasks: [] });
    expect(r.exitCode).toBe(0);
    expect(r.out.join('\n')).toMatch(/verified all fresh/);
    // every agent's goals.json written with updated_by cascade + GOALS.md regen
    for (const n of roster) {
      const gj = JSON.parse(readFileSync(join(agentDir(n), 'goals.json'), 'utf-8'));
      expect(gj.updated_by).toBe('cascade');
      expect(gj.focus).toBe(`focus ${n}`);
      expect(existsSync(join(agentDir(n), 'GOALS.md'))).toBe(true);
    }
    // org daily_focus written
    const org = JSON.parse(readFileSync(join(root, 'orgs', ORG, 'goals.json'), 'utf-8'));
    expect(org.daily_focus).toBe('ship the thing today');
    expect(typeof org.daily_focus_set_at).toBe('string');
  });

  it('2. omitted agent → exit non-zero, names the omitted as stale (whole-roster verify)', () => {
    addAgent('aurex'); addAgent('oracle'); addAgent('codex', /* stale */ true);
    const input = writeStaging(happyStaging(['aurex', 'oracle'])); // omits codex

    const r = runCascade(root, { input, org: ORG, trackedTasks: [] });
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toMatch(/FAILED — stale:/);
    expect(r.err.join('\n')).toContain('codex');
  });

  it('3. unknown agent in staging → validation fail, exit 1, ZERO writes', () => {
    addAgent('aurex');
    // pre-existing org goals.json to prove it is untouched
    const orgPath = join(root, 'orgs', ORG, 'goals.json');
    writeFileSync(orgPath, JSON.stringify({ daily_focus: 'previous', sentinel: 1 }));
    const before = readFileSync(orgPath, 'utf-8');
    const input = writeStaging({ daily_focus: 'x', agents: { ghost: { focus: 'f', goals: ['g'] } } });

    const r = runCascade(root, { input, org: ORG });
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toMatch(/unknown agent in staging: 'ghost'/);
    expect(readFileSync(orgPath, 'utf-8')).toBe(before); // untouched
  });

  it('4. missing goals[] for an agent → validation fail, exit 1, zero writes', () => {
    addAgent('aurex');
    const orgPath = join(root, 'orgs', ORG, 'goals.json');
    expect(existsSync(orgPath)).toBe(false);
    const input = writeStaging({ daily_focus: 'x', agents: { aurex: { focus: 'f' } } }); // no goals

    const r = runCascade(root, { input, org: ORG });
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toMatch(/non-empty 'goals' array required/);
    expect(existsSync(orgPath)).toBe(false); // no org file created
  });

  it('5. --dry-run → plan printed, exit 0, NO file mtimes change', () => {
    const roster = ['aurex', 'oracle'];
    roster.forEach((n) => addAgent(n, /* stale-but-present */ true));
    const mtimes = roster.map((n) => statSync(join(agentDir(n), 'goals.json')).mtimeMs);
    const input = writeStaging(happyStaging(roster));

    const r = runCascade(root, { input, org: ORG, dryRun: true });
    expect(r.exitCode).toBe(0);
    expect(r.out.join('\n')).toMatch(/\[dry-run\]/);
    expect(r.out.join('\n')).toMatch(/no files written/);
    roster.forEach((n, i) => {
      expect(statSync(join(agentDir(n), 'goals.json')).mtimeMs).toBe(mtimes[i]); // unchanged
    });
  });

  it('6a. legacy goals initialize separate semantic-content metadata without changing GOALS.md liveness', () => {
    addAgent('codex');
    const goalsPath = join(agentDir('codex'), 'goals.json');
    writeFileSync(goalsPath, JSON.stringify({
      focus: 'focus codex',
      goals: ['g1 codex', 'g2 codex'],
      standing: [],
      bottleneck: '',
      updated_at: '2020-01-01T00:00:00.000Z',
      updated_by: 'cascade',
    }));
    const goalsMdPath = join(agentDir('codex'), 'GOALS.md');
    writeFileSync(goalsMdPath, '# Goals\nlegacy\n');
    const fixedMtime = new Date('2020-01-01T00:00:00Z');
    utimesSync(goalsMdPath, fixedMtime, fixedMtime);

    const result = runCascade(root, {
      input: writeStaging(happyStaging(['codex'])),
      org: ORG,
      trackedTasks: [],
    });

    expect(result.exitCode).toBe(0);
    const current = JSON.parse(readFileSync(goalsPath, 'utf-8'));
    expect(current.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(current.content_changed_at).toBe(current.updated_at);
    expect(statSync(goalsMdPath).mtimeMs).toBeGreaterThan(fixedMtime.getTime());
    expect(readFileSync(goalsMdPath, 'utf-8')).toContain(`${current.updated_at} (by cascade)`);
  });

  it('6b. unchanged semantic goals preserve content metadata while GOALS.md still restamps for liveness', () => {
    addAgent('codex');
    const input = writeStaging(happyStaging(['codex']));
    expect(runCascade(root, { input, org: ORG, trackedTasks: [] }).exitCode).toBe(0);

    const goalsPath = join(agentDir('codex'), 'goals.json');
    const first = JSON.parse(readFileSync(goalsPath, 'utf-8'));
    const stableContentChangedAt = '2020-01-01T00:00:00.000Z';
    first.content_changed_at = stableContentChangedAt;
    writeFileSync(goalsPath, JSON.stringify(first));
    const goalsMdPath = join(agentDir('codex'), 'GOALS.md');
    const fixedMtime = new Date('2020-01-01T00:00:00Z');
    utimesSync(goalsMdPath, fixedMtime, fixedMtime);

    const rerun = runCascade(root, { input, org: ORG, trackedTasks: [] });

    expect(rerun.exitCode).toBe(0);
    const second = JSON.parse(readFileSync(goalsPath, 'utf-8'));
    expect(second.content_sha256).toBe(first.content_sha256);
    expect(second.content_changed_at).toBe(stableContentChangedAt);
    expect(statSync(goalsMdPath).mtimeMs).toBeGreaterThan(fixedMtime.getTime());
    expect(readFileSync(goalsMdPath, 'utf-8')).toContain(`${second.updated_at} (by cascade)`);
  });

  it('6c. changed semantic goals change the content hash and advance content_changed_at', () => {
    addAgent('codex');
    const initialInput = writeStaging(happyStaging(['codex']));
    expect(runCascade(root, { input: initialInput, org: ORG, trackedTasks: [] }).exitCode).toBe(0);

    const goalsPath = join(agentDir('codex'), 'goals.json');
    const first = JSON.parse(readFileSync(goalsPath, 'utf-8'));
    first.content_changed_at = '2020-01-01T00:00:00.000Z';
    writeFileSync(goalsPath, JSON.stringify(first));
    const changedInput = writeStaging({
      daily_focus: 'ship the thing today',
      agents: { codex: { focus: 'changed focus codex', goals: ['g1 codex', 'new goal codex'], bottleneck: '' } },
    });

    const changed = runCascade(root, { input: changedInput, org: ORG, trackedTasks: [] });

    expect(changed.exitCode).toBe(0);
    const second = JSON.parse(readFileSync(goalsPath, 'utf-8'));
    expect(second.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(second.content_sha256).not.toBe(first.content_sha256);
    expect(second.content_changed_at).toBe(second.updated_at);
    expect(second.content_changed_at).not.toBe('2020-01-01T00:00:00.000Z');
    expect(readFileSync(join(agentDir('codex'), 'GOALS.md'), 'utf-8')).toContain('2. new goal codex');
  });

  it('7. atomicity: a failed cascade leaves pre-existing goals.json intact + valid (no partial/corrupt)', () => {
    addAgent('aurex');
    // seed a valid pre-existing agent goals.json
    const gjPath = join(agentDir('aurex'), 'goals.json');
    const seeded = JSON.stringify({ focus: 'keep me', goals: ['intact'], updated_at: '2026-05-22T00:00:00Z', updated_by: 'seed' });
    writeFileSync(gjPath, seeded);
    // staging fails validation (unknown agent) AFTER the file exists
    const input = writeStaging({ daily_focus: 'x', agents: { ghost: { focus: 'f', goals: ['g'] }, aurex: { focus: 'f', goals: ['g'] } } });

    const r = runCascade(root, { input, org: ORG });
    expect(r.exitCode).toBe(1);
    // pre-existing file untouched + still valid JSON (never half-written)
    expect(readFileSync(gjPath, 'utf-8')).toBe(seeded);
    expect(() => JSON.parse(readFileSync(gjPath, 'utf-8'))).not.toThrow();
  });

  it('8. enabled cascade receipts are emitted only after successful whole-roster verification', () => {
    const roster = ['aurex', 'oracle', 'codex'];
    roster.forEach((n) => addAgent(n));
    const input = writeStaging(happyStaging(roster));
    const paths = makePaths('oracle');

    const r = runCascade(root, {
      input,
      org: ORG,
      trackedTasks: [],
      cascadeReceipt: { enabled: true, paths, agentName: 'oracle' },
    });

    expect(r.exitCode).toBe(0);
    const receipt = readEvents(paths, 'oracle').find((e) => e.event === 'cascade_receipt');
    expect(receipt).toBeTruthy();
    expect(receipt?.category).toBe('action');
    expect(receipt?.severity).toBe('info');
    expect(receipt?.metadata).toMatchObject({
      type: 'cascade_receipt',
      targets: ['aurex', 'codex', 'oracle'],
    });
    expect(typeof receipt?.metadata.timestamp).toBe('string');
  });

  it('9. dry-run does not emit cascade receipts even when receipt flag is enabled', () => {
    const roster = ['aurex', 'oracle'];
    roster.forEach((n) => addAgent(n, true));
    const input = writeStaging(happyStaging(roster));
    const paths = makePaths('oracle');

    const r = runCascade(root, {
      input,
      org: ORG,
      dryRun: true,
      cascadeReceipt: { enabled: true, paths, agentName: 'oracle' },
    });

    expect(r.exitCode).toBe(0);
    expect(readEvents(paths, 'oracle')).toEqual([]);
  });

  it('9a. dry-run warns on in_progress and blocked tasks omitted from goals and standing without writing', () => {
    const roster = ['atlas', 'scribe'];
    roster.forEach((n) => addAgent(n, true));
    const input = writeStaging(happyStaging(roster));
    const before = roster.map((n) => readFileSync(join(agentDir(n), 'goals.json'), 'utf-8'));
    const trackedTasks = [
      makeTask('task_1', 'Port turn lifecycle records onto the Claude PTY path', 'atlas'),
      makeTask('task_2', 'Join on fire identity, not arrival order', 'scribe', 'blocked'),
      makeTask('task_3', 'Completed task must not warn', 'scribe', 'completed'),
      makeTask('task_4', 'Pending task must not warn', 'scribe', 'pending'),
    ];

    const r = runCascade(root, { input, org: ORG, dryRun: true, trackedTasks });

    expect(r.exitCode).toBe(0);
    expect(r.out).toContain('[dry-run] WARNING: tracked tasks missing from staged goals and standing list:');
    expect(r.out.join('\n')).toContain('atlas: task_1 - Port turn lifecycle records onto the Claude PTY path (in_progress)');
    expect(r.out.join('\n')).toContain('scribe: task_2 - Join on fire identity, not arrival order (blocked)');
    expect(r.out.join('\n')).not.toContain('task_3');
    expect(r.out.join('\n')).not.toContain('task_4');
    expect(r.out.at(-1)).toBe('[dry-run] no files written.');
    roster.forEach((n, i) => {
      expect(readFileSync(join(agentDir(n), 'goals.json'), 'utf-8')).toBe(before[i]);
    });
  });

  it('9b. dry-run accepts a literal task ID in goals or the exact ID in standing', () => {
    const roster = ['atlas', 'scribe'];
    roster.forEach((n) => addAgent(n, true));
    const atlasTask = makeTask(
      'task_1786107597454_04571702',
      '[INSTRUMENTATION] Port turn-lifecycle records from codex-app-server-pty onto the Claude PTY path',
      'atlas',
    );
    const scribeTask = makeTask(
      'task_1786968150487_25256601',
      'GOAL: Join on FIRE IDENTITY, not arrival order, when attributing cron executions',
      'scribe',
    );
    const input = writeStaging({
      daily_focus: 'ship the thing today',
      agents: {
        atlas: { focus: 'atlas', goals: [`Continue instrumentation (${atlasTask.id})`] },
        scribe: { focus: 'scribe', goals: ['Maintain standing delivery discipline'], standing: [makeStanding(scribeTask.id)] },
      },
    });

    const r = runCascade(root, { input, org: ORG, dryRun: true, trackedTasks: [atlasTask, scribeTask] });

    expect(r.exitCode).toBe(0);
    expect(r.out.join('\n')).not.toContain('tracked tasks missing from staged goals and standing list');
  });

  it('9c. generic category text does not clear a tracked task without its literal ID', () => {
    addAgent('atlas', true);
    const task = makeTask(
      'task_1786107597454_04571702',
      '[INSTRUMENTATION] Port turn-lifecycle records onto the Claude PTY path',
      'atlas',
    );
    const input = writeStaging({
      daily_focus: 'ship the thing today',
      agents: {
        atlas: {
          focus: 'atlas',
          goals: [`Available for planning/review work as dispatched (${task.id.slice(0, -1)})`],
        },
      },
    });

    const r = runCascade(root, { input, org: ORG, dryRun: true, trackedTasks: [task] });

    expect(r.exitCode).toBe(0);
    expect(r.out.join('\n')).toContain(`atlas: ${task.id}`);
  });

  it('9d. standing requires unique task IDs and valid ordered ISO timestamps before any write', () => {
    addAgent('scribe', true);
    const before = readFileSync(join(agentDir('scribe'), 'goals.json'), 'utf-8');
    const nonArray = writeStaging({
      daily_focus: 'ship the thing today',
      agents: { scribe: { focus: 'scribe', goals: ['g'], standing: 'task_1786968150487_25256601' } },
    });
    const nonArrayResult = runCascade(root, { input: nonArray, org: ORG });
    expect(nonArrayResult.exitCode).toBe(1);
    expect(nonArrayResult.err.join('\n')).toContain("agent 'scribe': 'standing' must be an array when provided");
    expect(readFileSync(join(agentDir('scribe'), 'goals.json'), 'utf-8')).toBe(before);

    const malformed = writeStaging({
      daily_focus: 'ship the thing today',
      agents: { scribe: { focus: 'scribe', goals: ['g'], standing: [{ task_id: 'not-a-task-id', added_on: 'today', last_reaffirmed: 'today' }] } },
    });

    const r = runCascade(root, { input: malformed, org: ORG });

    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain("agent 'scribe': standing entries require task_id, valid added_on/last_reaffirmed ISO timestamps, and renewal_count");
    expect(readFileSync(join(agentDir('scribe'), 'goals.json'), 'utf-8')).toBe(before);

    const duplicateId = 'task_1786968150487_25256601';
    const duplicateEntry = makeStanding(duplicateId);
    const duplicate = writeStaging({
      daily_focus: 'ship the thing today',
      agents: { scribe: { focus: 'scribe', goals: ['g'], standing: [duplicateEntry, duplicateEntry] } },
    });
    const duplicateResult = runCascade(root, { input: duplicate, org: ORG });
    expect(duplicateResult.exitCode).toBe(1);
    expect(duplicateResult.err.join('\n')).toContain("agent 'scribe': standing task IDs must be unique");
    expect(readFileSync(join(agentDir('scribe'), 'goals.json'), 'utf-8')).toBe(before);

    const reversed = writeStaging({
      daily_focus: 'ship the thing today',
      agents: {
        scribe: {
          focus: 'scribe',
          goals: ['g'],
          standing: [makeStanding(duplicateId, '2026-08-17T00:00:00.000Z', '2026-08-18T00:00:00.000Z')],
        },
      },
    });
    const reversedResult = runCascade(root, { input: reversed, org: ORG });
    expect(reversedResult.exitCode).toBe(1);
    expect(reversedResult.err.join('\n')).toContain('valid added_on/last_reaffirmed ISO timestamps');
    expect(readFileSync(join(agentDir('scribe'), 'goals.json'), 'utf-8')).toBe(before);
  });

  it('9e. apply persists standing separately and renders it in GOALS.md', () => {
    addAgent('scribe');
    const standingId = 'task_1786968150487_25256601';
    const standingEntry = makeStanding(standingId, '2026-08-18T12:00:00.000Z', '2026-08-18T11:00:00.000Z');
    const input = writeStaging({
      daily_focus: 'ship the thing today',
      agents: { scribe: { focus: 'scribe', goals: ['Active delivery task'], standing: [standingEntry] } },
    });

    const r = runCascade(root, {
      input,
      org: ORG,
      trackedTasks: [makeTask(standingId, 'Standing delivery task', 'scribe')],
    });

    expect(r.exitCode).toBe(0);
    const goalsJson = JSON.parse(readFileSync(join(agentDir('scribe'), 'goals.json'), 'utf-8'));
    expect(goalsJson.standing).toEqual([standingEntry]);
    const goalsMd = readFileSync(join(agentDir('scribe'), 'GOALS.md'), 'utf-8');
    expect(goalsMd).toContain('## Standing / No Action');
    expect(goalsMd).toContain(`- ${standingId} (added ${standingEntry.added_on}; reaffirmed ${standingEntry.last_reaffirmed}; renewals 0)`);
  });

  it('9f. dry-run warns on stale standing entries using the configurable 14-day default', () => {
    addAgent('aurex', true);
    const task = makeTask('task_1783606770013_10596021', 'Quota detector', 'aurex', 'blocked');
    const lastReaffirmed = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const addedOn = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
    const input = writeStaging({
      daily_focus: 'ship the thing today',
      agents: { aurex: { focus: 'aurex', goals: ['Coordinate approvals'], standing: [makeStanding(task.id, lastReaffirmed, addedOn)] } },
    });

    const defaultResult = runCascade(root, { input, org: ORG, dryRun: true, trackedTasks: [task] });
    expect(defaultResult.exitCode).toBe(0);
    expect(defaultResult.out).toContain('[dry-run] WARNING: standing tasks not reaffirmed within 14 days:');
    expect(defaultResult.out.join('\n')).toContain(`aurex: ${task.id} - last reaffirmed ${lastReaffirmed}`);
    expect(defaultResult.out.join('\n')).not.toContain('tracked tasks missing from staged goals and standing list');

    const configuredResult = runCascade(root, {
      input,
      org: ORG,
      dryRun: true,
      trackedTasks: [task],
      standingStaleDays: 30,
    });
    expect(configuredResult.exitCode).toBe(0);
    expect(configuredResult.out.join('\n')).not.toContain('standing tasks not reaffirmed within');
  });

  it('9g. dry-run reports UNKNOWN coverage when the canonical task store is unavailable', () => {
    addAgent('aurex', true);
    const input = writeStaging(happyStaging(['aurex']));

    const r = runCascade(root, { input, org: ORG, dryRun: true, trackedTasks: null });

    expect(r.exitCode).toBe(0);
    expect(r.out).toContain('[dry-run] WARNING: tracked-task check unavailable; carried-forward goal coverage is UNKNOWN.');
    expect(r.out.at(-1)).toBe('[dry-run] no files written.');
  });

  it('9h. standing reaffirmation increments exactly once and renewal 3 requires a recorded keep decision', () => {
    addAgent('aurex');
    const taskId = 'task_1783606770013_10596021';
    const addedOn = '2026-08-01T00:00:00.000Z';
    const previous = makeStanding(taskId, '2026-08-17T00:00:00.000Z', addedOn, 2);
    const goalsPath = join(agentDir('aurex'), 'goals.json');
    writeFileSync(goalsPath, JSON.stringify({ focus: 'old', goals: ['old'], standing: [previous] }));
    const before = readFileSync(goalsPath, 'utf-8');

    const skippedCount = writeStaging({
      daily_focus: 'ship the thing today',
      agents: {
        aurex: {
          focus: 'aurex',
          goals: ['Coordinate approvals'],
          standing: [makeStanding(taskId, '2026-08-18T00:00:00.000Z', addedOn, 2)],
        },
      },
    });
    const skippedResult = runCascade(root, { input: skippedCount, org: ORG, dryRun: true });
    expect(skippedResult.exitCode).toBe(1);
    expect(skippedResult.err.join('\n')).toContain('a reaffirmation must increment renewal_count exactly once');
    expect(readFileSync(goalsPath, 'utf-8')).toBe(before);

    const silentThirdRenewal = writeStaging({
      daily_focus: 'ship the thing today',
      agents: {
        aurex: {
          focus: 'aurex',
          goals: ['Coordinate approvals'],
          standing: [makeStanding(taskId, '2026-08-18T00:00:00.000Z', addedOn, 3)],
        },
      },
    });
    const blockedResult = runCascade(root, { input: silentThirdRenewal, org: ORG, dryRun: true });
    expect(blockedResult.exitCode).toBe(1);
    expect(blockedResult.err.join('\n')).toContain('renewal_count 3 requires an explicit keep_reason');
    expect(readFileSync(goalsPath, 'utf-8')).toBe(before);

    const raisedLimitResult = runCascade(root, {
      input: silentThirdRenewal,
      org: ORG,
      dryRun: true,
      standingRenewalLimit: 4,
    });
    expect(raisedLimitResult.exitCode).toBe(0);
    expect(raisedLimitResult.out.join('\n')).not.toContain('KEEP DECISION');

    const explicitKeep = writeStaging({
      daily_focus: 'ship the thing today',
      agents: {
        aurex: {
          focus: 'aurex',
          goals: ['Coordinate approvals'],
          standing: [makeStanding(taskId, '2026-08-18T00:00:00.000Z', addedOn, 3, 'Still blocked on external approval')],
        },
      },
    });
    const keepResult = runCascade(root, { input: explicitKeep, org: ORG, dryRun: true });
    expect(keepResult.exitCode).toBe(0);
    expect(keepResult.out).toContain(`[dry-run] KEEP DECISION: aurex: ${taskId} at renewal 3 - Still blocked on external approval`);
    expect(readFileSync(goalsPath, 'utf-8')).toBe(before);

    const appliedKeep = runCascade(root, {
      input: explicitKeep,
      org: ORG,
      trackedTasks: [makeTask(taskId, 'Quota detector', 'aurex', 'blocked')],
    });
    expect(appliedKeep.exitCode).toBe(0);
    const persisted = JSON.parse(readFileSync(goalsPath, 'utf-8'));
    expect(persisted.standing[0]).toMatchObject({
      task_id: taskId,
      renewal_count: 3,
      keep_reason: 'Still blocked on external approval',
      keep_reason_at: '2026-08-18T00:00:00.000Z',
    });
    expect(readFileSync(join(agentDir('aurex'), 'GOALS.md'), 'utf-8')).toContain('keep: Still blocked on external approval');
  });

  it('9i. live apply fails before writes when a tracked task is missing from goals and standing', () => {
    addAgent('aurex', true);
    const input = writeStaging(happyStaging(['aurex']));
    const trackedTasks = [makeTask('task_1', 'Not present in staged goals', 'aurex')];
    const before = readFileSync(join(agentDir('aurex'), 'goals.json'), 'utf-8');

    const r = runCascade(root, { input, org: ORG, trackedTasks });

    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('tracked tasks missing from staged goals and standing list: aurex:task_1 (in_progress)');
    expect(readFileSync(join(agentDir('aurex'), 'goals.json'), 'utf-8')).toBe(before);
    expect(existsSync(join(root, 'orgs', ORG, 'goals.json'))).toBe(false);
  });

  it('9j. live apply fails before writes when the tracked-task snapshot is unavailable or omitted', () => {
    addAgent('aurex', true);
    const input = writeStaging(happyStaging(['aurex']));
    const before = readFileSync(join(agentDir('aurex'), 'goals.json'), 'utf-8');

    const r = runCascade(root, { input, org: ORG, trackedTasks: null });

    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('tracked-task check unavailable; carried-forward goal coverage is UNKNOWN');
    expect(readFileSync(join(agentDir('aurex'), 'goals.json'), 'utf-8')).toBe(before);
    expect(existsSync(join(root, 'orgs', ORG, 'goals.json'))).toBe(false);

    const omitted = runCascade(root, { input, org: ORG });
    expect(omitted.exitCode).toBe(1);
    expect(omitted.err.join('\n')).toContain('tracked-task check unavailable; carried-forward goal coverage is UNKNOWN');
    expect(readFileSync(join(agentDir('aurex'), 'goals.json'), 'utf-8')).toBe(before);
    expect(existsSync(join(root, 'orgs', ORG, 'goals.json'))).toBe(false);
  });

  it('9k. accepts the open-task population when every distinct assignee is present in roster', () => {
    const roster = ['atlas', 'scribe'];
    roster.forEach((name) => addAgent(name, true));
    const atlasTask = makeTask('task_atlas', 'Atlas active task', 'atlas');
    const scribeTask = makeTask('task_scribe', 'Scribe blocked task', 'scribe', 'blocked');
    const input = writeStaging({
      daily_focus: 'ship the thing today',
      agents: {
        atlas: { focus: 'atlas', goals: [`Continue ${atlasTask.id}`] },
        scribe: { focus: 'scribe', goals: [`Continue ${scribeTask.id}`] },
      },
    });

    const r = runCascade(root, {
      input,
      org: ORG,
      dryRun: true,
      trackedTasks: [atlasTask, scribeTask],
    });

    expect(r.exitCode).toBe(0);
    expect(r.err).toEqual([]);
    expect(r.out.join('\n')).not.toContain('missing from goals-cascade roster');
  });

  it.each([false, true])('9l. missing task assignee fails loud before writes (dryRun=%s)', (dryRun) => {
    addAgent('aurex', true);
    const input = writeStaging(happyStaging(['aurex']));
    const before = readFileSync(join(agentDir('aurex'), 'goals.json'), 'utf-8');
    const omittedAgentTask = makeTask('task_atlas', 'Atlas task survives roster drift', 'atlas', 'blocked');

    const r = runCascade(root, {
      input,
      org: ORG,
      dryRun,
      trackedTasks: [omittedAgentTask],
    });

    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('tracked task assignees missing from goals-cascade roster: atlas; no files written');
    expect(r.err.join('\n')).not.toContain('tracked tasks missing from staged goals and standing list');
    expect(readFileSync(join(agentDir('aurex'), 'goals.json'), 'utf-8')).toBe(before);
    expect(existsSync(join(root, 'orgs', ORG, 'goals.json'))).toBe(false);
  });

  it('10. missing cascade receipt checker alarms after the configured window', () => {
    const paths = makePaths('oracle');
    const expectedAt = '2026-07-18T12:00:00.000Z';

    const r = checkCascadeReceipt(paths, {
      org: ORG,
      expectedAt,
      windowMinutes: 30,
      nowMs: Date.parse('2026-07-18T12:31:00.000Z'),
      alarmAgentName: 'oracle',
    });

    expect(r.exitCode).toBe(1);
    expect(r.alarmed).toBe(true);
    const alarm = readEvents(paths, 'oracle').find((e) => e.event === 'cascade_receipt_missing');
    expect(alarm).toBeTruthy();
    expect(alarm?.category).toBe('error');
    expect(alarm?.metadata).toMatchObject({
      type: 'cascade_receipt_missing',
      expected_at: expectedAt,
      window_minutes: 30,
    });
  });
});
