/**
 * scripts/voice-probe.mjs — pure decision core for the voice-tunnel probe.
 *
 * WHY THIS EXISTS
 * ---------------
 * The probe itself was never the expensive part; it is a ~150-line node script.
 * The waste was that an AGENT CRON invoked it, waking a full Claude PTY turn every
 * 30 minutes just to print "tunnel up (302)" — ~336 Opus turns/week for atlas alone,
 * and a top contributor to the weekly-cap exhaustion of 2026-07-09. The structural
 * fix is to run the probe as a small supervised process (pm2) with no Claude turn
 * at all, which then lets the cadence drop from 2h to ~5min.
 *
 * That cadence point is the real win: HEALING was already fast (~25-30s). It was
 * DETECTION that the slow cadence traded away. Tunnel drops are frequent (26x on
 * 6/21, 6x on 6/30, 5x on 7/7).
 *
 * ALERTING POLICY (aurex, Steve GO 2026-07-09): state-change only.
 *   up -> down (heal failed)   -> alert once per outage
 *   down -> up                 -> alert recovery once
 *   transient heal-within-cycle-> SILENT (it self-healed in ~25s; nobody needs a page)
 *
 * The silent-heal rule is new and necessary: the old script alerted on EVERY
 * auto-heal, which was tolerable at a 30min cadence but would spam at 5min. Instead
 * we count heals in a rolling window and announce ONCE if the tunnel is FLAPPING
 * (>flapThreshold heals per window) — the same >3/hr rule atlas already used by hand.
 * A flapping uplink is the same root cause as the OAuth-boundary freeze, so it is
 * worth surfacing as its own signal rather than as a stream of heal notices.
 *
 * This module is pure: no I/O, no clock, no network. See voice-probe-run.mjs.
 */

export const DEFAULTS = Object.freeze({
  /** Heals within flapWindowMs before we declare the tunnel FLAPPING. */
  flapThreshold: 3,
  /** Rolling window for flap detection. */
  flapWindowMs: 60 * 60 * 1000,
  /**
   * Heal timestamps are retained this long — LONGER than flapWindowMs — purely so
   * sub-threshold activity can be REPORTED. See rollupDue(): a tunnel healing 2x/hr
   * forever never crosses flapThreshold, and without this it would be invisible.
   */
  retentionMs: 24 * 60 * 60 * 1000,
  /** How often to emit the passive rollup of sub-threshold heal activity. */
  rollupEveryMs: 24 * 60 * 60 * 1000,
});

/** Observed outcome of one probe cycle. */
export const OBSERVED = Object.freeze({
  /** Tunnel answered; nothing to do. */
  UP: 'up',
  /** Tunnel was down, we healed it, re-probe now up. */
  HEALED: 'healed',
  /** Tunnel down and still down after a bounded heal attempt. */
  DOWN: 'down',
});

export function initialProbeState() {
  return { service: 'up', healsAt: [], flapAnnounced: false, lastRollupAt: 0 };
}

const pruneHeals = (healsAt, now, windowMs) => healsAt.filter((t) => now - t < windowMs);

/** Heals inside the flap window. Pure. */
export const healsInWindow = (healsAt, now, windowMs) => healsAt.filter((t) => now - t < windowMs).length;

/**
 * Pure. Is a passive rollup of sub-threshold heal activity due?
 *
 * WHY: "silent" must not become "invisible". The flap rule only announces above
 * flapThreshold heals/hour. A tunnel healing 2x/hr forever never crosses it and, with
 * nothing else emitting, nobody would ever learn. Persisting healsAt[] is only the
 * SUBSTRATE — and "the substrate exists" is itself a proxy for "the number is
 * reported". This is the function that actually reports it. Threshold-not-crossed
 * must be observable. (aurex, 2026-07-09)
 *
 * Emits at most once per rollupEveryMs, and only when there is something to say.
 */
export function rollupDue(state, now, cfg = DEFAULTS) {
  const healsLastDay = healsInWindow(state.healsAt, now, cfg.retentionMs);
  const healsLastHour = healsInWindow(state.healsAt, now, cfg.flapWindowMs);

  // lastRollupAt === 0 means "clock not started yet", NOT "infinitely overdue".
  // Treating unset as overdue would page on the very first transient heal — which is
  // precisely the noise the silent-heal rule exists to remove. The caller seeds it.
  const started = Boolean(state.lastRollupAt);
  const elapsed = now - (state.lastRollupAt || 0);

  return {
    due: started && healsLastDay > 0 && elapsed >= cfg.rollupEveryMs,
    seedClock: !started,
    healsLastDay,
    healsLastHour,
  };
}

/** Human-readable passive rollup. Pure. */
export function formatRollup({ healsLastDay, healsLastHour }, domain = 'voice tunnel') {
  return (
    `[voice-probe] 24h rollup: ${domain} self-healed ${healsLastDay} time(s) in the last 24h ` +
    `(${healsLastHour} in the last hour). Below the flap threshold, so no alert was raised — ` +
    `reporting it so sub-threshold flapping is visible rather than merely silent.`
  );
}

/**
 * Pure. Decide what (if anything) to announce for one probe cycle.
 *
 * @param {{service:'up'|'down', healsAt:number[], flapAnnounced:boolean}} prev
 * @param {'up'|'healed'|'down'} observed
 * @param {number} now epoch ms
 * @param {typeof DEFAULTS} cfg
 * @returns {{state:object, notify:null|{kind:'recovered'|'outage'|'flapping', healCount?:number}}}
 */
export function nextProbeState(prev, observed, now, cfg = DEFAULTS) {
  // Retain 24h of heals (for the rollup); flap detection only counts the last hour.
  const healsAt = pruneHeals(prev.healsAt, now, cfg.retentionMs);
  // Once the FLAP window drains, a future flap is newsworthy again.
  const flapAnnounced = healsInWindow(healsAt, now, cfg.flapWindowMs) === 0 ? false : prev.flapAnnounced;
  const state = { service: prev.service, healsAt, flapAnnounced, lastRollupAt: prev.lastRollupAt || 0 };

  if (observed === OBSERVED.UP) {
    state.service = 'up';
    if (prev.service === 'down') return { state, notify: { kind: 'recovered' } };
    return { state, notify: null };
  }

  if (observed === OBSERVED.HEALED) {
    state.service = 'up';
    state.healsAt = [...healsAt, now];
    const flapCount = healsInWindow(state.healsAt, now, cfg.flapWindowMs);

    // Flapping outranks a routine recovery notice: it is the underlying signal.
    if (flapCount > cfg.flapThreshold && !state.flapAnnounced) {
      state.flapAnnounced = true;
      return { state, notify: { kind: 'flapping', healCount: flapCount } };
    }
    // Recovering from a *previously announced* outage is still worth one line.
    if (prev.service === 'down') return { state, notify: { kind: 'recovered' } };
    // Otherwise: it dropped and self-healed inside one cycle. Silent by design.
    return { state, notify: null };
  }

  // observed === DOWN — heal attempted and failed.
  state.service = 'down';
  if (prev.service === 'up') return { state, notify: { kind: 'outage' } };
  return { state, notify: null }; // already alerted for this ongoing outage
}

/** Human-readable alert text. Pure. */
export function formatProbeNotification(notify, ctx = {}) {
  const { domain = 'voice tunnel', status = '?', hubUp = null, detail = '', hubPort = 8790 } = ctx;
  if (notify.kind === 'recovered') {
    return `[voice-probe] RECOVERED: ${domain} is back UP (status=${status}). Voice restored.`;
  }
  if (notify.kind === 'flapping') {
    return (
      `[voice-probe] FLAPPING: ${domain} has self-healed ${notify.healCount} times in the last hour. ` +
      `Each heal succeeded, so voice is up — but a flapping uplink is the same root cause as the ` +
      `OAuth-boundary agent freeze. Worth a look at the network path, not the tunnel.`
    );
  }
  const hubMsg = hubUp === null ? '' : hubUp ? `local hub :${hubPort} is UP` : `local hub :${hubPort} is also DOWN`;
  return (
    `[voice-probe] VOICE DOWN — ${domain} offline (${detail}); self-heal attempted and re-probe still down. ${hubMsg}. ` +
    `Not re-alerting for this same outage; next alert is on RECOVERY.`
  );
}
