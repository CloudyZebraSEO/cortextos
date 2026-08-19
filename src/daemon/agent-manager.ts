import { readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync, unlinkSync, appendFileSync } from 'fs';
import { join, relative } from 'path';
import { homedir, platform } from 'os';
import { execFileSync } from 'child_process';
import type { AgentConfig, AgentStatus, CtxEnv, BusPaths, WorkerStatus, TelegramCallbackQuery, TelegramMessage, TelegramMessageReaction } from '../types/index.js';
import { AgentProcess } from './agent-process.js';
import { WorkerProcess } from './worker-process.js';
import { FastChecker, type InjectionOutputSnapshot } from './fast-checker.js';
import { CronScheduler } from './cron-scheduler.js';
import { migrateCronsForAgent } from './cron-migration.js';
import type { CronDefinition } from '../types/index.js';
import { sendMessage } from '../bus/message.js';
import { logEvent } from '../bus/event.js';
import { TelegramAPI } from '../telegram/api.js';
import { TelegramPoller } from '../telegram/poller.js';
import { atomicWriteSync } from '../utils/atomic.js';
import { resolvePaths } from '../utils/paths.js';
import { resolveEnv } from '../utils/env.js';
import { recordInboundTelegram, cacheLastSent, logOutboundMessage, buildRecentHistory } from '../telegram/logging.js';
import { collectTelegramCommands, registerTelegramCommands } from '../bus/metrics.js';
import { stripControlChars } from '../utils/validate.js';
import { processMediaMessage } from '../telegram/media.js';
import { stripBom } from '../utils/strip-bom.js';

type LogFn = (msg: string) => void;

const SUPERVISOR_RESTART_BACKOFF_MS = 30_000;
const AUTH_FAIL_BACKOFF_MS = 300_000;
const ESCALATE_AFTER_MS = 120_000;
const DAEMON_SELF_RESTART_MS = 600_000;
const WATCHDOG_INTERVAL_MS = 60_000;
const SELF_RESTART_MIN_INTERVAL_MS = 1_800_000;
export const DEFAULT_LIVENESS_THRESHOLD_MS = 1_200_000;
export const DEFAULT_LIVENESS_COOLDOWN_MS = 1_800_000;
export const DEFAULT_LIVENESS_MAX_RESTARTS_HOUR = 2;
export const DEFAULT_LIVENESS_POST_SPAWN_GRACE_MS = 300_000;
const LIVENESS_RESTART_BUDGET_WINDOW_MS = 3_600_000;
// FIX 3 restart-storm detector (Signals 1+2). Oscillation resets PM2's
// consecutive-restart counter so it never goes errored — so we detect a storm
// by TOTAL daemon births in a rolling window, independent of PM2.
const RESTART_STORM_WINDOW_MS = 600_000; // 10 min
const RESTART_STORM_THRESHOLD = 3; // > this many daemon births in the window = storm
const RESTART_STORM_ALERT_COOLDOWN_MS = 600_000; // at most one CRITICAL alert per 10 min
// Cap on how long the watchdog waits for its best-effort Telegram alert to send
// before calling exitProcess(1). Bounds the dying daemon's IPC-alive window so a
// successor's probe-retry (~12s) strictly dominates it — closes the residual
// loop where the alert's ~15s API timeout delayed exit past the retry window.
const ALERT_BEFORE_EXIT_MS = 3000;
// Cap on total stopAll() duration during shutdown. Keeps the pipe-hold window
// (pipe released after stopAll) strictly below the successor's probe-retry
// window so a wedged agent stop can't re-fatal the successor. Stragglers are
// reaped on process exit.
const STOPALL_CAP_MS = 8000;

type PollerKind = 'primary' | 'activity';

interface PollerLiveness {
  lastApiOkAt: number;
  createdAt: number;
  authFailed: boolean;
  wasStale: boolean;
  authAlerted: boolean;
  /**
   * Set when the poll loop last exited with 'poll-stuck' (genuine sustained
   * transport failure), cleared on the next successful getUpdates. The fleet
   * self-restart safety-gate requires this in addition to a frozen
   * lastApiOkAt — so a 409 Conflict storm (which freezes the clock WITHOUT
   * a poll-stuck signal) can never nuke the whole fleet. poller-stale-rootcause.md.
   */
  sawPollStuck: boolean;
}

interface ActivityChannelConfig {
  botToken: string;
  chatId: string;
}

interface ManagedAgentEntry {
  process: AgentProcess;
  checker: FastChecker;
  poller?: TelegramPoller;
  activityPoller?: TelegramPoller;
  pollerLiveness?: PollerLiveness;
  activityPollerLiveness?: PollerLiveness;
  telegramRejectCount?: number;
  telegramLastRejectAlertAt?: number;
  telegramApi?: TelegramAPI;
  telegramChatId?: string;
}

export interface AgentLivenessConfig {
  enabled: boolean;
  thresholdMs: number;
  cooldownMs: number;
  maxRestartsHour: number;
  postSpawnGraceMs: number;
}

export interface AgentLivenessTimerState {
  frozen: boolean;
  silentMs: number;
}

interface AgentLivenessRestartRecord {
  ts: number;
  reason: string;
}

interface AgentLivenessRestartState {
  restarts: AgentLivenessRestartRecord[];
}

interface ProcessParentRow {
  pid: number;
  ppid: number;
}

export interface AgentLivenessBusyChildState {
  busy: boolean;
  childCount: number;
  pids: number[];
  reason?: string;
}

/**
 * Timer half of the liveness gate.
 *
 * Gate 6 note: the threshold default is intentionally 20min. The daemon's
 * existing in-process "active turn" window is 10min (FastChecker typing
 * indicator), so one long model-only generation has a 2x margin before this
 * timer half can even arm. Longer real work must be protected by the
 * child-process discriminator below.
 *
 * Gate 7 known limitation: this probe is inject-gated. If an agent emits once
 * after an inject and then freezes, the cursor re-baselines and detection is
 * re-armed only by the next inject. Worst-case delay is therefore
 * time-to-next-inject + liveness_threshold_ms; 7fe04b0 keeps buffered prompts
 * durable, so the extra delay is non-destructive.
 */
export function isAgentLivenessTimerStale(
  snapshot: Pick<InjectionOutputSnapshot, 'lastInjectAt' | 'lastOutputAt'>,
  now: number,
  thresholdMs: number,
): AgentLivenessTimerState {
  const silentMs = Math.max(0, now - snapshot.lastOutputAt);
  return {
    frozen: snapshot.lastInjectAt > snapshot.lastOutputAt && silentMs > thresholdMs,
    silentMs,
  };
}

function telegramBotId(token: string | undefined): string | undefined {
  const match = token?.match(/^(\d+):/);
  return match?.[1];
}

function sameTelegramBot(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  const leftId = telegramBotId(left);
  const rightId = telegramBotId(right);
  return !!leftId && leftId === rightId;
}

/**
 * Manages all agents in a cortextOS instance.
 */
export class AgentManager {
  private agents: Map<string, ManagedAgentEntry> = new Map();
  private workers: Map<string, WorkerProcess> = new Map();
  /** Daemon-level cron scheduler registry: one CronScheduler per enabled agent. */
  private cronSchedulers: Map<string, CronScheduler> = new Map();
  // Tracks agents that received a start request while still stopping.
  // stopAgent() honors these after cleanup completes so restart-all is race-free.
  private pendingRestarts: Set<string> = new Set();
  // FIX 0 (BUG-011 hardening, 2026-06-16): in-flight stopAgent promises keyed by
  // agent name. startAgent awaits any in-flight stop for the same name before
  // proceeding, so the incumbent FULLY releases ownership (registry entry,
  // poller, PTY) before a successor starts — serializing start-vs-stop instead
  // of relying on the pendingRestarts timing band-aid. Closes the BUG-011
  // re-leak where a restart-triggered startAgent raced an in-flight teardown
  // (widened by a50fcf7's stopAndWait-before-delete). Also dedups concurrent
  // stops of the same agent.
  private stoppingAgents: Map<string, Promise<void>> = new Map();
  private instanceId: string;
  private ctxRoot: string;
  private frameworkRoot: string;
  private org: string;
  private telegramWatchdogTimer?: ReturnType<typeof setInterval>;
  private exitProcess: (code: number) => never = (code) => process.exit(code);
  private agentLivenessRestartsInFlight: Set<string> = new Set();
  private agentLivenessFrozenReads: Map<string, number> = new Map();
  private agentLivenessAlertedEpisodes: Set<string> = new Set();
  private agentLivenessBusyChildAlertedEpisodes: Set<string> = new Set();

  // Set true at construction time if any agent in state/ has a stale
  // .daemon-crashed marker, meaning the previous daemon process died
  // abruptly. Used by startAgent() to downgrade the BUG-011 regression
  // alarm to an info log in the post-crash overlap case (PR #11 only
  // closed the in-flight stop/start race; crash-restart can legitimately
  // see overlapping registry state). Cleared after discoverAndStart()
  // finishes so the next clean restart starts from a known-good baseline.
  private daemonJustCrashed: boolean = false;

  constructor(instanceId: string, ctxRoot: string, frameworkRoot: string, org: string) {
    this.instanceId = instanceId;
    this.ctxRoot = ctxRoot;
    this.frameworkRoot = frameworkRoot;
    this.org = org;
    this.daemonJustCrashed = this.detectDaemonCrashMarkers();
    if (this.daemonJustCrashed) {
      console.log('[agent-manager] Detected .daemon-crashed marker(s) — previous daemon exited abnormally. Will quiet BUG-011 alarm for this startup cycle.');
    }
    this.startTelegramPollerWatchdog();
    // FIX 3 (restart-storm detector): runs on EVERY daemon birth, because in a
    // tight crash-loop the daemon never lives long enough for an interval-based
    // check to fire. Records this start + alerts CRITICAL if the daemon is
    // restarting abnormally fast — so a pipe-deadlock loop can never silent-loop
    // for hours again (the 6/2 + 6/16 failure). Best-effort, never throws.
    this.recordAndCheckRestartStorm().catch(() => {});
  }

  private startTelegramPollerWatchdog(): void {
    if (this.telegramWatchdogTimer) return;
    this.telegramWatchdogTimer = setInterval(() => {
      this.checkTelegramPollerLiveness();
      this.checkAgentInjectionOutputLiveness();
      this.logRssSample();
    }, WATCHDOG_INTERVAL_MS);
    this.telegramWatchdogTimer.unref?.();
  }

  /**
   * Append a daemon RSS sample to state/daemon-rss.jsonl every watchdog tick
   * (~60s). Lets us measure the memory-growth trend post-poller-dedup and
   * judge whether the deeper heap root-cause work (#3) is still needed before
   * the PM2 max_memory_restart recycle (1500M) fires and force-kills every
   * PTY in the same second (native-crash-0xC0000409-rootcause.md cascade).
   */
  private logRssSample(): void {
    try {
      const mem = process.memoryUsage();
      const sample = {
        ts: Date.now(),
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
        external: mem.external,
        agents: this.agents.size,
        workers: this.workers.size,
      };
      appendFileSync(join(this.ctxRoot, 'state', 'daemon-rss.jsonl'), JSON.stringify(sample) + '\n');
    } catch {
      // Best-effort instrumentation; never let it disrupt the watchdog.
    }
  }

  private selfRestartStatePath(): string {
    return join(this.ctxRoot, 'state', 'daemon-self-restart.json');
  }

  private readLastSelfRestartAt(): number {
    try {
      const raw = readFileSync(this.selfRestartStatePath(), 'utf-8');
      const parsed = JSON.parse(raw);
      return typeof parsed?.ts === 'number' ? parsed.ts : 0;
    } catch {
      return 0;
    }
  }

  private writeSelfRestartState(reason: string, staleAgents: string[], now: number): void {
    atomicWriteSync(this.selfRestartStatePath(), JSON.stringify({ ts: now, reason, staleAgents }, null, 2));
  }

  private agentLivenessRestartStatePath(): string {
    return join(this.ctxRoot, 'state', 'agent-liveness-watchdog.json');
  }

  private readAgentLivenessRestartState(): Record<string, AgentLivenessRestartState> {
    try {
      const raw = readFileSync(this.agentLivenessRestartStatePath(), 'utf-8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const state: Record<string, AgentLivenessRestartState> = {};
      for (const [agentName, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const maybeRestarts = (value as { restarts?: unknown }).restarts;
        const restarts = Array.isArray(maybeRestarts)
          ? maybeRestarts.filter((r): r is AgentLivenessRestartRecord =>
            !!r &&
            typeof r === 'object' &&
            typeof (r as AgentLivenessRestartRecord).ts === 'number' &&
            typeof (r as AgentLivenessRestartRecord).reason === 'string')
          : [];
        state[agentName] = { restarts };
      }
      return state;
    } catch {
      return {};
    }
  }

  private writeAgentLivenessRestartState(state: Record<string, AgentLivenessRestartState>): void {
    atomicWriteSync(this.agentLivenessRestartStatePath(), JSON.stringify(state, null, 2));
  }

  private readLastAgentLivenessRestartAt(agentName: string): number {
    const restarts = this.readAgentLivenessRestartState()[agentName]?.restarts ?? [];
    return restarts.reduce((max, r) => Math.max(max, r.ts), 0);
  }

  private recentAgentLivenessRestartCount(agentName: string, now: number): number {
    const restarts = this.readAgentLivenessRestartState()[agentName]?.restarts ?? [];
    return restarts.filter(r => now - r.ts <= LIVENESS_RESTART_BUDGET_WINDOW_MS).length;
  }

  private writeAgentLivenessRestart(agentName: string, reason: string, now: number): void {
    const state = this.readAgentLivenessRestartState();
    const restarts = state[agentName]?.restarts ?? [];
    state[agentName] = {
      restarts: [...restarts, { ts: now, reason }]
        .filter(r => now - r.ts <= LIVENESS_RESTART_BUDGET_WINDOW_MS)
        .slice(-10),
    };
    this.writeAgentLivenessRestartState(state);
  }

  private createPollerLiveness(now = Date.now()): PollerLiveness {
    return {
      lastApiOkAt: 0,
      createdAt: now,
      authFailed: false,
      wasStale: false,
      authAlerted: false,
      sawPollStuck: false,
    };
  }

  private markPollerApiSuccess(name: string, kind: PollerKind, log: LogFn, api?: TelegramAPI, chatId?: string): void {
    const entry = this.agents.get(name);
    if (!entry) return;
    const liveness = kind === 'primary' ? entry.pollerLiveness : entry.activityPollerLiveness;
    if (!liveness) return;
    const wasStale = liveness.wasStale;
    liveness.lastApiOkAt = Date.now();
    liveness.authFailed = false;
    liveness.wasStale = false;
    // A successful getUpdates clears any prior sustained-transport-failure flag.
    liveness.sawPollStuck = false;
    if (wasStale) {
      const msg = `${name}: ${kind} Telegram poller recovered after stale API window.`;
      log(msg);
      api?.sendMessage(chatId ?? '', `✅ WATCHDOG: ${msg}`).catch(() => {});
    }
  }

  private isEntryRunning(entry: ManagedAgentEntry): boolean {
    try {
      return entry.process.getStatus().status === 'running';
    } catch {
      return false;
    }
  }

  private isPollerStale(liveness: PollerLiveness, now: number): boolean {
    if (liveness.authFailed) return false;
    if (now - liveness.createdAt <= ESCALATE_AFTER_MS) return false;
    const reference = liveness.lastApiOkAt > 0 ? liveness.lastApiOkAt : liveness.createdAt;
    return now - reference > DAEMON_SELF_RESTART_MS;
  }

  private async alertSelfRestart(message: string): Promise<void> {
    for (const entry of this.agents.values()) {
      if (entry.telegramApi && entry.telegramChatId) {
        try {
          await entry.telegramApi.sendMessage(entry.telegramChatId, message);
        } catch {
          // Best effort; daemon log below is the reliable signal.
        }
        return;
      }
    }
  }

  private checkTelegramPollerLiveness(now = Date.now()): void {
    let staleCount = 0;
    let totalActiveTelegramPollers = 0;
    const staleAgents: string[] = [];

    for (const [name, entry] of this.agents) {
      if (!this.isEntryRunning(entry)) continue;

      const pollers: Array<[PollerKind, PollerLiveness | undefined]> = [
        ['primary', entry.pollerLiveness],
        ['activity', entry.activityPollerLiveness],
      ];

      for (const [kind, liveness] of pollers) {
        if (!liveness || liveness.authFailed) continue;
        totalActiveTelegramPollers += 1;
        const frozen = this.isPollerStale(liveness, now);
        liveness.wasStale = liveness.wasStale || frozen;
        // SAFETY-GATE: only a frozen clock that is ALSO backed by a genuine
        // sustained-transport failure (poll-stuck) counts toward the fleet
        // self-restart quorum. A 409 Conflict storm freezes lastApiOkAt
        // without ever setting sawPollStuck, so a self-conflict can no longer
        // nuke the fleet (poller-stale-rootcause.md, safety-gate).
        const stale = frozen && liveness.sawPollStuck;
        if (stale) {
          staleCount += 1;
          staleAgents.push(`${name}:${kind}`);
        }
      }
    }

    if (totalActiveTelegramPollers === 0) return;
    const threshold = Math.min(2, totalActiveTelegramPollers);
    if (staleCount < threshold) return;

    const lastRestartAt = this.readLastSelfRestartAt();
    const reason = `telegram-poller-stale:${staleAgents.join(',')}`;
    if (now - lastRestartAt < SELF_RESTART_MIN_INTERVAL_MS) {
      const remainingMs = SELF_RESTART_MIN_INTERVAL_MS - (now - lastRestartAt);
      console.error(
        `[agent-manager] Telegram poller watchdog would self-restart for ${reason}, but rate-limit is active for ${Math.ceil(remainingMs / 1000)}s`,
      );
      this.alertSelfRestart(
        `⚠️ WATCHDOG: Telegram pollers stale (${staleAgents.join(', ')}), but daemon self-restart is rate-limited for ${Math.ceil(remainingMs / 1000)}s.`,
      ).catch(() => {});
      return;
    }

    this.writeSelfRestartState(reason, staleAgents, now);
    console.error(`[agent-manager] Telegram poller watchdog self-restarting daemon: ${reason}`);
    // BOUND the alert-before-exit (incident-path closure, 2026-06-16): the
    // Telegram send has a ~15s API timeout, and .finally(exitProcess) delays the
    // daemon's exit until the send settles — keeping the OLD daemon ALIVE serving
    // IPC for up to ~15s, which can EXCEED the successor's ~12s probe-retry window
    // and re-fatal it. Cap the alert so the daemon exits fast; disposeSync
    // (process.on('exit')) then frees the pipe well inside the successor's retry
    // window. The alert is best-effort (FIX 3 storm-detector re-alerts on the
    // successor's birth if delivery was cut short).
    Promise.race([
      this.alertSelfRestart(
        `🚨 WATCHDOG: Telegram pollers stale (${staleAgents.join(', ')}). Restarting daemon to clear poisoned Telegram transport state.`,
      ),
      new Promise((resolve) => setTimeout(resolve, ALERT_BEFORE_EXIT_MS)),
    ]).finally(() => this.exitProcess(1));
  }

  private numberConfig(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  }

  private getAgentLivenessConfig(entry: ManagedAgentEntry): AgentLivenessConfig {
    const config = entry.process.getConfig?.() ?? {};
    return {
      enabled: config.liveness_enabled !== false,
      thresholdMs: this.numberConfig(config.liveness_threshold_ms, DEFAULT_LIVENESS_THRESHOLD_MS),
      cooldownMs: this.numberConfig(config.liveness_cooldown_ms, DEFAULT_LIVENESS_COOLDOWN_MS),
      maxRestartsHour: Math.max(
        0,
        Math.floor(this.numberConfig(config.liveness_max_restarts_hour, DEFAULT_LIVENESS_MAX_RESTARTS_HOUR)),
      ),
      postSpawnGraceMs: this.numberConfig(config.liveness_post_spawn_grace_ms, DEFAULT_LIVENESS_POST_SPAWN_GRACE_MS),
    };
  }

  private formatInjectionOutputStaleReason(name: string, timerState: AgentLivenessTimerState, snapshot: InjectionOutputSnapshot): string {
    return `inject-output-stale:${name}:${Math.ceil(timerState.silentMs / 1000)}s:${snapshot.injectsSinceLastOutput}injects`;
  }

  private busPathsFor(agentName: string): BusPaths {
    const orgBase = join(this.ctxRoot, 'orgs', this.org);
    return {
      ctxRoot: this.ctxRoot,
      inbox: join(this.ctxRoot, 'inbox', agentName),
      inflight: join(this.ctxRoot, 'inflight', agentName),
      processed: join(this.ctxRoot, 'processed', agentName),
      logDir: join(this.ctxRoot, 'logs', agentName),
      stateDir: join(this.ctxRoot, 'state', agentName),
      taskDir: join(orgBase, 'tasks'),
      approvalDir: join(orgBase, 'approvals'),
      analyticsDir: join(orgBase, 'analytics'),
      deliverablesDir: join(orgBase, 'deliverables'),
    };
  }

  private alertOrchestrator(message: string): void {
    try {
      const paths = this.busPathsFor('daemon');
      sendMessage(paths, 'daemon', 'aurex', 'high', message);
    } catch (err) {
      console.error(`[agent-manager] Failed to alert aurex for liveness watchdog: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private logLivenessEvent(agentName: string, event: string, metadata: Record<string, unknown>): void {
    try {
      const paths = this.busPathsFor(agentName);
      logEvent(paths, agentName, this.org, 'action', event, 'warning', metadata);
    } catch (err) {
      console.error(`[agent-manager] Failed to log liveness event for ${agentName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private resetAgentLivenessEpisode(name: string): void {
    this.agentLivenessFrozenReads.delete(name);
    this.agentLivenessAlertedEpisodes.delete(name);
    this.agentLivenessBusyChildAlertedEpisodes.delete(name);
  }

  private readProcessParentRows(): ProcessParentRow[] | null {
    try {
      if (platform() === 'win32') {
        const raw = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
          ],
          { encoding: 'utf-8', timeout: 5000, windowsHide: true },
        );
        const parsed = JSON.parse(raw);
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        return rows
          .map((row: { ProcessId?: unknown; ParentProcessId?: unknown }) => ({
            pid: Number(row.ProcessId),
            ppid: Number(row.ParentProcessId),
          }))
          .filter(row => Number.isFinite(row.pid) && Number.isFinite(row.ppid) && row.pid > 0);
      }

      const raw = execFileSync('ps', ['-eo', 'pid=,ppid='], {
        encoding: 'utf-8',
        timeout: 5000,
        windowsHide: true,
      });
      return raw
        .split('\n')
        .map(line => line.trim().split(/\s+/).map(Number))
        .filter(parts => parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]))
        .map(([pid, ppid]) => ({ pid, ppid }));
    } catch (err) {
      console.error(`[agent-manager] Failed to read process tree for liveness busy-child check: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private detectBusyChildProcess(rootPid: number | undefined): AgentLivenessBusyChildState {
    if (!rootPid || !Number.isFinite(rootPid) || rootPid <= 0) {
      return {
        busy: true,
        childCount: 0,
        pids: [],
        reason: 'agent PTY pid unavailable; process-tree state unknown',
      };
    }

    const childrenByParent = new Map<number, number[]>();
    const rows = this.readProcessParentRows();
    if (!rows) {
      return {
        busy: true,
        childCount: 0,
        pids: [],
        reason: 'process-tree probe failed; fail-safe busy',
      };
    }

    for (const row of rows) {
      const children = childrenByParent.get(row.ppid) ?? [];
      children.push(row.pid);
      childrenByParent.set(row.ppid, children);
    }

    const descendants: number[] = [];
    const stack = [...(childrenByParent.get(rootPid) ?? [])];
    const seen = new Set<number>();
    while (stack.length > 0) {
      const pid = stack.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      descendants.push(pid);
      stack.push(...(childrenByParent.get(pid) ?? []));
    }

    return {
      busy: descendants.length > 0,
      childCount: descendants.length,
      pids: descendants.slice(0, 10),
      reason: descendants.length > 0
        ? `descendant process(es) still running: ${descendants.slice(0, 10).join(',')}`
        : undefined,
    };
  }

  private checkAgentInjectionOutputLiveness(now = Date.now()): void {
    for (const [name, entry] of this.agents) {
      if (!this.isEntryRunning(entry)) {
        this.resetAgentLivenessEpisode(name);
        continue;
      }

      const config = this.getAgentLivenessConfig(entry);
      if (!config.enabled || entry.process.getConfig?.().enabled === false) {
        this.resetAgentLivenessEpisode(name);
        continue;
      }
      if (this.agentLivenessRestartsInFlight.has(name) || this.stoppingAgents.has(name)) continue;

      const sessionStart = entry.process.getSessionStartTime?.();
      if (typeof sessionStart === 'number' && now - sessionStart < config.postSpawnGraceMs) {
        this.resetAgentLivenessEpisode(name);
        continue;
      }

      const snapshot = entry.checker.getInjectionOutputSnapshot(now);
      const timerState = isAgentLivenessTimerStale(snapshot, now, config.thresholdMs);
      if (!timerState.frozen) {
        this.resetAgentLivenessEpisode(name);
        continue;
      }

      const frozenReads = (this.agentLivenessFrozenReads.get(name) ?? 0) + 1;
      this.agentLivenessFrozenReads.set(name, frozenReads);
      if (frozenReads < 2) continue;

      const reason = this.formatInjectionOutputStaleReason(name, timerState, snapshot);
      if (this.agentLivenessAlertedEpisodes.has(name)) continue;

      const busyChild = this.detectBusyChildProcess(entry.process.getStatus().pid);
      // Gate 1 discriminator lives as a suppression path rather than being
      // folded into the timer predicate. This preserves telemetry for
      // "timer tripped but the agent was busy" false-positive candidates.
      if (busyChild.busy) {
        console.error(`[agent-manager] Agent liveness watchdog suppressing restart for ${name}: ${reason}; ${busyChild.reason}`);
        if (!this.agentLivenessBusyChildAlertedEpisodes.has(name)) {
          this.alertOrchestrator(
            `[liveness] ${name} frozen timer tripped — no output ${Math.ceil(timerState.silentMs / 60000)}min after ${snapshot.injectsSinceLastOutput} injects, but child process activity is present or unknown (${busyChild.childCount} descendant process(es)); alert-only, no restart.`,
          );
          this.logLivenessEvent(name, 'agent_liveness_busy_child', {
            reason,
            silent_ms: timerState.silentMs,
            injects: snapshot.injectsSinceLastOutput,
            child_count: busyChild.childCount,
            child_pids: busyChild.pids,
            child_reason: busyChild.reason,
          });
          this.agentLivenessBusyChildAlertedEpisodes.add(name);
        }
        continue;
      }

      const lastRestartAt = this.readLastAgentLivenessRestartAt(name);
      if (now - lastRestartAt < config.cooldownMs) {
        const remainingMs = config.cooldownMs - (now - lastRestartAt);
        console.error(
          `[agent-manager] Agent liveness watchdog would restart ${name} for ${reason}, but cooldown is active for ${Math.ceil(remainingMs / 1000)}s`,
        );
        this.alertOrchestrator(
          `[liveness] ${name} frozen — no output ${Math.ceil(timerState.silentMs / 60000)}min after ${snapshot.injectsSinceLastOutput} injects; restart cooldown active for ${Math.ceil(remainingMs / 60000)}min.`,
        );
        this.logLivenessEvent(name, 'agent_liveness_cooldown', { reason, silent_ms: timerState.silentMs, injects: snapshot.injectsSinceLastOutput, remaining_ms: remainingMs });
        this.agentLivenessAlertedEpisodes.add(name);
        continue;
      }

      const recentRestarts = this.recentAgentLivenessRestartCount(name, now);
      if (recentRestarts >= config.maxRestartsHour) {
        console.error(`[agent-manager] Agent liveness watchdog budget exhausted for ${name}: ${reason}`);
        this.alertOrchestrator(
          `[liveness] ${name} frozen — no output ${Math.ceil(timerState.silentMs / 60000)}min after ${snapshot.injectsSinceLastOutput} injects; restart budget exhausted (${recentRestarts}/${config.maxRestartsHour} in 1h). Escalate; no restart-loop.`,
        );
        this.logLivenessEvent(name, 'agent_liveness_budget_exhausted', { reason, silent_ms: timerState.silentMs, injects: snapshot.injectsSinceLastOutput, recent_restarts: recentRestarts, max_restarts_hour: config.maxRestartsHour });
        this.agentLivenessAlertedEpisodes.add(name);
        continue;
      }

      this.writeAgentLivenessRestart(name, reason, now);
      this.agentLivenessRestartsInFlight.add(name);
      this.agentLivenessAlertedEpisodes.add(name);
      console.error(`[agent-manager] Agent liveness watchdog soft-restarting ${name}: ${reason}`);
      this.alertOrchestrator(
        `[liveness] ${name} frozen — no output ${Math.ceil(timerState.silentMs / 60000)}min after ${snapshot.injectsSinceLastOutput} injects; auto-restarting (soft/--continue).`,
      );
      this.logLivenessEvent(name, 'agent_liveness_restart', { reason, silent_ms: timerState.silentMs, injects: snapshot.injectsSinceLastOutput, threshold_ms: config.thresholdMs });
      this.restartAgent(name)
        .catch((err) => {
          console.error(`[agent-manager] Agent liveness watchdog failed to restart ${name}: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          this.agentLivenessRestartsInFlight.delete(name);
        });
    }
  }

  /**
   * FIX 3 restart-storm detector (Signals 1+2). Runs on EVERY daemon birth, so
   * it fires even in a tight crash-loop where the daemon never lives long enough
   * for an interval check. Records this start; if the daemon has been (re)born
   * more than RESTART_STORM_THRESHOLD times within RESTART_STORM_WINDOW_MS,
   * raises a CRITICAL operator alert (rate-limited) so an IPC-pipe-deadlock loop
   * can never silent-loop for hours again (the 6/2 + 6/16 failure). Also reports
   * Signal 2 (pipe-not-released) when the daemon error log shows the deadlock
   * fatal. Best-effort — never throws.
   */
  private async recordAndCheckRestartStorm(): Promise<void> {
    try {
      const stateDir = join(this.ctxRoot, 'state');
      try { mkdirSync(stateDir, { recursive: true }); } catch { /* ignore */ }
      const histPath = join(stateDir, 'daemon-restart-history.jsonl');
      const now = Date.now();
      try { appendFileSync(histPath, JSON.stringify({ ts: now }) + '\n'); } catch { /* ignore */ }

      // Collect births within the rolling window.
      const births: number[] = [];
      try {
        for (const line of readFileSync(histPath, 'utf-8').trim().split('\n')) {
          try {
            const t = (JSON.parse(line) as { ts?: number }).ts;
            if (typeof t === 'number' && now - t <= RESTART_STORM_WINDOW_MS) births.push(t);
          } catch { /* skip malformed line */ }
        }
      } catch { /* ignore */ }
      // Prune the history file to just the window so it can't grow unbounded.
      try { writeFileSync(histPath, births.map((t) => JSON.stringify({ ts: t })).join('\n') + '\n'); } catch { /* ignore */ }

      if (births.length <= RESTART_STORM_THRESHOLD) return; // Signal 1 not tripped

      // Signal 2: pipe-not-released fatal in the daemon error log.
      let pipeDeadlock = false;
      try {
        const elog = join(homedir(), '.pm2', 'logs', 'cortextos-daemon-error.log');
        if (existsSync(elog)) {
          const buf = readFileSync(elog);
          const tail = buf.slice(Math.max(0, buf.length - 16 * 1024)).toString('utf-8');
          pipeDeadlock = /in use by a live process|IPC path .*is in use/i.test(tail);
        }
      } catch { /* ignore */ }

      // Rate-limit the CRITICAL alert — a tight loop births many times. The
      // cooldown flag records the last SUCCESSFUL alert, so a failed/aborted
      // send never suppresses the next attempt (codex HIGH: the daemon exits
      // fast on the fatal, killing an in-flight send — if we wrote the flag
      // before the send, the storm alert would self-suppress for 10min = silent
      // loop again, defeating FIX 3's whole purpose).
      const flagPath = join(stateDir, '.restart-storm-alerted');
      try {
        if (existsSync(flagPath)) {
          const last = parseInt(readFileSync(flagPath, 'utf-8').trim(), 10);
          if (!isNaN(last) && now - last < RESTART_STORM_ALERT_COOLDOWN_MS) return;
        }
      } catch { /* ignore */ }

      const msg =
        `🚨 CRITICAL: cortextos daemon RESTART STORM — ${births.length} restarts in ` +
        `${Math.round(RESTART_STORM_WINDOW_MS / 60000)}min` +
        (pipeDeadlock
          ? ' + IPC pipe-deadlock detected ("in use by a live process") — daemon cannot bind its pipe.'
          : '.') +
        ' Daemon is crash-looping. Check: pm2 describe cortextos-daemon + ~/.pm2/logs/cortextos-daemon-error.log.';
      console.error(`[agent-manager] ${msg}`);
      const sent = await this.sendStartupOperatorAlert(msg);
      // Only start the cooldown once the alert actually went out — otherwise an
      // aborted send (process exiting) would silently suppress the next birth's alert.
      if (sent) {
        try { writeFileSync(flagPath, String(now)); } catch { /* ignore */ }
      }
    } catch { /* detector must never throw */ }
  }

  /**
   * Send a one-off operator alert at daemon-startup time, before per-agent
   * Telegram handles exist. Reads the org orchestrator's bot credentials from
   * its .env (falling back to any agent with a usable token) and sends directly.
   * Best-effort. Returns true only if a send actually succeeded (so the caller
   * starts the alert cooldown only on real delivery).
   */
  private async sendStartupOperatorAlert(message: string): Promise<boolean> {
    try {
      const orgDir = join(this.frameworkRoot, 'orgs', this.org);
      const candidates: string[] = [];
      try {
        const orch = JSON.parse(stripBom(readFileSync(join(orgDir, 'context.json'), 'utf-8'))).orchestrator;
        if (typeof orch === 'string' && orch) candidates.push(orch);
      } catch { /* ignore */ }
      try {
        for (const d of readdirSync(join(orgDir, 'agents'), { withFileTypes: true })) {
          if (d.isDirectory() && !candidates.includes(d.name)) candidates.push(d.name);
        }
      } catch { /* ignore */ }
      for (const name of candidates) {
        try {
          const envFile = join(orgDir, 'agents', name, '.env');
          if (!existsSync(envFile)) continue;
          const env = stripBom(readFileSync(envFile, 'utf-8'));
          const token = env.match(/^BOT_TOKEN=(.+)$/m)?.[1]?.trim();
          const chatId = env.match(/^CHAT_ID=(.+)$/m)?.[1]?.trim();
          if (token && chatId && /^\d+:[A-Za-z0-9_-]+$/.test(token)) {
            await new TelegramAPI(token).sendMessage(chatId, message);
            return true;
          }
        } catch { /* try next candidate */ }
      }
    } catch { /* ignore */ }
    return false;
  }

  /**
   * Scan state/<agent>/.daemon-crashed markers (written by daemon/index.ts:handleFatal).
   * Presence means the previous daemon process died via uncaughtException
   * or process.kill rather than a clean shutdown.
   */
  private detectDaemonCrashMarkers(): boolean {
    const stateBase = join(this.ctxRoot, 'state');
    if (!existsSync(stateBase)) return false;
    try {
      const dirs = readdirSync(stateBase, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name);
      return dirs.some(name => existsSync(join(stateBase, name, '.daemon-crashed')));
    } catch {
      return false;
    }
  }

  /**
   * Delete .daemon-crashed markers after a successful discoverAndStart pass
   * AND clear the daemonJustCrashed flag. Once the initial post-crash
   * discovery has finished, any further startAgent calls — IPC-triggered
   * agent enables, dashboard restarts, manual restartAgent — represent
   * normal operation, not post-crash overlap. They should fire the real
   * BUG-011 alarm, not the quieted variant.
   *
   * Called once per daemon startup at the end of discoverAndStart().
   * Idempotent — if no markers exist, this is a no-op. Wrapped in
   * best-effort try/catch so a missing dir or permission error never
   * blocks daemon startup.
   */
  private clearDaemonCrashMarkers(): void {
    if (!this.daemonJustCrashed) return;
    const stateBase = join(this.ctxRoot, 'state');
    if (existsSync(stateBase)) {
      try {
        const dirs = readdirSync(stateBase, { withFileTypes: true })
          .filter(d => d.isDirectory())
          .map(d => d.name);
        for (const name of dirs) {
          try {
            const marker = join(stateBase, name, '.daemon-crashed');
            if (existsSync(marker)) unlinkSync(marker);
          } catch { /* per-agent best effort */ }
        }
      } catch { /* directory unreadable — leave markers, next clean startup will retry */ }
    }
    // Reset the flag so subsequent startAgent calls (IPC enable, dashboard
    // restart, manual restartAgent) get the real BUG-011 alarm, not the
    // quieted post-crash variant.
    this.daemonJustCrashed = false;
  }

  /**
   * Discover and start all enabled agents.
   */
  async discoverAndStart(): Promise<void> {
    const agentDirs = this.discoverAgents();

    // BUG-028: read instance-level enabled-agents.json so the daemon respects
    // the user's explicit enable/disable choices written by the CLI
    // (`cortextos enable`/`disable`) and the dashboard. Without this read, those
    // commands have no effect across daemon restarts — the daemon would
    // re-discover and re-start any agent dir on disk regardless of user intent.
    const instanceEnabled = this.readInstanceEnableList();

    for (const { name, dir, org, config } of agentDirs) {
      // Per-agent config.json `enabled: false` (existing behavior, unchanged)
      if (config.enabled === false) {
        console.log(`[agent-manager] Skipping disabled agent: ${name} (per-agent config.json)`);
        continue;
      }
      // Instance-level enabled-agents.json `enabled: false` (BUG-028 fix)
      const entry = instanceEnabled[name];
      if (entry && entry.enabled === false) {
        console.log(`[agent-manager] Skipping disabled agent: ${name} (enabled-agents.json)`);
        continue;
      }
      // BUG-043 fix: pass the per-agent org so startAgent can use it instead
      // of falling back to `this.org` (the daemon's startup org).
      await this.startAgent(name, dir, config, org);
    }

    // Successful startup pass — clear .daemon-crashed markers from disk
    // AND clear the in-memory daemonJustCrashed flag. After this point,
    // any further startAgent() calls (IPC enable, dashboard restart, etc)
    // are normal operation and should fire the real BUG-011 alarm if a
    // race ever does leak through PR #11's protection.
    this.clearDaemonCrashMarkers();
  }

  /**
   * Read the instance-level enabled-agents.json registry.
   * Returns an empty object if the file is missing or unreadable —
   * agents not present in the file default to enabled, matching the existing
   * default-on behavior of `discoverAndStart`.
   */
  private readInstanceEnableList(): Record<string, { enabled?: boolean; org?: string; status?: string }> {
    const enabledFile = join(this.ctxRoot, 'config', 'enabled-agents.json');
    if (!existsSync(enabledFile)) return {};
    try {
      return JSON.parse(readFileSync(enabledFile, 'utf-8'));
    } catch {
      return {}; // corrupt or unreadable — fall through to default-enabled
    }
  }

  /**
   * BUG-043 fix: resolve the canonical org for a given agent without
   * defaulting to the daemon's startup `this.org`.
   *
   * Resolution order:
   *   1. Explicit `org` argument (e.g. from `discoverAgents()` which knows
   *      which org a dir lives under)
   *   2. `enabled-agents.json[name].org` — set by `cortextos enable`/`add-agent`
   *   3. Filesystem scan: walk `frameworkRoot/orgs/*` looking for a dir
   *      named `name` — handles legacy enabled-agents.json entries that
   *      were written before the `org` field was added
   *   4. Legacy fallback: `this.org` (preserves single-org install behavior)
   *
   * Before this fix, all six `this.org` sites in `agent-manager.ts` would
   * short-circuit to the daemon's startup `CTX_ORG`, which silently broke
   * multi-org installs — agents in `lifeos` or `cointally` were invisible
   * to a daemon started with `CTX_ORG=testorg`.
   */
  private resolveAgentOrg(name: string, explicitOrg?: string): string {
    if (explicitOrg) return explicitOrg;

    const enabledAgents = this.readInstanceEnableList();
    const entry = enabledAgents[name];
    if (entry?.org) return entry.org;

    // Legacy fallback: scan all orgs on disk for a dir named `name`.
    // Handles enabled-agents.json entries missing the `org` field, or
    // agents that were created via raw filesystem operations.
    const orgsBase = join(this.frameworkRoot, 'orgs');
    if (existsSync(orgsBase)) {
      try {
        const orgs = readdirSync(orgsBase, { withFileTypes: true })
          .filter(d => d.isDirectory())
          .map(d => d.name);
        for (const org of orgs) {
          if (existsSync(join(orgsBase, org, 'agents', name))) {
            return org;
          }
        }
      } catch { /* ignore read errors */ }
    }

    // Ultimate fallback: daemon's startup org (single-org install behavior)
    return this.org;
  }

  /**
   * Start a specific agent.
   *
   * BUG-043 fix: accepts an optional `org` parameter and uses
   * `resolveAgentOrg()` to find the correct org for path/env lookups
   * instead of falling back to `this.org`. This makes the daemon
   * multi-org aware — an install with lifeos + cointally + testorg will
   * spawn each agent in its correct org dir regardless of what
   * `CTX_ORG` the daemon was started with.
   */
  /**
   * Synchronously classify a start/stop/restart request before dispatch.
   *
   * Lets the IPC handler distinguish DEDUPED (agent already in registry, so
   * a start is collapsing against an in-flight identical op — or a stop /
   * restart of an agent that was just removed) from NOT_FOUND (agent never
   * existed in the registry). The dedup logic in startAgent / stopAgent /
   * restartAgent is unchanged — this read-only check exists purely to give
   * the IPC layer enough info to set IPCResponse.code. See issue #346.
   */
  inspectAgentOp(op: 'start' | 'stop' | 'restart', name: string): { ok: true } | { ok: false; code: 'DEDUPED' | 'NOT_FOUND'; message: string } {
    const inRegistry = this.agents.has(name);
    if (op === 'start') {
      if (inRegistry) {
        return { ok: false, code: 'DEDUPED', message: `start request for "${name}" deduped — agent already in registry (in-flight start or already running)` };
      }
      return { ok: true };
    }
    // stop / restart need the agent to be present
    if (!inRegistry) {
      return { ok: false, code: 'NOT_FOUND', message: `agent "${name}" not in registry — cannot ${op}` };
    }
    return { ok: true };
  }

  async startAgent(name: string, agentDir: string, config?: AgentConfig, org?: string): Promise<void> {
    // FIX 0 (BUG-011 hardening): if a stopAgent for this name is still tearing
    // down, await its FULL completion first so the incumbent has released the
    // registry entry, poller, and PTY before we start the successor. This is the
    // clean single-owner handoff — it removes the start-vs-stop race that
    // re-leaked BUG-011 on 2026-06-16 (startAgent finding the agent still in the
    // registry mid-teardown). After the await the registry is clean for the
    // common restart path, so the legacy pendingRestarts guard below now only
    // catches genuine post-crash discovery overlap.
    const inFlightStop = this.stoppingAgents.get(name);
    if (inFlightStop) {
      await inFlightStop.catch(() => {});
    }

    if (this.agents.has(name)) {
      // BUG-031: this branch was the workaround for the BUG-011 PTY race
      // (restart-all could send stop+start simultaneously, and the new
      // start would arrive while the old stop's PTY exit was still in
      // flight). PR #11 closed BUG-011 by making `AgentProcess.stop()`
      // await the actual PTY exit before resolving — which means this
      // branch should NEVER fire under normal restart paths.
      //
      // We log a regression warning here instead of deleting the branch
      // entirely, so we'll know IMMEDIATELY if BUG-011 ever regresses
      // (a future change accidentally breaks the exit-await). Phase 4 of
      // the core stability test plan + cycle 2 of PR #13 both confirmed
      // this branch is dormant. Once we have weeks of zero-warning
      // production data, we can delete the queue mechanism entirely.
      if (this.daemonJustCrashed) {
        // Post-crash startup. Keep the legacy pendingRestarts safety net for the
        // post-crash discovery-overlap case (benign, distinct from BUG-011).
        console.log(`[agent-manager] ${name} already in registry (post-crash discovery overlap, expected). Queueing restart.`);
        this.pendingRestarts.add(name);
      } else {
        // FIX 0 already awaited any in-flight stopAgent above, so reaching here
        // means a genuine DUPLICATE start of an already-RUNNING agent (e.g. IPC
        // dispatches start even on a DEDUPED classification). Treat it as a
        // NO-OP — do NOT queue pendingRestarts, or a later legitimate stopAgent
        // would honor the stale flag and unexpectedly restart the agent (codex
        // HIGH #2). With the handoff serialization this is no longer a BUG-011
        // race, just a redundant start, so no regression warning either.
        console.log(`[agent-manager] ${name} already running — duplicate start ignored (no-op).`);
      }
      return;
    }

    // BUG-043 fix: resolve the agent's true org instead of using `this.org`.
    const resolvedOrg = this.resolveAgentOrg(name, org);

    // Auto-discover agent directory if not provided (e.g. when started via IPC)
    if (!agentDir || !existsSync(agentDir)) {
      const discovered = join(this.frameworkRoot, 'orgs', resolvedOrg, 'agents', name);
      if (existsSync(discovered)) {
        agentDir = discovered;
      } else {
        console.error(`[agent-manager] Agent directory not found for ${name}: tried ${discovered}`);
        return;
      }
    }

    if (!config) {
      config = this.loadAgentConfig(agentDir);
    }

    const env: CtxEnv = {
      instanceId: this.instanceId,
      ctxRoot: this.ctxRoot,
      frameworkRoot: this.frameworkRoot,
      agentName: name,
      agentDir,
      org: resolvedOrg,
      projectRoot: this.frameworkRoot,
    };

    const paths = resolvePaths(name, this.instanceId, resolvedOrg);

    const log = (msg: string) => {
      console.log(`[${name}] ${msg}`);
    };

    // Read agent .env for Telegram credentials
    const agentEnvFile = join(agentDir, '.env');
    let telegramApi: TelegramAPI | undefined;
    let chatId: string | undefined;
    let allowedUserId: string | undefined;
    let botToken: string | undefined;

    if (existsSync(agentEnvFile)) {
      // stripBom: Windows tooling writes .env with a UTF-8 BOM that breaks
      // /^BOT_TOKEN=/m when BOT_TOKEN is on line 1 (2026-05-16 silent
      // smith-not-receiving-Telegram incident). See src/utils/strip-bom.ts.
      const envContent = stripBom(readFileSync(agentEnvFile, 'utf-8'));
      const botTokenMatch = envContent.match(/^BOT_TOKEN=(.+)$/m);
      const chatIdMatch = envContent.match(/^CHAT_ID=(.+)$/m);
      const allowedUserMatch = envContent.match(/^ALLOWED_USER=(.+)$/m);
      botToken = botTokenMatch?.[1]?.trim();
      chatId = chatIdMatch?.[1]?.trim();
      allowedUserId = allowedUserMatch?.[1]?.trim() || undefined;

      // Validate BOT_TOKEN format: must be numeric_id:alphanumeric_secret
      if (botToken && !/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) {
        log(`WARNING: BOT_TOKEN format invalid (expected: 123456:ABC...). Telegram will not start.`);
        botToken = undefined;
      }

      // ALLOWED_USER must be one or more numeric Telegram user IDs.
      // Comma-separated for multi-user (e.g. group chats with Sam + a collaborator).
      // Whitespace tolerated; any non-numeric token rejects the whole list.
      if (allowedUserId) {
        const ids = allowedUserId.split(',').map((s) => s.trim()).filter(Boolean);
        if (ids.length === 0 || !ids.every((id) => /^\d+$/.test(id))) {
          log(`SECURITY: ALLOWED_USER must be a comma-separated list of numeric Telegram user IDs (e.g. 123456789,987654321). Refusing to enable Telegram. Fix the .env file.`);
          allowedUserId = undefined;
        } else {
          // Normalize to comma-joined form so downstream gate splits on it
          allowedUserId = ids.join(',');
        }
      }

      // Security: ALLOWED_USER is REQUIRED when BOT_TOKEN is set. Without it,
      // ANY Telegram user who finds the bot @handle could control the agent.
      // Fail closed: refuse to start Telegram unless the operator explicitly
      // whitelists their numeric user ID.
      if (botToken && !allowedUserId) {
        log(`SECURITY: BOT_TOKEN is set but ALLOWED_USER is missing. Refusing to enable Telegram. Set ALLOWED_USER to your numeric Telegram user ID in .env, or remove BOT_TOKEN to start the agent without Telegram.`);
        if (chatId) {
          const alertApi = new TelegramAPI(botToken);
          alertApi.sendMessage(chatId,
            `⚠️ WATCHDOG: ${name} has BOT_TOKEN but ALLOWED_USER is missing or malformed in .env. Telegram is DISABLED for this agent. Fix ALLOWED_USER and restart.`,
          ).catch(() => {});
        }
        botToken = undefined;
      }

      if (botToken && chatId) {
        telegramApi = new TelegramAPI(botToken);
        // Don't log sensitive user IDs — just indicate the gate is enabled
        log(`Telegram configured (chat_id: ****${String(chatId).slice(-4)}, allowed_user: enabled)`);
      }
    }

    const agentProcess = new AgentProcess(name, env, config, log);
    // Issue #330: pass the Telegram handle into AgentProcess so CodexAppServerPTY
    // can emit sendChatAction directly from the JSONL stream. Has no effect for
    // claude-code / hermes runtimes — those still use fast-checker.
    if (telegramApi && chatId) {
      agentProcess.setTelegramHandle(telegramApi, chatId);
    }
    const checker = new FastChecker(agentProcess, paths, this.frameworkRoot, {
      log,
      telegramApi,
      chatId,
      // FastChecker only needs the first ID for its single-recipient typing
      // indicator / quick-checks. Multi-user is enforced by the gates above.
      allowedUserId: allowedUserId ? parseInt(allowedUserId.split(',')[0].trim(), 10) : undefined,
    });

    // Send Telegram notification on crashes and session refreshes
    if (telegramApi && chatId) {
      const tgApi = telegramApi;
      const tgChatId = chatId;
      let prevStatus: string | null = null;
      agentProcess.onStatusChanged((status) => {
        if (status.status === 'crashed') {
          const crashNum = status.crashCount ?? '?';
          tgApi.sendMessage(tgChatId, `Agent ${name} crashed (crash #${crashNum}) — auto-restarting`).catch(() => {});
        } else if (status.status === 'halted') {
          tgApi.sendMessage(tgChatId, `Agent ${name} HALTED — exceeded crash limit. Restart manually with: cortextos start ${name}`).catch(() => {});
        } else if (status.status === 'running' && prevStatus === 'crashed') {
          tgApi.sendMessage(tgChatId, `Agent ${name} recovered and is back online`).catch(() => {});
        }
        prevStatus = status.status;
      });
    }

    this.agents.set(name, {
      process: agentProcess,
      checker,
      telegramApi,
      telegramChatId: chatId,
    });

    // Start agent
    await agentProcess.start();

    // Subtask 2.2: Auto-migrate crons from config.json → crons.json before
    // starting the scheduler, so the scheduler always has a populated crons.json
    // to read from.  The migration is idempotent (marker file prevents re-runs).
    const configJsonPath = join(agentDir, 'config.json');
    migrateCronsForAgent(name, configJsonPath, this.ctxRoot, {
      log: (msg) => log(`[migration] ${msg}`),
    });

    // Wire daemon-level CronScheduler for this agent.
    // The scheduler reads crons.json, fires crons, and injects prompts into
    // the agent PTY via injectAgent().  This is the Phase 2 daemon-managed
    // external cron system — agents no longer need to call CronCreate on boot.
    this.startAgentCronScheduler(name);

    // Start fast checker in background
    checker.start().catch(err => {
      console.error(`[${name}] Fast checker error:`, err);
    });

    // Register Telegram slash commands at startup (fix for issue #1)
    if (telegramApi && botToken) {
      const scanDirs = [agentDir, this.frameworkRoot].filter(Boolean);
      const commands = collectTelegramCommands(scanDirs);
      registerTelegramCommands(botToken, commands).then((result) => {
        if (result.status === 'ok') {
          log(`Telegram commands registered (${result.count} commands)`);
        }
      }).catch(() => { /* non-fatal */ });
    }

    // Start Telegram poller if credentials are available and not explicitly disabled.
    // Set telegram_polling: false in config.json to prevent a specialist agent from
    // running its own poller (only the designated orchestrator agent should poll).
    if (telegramApi && chatId && config.telegram_polling !== false) {
      const stateDir = join(this.ctxRoot, 'state', name);
      const activityChannelConfig = this.loadActivityChannelConfig(name, resolvedOrg, log);
      const multiplexActivityChannel = !!activityChannelConfig && sameTelegramBot(botToken, activityChannelConfig.botToken);
      const isActivityChat = (value: string | number | undefined | null) =>
        multiplexActivityChannel && String(value ?? '') === activityChannelConfig.chatId;
      let currentPoller = new TelegramPoller(telegramApi, stateDir);
      currentPoller.onApiSuccess = () => this.markPollerApiSuccess(name, 'primary', log, telegramApi, chatId);
      const entry = this.agents.get(name);
      if (entry) {
        entry.poller = currentPoller;
        entry.pollerLiveness = this.createPollerLiveness();
      }

      const REJECT_ALERT_THRESHOLD = 3;
      const REJECT_ALERT_COOLDOWN_MS = 30 * 60 * 1000;

      const commitTelegramDelivery = (formatted: string, key: string, archive?: () => void): void => {
        if (!checker.persistTelegramMessage(formatted, key)) {
          throw new TelegramDeliveryCommitError(key);
        }
        try {
          archive?.();
          checker.markSeen(key);
          checker.activateTelegramMessage(key);
        } catch (err) {
          if (err instanceof TelegramDeliveryCommitError) throw err;
          throw new TelegramDeliveryCommitError(key, err);
        }
      };

      currentPoller.onMessage(async (msg, updateId) => {
        if (isActivityChat(msg.chat?.id)) {
          const from = stripControlChars(msg.from?.first_name || msg.from?.username || 'Unknown');
          const text = stripControlChars(msg.text || msg.caption || '');
          log(`[activity-channel inbound via primary poller] from ${from}: ${text.slice(0, 120)}`);
          return;
        }

        // ALLOWED_USER gate: comma-separated list of numeric user IDs.
        // If configured, ignore messages from other users. Always log the
        // rejected user_id + name so operators can discover IDs to whitelist.
        if (allowedUserId) {
          const allowedIds = allowedUserId.split(',').map((s) => parseInt(s.trim(), 10));
          const fromId = msg.from?.id;
          if (typeof fromId !== 'number' || !allowedIds.includes(fromId)) {
            const rejectedFrom = msg.from?.first_name || msg.from?.username || 'unknown';
            log(`Ignoring message from unauthorized user (allowed_user gate): from=${fromId} (${rejectedFrom})`);
            // #459 reject-count watchdog: alert after N consecutive rejects (multi-user gate from #467 preserved).
            const entry = this.agents.get(name);
            if (entry) {
              entry.telegramRejectCount = (entry.telegramRejectCount ?? 0) + 1;
              if (entry.telegramRejectCount >= REJECT_ALERT_THRESHOLD) {
                const now = Date.now();
                const lastAlert = entry.telegramLastRejectAlertAt ?? 0;
                if (now - lastAlert > REJECT_ALERT_COOLDOWN_MS) {
                  entry.telegramLastRejectAlertAt = now;
                  const alertText = `⚠️ WATCHDOG: ${name} rejected ${entry.telegramRejectCount} consecutive Telegram messages (ALLOWED_USER gate). Last from_id: ${fromId ?? 'unknown'}. Verify ALLOWED_USER in .env matches expected users, or this may be unsolicited contact.`;
                  log(alertText);
                  if (telegramApi && chatId) {
                    telegramApi.sendMessage(chatId, alertText).catch(() => {});
                  }
                }
              }
            }
            return;
          }
        }

        // Message passed ALLOWED_USER gate — reset rejection counter.
        const agentEntry = this.agents.get(name);
        if (agentEntry) agentEntry.telegramRejectCount = 0;

        const from = stripControlChars(msg.from?.first_name || msg.from?.username || 'Unknown');
        const msgChatId = msg.chat?.id;
        const effectiveChatId = msgChatId ?? chatId ?? '';
        const stateDir = join(this.ctxRoot, 'state', name);
        const deliveryKey = telegramMessageDeliveryKey(msg, updateId);

        if (checker.isDuplicate(deliveryKey)) {
          log(`Duplicate Telegram delivery suppressed (${deliveryKey})`);
          return;
        }

        // Persist the inbound message to JSONL AND emit a
        // `message/telegram_received` bus event in one helper so
        // experiment cycles and dashboards can count inbound traffic.
        // Without the event, Rubi's v3 fleet measurement found 0
        // inbound messages on a window where Eros replied to multiple
        // agents — the JSONL had the data but it never reached the
        // event log.
        const archiveInbound = () => {
          recordInboundTelegram(paths, this.ctxRoot, name, resolvedOrg, from, msg, log);
        };

        // Check for media messages (photo, document, voice, audio, video, video_note)
        const isMedia = !!(msg.photo || msg.document || msg.voice || msg.audio || msg.video || msg.video_note);

        if (isMedia && telegramApi) {
          const downloadDir = join(agentDir, 'telegram-images');
          try {
            const media = await processMediaMessage(msg, telegramApi, downloadDir);
            if (!media) {
              log('Media processing returned null - falling back to text format');
              const text = stripControlChars(msg.caption || '');
              const formatted = FastChecker.formatTelegramTextMessage(from, effectiveChatId, text, this.frameworkRoot);
              commitTelegramDelivery(formatted, deliveryKey, archiveInbound);
              return;
            }

            // BUG-046: Convert absolute paths to relative (from agent working dir).
            // Claude Code strips absolute paths from pasted user input, so the
            // agent never sees them. Relative paths survive injection.
            // BUG-049: Use the agent's actual launch cwd (config.working_directory
            // if set, else agentDir) so the path resolves when Read() is invoked.
            const launchDir = config?.working_directory || agentDir;
            const toRel = (p: string | undefined) => p ? relative(launchDir, p) : '';
            const relImagePath = toRel(media.image_path);
            const relFilePath = toRel(media.file_path);

            log(`[DEBUG] media.type=${media.type} image_path=${JSON.stringify(relImagePath)} file_path=${JSON.stringify(relFilePath)}`);
            let formatted: string;
            if (media.type === 'photo') {
              formatted = FastChecker.formatTelegramPhotoMessage(from, effectiveChatId, media.text, relImagePath);
            } else if (media.type === 'document') {
              formatted = FastChecker.formatTelegramDocumentMessage(from, effectiveChatId, media.text, relFilePath, media.file_name!);
            } else if (media.type === 'voice' || media.type === 'audio') {
              formatted = FastChecker.formatTelegramVoiceMessage(from, effectiveChatId, relFilePath, media.duration, media.transcript);
            } else {
              // video or video_note
              formatted = FastChecker.formatTelegramVideoMessage(from, effectiveChatId, media.text, relFilePath, media.file_name || '', media.duration);
            }

            log(`Media message received: type=${media.type}, path=${media.image_path || media.file_path}`);
            commitTelegramDelivery(formatted, deliveryKey, archiveInbound);
          } catch (err) {
            if (err instanceof TelegramDeliveryCommitError) throw err;
            log(`Media processing error: ${err} - falling back to text format`);
            const text = stripControlChars(msg.caption || '');
            const formatted = FastChecker.formatTelegramTextMessage(from, effectiveChatId, text, this.frameworkRoot);
            commitTelegramDelivery(formatted, deliveryKey, archiveInbound);
          }
          return;
        }

        // Text message (non-media)
        const text = stripControlChars(msg.text || '');
        const lastSent = FastChecker.readLastSent(stateDir, effectiveChatId);
        // Build reply context from the replied-to message.
        const replyToText = buildReplyContext(msg.reply_to_message);

        const recentHistory = buildRecentHistory(this.ctxRoot, name, effectiveChatId, 6) ?? undefined;
        const formatted = FastChecker.formatTelegramTextMessage(
          from,
          effectiveChatId,
          text,
          this.frameworkRoot,
          replyToText,
          lastSent ?? undefined,
          recentHistory,
        );

        commitTelegramDelivery(formatted, deliveryKey, archiveInbound);
      });

      currentPoller.onCallback(async (query, updateId) => {
        if (isActivityChat(query.message?.chat?.id)) {
          await checker.handleActivityCallback(query, telegramApi);
          return;
        }

        const callbackKey = telegramCallbackDeliveryKey(query, updateId);
        if (checker.isDuplicate(callbackKey)) {
          log(`Duplicate Telegram callback suppressed (${callbackKey})`);
          return;
        }
        // Route to fast-checker for hook response handling (perm_allow/deny, askopt, etc.)
        // handleCallback writes hook-response files and edits Telegram messages
        await checker.handleCallback(query, callbackKey);
        checker.markSeen(callbackKey);
      });

      currentPoller.onReaction((reaction, updateId) => {
        if (isActivityChat(reaction.chat?.id)) {
          const from = stripControlChars(reaction.user?.first_name || reaction.user?.username || 'Unknown');
          log(`[activity-channel reaction via primary poller] from ${from}: message=${reaction.message_id}`);
          return;
        }

        // ALLOWED_USER gate: same multi-user rule as message handler.
        if (allowedUserId) {
          const allowedIds = allowedUserId.split(',').map((s) => parseInt(s.trim(), 10));
          const fromId = reaction.user?.id;
          if (typeof fromId !== 'number' || !allowedIds.includes(fromId)) {
            log(`Ignoring reaction from unauthorized user (allowed_user gate): from=${fromId}`);
            // #459 reject-count watchdog (multi-user gate from #467 preserved).
            const entry = this.agents.get(name);
            if (entry) {
              entry.telegramRejectCount = (entry.telegramRejectCount ?? 0) + 1;
              if (entry.telegramRejectCount >= REJECT_ALERT_THRESHOLD) {
                const now = Date.now();
                const lastAlert = entry.telegramLastRejectAlertAt ?? 0;
                if (now - lastAlert > REJECT_ALERT_COOLDOWN_MS) {
                  entry.telegramLastRejectAlertAt = now;
                  const alertText = `⚠️ WATCHDOG: ${name} rejected ${entry.telegramRejectCount} consecutive Telegram interactions (ALLOWED_USER gate). Verify ALLOWED_USER in .env matches expected users, or this may be unsolicited contact.`;
                  log(alertText);
                  if (telegramApi && chatId) {
                    telegramApi.sendMessage(chatId, alertText).catch(() => {});
                  }
                }
              }
            }
            return;
          }
        }

        const agentEntry = this.agents.get(name);
        if (agentEntry) agentEntry.telegramRejectCount = 0;
        const reactionKey = telegramReactionDeliveryKey(reaction, updateId);
        if (checker.isDuplicate(reactionKey)) {
          log(`Duplicate Telegram reaction suppressed (${reactionKey})`);
          return;
        }

        const from = stripControlChars(reaction.user?.first_name || reaction.user?.username || 'Unknown');
        const reactionChatId = reaction.chat?.id ?? chatId ?? '';
        const formatted = FastChecker.formatTelegramReaction(
          from,
          reactionChatId,
          reaction.message_id,
          reaction.old_reaction ?? [],
          reaction.new_reaction ?? [],
        );
        commitTelegramDelivery(formatted, reactionKey);
      });

      // Wrap poller.start() in a restart loop. Tier 1 exits on bounded
      // sustained failure, auth failure, or Conflict; this supervisor keeps
      // Telegram reachable without permanently giving up on transient states.
      const startPrimaryPollerWithRestart = async () => {
        while (true) {
          if (!this.agents.has(name)) return;
          try {
            await currentPoller.start();
          } catch (err) {
            log(`Telegram poller threw (will not restart): ${err}`);
            return;
          }
          const reason = currentPoller.lastExitReason;
          if (reason === 'stopped-externally') return;
          if (!this.agents.has(name)) return;

          const entry = this.agents.get(name);
          if (reason === 'auth-failed') {
            if (entry?.pollerLiveness) entry.pollerLiveness.authFailed = true;
            log(`Telegram poller for ${name} exited auth-failed. Alerting operator once and retrying in ${AUTH_FAIL_BACKOFF_MS / 1000}s.`);
            if (entry?.pollerLiveness && !entry.pollerLiveness.authAlerted) {
              entry.pollerLiveness.authAlerted = true;
              telegramApi.sendMessage(
                chatId,
                `⚠️ WATCHDOG: ${name} Telegram poller auth failed (bad/revoked BOT_TOKEN). Fix credentials; daemon will retry slowly without self-restarting.`,
              ).catch(() => {});
            }
            await new Promise(r => setTimeout(r, AUTH_FAIL_BACKOFF_MS));
            if (!this.agents.has(name)) return;
            continue;
          }

          // Record a genuine sustained-transport failure so the fleet
          // self-restart safety-gate can distinguish it from a conflict-frozen
          // clock. Any non-poll-stuck exit (e.g. conflict-self-die) clears it.
          if (entry?.pollerLiveness) {
            entry.pollerLiveness.sawPollStuck = reason === 'poll-stuck';
          }

          log(`Telegram poller for ${name} exited (${reason}). Sleeping ${SUPERVISOR_RESTART_BACKOFF_MS / 1000}s then restarting.`);
          await new Promise(r => setTimeout(r, SUPERVISOR_RESTART_BACKOFF_MS));
        }
      };
      startPrimaryPollerWithRestart().catch(err => {
        log(`Telegram poller wrapper crashed: ${err}`);
        // Best-effort operator alert via the agent's own bot. The wrapper
        // crashing is rare (the only catchable path is a throw from
        // poller.start() before its own try/catch), but when it happens the
        // agent silently loses Telegram input — exactly the failure class
        // the 2026-05-16 audit flagged. Surface it to the operator chat so
        // they see "X poller crashed" instead of mysterious silence.
        if (telegramApi && chatId) {
          telegramApi.sendMessage(
            String(chatId),
            `${name}: Telegram poller wrapper crashed. Inbound messages may be dropped until restart. Check daemon log.`,
          ).catch(() => { /* swallow alert failure; original log already captured */ });
        }
      });

      log('Telegram poller started (with self-healing restart wrapper)');

      // Orchestrator-only: wire the org activity channel so Telegram
      // inline-button callbacks (currently just appr_allow_*/appr_deny_*
      // from createApproval posts) route to fast-checker's approval resolver.
      // If the activity channel uses this same bot, the primary poller
      // multiplexes by chat id; if it uses a separate bot, this starts a
      // dedicated second poller. Non-orchestrator agents skip this entirely.
      await this.maybeStartActivityChannelPoller(name, resolvedOrg, log, botToken, activityChannelConfig);
    }
  }

  /**
   * If this agent is the org's orchestrator AND the org has an
   * activity-channel.env configured, return its bot token + chat id. Safe
   * no-op in every other case — if context.json is missing/corrupt, the
   * orchestrator field is empty, this agent is not the orchestrator, or
   * activity-channel.env is absent/unreadable/missing credentials, this
   * method returns undefined.
   */
  private loadActivityChannelConfig(
    name: string,
    org: string | undefined,
    log: LogFn,
  ): ActivityChannelConfig | undefined {
    if (!org) return undefined;
    const orgDir = join(this.frameworkRoot, 'orgs', org);

    // Only the org's orchestrator handles activity-channel inbound updates.
    let orchestratorName: string | undefined;
    try {
      // stripBom: see src/utils/strip-bom.ts for incident context.
      const contextJson = stripBom(readFileSync(join(orgDir, 'context.json'), 'utf-8'));
      orchestratorName = JSON.parse(contextJson).orchestrator;
    } catch {
      return undefined; // No context.json or unreadable — skip
    }
    if (!orchestratorName || orchestratorName !== name) return undefined;

    // Parse activity-channel.env for the separate bot token + chat id.
    const activityEnvPath = join(orgDir, 'activity-channel.env');
    let activityBotToken: string | undefined;
    let activityChatId: string | undefined;
    try {
      // stripBom + CRLF-aware split: Windows tooling writes activity-channel.env
      // with BOM + CRLF. Without these, ACTIVITY_BOT_TOKEN never resolves
      // and the activity-channel poller silently never starts.
      const content = stripBom(readFileSync(activityEnvPath, 'utf-8'));
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        const value = trimmed.slice(eqIdx + 1).trim();
        if (key === 'ACTIVITY_BOT_TOKEN') activityBotToken = value;
        if (key === 'ACTIVITY_CHAT_ID') activityChatId = value;
      }
    } catch {
      return undefined; // activity-channel.env absent — silent no-op
    }

    if (!activityBotToken || !activityChatId) {
      log('Activity-channel env present but missing BOT_TOKEN or CHAT_ID — skipping inbound routing');
      return undefined;
    }

    return { botToken: activityBotToken, chatId: activityChatId };
  }

  /**
   * If the activity channel uses a separate bot token, start its own poller.
   * If it is configured to use the orchestrator's primary bot token, do NOT
   * start a second getUpdates consumer: the primary poller already receives
   * updates for every chat the bot belongs to and routes activity-chat updates
   * by chat id. Starting a redundant poller against the same bot creates a
   * Telegram 409 self-conflict loop.
   */
  private async maybeStartActivityChannelPoller(
    name: string,
    org: string | undefined,
    log: LogFn,
    primaryBotToken?: string,
    loadedConfig?: ActivityChannelConfig,
  ): Promise<void> {
    const config = loadedConfig ?? this.loadActivityChannelConfig(name, org, log);
    if (!config) return;

    if (sameTelegramBot(primaryBotToken, config.botToken)) {
      const botId = telegramBotId(config.botToken) ?? 'unknown';
      log(`Activity-channel uses primary bot ${botId}; using primary poller multiplex for chat ${config.chatId} and skipping second getUpdates poller.`);
      return;
    }

    const activityBotToken = config.botToken;
    const activityChatId = config.chatId;
    const activityApi = new TelegramAPI(activityBotToken);
    const stateDir = join(this.ctxRoot, 'state', name);
    // offsetFileSuffix keeps the activity poller's offset file distinct
    // from the primary bot's .telegram-offset — without this they would
    // clobber each other in the same stateDir.
    let activityPoller = new TelegramPoller(activityApi, stateDir, 1000, 'activity');
    activityPoller.onApiSuccess = () => this.markPollerApiSuccess(name, 'activity', log, activityApi, activityChatId);
    const initialEntry = this.agents.get(name);
    if (initialEntry) {
      initialEntry.activityPoller = activityPoller;
      initialEntry.activityPollerLiveness = this.createPollerLiveness();
    }

    activityPoller.onCallback(async (query) => {
      const entry = this.agents.get(name);
      if (!entry) return;
      await entry.checker.handleActivityCallback(query, activityApi);
    });

    // Best-effort message logger — activity channel is primarily outbound
    // but any inbound chatter (broadcasts, user DMs, etc.) gets logged
    // so operators can see what is flowing. No PTY injection.
    activityPoller.onMessage((msg) => {
      const from = stripControlChars(msg.from?.first_name || msg.from?.username || 'Unknown');
      const text = stripControlChars(msg.text || msg.caption || '');
      log(`[activity-channel inbound] from ${from}: ${text.slice(0, 120)}`);
    });

    // Same self-healing wrapper as the primary poller — activity channel
    // can lose either its getUpdates lock or its transport state too.
    const startActivityPollerWithRestart = async () => {
      while (true) {
        if (!this.agents.has(name)) return;
        try {
          await activityPoller.start();
        } catch (err) {
          log(`Activity-channel poller threw (will not restart): ${err}`);
          return;
        }
        const reason = activityPoller.lastExitReason;
        if (reason === 'stopped-externally') return;
        if (!this.agents.has(name)) return;

        const entry = this.agents.get(name);
        if (reason === 'auth-failed') {
          if (entry?.activityPollerLiveness) entry.activityPollerLiveness.authFailed = true;
          log(`Activity-channel poller for ${name} exited auth-failed. Retrying in ${AUTH_FAIL_BACKOFF_MS / 1000}s.`);
          if (entry?.activityPollerLiveness && !entry.activityPollerLiveness.authAlerted) {
            entry.activityPollerLiveness.authAlerted = true;
            activityApi.sendMessage(
              activityChatId,
              `⚠️ WATCHDOG: ${name} activity-channel poller auth failed (bad/revoked ACTIVITY_BOT_TOKEN). Fix credentials; daemon will retry slowly without self-restarting.`,
            ).catch(() => {});
          }
          await new Promise(r => setTimeout(r, AUTH_FAIL_BACKOFF_MS));
          if (!this.agents.has(name)) return;
          continue;
        }

        if (entry?.activityPollerLiveness) {
          entry.activityPollerLiveness.sawPollStuck = reason === 'poll-stuck';
        }

        log(`Activity-channel poller for ${name} exited (${reason}). Sleeping ${SUPERVISOR_RESTART_BACKOFF_MS / 1000}s then restarting.`);
        await new Promise(r => setTimeout(r, SUPERVISOR_RESTART_BACKOFF_MS));
      }
    };
    startActivityPollerWithRestart().catch((err) => {
      log(`Activity-channel poller wrapper crashed: ${err}`);
    });

    log(`Activity-channel poller started (chat ${activityChatId}, with self-healing restart wrapper)`);
  }

  /**
   * Stop a specific agent. Tracks its in-flight promise in stoppingAgents so
   * startAgent can serialize behind it (FIX 0 clean handoff), and dedups
   * concurrent stops of the same agent.
   */
  async stopAgent(name: string): Promise<void> {
    const existing = this.stoppingAgents.get(name);
    if (existing) return existing;
    const stopPromise = this._doStopAgent(name);
    this.stoppingAgents.set(name, stopPromise);
    try {
      await stopPromise;
    } finally {
      this.stoppingAgents.delete(name);
    }
  }

  private async _doStopAgent(name: string): Promise<void> {
    const entry = this.agents.get(name);
    if (!entry) {
      console.log(`[agent-manager] Agent ${name} not found`);
      return;
    }

    // Await the poller teardown (abort in-flight getUpdates + loop exit) BEFORE
    // returning, so a follow-on startAgent never builds a second poller while
    // the old one still holds a live getUpdates connection on the same bot
    // token (the 409-conflict storm root cause — poller-stale-rootcause.md).
    const pollerStops: Promise<void>[] = [];
    if (entry.poller) pollerStops.push(entry.poller.stopAndWait());
    if (entry.activityPoller) pollerStops.push(entry.activityPoller.stopAndWait());
    if (pollerStops.length) {
      await Promise.all(pollerStops.map((p) => p.catch(() => {})));
    }
    entry.checker.stop();
    await entry.process.stop();
    this.agents.delete(name);

    // Stop and remove the agent's cron scheduler (if one was wired)
    const scheduler = this.cronSchedulers.get(name);
    if (scheduler) {
      scheduler.stop();
      this.cronSchedulers.delete(name);
    }

    // BUG-031: honor any restart that was queued while we were stopping.
    // After PR #11 (BUG-011 fix) this branch should never fire — see the
    // matching warning comment in startAgent(). The honor logic is preserved
    // as a safety net in case BUG-011 regresses; the warn line tells us
    // immediately if it ever does.
    if (this.pendingRestarts.has(name)) {
      if (this.daemonJustCrashed) {
        console.log(`[agent-manager] pendingRestarts fired for ${name} (post-crash safety net, expected). Honoring queued restart.`);
      } else {
        console.warn(`[agent-manager] BUG-011 REGRESSION CHECK: pendingRestarts fired for ${name} — race condition leaked through. Honoring queued restart as safety net.`);
      }
      this.pendingRestarts.delete(name);
      console.log(`[agent-manager] Honoring queued restart for ${name}`);
      this.startAgent(name, '').catch(err =>
        console.error(`[agent-manager] Queued restart failed for ${name}:`, err),
      );
    }
  }

  /**
   * Restart a specific agent.
   *
   * Delegates to stopAgent + startAgent to guarantee a full teardown and
   * rebuild of every per-agent resource: AgentProcess, FastChecker, TelegramAPI,
   * TelegramPoller, crash callback, and slash-command registration. Fresh
   * credentials are re-read from {agentDir}/.env on each restart.
   *
   * agentDir is auto-discovered by startAgent() from frameworkRoot/orgs/{org}/agents/{name}.
   * Participates in the pendingRestarts race protection used by restart-all.
   */
  async restartAgent(name: string): Promise<void> {
    if (!this.agents.has(name)) {
      console.log(`[agent-manager] Agent ${name} not found — cannot restart`);
      return;
    }
    console.log(`[agent-manager] Restarting ${name}`);
    await this.stopAgent(name);
    await this.startAgent(name, '');
    console.log(`[agent-manager] Restart complete for ${name}`);
  }

  /**
   * Stop all agents.
   *
   * BUG-034 partial fix: writes a `.daemon-stop` marker file in each agent's
   * state dir BEFORE stopping it. The SessionEnd crash-alert hook
   * (src/hooks/hook-crash-alert.ts) reads this marker and reports a clean
   * `🛑 daemon shutdown` notification instead of a false `🚨 CRASH` alarm.
   * Without this, every `pm2 restart cortextos-daemon` (or `pm2 stop`)
   * generates a false crash alarm per agent — trust-destroying.
   *
   * Pattern matches src/cli/bus.ts:1283-1289 and PR #12 (BUG-036). Markers
   * are written synchronously before the async stop loop starts, so by the
   * time `pty.kill()` runs, every agent already has its marker on disk.
   */
  async stopAll(): Promise<void> {
    if (this.telegramWatchdogTimer) {
      clearInterval(this.telegramWatchdogTimer);
      this.telegramWatchdogTimer = undefined;
    }

    const names = [...this.agents.keys()];

    for (const name of names) {
      try {
        const stateDir = join(this.ctxRoot, 'state', name);
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, '.daemon-stop'), 'daemon shutdown (SIGTERM)');
      } catch (err) {
        // Don't block shutdown on marker-write failure — worst case the user
        // gets a false crash alarm (the bug we're fixing), best case they get
        // the correct daemon-stop notification.
        console.error(`[agent-manager] Failed to write .daemon-stop marker for ${name}: ${err}`);
      }
    }

    // FIX 2 (fast shutdown): stop agents in PARALLEL, not sequentially. Each
    // stopAgent can take many seconds (graceful /exit + the node-pty
    // _getConsoleProcessList 5s timeout on every PTY kill), so a sequential loop
    // over 6 agents could hold the daemon down — and the IPC pipe — for a minute
    // or more, which is what let a restarting successor collide on the pipe and
    // crash-loop. Parallel reduces total shutdown to ~the slowest single agent.
    // Per-agent errors are isolated so one wedged agent can't block the rest.
    //
    // BOUNDED (codex MEDIUM #3): cap the whole stopAll at STOPALL_CAP_MS so the
    // pipe-hold window (pipe is released by the caller AFTER stopAll) stays
    // strictly below the successor's probe-retry window — turning the deadlock
    // fix from bounded-mitigation into elimination WITHOUT early-releasing the
    // pipe (which would open a cross-process double-agent-management window).
    // A straggler PTY that exceeds the cap is reaped when the process exits —
    // acceptable on a restart, and far better than holding the pipe past the
    // retry window and re-fataling the successor.
    const stopAllDone = Promise.all(
      names.map((name) =>
        this.stopAgent(name).catch((err) => {
          console.error(`[agent-manager] Error stopping ${name}:`, err);
        }),
      ),
    );
    await Promise.race([
      stopAllDone,
      new Promise<void>((resolve) => setTimeout(resolve, STOPALL_CAP_MS)),
    ]);
  }

  /**
   * Get status of all agents.
   */
  getAllStatuses(): AgentStatus[] {
    const statuses: AgentStatus[] = [];
    for (const [, entry] of this.agents) {
      statuses.push(entry.process.getStatus());
    }
    return statuses;
  }

  /**
   * Get status of a specific agent.
   */
  getAgentStatus(name: string): AgentStatus | null {
    const entry = this.agents.get(name);
    return entry ? entry.process.getStatus() : null;
  }

  /**
   * Get the FastChecker for an agent (for Telegram message routing).
   */
  getFastChecker(name: string): FastChecker | null {
    return this.agents.get(name)?.checker || null;
  }

  /**
   * Get all agent names.
   */
  getAgentNames(): string[] {
    return [...this.agents.keys()];
  }

  /**
   * Return the CronScheduler for a given agent (for testing / introspection).
   * Returns undefined if no scheduler is running for that agent.
   */
  getCronScheduler(agentName: string): CronScheduler | undefined {
    return this.cronSchedulers.get(agentName);
  }

  // --- Worker management ---

  /**
   * Spawn an ephemeral worker session for a parallelized task.
   */
  async spawnWorker(name: string, dir: string, prompt: string, parent?: string, model?: string): Promise<void> {
    if (this.workers.has(name)) {
      throw new Error(`Worker "${name}" is already running`);
    }
    if (this.agents.has(name)) {
      throw new Error(`"${name}" is already a registered agent name`);
    }

    const log = (msg: string) => console.log(`[worker:${name}] ${msg}`);
    const worker = new WorkerProcess(name, dir, parent, log);

    const env: CtxEnv = {
      instanceId: this.instanceId,
      ctxRoot: this.ctxRoot,
      frameworkRoot: this.frameworkRoot,
      agentName: name,
      agentDir: dir,
      org: this.org,
      projectRoot: this.frameworkRoot,
    };

    const config = model ? { model } : {};

    this.workers.set(name, worker);

    worker.onDone((workerName) => {
      // Auto-remove finished workers after a short delay so list-workers
      // can still show the final status briefly before cleanup
      setTimeout(() => {
        if (this.workers.get(workerName)?.isFinished()) {
          this.workers.delete(workerName);
        }
      }, 30_000); // keep for 30s after exit
    });

    await worker.spawn(env, prompt, config);
  }

  /**
   * Terminate a running worker session.
   */
  async terminateWorker(name: string): Promise<void> {
    const worker = this.workers.get(name);
    if (!worker) {
      throw new Error(`Worker "${name}" not found`);
    }
    await worker.terminate();
    this.workers.delete(name);
  }

  /**
   * Inject text into a running worker's PTY (nudge / stuck-state recovery).
   */
  injectWorker(name: string, text: string): boolean {
    const worker = this.workers.get(name);
    if (!worker) return false;
    return worker.inject(text);
  }

  /**
   * Inject text directly into a running agent's PTY.
   * Used by `cortextos bus test-cron-fire` to fire a cron immediately for testing.
   * Returns true if the agent is running and the inject succeeded; false otherwise.
   */
  injectAgent(agentName: string, text: string): boolean {
    return this.injectAgentDetailed(agentName, text).ok;
  }

  /**
   * Inject text into an agent's PTY with structured outcome — issue #346.
   *
   * Returns NOT_FOUND if the agent isn't in the registry, NOT_RUNNING if
   * registered but the PTY is gone, DEDUPED on a MessageDedup hash hit. The
   * boolean-returning `injectAgent()` is preserved for callers (cron
   * scheduler, fast-checker, fire-cron) that only need pass/fail.
   */
  injectAgentDetailed(agentName: string, text: string): { ok: true } | { ok: false; code: 'NOT_FOUND' | 'NOT_RUNNING' | 'DEDUPED'; message: string } {
    const entry = this.agents.get(agentName);
    if (!entry) {
      return { ok: false, code: 'NOT_FOUND', message: `agent "${agentName}" not in registry` };
    }
    return entry.process.injectMessageDetailed(text);
  }

  /**
   * Signal the CronScheduler for an agent to re-read crons.json.
   *
   * Called by the IPC server after a `bus add-cron` / `bus remove-cron` write so
   * the daemon-level scheduler picks up the new definition without waiting for
   * the next 30 s tick.  Returns true on a successful reload (or no-op for
   * Hermes agents, which manage their own crons natively); false if the agent
   * is not running at all.
   *
   * Iter 7 fix: previously this returned `true` for any registered agent even
   * when no scheduler existed in `cronSchedulers`, silently dropping reload
   * requests during the start-window gap between `this.agents.set(name, ...)`
   * and `startAgentCronScheduler(name)` (across the `await agentProcess.start()`
   * yield in `startAgent`). Now: for non-Hermes agents that lack a scheduler we
   * lazy-wire one so the just-written crons.json is read immediately.
   */
  reloadCrons(agentName: string): boolean {
    const scheduler = this.cronSchedulers.get(agentName);
    if (scheduler) {
      scheduler.reload();
      console.log(`[agent-manager] Cron scheduler reloaded for ${agentName}`);
      return true;
    }

    const entry = this.agents.get(agentName);
    if (!entry) return false;

    // Hermes manages its own crons natively — no daemon scheduler exists by
    // design. The reload IS a no-op; report success so the caller does not
    // retry forever.
    if (entry.process['config']?.runtime === 'hermes') {
      return true;
    }

    // Non-Hermes agent registered but no scheduler: this is the start-window
    // gap. Lazy-wire the scheduler now; its start() reads crons.json which
    // already contains the new entry the caller just wrote.
    this.startAgentCronScheduler(agentName);
    console.log(`[agent-manager] Cron scheduler lazy-created for ${agentName} (start-window reload)`);
    return this.cronSchedulers.has(agentName);
  }

  /**
   * Wire a daemon-level CronScheduler for the named agent.
   *
   * The scheduler reads `crons.json` (via `readCrons()`), computes fire times,
   * and on each tick injects the cron's prompt text directly into the agent PTY
   * via `injectAgent()`.  The fire callback builds the same injected text that
   * a Claude-Code `CronCreate` callback would emit so the agent's session sees
   * a normal-looking cron-fire message and handles it with existing skill code.
   *
   * Hermes agents manage their own cron system natively — skip them here.
   * If crons.json is absent or empty the scheduler starts but has nothing to do;
   * it will pick up new entries on the next `reloadCrons()` call.
   */
  private startAgentCronScheduler(agentName: string): void {
    // Skip if already running (idempotent — e.g. called twice on fast restart)
    if (this.cronSchedulers.has(agentName)) {
      console.log(`[agent-manager] Cron scheduler already running for ${agentName} — skipped`);
      return;
    }

    const entry = this.agents.get(agentName);
    if (!entry) return;

    // Hermes manages its own cron scheduling — don't double-schedule
    if (entry.process['config']?.runtime === 'hermes') {
      console.log(`[daemon] Skipping external cron scheduler for Hermes agent "${agentName}"`);
      return;
    }

    const onFire = async (cron: CronDefinition): Promise<void> => {
      const prompt = cron.prompt ?? `[cron] ${cron.name} fired`;
      // Salt with the fire timestamp so MessageDedup (which hashes the last 100
      // injects) does not reject identical cron prompts on subsequent fires.
      // Without the salt, every recurring cron after its first fire would be
      // dedup-rejected and treated as a dispatch failure.
      const firedAt = new Date().toISOString();
      const entry = this.agents.get(agentName);
      if (!entry?.checker) {
        throw new Error(`agent "${agentName}" not in registry / no fast-checker — cannot queue cron "${cron.name}"`);
      }
      const cronDeliveryV2Enabled =
        entry.process.getConfig?.().cron_delivery_v2_enabled === true;
      const injectionBody = `[CRON FIRED ${firedAt}] ${cron.name}: ${prompt}`;
      const injection = cronDeliveryV2Enabled
        ? `${injectionBody.replace(/(?:\r?\n)+$/, '')}\n`
        : injectionBody;
      // Route through the agent's FastChecker durable cron queue rather than a direct
      // PTY inject. Crons are background traffic: the queue holds them while the agent
      // is mid-turn, re-queues if delivery defers, and delivers when idle. This fixes
      // the same-instant collision where two crons firing together (e.g. a */30
      // watchdog at :00 + a weekly cron at :00) dropped the second prompt, because the
      // old direct inject had no hold/re-queue (atlas, task_1782126296924).
      const persisted = entry.checker.queueCronMessage(injection, {
        requireDurable: cronDeliveryV2Enabled,
      });
      if (cronDeliveryV2Enabled && !persisted) {
        throw new Error(
          `failed to persist cron prompt for agent "${agentName}" (cron "${cron.name}")`,
        );
      }
    };

    const scheduler = new CronScheduler({
      agentName,
      onFire,
      logger: (msg) => console.log(`[daemon] ${msg}`),
    });

    scheduler.start();
    this.cronSchedulers.set(agentName, scheduler);

    const count = scheduler.getNextFireTimes().length;
    console.log(`[daemon] Loaded ${count} external cron(s) for agent "${agentName}" from crons.json`);
  }

  /**
   * Get status of all workers (running + recently completed).
   */
  listWorkers(): WorkerStatus[] {
    return [...this.workers.values()].map(w => w.getStatus());
  }

  /**
   * Get status of a specific worker.
   */
  getWorkerStatus(name: string): WorkerStatus | null {
    return this.workers.get(name)?.getStatus() ?? null;
  }

  /**
   * Discover agents from the organization directory structure.
   *
   * BUG-043 fix: iterate over EVERY org under `frameworkRoot/orgs/*`,
   * not just `this.org`. Before this fix, a daemon started with
   * `CTX_ORG=testorg` would only discover agents in `orgs/testorg/agents/`
   * — agents in `orgs/lifeos/agents/` and `orgs/cointally/agents/` were
   * effectively invisible to the daemon and could never be auto-spawned
   * from a cold start. Multi-org installs silently half-worked.
   *
   * The returned tuple now includes an `org` field so `discoverAndStart()`
   * can pass the correct org to `startAgent()` and downstream path
   * lookups via `resolveAgentOrg()`.
   */
  private discoverAgents(): Array<{ name: string; dir: string; org: string; config: AgentConfig }> {
    const agents: Array<{ name: string; dir: string; org: string; config: AgentConfig }> = [];

    const orgsBase = join(this.frameworkRoot, 'orgs');
    if (!existsSync(orgsBase)) return agents;

    let orgNames: string[] = [];
    try {
      orgNames = readdirSync(orgsBase, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name);
    } catch {
      return agents; // unreadable orgs dir — treat as empty
    }

    for (const org of orgNames) {
      const agentsBase = join(orgsBase, org, 'agents');
      if (!existsSync(agentsBase)) continue;

      try {
        const dirs = readdirSync(agentsBase, { withFileTypes: true })
          .filter(d => d.isDirectory())
          .map(d => d.name);

        for (const name of dirs) {
          const dir = join(agentsBase, name);
          const config = this.loadAgentConfig(dir);
          agents.push({ name, dir, org, config });
        }
      } catch {
        // Ignore read errors for this org — continue scanning others
      }
    }

    return agents;
  }

  /**
   * Load agent config from config.json.
   *
   * On parse error: log a clear, operator-actionable error to stderr (file path,
   * SyntaxError message, and a 1-line offending-snippet hint when locatable) and
   * fall back to default config so the daemon does not hard-crash. Without this
   * surfacing, a trailing comma in config.json silently degrades the agent into
   * a "model not available" state because the model field is missing — see #345.
   */
  private loadAgentConfig(agentDir: string): AgentConfig {
    const configPath = join(agentDir, 'config.json');
    if (!existsSync(configPath)) return {};
    let raw: string;
    try {
      raw = readFileSync(configPath, 'utf-8');
    } catch (err) {
      console.error(`[agent-manager] config read failed: ${configPath}: ${(err as Error).message}`);
      return {};
    }
    try {
      return JSON.parse(raw);
    } catch (err) {
      const msg = (err as SyntaxError).message;
      // Best-effort line/column extraction from V8 SyntaxError messages.
      // V8 emits "Unexpected token ... in JSON at position N" — we resolve
      // N back to a 1-indexed line/column so operators can jump to the offender.
      const posMatch = /position (\d+)/.exec(msg);
      let locHint = '';
      if (posMatch) {
        const pos = Math.min(Number(posMatch[1]), raw.length);
        const before = raw.slice(0, pos);
        const line = before.split('\n').length;
        const col = pos - (before.lastIndexOf('\n') + 1) + 1;
        const offendingLine = raw.split('\n')[line - 1] || '';
        locHint = ` (line ${line}, col ${col}: \`${offendingLine.trim().slice(0, 80)}\`)`;
      }
      console.error(`[agent-manager] config.json invalid JSON: ${configPath}${locHint}: ${msg}`);
      console.error(`[agent-manager] hint: trailing commas, unquoted keys, and single quotes are common causes`);
      return {};
    }
  }
}

/**
 * Derive a human-readable reply context string from a Telegram replied-to message.
 *
 * Priority: text > caption > media type label.
 * This is exported for unit testing; call sites use it via the message handler.
 *
 * Before this fix (BUG: reply context lost for media messages): only `.text` was
 * checked, so replies to videos/photos/voice arrived as bare text with no
 * indication of what was being replied to (e.g. "This one" with zero context).
 */
export function buildReplyContext(
  replyMsg: TelegramMessage | undefined,
): string | undefined {
  if (!replyMsg) return undefined;
  if (replyMsg.text) return stripControlChars(replyMsg.text);
  if (replyMsg.caption) return stripControlChars(replyMsg.caption);
  if (replyMsg.video) return '[video]';
  if (replyMsg.video_note) return '[video note]';
  if (replyMsg.photo) return '[photo]';
  if (replyMsg.voice) return '[voice message]';
  if (replyMsg.audio) return '[audio]';
  if (replyMsg.document) return `[document: ${replyMsg.document.file_name ?? 'file'}]`;
  return undefined;
}

function telegramMessageDeliveryKey(msg: TelegramMessage, updateId?: number): string {
  if (typeof updateId === 'number') return `telegram-update:${updateId}`;
  return `telegram-message:${String(msg.chat?.id ?? '')}:${msg.message_id}`;
}

class TelegramDeliveryCommitError extends Error {
  constructor(key: string, cause?: unknown) {
    const suffix = cause === undefined ? '' : `: ${cause instanceof Error ? cause.message : String(cause)}`;
    super(`Failed to commit Telegram delivery ${key}${suffix}`);
    this.name = 'TelegramDeliveryCommitError';
  }
}

function telegramCallbackDeliveryKey(query: TelegramCallbackQuery, updateId: number): string {
  return `telegram-callback:${updateId}:${query.id}`;
}

function telegramReactionDeliveryKey(reaction: TelegramMessageReaction, updateId: number): string {
  return `telegram-reaction:${updateId}:${String(reaction.chat?.id ?? '')}:${reaction.message_id}`;
}
