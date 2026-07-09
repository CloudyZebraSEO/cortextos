#!/usr/bin/env node
/**
 * scripts/quota-monitor-run.mjs — I/O runner for the Claude usage-cap detector.
 *
 * The decision logic lives in ./quota-monitor.mjs and is pure + unit-tested.
 * This file only does I/O: read the authoritative usage API, persist episode
 * state so alert-once survives a process restart, and fan alerts out.
 *
 * Runs as a small supervised process (pm2), NOT as an agent cron: waking a
 * Claude PTY turn just to poll an API is the burn antipattern this whole effort
 * exists to remove.
 *
 *   node scripts/quota-monitor-run.mjs --once           # one evaluation, exit
 *   node scripts/quota-monitor-run.mjs --interval 600   # poll loop, seconds
 *   node scripts/quota-monitor-run.mjs --once --dry-run # evaluate, never alert
 *
 * ALERT ROUTING: a first hit goes to the orchestrator AND the user SIMULTANEOUSLY.
 * The harm in the 2026-07-09 incident was ~10h of *unalerted* silence, so a relay
 * hop is exactly the wrong place to spend minutes.
 *
 * pm2 NOTE: never start this with `--update-env`. That flag leaked a stale
 * User-scope CLAUDE_CODE_OAUTH_TOKEN into the daemon env and caused the
 * 2026-06-17 fleet-wide 401 lockout.
 */
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { DEFAULTS, evaluateUsage, nextEpisodeState, initialEpisodeState, formatNotification } from './quota-monitor.mjs';

const REPO_ROOT = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const CLI = join(REPO_ROOT, 'dist', 'cli.js');

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const ONCE = arg('once', false) === true;
const DRY_RUN = arg('dry-run', false) === true;
const INTERVAL_S = Number(arg('interval', 600)) || 600;
const STATE_PATH = String(arg('state', join(REPO_ROOT, '.quota-monitor-state.json')));
const ORCHESTRATOR = String(arg('orchestrator', 'aurex'));
const CHAT_ID = String(arg('chat-id', process.env.CTX_TELEGRAM_CHAT_ID || ''));

const log = (msg) => console.log(`[quota-monitor] ${new Date().toISOString()} ${msg}`);

/** Authoritative source. Never infer cap state from text. */
function fetchUsage() {
  const raw = execFileSync(process.execPath, [CLI, 'bus', 'check-usage-api', '--json'], {
    encoding: 'utf-8',
    timeout: 30_000,
    windowsHide: true,
  });
  return JSON.parse(raw);
}

function loadState() {
  try {
    if (!existsSync(STATE_PATH)) return initialEpisodeState();
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf-8'));
    return { ...initialEpisodeState(), ...parsed };
  } catch {
    return initialEpisodeState();
  }
}

function saveState(state) {
  try {
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    log(`WARN could not persist state: ${err.message}`);
  }
}

/** execFile (not a shell) so alert text is never re-interpreted — backticks/$ are literal. */
function notify(text) {
  if (DRY_RUN) {
    log(`DRY-RUN would alert: ${text}`);
    return;
  }
  const send = (args) => {
    try {
      execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf-8', timeout: 30_000, windowsHide: true });
    } catch (err) {
      log(`WARN alert leg failed (${args[1]}): ${err.message}`);
    }
  };
  // Simultaneous, no relay hop: unalerted silence was the actual harm.
  send(['bus', 'send-message', ORCHESTRATOR, 'high', text]);
  if (CHAT_ID) send(['bus', 'send-telegram', CHAT_ID, text]);
}

function tick() {
  let snapshot;
  let result;
  try {
    snapshot = fetchUsage();
    result = evaluateUsage(snapshot, Date.now(), DEFAULTS);
  } catch (err) {
    // A failed read is a BLIND monitor, not an "ok". Feed it through the same
    // stale path so repeated failure announces itself instead of going quiet.
    snapshot = null;
    result = { level: 'stale', ageMs: null, windows: [], reason: `usage API read failed: ${err.message}` };
  }

  const prev = loadState();
  const { state, notify: n } = nextEpisodeState(prev, result.level, DEFAULTS);
  saveState(state);

  log(`level=${result.level} reason="${result.reason}"${result.ageMs != null ? ` age=${Math.round(result.ageMs / 1000)}s` : ''}`);
  if (n) notify(formatNotification(n, result, snapshot ?? { five_hour_utilization: 0, seven_day_utilization: 0 }));
  return result;
}

if (ONCE) {
  const r = tick();
  process.exit(r.level === 'stale' ? 2 : 0);
} else {
  log(`starting poll loop every ${INTERVAL_S}s (state: ${STATE_PATH})`);
  tick();
  setInterval(tick, INTERVAL_S * 1000);
}
