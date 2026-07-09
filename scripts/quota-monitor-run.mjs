#!/usr/bin/env node
/**
 * scripts/quota-monitor-run.mjs — I/O runner for the Claude usage-cap detector.
 *
 * Decision logic is pure + unit-tested in ./quota-monitor.mjs. This file owns the
 * SEAM: fetch, persist, alert — and the ordering between them.
 *
 * ⚠️ A DRY RUN THAT WRITES STATE IS NOT A DRY RUN.
 * The first version of this file called saveState() unconditionally and gated only
 * notify() on DRY_RUN. So `--dry-run` at ALERT persisted level=alert, and the next
 * REAL run computed notify=null and SWALLOWED the first genuine alert. The tool
 * built to test the alerter safely was the tool that disabled it. (codex, 2026-07-09)
 *
 * The name `--dry-run` asserts a property — NO SIDE EFFECTS — that the code did not
 * have. Persisting state is a side effect. This is the same proxy-vs-property error
 * that keeps recurring: the guard sat at the ALERT boundary (a proxy) instead of the
 * SIDE-EFFECT boundary (the property). DRY_RUN now suppresses every write.
 *
 * The bug lived in runner ORDERING and every pure-core test passed. That is the
 * lesson: the untested seam is where it hid. Hence runCycle() takes its dependencies
 * by injection, so the seam itself is unit-testable.
 *
 *   node scripts/quota-monitor-run.mjs --once           # one evaluation, exit
 *   node scripts/quota-monitor-run.mjs --interval 600   # poll loop, seconds
 *   node scripts/quota-monitor-run.mjs --once --dry-run # evaluate; writes NOTHING
 *
 * ALERT ROUTING: a first hit goes to the orchestrator AND the user SIMULTANEOUSLY.
 * The harm on 2026-07-09 was ~10h of *unalerted* silence, and a capped orchestrator
 * cannot relay a page about being capped — a relay hop is useless in the one case
 * this exists for.
 *
 * pm2 NOTE: never start this with `--update-env` (that flag leaked a stale User-scope
 * CLAUDE_CODE_OAUTH_TOKEN into the daemon env → 2026-06-17 fleet-wide 401 lockout).
 */
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { DEFAULTS, evaluateUsage, nextEpisodeState, initialEpisodeState, formatNotification } from './quota-monitor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..');
const CLI = join(REPO_ROOT, 'dist', 'cli.js');

/**
 * One evaluation cycle. Dependencies are injected so the persist/alert ORDERING —
 * the seam where the dry-run bug lived — is directly unit-testable.
 *
 * INVARIANT: when `dryRun` is true this performs ZERO writes — it must not call
 * saveState and must not call notify. A later real run at the same level must
 * therefore still produce its first-hit alert.
 *
 * @returns {{result:object, state:object, notified:null|object, persisted:boolean, wouldNotify?:object|null}}
 */
export async function runCycle({ fetchUsage, loadState, saveState, notify, now = Date.now(), dryRun = false, cfg = DEFAULTS }) {
  let snapshot = null;
  let result;
  try {
    snapshot = await fetchUsage();
    result = evaluateUsage(snapshot, now, cfg);
  } catch (err) {
    // A failed read makes the monitor BLIND — never "ok". Silence must not read as health.
    result = { level: 'stale', ageMs: null, windows: [], reason: `usage API read failed: ${err.message}` };
  }

  const prev = await loadState();
  const { state, notify: n } = nextEpisodeState(prev, result.level, cfg);

  if (dryRun) {
    // Zero writes: not to disk, not to the bus. Report what WOULD have happened.
    return { result, state: prev, notified: null, persisted: false, wouldNotify: n };
  }

  await saveState(state);
  if (n) await notify(formatNotification(n, result, snapshot ?? { five_hour_utilization: 0, seven_day_utilization: 0 }), n);
  return { result, state, notified: n, persisted: true };
}

/* --- process wiring below; the logic above is what is tested --- */

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

function main() {
  const ONCE = arg('once', false) === true;
  const DRY_RUN = arg('dry-run', false) === true;
  const INTERVAL_S = Number(arg('interval', 600)) || 600;
  const STATE_PATH = String(arg('state', process.env.QUOTA_MONITOR_STATE || join(REPO_ROOT, '.quota-monitor-state.json')));
  const ORCHESTRATOR = String(arg('orchestrator', 'aurex'));
  const CHAT_ID = String(arg('chat-id', process.env.CTX_TELEGRAM_CHAT_ID || ''));

  const log = (msg) => console.log(`[quota-monitor] ${new Date().toISOString()} ${msg}`);

  const fetchUsage = () =>
    JSON.parse(execFileSync(process.execPath, [CLI, 'bus', 'check-usage-api', '--json'], {
      encoding: 'utf-8', timeout: 30_000, windowsHide: true,
    }));

  const loadState = () => {
    try {
      if (!existsSync(STATE_PATH)) return initialEpisodeState();
      return { ...initialEpisodeState(), ...JSON.parse(readFileSync(STATE_PATH, 'utf-8')) };
    } catch { return initialEpisodeState(); }
  };

  const saveState = (state) => {
    try {
      mkdirSync(dirname(STATE_PATH), { recursive: true });
      writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf-8');
    } catch (err) { log(`WARN could not persist state: ${err.message}`); }
  };

  /** execFile (not a shell) so alert text is never re-interpreted — backticks/$ stay literal. */
  const notify = (text) => {
    const send = (args) => {
      try {
        execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf-8', timeout: 30_000, windowsHide: true });
      } catch (err) { log(`WARN alert leg failed (${args[1]}): ${err.message}`); }
    };
    // Simultaneous, no relay hop: a capped orchestrator cannot page anyone.
    send(['bus', 'send-message', ORCHESTRATOR, 'high', text]);
    if (CHAT_ID) send(['bus', 'send-telegram', CHAT_ID, text]);
  };

  const tick = async () => {
    const out = await runCycle({ fetchUsage, loadState, saveState, notify, dryRun: DRY_RUN });
    const age = out.result.ageMs != null ? ` age=${Math.round(out.result.ageMs / 1000)}s` : '';
    log(`level=${out.result.level} reason="${out.result.reason}"${age}${DRY_RUN ? ' [dry-run: no writes]' : ''}`);
    if (DRY_RUN && out.wouldNotify) log(`DRY-RUN would alert (${out.wouldNotify.kind}) — state NOT advanced`);
    return out.result;
  };

  if (ONCE) {
    tick().then((r) => process.exit(r.level === 'stale' ? 2 : 0));
  } else {
    log(`starting poll loop every ${INTERVAL_S}s (state: ${STATE_PATH})`);
    let inFlight = false;
    const guarded = async () => {
      if (inFlight) { log('previous cycle still running — skipping tick'); return; }
      inFlight = true;
      try { await tick(); } catch (e) { log(`cycle error: ${e.message}`); } finally { inFlight = false; }
    };
    guarded();
    setInterval(guarded, INTERVAL_S * 1000);
  }
}

// Only run when invoked directly, so tests can import runCycle() without side effects.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) main();
