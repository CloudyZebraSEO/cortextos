// Post-heal grace probe for the voice-tunnel watchdog
// (orgs/aunnix/voice-hub/watchdog.mjs imports this).
//
// After the watchdog spawns ngrok to heal a down tunnel, the pinned reserved
// domain can take a variable amount of time to fully reconnect (ngrok's own
// connect is ~25s, but reclaiming the reserved domain can land a bit later). A
// single fixed-delay probe therefore sometimes fires WHILE the reconnect is
// still in flight and reports a false "heal failed" — exactly the 2026-06-24
// incident (probe at +31s saw 404; the tunnel was healthy moments later).
//
// This polls the probe within a BOUNDED window: it returns as soon as a probe
// reports up (so a slow-but-successful reconnect is recognised), and otherwise
// resolves with the last (down) result once the window expires (so a genuinely
// sustained outage still alerts, just after the grace rather than instantly).
//
// Pure + fully injectable (probe/sleep/now) so it is unit-testable with a fake
// clock and no real network or timers. It changes ONLY the post-heal probe
// timing; the heal action and the initial down-detection live in watchdog.mjs.
//
// @param {object}   opts
// @param {() => Promise<{up: boolean, status?: any, detail?: any}>} opts.probe
// @param {number}   opts.initialDelayMs  wait before the FIRST post-heal probe (ngrok connect time)
// @param {number}   opts.intervalMs      delay between subsequent probes
// @param {number}   opts.maxWaitMs       hard upper bound on total post-heal wait
// @param {(ms:number)=>Promise<void>} [opts.sleep]  injectable sleep (default real timer)
// @param {() => number} [opts.now]       injectable clock (default Date.now)
// @returns {Promise<{up: boolean, status?: any, detail?: any}>}
export async function probeUntilUpOrTimeout({
  probe,
  initialDelayMs,
  intervalMs,
  maxWaitMs,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
}) {
  const deadline = now() + maxWaitMs;

  // Initial connect wait (bounded by the overall deadline).
  await sleep(Math.min(initialDelayMs, maxWaitMs));
  let last = await probe();
  if (last.up) return last;

  // Then re-probe on an interval until the tunnel comes up or the grace expires.
  // Clamp each sleep to the remaining time so the TOTAL post-heal wait never
  // exceeds maxWaitMs (the advertised hard upper bound) for any interval/delay
  // config — the final probe still lands exactly at the deadline.
  for (let remaining = deadline - now(); remaining > 0; remaining = deadline - now()) {
    await sleep(Math.min(intervalMs, remaining));
    last = await probe();
    if (last.up) return last;
  }
  return last;
}
