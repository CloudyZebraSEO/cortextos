#!/usr/bin/env node
/**
 * scripts/voice-probe-run.mjs — I/O runner for the voice-tunnel probe.
 *
 * Decision logic is pure + unit-tested in ./voice-probe.mjs. This file only does
 * I/O: probe the tunnel, guardedly self-heal, persist state, announce transitions.
 *
 * Runs as ONE small supervised process (pm2) instead of an agent cron. Waking a
 * Claude PTY turn every 30min to print "tunnel up (302)" cost ~336 Opus turns/week
 * and helped exhaust the weekly cap on 2026-07-09. No Claude turn is involved here.
 *
 *   node scripts/voice-probe-run.mjs --once            # one cycle, exit (cron/manual)
 *   node scripts/voice-probe-run.mjs --interval 300    # supervised loop, seconds
 *   node scripts/voice-probe-run.mjs --once --dry-run  # probe + decide, never heal/alert
 *
 * ⚠️ REBOOT SURVIVAL IS NOT A PROPERTY WE HAVE. pm2 supervises this across daemon
 * restarts and crashes, but `pm2 resurrect` only runs at logon if startup-on-logon is
 * registered — that registration is [HUMAN] task_1781796175349_8324616, blocked 21+
 * days. Until it lands, this monitor dies at reboot and stays dead, silently, which
 * is exactly the outage class it exists to prevent. Do not claim otherwise.
 *
 * ⚠️ Never start this under pm2 with `--update-env`: that flag leaked a stale
 * User-scope CLAUDE_CODE_OAUTH_TOKEN into the daemon env and caused the 2026-06-17
 * fleet-wide 401 lockout.
 */
import https from 'https';
import http from 'http';
import { spawn, execFileSync } from 'child_process';
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { probeUntilUpOrTimeout } from './probe-grace.mjs';
import { DEFAULTS, OBSERVED, nextProbeState, initialProbeState, formatProbeNotification } from './voice-probe.mjs';

const REPO_ROOT = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const ONCE = arg('once', false) === true;
const DRY_RUN = arg('dry-run', false) === true;
const INTERVAL_S = Number(arg('interval', 300)) || 300;
const DOMAIN = String(arg('domain', process.env.VOICE_TUNNEL_DOMAIN || 'duration-fog-reluctant.ngrok-free.dev'));
const HUB_PORT = Number(arg('hub-port', process.env.VOICE_HUB_PORT || 8790));
const NGROK = String(arg('ngrok', process.env.NGROK_BIN || join(REPO_ROOT, 'orgs/aunnix/tools/ngrok/ngrok.exe')));
const STATE_PATH = String(arg('state', join(REPO_ROOT, '.voice-probe-state.json')));
const LOG_PATH = String(arg('log', join(REPO_ROOT, '.voice-probe.log')));
const NGROK_LOG = String(arg('ngrok-log', join(REPO_ROOT, '.voice-probe-ngrok.log')));
const ORCHESTRATOR = String(arg('orchestrator', 'aurex'));
const CLI = join(REPO_ROOT, 'dist', 'cli.js');

const ts = () => new Date().toISOString();
const log = (line) => {
  const s = `${ts()} ${line}`;
  console.log(`[voice-probe] ${s}`);
  try { appendFileSync(LOG_PATH, `${s}\n`); } catch { /* non-fatal */ }
};

const loadState = () => {
  try {
    if (!existsSync(STATE_PATH)) return initialProbeState();
    return { ...initialProbeState(), ...JSON.parse(readFileSync(STATE_PATH, 'utf-8')) };
  } catch { return initialProbeState(); }
};
const saveState = (s) => { try { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); } catch { /* non-fatal */ } };

/** execFile (not a shell) so alert text is never re-interpreted. */
const alert = (msg) => {
  if (DRY_RUN) { log(`DRY-RUN would alert: ${msg}`); return; }
  try {
    execFileSync(process.execPath, [CLI, 'bus', 'send-message', ORCHESTRATOR, 'normal', msg], {
      stdio: 'ignore', timeout: 30_000, windowsHide: true,
    });
  } catch (err) { log(`WARN alert failed: ${err.message}`); }
};

/**
 * A dead reserved domain returns ngrok's ERR_NGROK_3200 "endpoint is offline" page;
 * a live hub returns 200/302/404-from-hub. DOWN = offline body OR conn error/timeout.
 */
function probeTunnel() {
  return new Promise((res) => {
    const req = https.get(
      { host: DOMAIN, path: '/', timeout: 9000, headers: { 'ngrok-skip-browser-warning': '1' } },
      (r) => {
        let b = '';
        r.on('data', (d) => (b += d));
        r.on('end', () => {
          const offline = /ERR_NGROK_3200|endpoint .*is offline/i.test(b);
          res({ up: !offline, status: r.statusCode, detail: offline ? 'ngrok-offline' : 'ok' });
        });
      },
    );
    req.on('timeout', () => { req.destroy(); res({ up: false, status: 'timeout', detail: 'timeout' }); });
    req.on('error', (e) => res({ up: false, status: e.code, detail: 'conn-error' }));
  });
}

function probeHub() {
  return new Promise((res) => {
    const req = http.get({ host: '127.0.0.1', port: HUB_PORT, path: '/', timeout: 4000 }, (r) => { r.resume(); res(true); });
    req.on('timeout', () => { req.destroy(); res(false); });
    req.on('error', () => res(false));
  });
}

/** ngrok free allows ONE session — never double-start if an agent is already on :4040. */
function ngrokAgentRunning() {
  return new Promise((res) => {
    const req = http.get({ host: '127.0.0.1', port: 4040, path: '/api/tunnels', timeout: 3000 }, (r) => {
      let b = ''; r.on('data', (d) => (b += d));
      r.on('end', () => { try { res((JSON.parse(b).tunnels || []).length > 0); } catch { res(false); } });
    });
    req.on('timeout', () => { req.destroy(); res(false); });
    req.on('error', () => res(false));
  });
}

/** One probe cycle -> an OBSERVED outcome, plus context for the alert text. */
async function observe() {
  const tunnel = await probeTunnel();
  if (tunnel.up) return { observed: OBSERVED.UP, ctx: { status: tunnel.status } };

  const hubUp = await probeHub();
  if (DRY_RUN) {
    log(`DRY-RUN tunnel down (${tunnel.detail}); would heal (hub ${hubUp ? 'up' : 'down'}). Not spawning ngrok.`);
    return { observed: OBSERVED.DOWN, ctx: { status: tunnel.status, detail: tunnel.detail, hubUp } };
  }

  // Guarded heal: never restart a tunnel into a dead hub; never double-start ngrok.
  if (!hubUp) {
    log(`tunnel down and hub :${HUB_PORT} also down — alert only, not spawning ngrok into a dead hub`);
    return { observed: OBSERVED.DOWN, ctx: { status: tunnel.status, detail: tunnel.detail, hubUp } };
  }
  if (await ngrokAgentRunning()) {
    log('tunnel down but a local ngrok agent is already on :4040 — not double-starting');
  } else {
    log('tunnel down -> spawning ngrok directly (detached)');
    try {
      const child = spawn(NGROK, ['http', String(HUB_PORT), `--url=${DOMAIN}`, '--log', NGROK_LOG], {
        detached: true, stdio: 'ignore',
      });
      child.unref();
    } catch (e) { log(`ngrok spawn error: ${e.code || e.message}`); }
  }

  // ngrok needs ~25s to connect; reclaiming the pinned domain can land later. Poll a
  // BOUNDED window so a slow-but-successful reconnect is RECOVERED, not a false
  // heal-failed alert (the 2026-06-24 +31s-probe incident).
  const re = await probeUntilUpOrTimeout({ probe: probeTunnel, initialDelayMs: 25000, intervalMs: 5000, maxWaitMs: 50000 });
  return re.up
    ? { observed: OBSERVED.HEALED, ctx: { status: re.status } }
    : { observed: OBSERVED.DOWN, ctx: { status: re.status, detail: re.detail, hubUp } };
}

async function cycle() {
  const { observed, ctx } = await observe();
  const prev = loadState();
  const { state, notify } = nextProbeState(prev, observed, Date.now(), DEFAULTS);
  saveState(state);

  log(`observed=${observed} service=${state.service} heals_in_window=${state.healsAt.length}`);
  if (notify) {
    const text = formatProbeNotification(notify, { domain: DOMAIN, hubPort: HUB_PORT, ...ctx });
    log(`NOTIFY ${notify.kind}`);
    alert(text);
  }
  return observed;
}

if (ONCE) {
  cycle().then((o) => process.exit(o === OBSERVED.DOWN ? 1 : 0));
} else {
  log(`starting probe loop every ${INTERVAL_S}s (domain=${DOMAIN}, state=${STATE_PATH})`);
  // Re-entrancy guard: a heal path takes ~75s (25s ngrok connect + up to 50s bounded
  // grace). At the default 300s cadence that never overlaps, but a shorter --interval
  // or a stalled probe would let setInterval re-enter cycle() and race the state file
  // (double-heal, double-alert, lost heal timestamps). Skip the tick instead.
  let inFlight = false;
  const guardedCycle = async () => {
    if (inFlight) { log('previous cycle still running — skipping this tick'); return; }
    inFlight = true;
    try { await cycle(); } catch (e) { log(`cycle error: ${e.message}`); } finally { inFlight = false; }
  };
  guardedCycle();
  setInterval(guardedCycle, INTERVAL_S * 1000);
}
