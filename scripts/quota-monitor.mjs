/**
 * scripts/quota-monitor.mjs
 *
 * Claude usage-cap detector (Decision-C companion; Steve GO 2026-07-09).
 *
 * WHY THIS EXISTS
 * ---------------
 * On 2026-07-09 the Claude WEEKLY cap was exhausted account-wide. Every Claude
 * agent answered each injected cron instantly with a quota error, so the fleet
 * looked "alive" to the inject->output liveness watchdog (an error IS output) and
 * went silent for ~10h with ZERO alert. The liveness watchdog was correct; quota
 * exhaustion is structurally invisible to it. This is the missing detector.
 *
 * DESIGN OF RECORD (aurex + atlas, 2026-07-09) — do not "improve" these:
 *
 *  1. AUTHORITATIVE SOURCE FIRST. `cortextos bus check-usage-api --json` returns
 *     five_hour_utilization + seven_day_utilization as ground truth. Prose cannot
 *     forge an API response. We do NOT grep stdout.log for the quota error text:
 *     that text now lives in our incident memos, memory files, agent narration and
 *     in the diagnostic commands themselves, all of which echo into stdout.log.
 *     Post-reset a strict grep falsely read atlas 98 / scout 140 / oracle 55 hits
 *     for agents that were provably mid-turn. Any string a human or agent might
 *     responsibly WRITE ABOUT cannot be the string you MATCH ON. A stdout-grep
 *     detector fires spuriously precisely BECAUSE the last incident was documented
 *     well — a monitor that punishes good incident response is worse than none.
 *
 *  2. BOTH WINDOWS. five_hour and seven_day. The 5h rolling cap bites independently
 *     of the weekly one. Alert on EITHER.
 *
 *  3. STALENESS IS THE AGE OF fetched_at — NOT the `cached` flag. The usage cache is
 *     SHARED ACROSS PROCESSES, so `cached: true` is the NORMAL case for any caller
 *     that is not first in the TTL window. Gating on `cached === false` would make
 *     this detector almost never fire, or force every poll to bust the cache into a
 *     thundering herd. `cached: true` with a 20s-old fetched_at is excellent data.
 *     Provenance is not freshness. This module never reads `cached` at all.
 *
 *  4. A CHECK THAT NEVER ASSERTS ITS OWN SUCCESS IS NOT A CHECK. If the reading is
 *     stale or unparseable we must NOT conclude "ok" (that is the silent-outage class
 *     this exists to prevent) and must NOT conclude "capped" either. We report STALE,
 *     and after `staleNotifyAfter` consecutive stale reads we announce that the
 *     monitor is BLIND. A monitor that cannot see must say so.
 *
 * NOT USED HERE: `ALERT_5H`/`ALERT_7D` in src/bus/oauth.ts are 0.80/0.70 and drive
 * OAuth *account rotation*, a different purpose with different thresholds. Reusing
 * them here would silently couple two unrelated policies.
 *
 * The behavioral corroboration signal (injections landed AND zero successful turns)
 * is deliberately NOT the trigger — it is a separate confirmation. "No successful
 * turn" alone also describes a perfectly healthy IDLE agent.
 */

export const DEFAULTS = Object.freeze({
  /** Warn before the wall. The whole value of this detector is here, not at 1.0. */
  warnThreshold: 0.94,
  /** At/над the wall — we are capped or about to be. */
  alertThreshold: 0.99,
  /** Reading older than this cannot answer "are we capped RIGHT NOW". API TTL is 3min. */
  maxAgeMs: 10 * 60 * 1000,
  /** Consecutive stale reads before we announce the monitor is blind. */
  staleNotifyAfter: 3,
});

const WINDOWS = Object.freeze([
  { key: 'five_hour_utilization', label: 'five_hour' },
  { key: 'seven_day_utilization', label: 'seven_day' },
]);

/** Levels, ordered by severity. `stale` is orthogonal: it means "we cannot tell". */
export const LEVEL = Object.freeze({ OK: 'ok', WARN: 'warn', ALERT: 'alert', STALE: 'stale' });

function asUtilization(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Pure. Classify a usage snapshot. No I/O, no clock, no `cached` read.
 *
 * @param {{five_hour_utilization?:number, seven_day_utilization?:number, fetched_at?:string}} snapshot
 * @param {number} now epoch ms
 * @param {typeof DEFAULTS} cfg
 * @returns {{level:string, ageMs:number|null, windows:Array<{window:string,utilization:number,level:string}>, reason:string}}
 */
export function evaluateUsage(snapshot, now, cfg = DEFAULTS) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { level: LEVEL.STALE, ageMs: null, windows: [], reason: 'no usage snapshot' };
  }

  // Freshness gate FIRST: a stale reading cannot say "ok" OR "capped".
  const fetchedAt = Date.parse(snapshot.fetched_at ?? '');
  if (!Number.isFinite(fetchedAt)) {
    return { level: LEVEL.STALE, ageMs: null, windows: [], reason: 'unparseable fetched_at' };
  }
  const ageMs = now - fetchedAt;
  if (ageMs > cfg.maxAgeMs) {
    return {
      level: LEVEL.STALE,
      ageMs,
      windows: [],
      reason: `reading is ${Math.round(ageMs / 1000)}s old (max ${Math.round(cfg.maxAgeMs / 1000)}s)`,
    };
  }

  // A negative age means our clock is behind the API's; treat as usable, not stale.
  const windows = [];
  for (const { key, label } of WINDOWS) {
    const utilization = asUtilization(snapshot[key]);
    if (utilization === null) {
      return { level: LEVEL.STALE, ageMs, windows: [], reason: `missing/invalid ${key}` };
    }
    if (utilization >= cfg.alertThreshold) {
      windows.push({ window: label, utilization, level: LEVEL.ALERT });
    } else if (utilization >= cfg.warnThreshold) {
      windows.push({ window: label, utilization, level: LEVEL.WARN });
    }
  }

  const level = windows.some((w) => w.level === LEVEL.ALERT)
    ? LEVEL.ALERT
    : windows.some((w) => w.level === LEVEL.WARN)
      ? LEVEL.WARN
      : LEVEL.OK;

  const reason =
    level === LEVEL.OK
      ? 'all windows below warn threshold'
      : windows.map((w) => `${w.window}=${(w.utilization * 100).toFixed(1)}%`).join(', ');

  return { level, ageMs, windows, reason };
}

/** Initial episode state for {@link nextEpisodeState}. */
export function initialEpisodeState() {
  return { level: LEVEL.OK, staleStreak: 0, blindAnnounced: false };
}

/**
 * Pure. Alert-once-per-episode with reset on recovery (mirrors the liveness
 * watchdog's busy_child alert-once pattern).
 *
 * Notifies on:
 *  - escalation ok -> warn -> alert (each new, higher level once)
 *  - recovery to ok from warn/alert (once)
 *  - the monitor going BLIND: `staleNotifyAfter` consecutive stale reads (once)
 *
 * Does NOT notify on de-escalation alert -> warn (still bad; noise), nor repeatedly
 * within the same level.
 *
 * @param {{level:string, staleStreak:number, blindAnnounced:boolean}} prev
 * @param {string} level one of LEVEL
 * @param {typeof DEFAULTS} cfg
 * @returns {{state:object, notify:null|{kind:string, level:string}}}
 */
export function nextEpisodeState(prev, level, cfg = DEFAULTS) {
  const state = { ...prev };

  if (level === LEVEL.STALE) {
    state.staleStreak = prev.staleStreak + 1;
    // Staleness must never silently reset a live warn/alert episode.
    if (state.staleStreak >= cfg.staleNotifyAfter && !prev.blindAnnounced) {
      state.blindAnnounced = true;
      return { state, notify: { kind: 'blind', level: LEVEL.STALE } };
    }
    return { state, notify: null };
  }

  // Any successful read clears the blind condition.
  state.staleStreak = 0;
  state.blindAnnounced = false;

  const rank = { [LEVEL.OK]: 0, [LEVEL.WARN]: 1, [LEVEL.ALERT]: 2 };
  const prevRank = rank[prev.level] ?? 0;
  const nextRank = rank[level] ?? 0;
  state.level = level;

  if (nextRank > prevRank) return { state, notify: { kind: 'escalation', level } };
  if (nextRank === 0 && prevRank > 0) return { state, notify: { kind: 'recovery', level } };
  return { state, notify: null };
}

/** Human-readable alert text. Pure. */
export function formatNotification(notify, result, snapshot) {
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  if (notify.kind === 'blind') {
    return `🔭 QUOTA MONITOR BLIND — cannot read usage API (${result.reason}). Not asserting ok or capped. Investigate: cortextos bus check-usage-api --json`;
  }
  if (notify.kind === 'recovery') {
    return `✅ Claude usage back to normal — 5h ${pct(snapshot.five_hour_utilization)}, 7d ${pct(snapshot.seven_day_utilization)}.`;
  }
  const icon = notify.level === LEVEL.ALERT ? '🚨' : '⚠️';
  const head = notify.level === LEVEL.ALERT ? 'CLAUDE CAP HIT / IMMINENT' : 'Claude usage approaching cap';
  return (
    `${icon} ${head} — ${result.reason}. ` +
    `5h ${pct(snapshot.five_hour_utilization)}, 7d ${pct(snapshot.seven_day_utilization)}. ` +
    `Weekly cap resets 10am ET. Do NOT restart agents (cap is account-wide; restarting burns turns and cannot help).`
  );
}
