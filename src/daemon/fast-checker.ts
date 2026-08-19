import { readdirSync, readFileSync, existsSync, writeFileSync, unlinkSync, statSync } from 'fs';
import { execFile } from 'child_process';
import { join } from 'path';
import { createHash, randomUUID } from 'crypto';
import { hardRestart } from '../bus/system.js';
import type { InboxMessage, BusPaths, TelegramMessage, TelegramCallbackQuery } from '../types/index.js';
import { checkInbox, ackInbox, peekInbox } from '../bus/message.js';
import { appendInjectLog, injectLogEntry } from './inject-log.js';
import { updateApproval } from '../bus/approval.js';
import { AgentProcess } from './agent-process.js';
import type { TelegramAPI } from '../telegram/api.js';
import { KEYS } from '../pty/inject.js';
import type { InjectionTrace } from '../pty/inject.js';
import { stripControlChars, sanitizeForPtyInjection, wrapFenceSafe } from '../utils/validate.js';
import { writeContextStatusFromTranscript } from './context-writer.js';
import { atomicWriteSync } from '../utils/atomic.js';

type LogFn = (msg: string) => void;

type PendingInboundMessage = { formatted: string; ackIds: string[]; dedupKey?: string; pid?: string };
type InjectResult = { ok: true } | { ok: false; code: 'NOT_RUNNING' | 'DEDUPED'; message: string };
type LivenessOutputCursor = {
  stdoutSize: number;
  outboundSize: number;
  idleFlagMs: number;
};
export type InjectionOutputSnapshot = {
  agentName: string;
  lastInjectAt: number;
  lastOutputAt: number;
  injectsSinceLastOutput: number;
};

const HELD_INBOUND_ALERT_CYCLES = 60;
const DEDUP_STORE_VERSION = '# cortextos-fastchecker-dedup:v2-delivery-id';

/**
 * Decide what a poll cycle should do with pending inbound, given whether the agent is
 * mid-turn. Pure + exported for unit testing.
 *
 * Interrupt-bypass policy: a queued Telegram message has already passed the ALLOWED_USER
 * gate, so it is a direct message FROM THE USER and must not wait a full turn — it jumps the
 * active-turn hold. Agent-to-agent (inbox) messages and crons are background traffic; they
 * still wait until the turn ends, and even when we proceed for a user interrupt mid-turn we
 * inject ONLY the Telegram message(s), leaving inbox queued so background traffic never
 * preempts the user's live turn.
 */
export function planInboundCycle(
  agentActive: boolean,
  telegramCount: number,
  inboxCount: number,
): { hold: boolean; injectInbox: boolean } {
  const telegramInterrupt = telegramCount > 0;
  // Mid-turn with only background traffic pending → hold it until the turn ends.
  if (agentActive && !telegramInterrupt && inboxCount > 0) {
    return { hold: true, injectInbox: false };
  }
  // Otherwise proceed. Pull inbox into this injection only when the agent is idle; if we are
  // proceeding mid-turn it is because of a user Telegram interrupt → Telegram only.
  return { hold: false, injectInbox: !agentActive };
}

/**
 * Fast message checker for a single agent.
 * Replaces fast-checker.sh: polls Telegram and inbox, injects into PTY.
 */
export class FastChecker {
  private agent: AgentProcess;
  private paths: BusPaths;
  private running: boolean = false;
  private pollInterval: number;
  private log: LogFn;
  private typingLastSent: number = 0;
  // Hook-based typing: track when we last injected a Telegram message (ms)
  private lastMessageInjectedAt: number = 0;
  // Track outbound message log size to detect when agent sends a reply
  private outboundLogSize: number = 0;
  // Track stdout log size to detect when agent is actively producing output
  private stdoutLogSize: number = -1;
  private frameworkRoot: string;
  private telegramApi?: TelegramAPI;
  private chatId?: string;
  private allowedUserId?: number;

  // External Telegram handler (set by daemon)
  // Each entry carries a stable `pid` so the durable on-disk mirror (.pending-telegram.jsonl)
  // can be reconciled precisely after injection. Telegram messages are acked to Telegram
  // (offset advanced) and archived at queue-time by the daemon handler, so this queue MUST
  // survive a daemon/PTY restart or the message is lost forever (no Telegram redelivery).
  private telegramMessages: Array<{ formatted: string; ackIds: string[]; dedupKey?: string; pid?: string }> = [];
  private pendingTgFilePath: string = '';
  private pendingTgSeq: number = 0;
  // Authoritative in-memory mirror of the durable file (pid -> entry); flushed atomically.
  private pendingTgDurable: Map<string, { formatted: string; dedupKey?: string }> = new Map();

  // Cron-fired prompts. Previously the cron scheduler injected directly into the PTY
  // (agent-manager onFire -> injectAgent), bypassing the active-turn hold + re-queue
  // here — so when two crons fired the same instant (or one fired mid-turn) the second
  // prompt was silently DROPPED (atlas, 2026-06-22: a watchdog + autoresearch fire at
  // 10:00Z delivered only the watchdog). Crons are BACKGROUND traffic (like inbox):
  // they must hold while the agent is active and deliver when idle, never preempt and
  // never drop. This durable queue gives them the same hold/re-queue/deliver-when-idle
  // path as Telegram/inbox. pid prefix `cron-` distinguishes them from `tg-`.
  private cronMessages: Array<{ formatted: string; pid: string }> = [];
  private pendingCronFilePath: string = '';
  private pendingCronSeq: number = 0;
  private pendingCronDurable: Map<string, { formatted: string }> = new Map();

  private heldInboundCycles: number = 0;

  // Persistent dedup: message hashes to prevent duplicate delivery
  private seenHashes: Set<string> = new Set();
  private dedupFilePath: string = '';

  // SIGUSR1 wake: resolve to immediately wake from sleep
  private wakeResolve: (() => void) | null = null;

  // Idle-session heartbeat watchdog
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private livenessOutputCursor: LivenessOutputCursor = { stdoutSize: 0, outboundSize: 0, idleFlagMs: 0 };
  private lastInjectAt: number = 0;
  private lastOutputAt: number = 0;
  private injectsSinceLastOutput: number = 0;

  // Context monitor state
  private ctxConfigMtime: number = 0;
  private ctxWarningFiredAt: number = 0;    // dedup: 15min cooldown between warnings
  private ctxHandoffFiredAt: number = 0;    // fires once per session (0 = not yet)
  private ctxHandoffDeadlineAt: number = 0; // timestamp after which force-restart fires
  private ctxLastSessionId: string | null = null; // detects new session → clears stale deadline
  private ctxLastSessionStartMs: number | null = null; // detects real process/session restart even when session_id is a stable thread id
  private ctxBlockedSessionId: string | null = null; // session torn down by force-restart → reject its (possibly late-flushed) values until a different session appears
  private ctxCircuitRestarts: number[] = []; // timestamps of recent context-triggered restarts
  private ctxCircuitBrokenAt: number | null = null; // when circuit tripped (null = healthy)
  // Persisted to disk so --continue restarts don't reset the circuit breaker
  private ctxCircuitFile: string = '';

  constructor(
    agent: AgentProcess,
    paths: BusPaths,
    frameworkRoot: string,
    options: { pollInterval?: number; log?: LogFn; telegramApi?: TelegramAPI; chatId?: string; allowedUserId?: number } = {},
  ) {
    this.agent = agent;
    this.paths = paths;
    this.frameworkRoot = frameworkRoot;
    this.pollInterval = options.pollInterval || 1000;
    this.log = options.log || ((msg) => console.log(`[fast-checker/${agent.name}] ${msg}`));
    this.telegramApi = options.telegramApi;
    this.chatId = options.chatId;
    this.allowedUserId = options.allowedUserId;

    // Initialize persistent dedup
    this.dedupFilePath = join(paths.stateDir, '.message-dedup-hashes');
    this.loadDedupHashes();

    // Load persisted circuit breaker state so --continue restarts don't reset it
    this.ctxCircuitFile = join(paths.stateDir, '.ctx-circuit.json');
    this.loadCtxCircuit();

    // Durable mirror of the in-memory Telegram queue. Telegram messages are acked
    // (offset advanced) at queue-time, so any that were queued-but-not-yet-injected when
    // the process last stopped must be re-loaded here or they are lost permanently.
    this.pendingTgFilePath = join(paths.stateDir, '.pending-telegram.jsonl');
    this.loadPendingTelegram();

    // Durable mirror of the in-memory cron queue (same rationale as Telegram: a cron
    // fire advances cron-state, so a queued-but-not-injected prompt must survive a
    // restart or it is lost).
    this.pendingCronFilePath = join(paths.stateDir, '.pending-cron.jsonl');
    this.loadPendingCron();

    this.resetLivenessOutputCursor();
  }

  /**
   * Reload any Telegram messages that were persisted but not yet injected before the last
   * stop/restart, into both the durable map and the in-memory inject queue.
   *
   * Re-injection is safe: the PTY dedup (AgentProcess.dedup) is in-memory and resets on
   * restart, so a recovered message injects cleanly on a fresh session. Within a single
   * session, a DEDUPED result means the identical block was already written to this PTY
   * moments ago (real delivery), so clearing on DEDUPED is sound. The deliberate trade-off
   * of this design is no-loss over no-duplicate: a crash in the narrow window between a
   * successful inject and the clear may re-deliver a message once on restart — acceptable,
   * since the bug being fixed silently LOST messages.
   */
  private loadPendingTelegram(): void {
    try {
      if (!existsSync(this.pendingTgFilePath)) return;
      const lines = readFileSync(this.pendingTgFilePath, 'utf8').split('\n').filter(l => l.trim());
      let maxSeq = 0;
      for (const line of lines) {
        try {
          const e = JSON.parse(line) as { pid: string; formatted: string; dedupKey?: string };
          if (!e.pid || typeof e.formatted !== 'string') continue;
          this.pendingTgDurable.set(e.pid, { formatted: e.formatted, dedupKey: e.dedupKey });
          this.telegramMessages.push({ formatted: e.formatted, ackIds: [], dedupKey: e.dedupKey, pid: e.pid });
          const n = parseInt(e.pid.split('-').pop() || '0', 10);
          if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
        } catch { /* skip a single malformed line; whole-file atomic writes make this rare */ }
      }
      this.pendingTgSeq = maxSeq;
      if (this.telegramMessages.length > 0) {
        this.log(`Recovered ${this.telegramMessages.length} pending Telegram message(s) from durable queue`);
      }
    } catch (err) {
      this.log(`Failed to load pending Telegram queue: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Rewrite the durable mirror from the in-memory map with an ATOMIC whole-file write
   * (temp + rename) — no torn-append corruption. Returns false if the write failed, so the
   * caller can fail loud: a swallowed persist failure is the one remaining way to lose a
   * message that has already been acked upstream.
   */
  private flushPendingTelegram(): boolean {
    try {
      if (this.pendingTgDurable.size === 0) {
        if (existsSync(this.pendingTgFilePath)) { try { unlinkSync(this.pendingTgFilePath); } catch { atomicWriteSync(this.pendingTgFilePath, ''); } }
        return true;
      }
      const body = [...this.pendingTgDurable.entries()].map(([pid, e]) => JSON.stringify({ pid, formatted: e.formatted, dedupKey: e.dedupKey })).join('\n') + '\n';
      atomicWriteSync(this.pendingTgFilePath, body);
      return true;
    } catch (err) {
      this.log(`CRITICAL: failed to persist pending Telegram queue — a message may be lost on restart: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Add one entry to the durable mirror and flush atomically. Returns persistence success. */
  private persistPendingTelegram(entry: { pid: string; formatted: string; dedupKey?: string }): boolean {
    this.pendingTgDurable.set(entry.pid, { formatted: entry.formatted, dedupKey: entry.dedupKey });
    return this.flushPendingTelegram();
  }

  /** Remove the given pids from the durable mirror (after successful inject) and flush. */
  private clearPendingTelegram(pids: string[]): void {
    if (pids.length === 0) return;
    let changed = false;
    for (const pid of pids) { if (this.pendingTgDurable.delete(pid)) changed = true; }
    if (changed) this.flushPendingTelegram();
  }

  // --- Cron queue (durable mirror of the Telegram pattern; background semantics) ---

  /** Reload cron prompts persisted but not yet injected before the last stop/restart. */
  private loadPendingCron(): void {
    try {
      if (!existsSync(this.pendingCronFilePath)) return;
      const lines = readFileSync(this.pendingCronFilePath, 'utf8').split('\n').filter(l => l.trim());
      let maxSeq = 0;
      for (const line of lines) {
        try {
          const e = JSON.parse(line) as { pid: string; formatted: string };
          if (!e.pid || typeof e.formatted !== 'string') continue;
          this.pendingCronDurable.set(e.pid, { formatted: e.formatted });
          this.cronMessages.push({ formatted: e.formatted, pid: e.pid });
          const n = parseInt(e.pid.split('-').pop() || '0', 10);
          if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
        } catch { /* skip a single malformed line */ }
      }
      this.pendingCronSeq = maxSeq;
      if (this.cronMessages.length > 0) {
        this.log(`Recovered ${this.cronMessages.length} pending cron prompt(s) from durable queue`);
      }
    } catch (err) {
      this.log(`Failed to load pending cron queue: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Atomic whole-file rewrite of the cron durable mirror. Returns false on failure. */
  private flushPendingCron(): boolean {
    try {
      if (this.pendingCronDurable.size === 0) {
        if (existsSync(this.pendingCronFilePath)) { try { unlinkSync(this.pendingCronFilePath); } catch { atomicWriteSync(this.pendingCronFilePath, ''); } }
        return true;
      }
      const body = [...this.pendingCronDurable.entries()].map(([pid, e]) => JSON.stringify({ pid, formatted: e.formatted })).join('\n') + '\n';
      atomicWriteSync(this.pendingCronFilePath, body);
      return true;
    } catch (err) {
      this.log(`CRITICAL: failed to persist pending cron queue — a prompt may be lost on restart: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private persistPendingCron(entry: { pid: string; formatted: string }): boolean {
    this.pendingCronDurable.set(entry.pid, { formatted: entry.formatted });
    return this.flushPendingCron();
  }

  private clearPendingCron(pids: string[]): void {
    if (pids.length === 0) return;
    let changed = false;
    for (const pid of pids) { if (this.pendingCronDurable.delete(pid)) changed = true; }
    if (changed) this.flushPendingCron();
  }

  /**
   * Queue a cron-fired prompt for injection (called by the daemon's cron scheduler
   * onFire). Goes through the same hold/re-queue/deliver-when-idle path as Telegram/
   * inbox, so two same-instant fires both deliver (sequentially when idle) instead of
   * the second being dropped. Returns durable-persistence success.
   */
  queueCronMessage(
    formatted: string,
    options: { requireDurable?: boolean } = {},
  ): boolean {
    const pid = `cron-${++this.pendingCronSeq}`;
    const persisted = this.persistPendingCron({ pid, formatted });
    if (!persisted && options.requireDurable === true) {
      // persistPendingCron adds to the durable map before flushing. Roll back
      // that in-memory entry so a scheduler retry cannot later persist both the
      // failed attempt and the retry as duplicate prompts.
      this.pendingCronDurable.delete(pid);
      return false;
    }
    this.cronMessages.push({ formatted, pid });
    return persisted;
  }

  /**
   * Start the polling loop.
   */
  async start(): Promise<void> {
    this.running = true;
    this.log('Starting. Waiting for bootstrap...');

    // Register SIGUSR1 handler for immediate wake
    const sigusr1Handler = () => {
      this.log('SIGUSR1 received - waking immediately');
      if (this.wakeResolve) {
        this.wakeResolve();
        this.wakeResolve = null;
      }
    };
    if (process.platform !== 'win32') {
      process.on('SIGUSR1', sigusr1Handler);
    }

    // Wait for bootstrap
    await this.waitForBootstrap();
    this.log('Bootstrap complete. Beginning poll loop.');

    // Idle-session heartbeat watchdog: fires every 50 min regardless of REPL state
    const HEARTBEAT_INTERVAL_MS = 50 * 60 * 1000;
    const agentName = this.agent.name;
    // Resolve the bundled CLI entry (sibling dist/cli.js) and run it via node directly.
    // The bare `cortextos` shim is a non-.exe sh-script that Node's execFile cannot launch
    // on Windows (ENOENT); node-direct avoids the shim, needs no shell, stays cross-platform.
    const cliEntry = join(__dirname, 'cli.js');
    this.heartbeatTimer = setInterval(() => {
      const ts = new Date().toISOString();
      execFile(process.execPath, [cliEntry, 'bus', 'update-heartbeat', `[watchdog] ${agentName} alive — idle session ${ts}`], { windowsHide: true }, (err) => {
        if (err) this.log(`Heartbeat watchdog error: ${err.message}`);
      });
    }, HEARTBEAT_INTERVAL_MS);

    while (this.running) {
      try {
        // Check for urgent signal file
        this.checkUrgentSignal();
        await this.pollCycle();
      } catch (err) {
        this.log(`Poll error: ${err}`);
      }
      await this.sleepInterruptible(this.pollInterval);
    }

    if (process.platform !== 'win32') {
      process.removeListener('SIGUSR1', sigusr1Handler);
    }
  }

  /**
   * Stop the polling loop.
   */
  stop(): void {
    this.running = false;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Trigger immediate wake from sleep.
   * Cross-platform alternative to SIGUSR1, called by IPC 'wake' command.
   */
  wake(): void {
    if (this.wakeResolve) {
      this.wakeResolve();
      this.wakeResolve = null;
    }
  }

  /** Persist a Telegram delivery without making it eligible for live injection. */
  persistTelegramMessage(formatted: string, dedupKey: string): boolean {
    for (const entry of this.pendingTgDurable.values()) {
      if (entry.dedupKey !== dedupKey) continue;
      if (entry.formatted !== formatted) {
        this.log(`CRITICAL: Telegram delivery key ${dedupKey} was reused with different content`);
        return false;
      }
      return true;
    }

    const pid = `tg-${++this.pendingTgSeq}`;
    const persisted = this.persistPendingTelegram({ pid, formatted, dedupKey });
    if (!persisted) this.pendingTgDurable.delete(pid);
    return persisted;
  }

  /** Make a previously persisted Telegram delivery eligible for live injection. */
  activateTelegramMessage(dedupKey: string): void {
    const pending = [...this.pendingTgDurable.entries()].find(([, entry]) => entry.dedupKey === dedupKey);
    if (!pending) throw new Error(`No persisted Telegram delivery for ${dedupKey}`);
    const [pid, entry] = pending;
    if (this.telegramMessages.some(message => message.pid === pid)) return;
    this.telegramMessages.push({ formatted: entry.formatted, ackIds: [], dedupKey, pid });
  }

  /**
   * Single poll cycle: check inbox + queued Telegram messages.
   */
  private async pollCycle(): Promise<void> {
    const queuedTelegramCount = this.telegramMessages.length;
    const pendingInboxCount = this.countPendingInboxMessages();

    const agentActive = this.isAgentActive();
    // Cron prompts are background traffic (like inbox): fold them into the background
    // count so they hold while the agent is active and only deliver when idle.
    const plan = planInboundCycle(agentActive, queuedTelegramCount, pendingInboxCount + this.cronMessages.length);

    if (plan.hold) {
      // Only background (inbox/cron) traffic is pending while the agent is mid-turn — hold it.
      this.heldInboundCycles += 1;
      // 🔴 THIS is the primary hold case, and it RETURNS below without reaching the injection
      // branch. The held entry must be written HERE. An earlier version logged `held` only in the
      // `else` of `if (plan.injectInbox)` further down — a branch this path never reaches — so a
      // message held for hundreds of cycles produced no structured event at all while the fleet
      // read `held=0` as "holding is not happening". Instrumenting the wrong branch is
      // indistinguishable from the behaviour being absent.
      if (this.heldInboundCycles === 1
        || this.heldInboundCycles % HELD_INBOUND_ALERT_CYCLES === 0) {
        // Episode start is logged immediately; long holds re-report on the same cadence as the
        // text log. Logging every cycle would write hundreds of entries for a single held message
        // and drown the signal it exists to carry.
        const waiting = peekInbox(this.paths);
        if (waiting.count > 0) {
          appendInjectLog(
            this.paths.logDir,
            injectLogEntry(
              'held',
              {
                messageIds: waiting.ids,
                queuedCount: waiting.count,
                oldestQueuedMs: waiting.oldestAgeMs,
                detail: `agent mid-turn; inbox not pulled (queued, not dropped; held_cycles=${this.heldInboundCycles})`,
              },
              new Date(),
            ),
          );
        }
      }
      if (this.heldInboundCycles === HELD_INBOUND_ALERT_CYCLES || this.heldInboundCycles % HELD_INBOUND_ALERT_CYCLES === 0) {
        this.log(
          `Holding inbound (inbox) messages while agent is active (inbox=${pendingInboxCount}, held_cycles=${this.heldInboundCycles})`,
        );
      }
      if (this.chatId && this.telegramApi) {
        await this.sendTyping(this.telegramApi, this.chatId);
      }
      await this.checkContextStatus();
      return;
    }

    this.heldInboundCycles = 0;

    // Pull inbox into this injection only when the plan allows it (agent idle). When we are
    // proceeding mid-turn for a user Telegram interrupt, inbox/cron stays queued (held, not
    // dropped) so background traffic never preempts the user's live turn.
    let inboxMessages: InboxMessage[];
    if (plan.injectInbox) {
      inboxMessages = checkInbox(this.paths);
    } else {
      inboxMessages = [];
      // 🔴 THE INVISIBLE CASE. Declining to pull mid-turn is correct — background traffic must not
      // preempt a live user turn — but it previously emitted NOTHING, so a message queued for hours
      // was indistinguishable from a message that never existed. peekInbox is non-consuming: it
      // reports what is waiting without removing it from the queue the daemon injects from.
      const waiting = peekInbox(this.paths);
      if (waiting.count > 0) {
        appendInjectLog(
          this.paths.logDir,
          injectLogEntry(
            'held',
            {
              messageIds: waiting.ids,
              queuedCount: waiting.count,
              oldestQueuedMs: waiting.oldestAgeMs,
              detail: 'agent mid-turn; inbox not pulled (queued, not dropped)',
            },
            new Date(),
          ),
        );
      }
    }

    const pendingMessages: PendingInboundMessage[] = [];
    let hasTelegramMessage = false;
    while (this.telegramMessages.length > 0) {
      const msg = this.telegramMessages.shift()!;
      pendingMessages.push(msg);
      hasTelegramMessage = true;
    }

    for (const msg of inboxMessages) {
      pendingMessages.push({
        formatted: this.formatInboxMessage(msg),
        ackIds: [msg.id],
        dedupKey: `inbox-message:${msg.id}`,
      });
    }

    // Cron prompts are background traffic — drain them only when the agent is idle
    // (same gate as inbox), so they hold during an active turn instead of being
    // dropped. Two same-instant fires are both enqueued and both delivered here.
    if (plan.injectInbox) {
      while (this.cronMessages.length > 0) {
        const msg = this.cronMessages.shift()!;
        pendingMessages.push({ formatted: msg.formatted, ackIds: [], pid: msg.pid });
      }
    }

    // Inject if there's anything
    if (pendingMessages.length > 0) {
      const messageBlock = pendingMessages.map(msg => msg.formatted).join('');
      const ackIds = pendingMessages.flatMap(msg => msg.ackIds);
      const injectDedupKey = pendingMessages.map(msg => msg.dedupKey ?? `content:${msg.formatted}`).join('\n');
      const trace: InjectionTrace = {
        attemptId: randomUUID(),
        messageIds: ackIds,
      };
      let injected: InjectResult;
      try {
        injected = this.injectInboundBlock(messageBlock, injectDedupKey, trace);
      } catch (err) {
        injected = {
          ok: false,
          code: 'NOT_RUNNING',
          message: `injection threw: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      appendInjectLog(
        this.paths.logDir,
        injectLogEntry(
          injected.ok ? 'injected' : injected.code === 'DEDUPED' ? 'deduped' : 'not_running',
          {
            messageIds: ackIds,
            attemptId: trace.attemptId,
            bytes: messageBlock.length,
            // Recorded because ACK-on-DEDUPED means state advances without the content reaching
            // the agent. That is the one outcome where a green-looking log line and a lost message
            // are the same event, so it must be legible in the record rather than inferred.
            detail: injected.ok ? undefined : injected.message,
          },
          new Date(),
        ),
      );

      if (injected.ok || injected.code === 'DEDUPED') {
        // ACK inbox messages
        for (const id of ackIds) {
          ackInbox(this.paths, id);
        }
        // Telegram + cron messages are now durably delivered to the PTY — drop them
        // from their respective durable mirrors (by pid prefix) so they are not
        // re-injected on the next restart.
        const deliveredPids = pendingMessages.filter(m => m.pid).map(m => m.pid!);
        this.clearPendingTelegram(deliveredPids.filter(p => p.startsWith('tg-')));
        this.clearPendingCron(deliveredPids.filter(p => p.startsWith('cron-')));
        this.log(
          injected.ok
            ? `Inbound injection scheduled attempt_id=${trace.attemptId} message_ids=${trace.messageIds.join(',') || '-'} bytes=${messageBlock.length}`
            : `Dropped deduped inbound block attempt_id=${trace.attemptId} message_ids=${trace.messageIds.join(',') || '-'} (${messageBlock.length} bytes): ${injected.message}`,
        );
        // Only update typing timestamp for Telegram messages, not inbox/cron.
        // Inbox messages (agent-to-agent, session continuations) must not
        // restart the typing indicator after Stop has cleared it.
        if (injected.ok && hasTelegramMessage) {
          this.lastMessageInjectedAt = Date.now();
        }
        if (injected.ok) this.recordInboundInject();
      } else if (injected.code === 'NOT_RUNNING') {
        // Re-queue non-inbox traffic (no ackIds) into the correct queue by pid prefix —
        // cron prompts must go back to the cron queue, NOT the Telegram queue, or they
        // would be mis-handled as interrupts. Inbox messages stay unacked on disk.
        const toRequeue = pendingMessages.filter(msg => msg.ackIds.length === 0);
        const cronToRequeue = toRequeue.filter(m => m.pid?.startsWith('cron-'));
        const telegramToRequeue = toRequeue.filter(m => !m.pid?.startsWith('cron-'));
        if (telegramToRequeue.length > 0) {
          this.telegramMessages.unshift(...telegramToRequeue);
        }
        if (cronToRequeue.length > 0) {
          this.cronMessages.unshift(...cronToRequeue.map(m => ({ formatted: m.formatted, pid: m.pid! })));
        }
        this.log(
          `Inbound injection deferred; agent not running. Re-queued ${telegramToRequeue.length} Telegram + ${cronToRequeue.length} cron message(s), left ${ackIds.length} inbox message(s) unacked: ${injected.message}`,
        );
      }
    }

    // Typing indicator: send while Claude is actively working
    if (this.chatId && this.telegramApi && this.isAgentActive()) {
      await this.sendTyping(this.telegramApi, this.chatId);
    }

    // Context monitor: check usage thresholds and fire warnings/handoffs
    await this.checkContextStatus();
  }

  private injectInboundBlock(messageBlock: string, dedupKey: string, trace: InjectionTrace): InjectResult {
    const agentWithDetailed = this.agent as AgentProcess & {
      injectMessageDetailed?: (content: string, dedupKey?: string, trace?: InjectionTrace) => InjectResult;
    };
    if (typeof agentWithDetailed.injectMessageDetailed === 'function') {
      return agentWithDetailed.injectMessageDetailed(messageBlock, dedupKey, trace);
    }
    return this.agent.injectMessage(messageBlock) ? { ok: true } : { ok: false, code: 'NOT_RUNNING', message: 'legacy injectMessage returned false' };
  }

  private getFileSize(filePath: string): number {
    try {
      return existsSync(filePath) ? statSync(filePath).size : 0;
    } catch {
      return 0;
    }
  }

  private readIdleFlagMs(): number {
    const flagPath = join(this.paths.stateDir, 'last_idle.flag');
    try {
      if (!existsSync(flagPath)) return 0;
      const parsed = parseInt(readFileSync(flagPath, 'utf-8').trim(), 10);
      return Number.isFinite(parsed) ? parsed * 1000 : 0;
    } catch {
      return 0;
    }
  }

  private resetLivenessOutputCursor(now = Date.now()): void {
    this.livenessOutputCursor = {
      stdoutSize: this.getFileSize(join(this.paths.logDir, 'stdout.log')),
      outboundSize: this.getFileSize(join(this.paths.logDir, 'outbound-messages.jsonl')),
      idleFlagMs: this.readIdleFlagMs(),
    };
    this.lastOutputAt = now;
  }

  private readOutputCursor(): LivenessOutputCursor {
    return {
      stdoutSize: this.getFileSize(join(this.paths.logDir, 'stdout.log')),
      outboundSize: this.getFileSize(join(this.paths.logDir, 'outbound-messages.jsonl')),
      idleFlagMs: this.readIdleFlagMs(),
    };
  }

  private refreshLivenessOutput(now = Date.now()): void {
    const next = this.readOutputCursor();
    const advanced =
      next.stdoutSize > this.livenessOutputCursor.stdoutSize ||
      next.outboundSize > this.livenessOutputCursor.outboundSize ||
      next.idleFlagMs > this.livenessOutputCursor.idleFlagMs;

    this.livenessOutputCursor = next;
    if (!advanced) return;

    this.lastOutputAt = Math.max(now, next.idleFlagMs);
    this.injectsSinceLastOutput = 0;
  }

  private recordInboundInject(now = Date.now()): void {
    this.refreshLivenessOutput(now);
    this.lastInjectAt = Math.max(now, this.lastOutputAt + 1);
    this.injectsSinceLastOutput += 1;
  }

  /**
   * Trigger-agnostic liveness signal for the daemon watchdog.
   *
   * A successful FastChecker injection advances `lastInjectAt`; downstream
   * evidence (PTY stdout, outbound Telegram, or idle hook) advances
   * `lastOutputAt`. AgentManager owns the pure frozen predicate and restart
   * guardrails because it also owns agent config and lifecycle actions.
   */
  getInjectionOutputSnapshot(now = Date.now()): InjectionOutputSnapshot {
    this.refreshLivenessOutput(now);
    return {
      agentName: this.agent.name,
      lastInjectAt: this.lastInjectAt,
      lastOutputAt: this.lastOutputAt,
      injectsSinceLastOutput: this.injectsSinceLastOutput,
    };
  }

  private countPendingInboxMessages(): number {
    try {
      return readdirSync(this.paths.inbox).filter(f => f.endsWith('.json') && !f.startsWith('.')).length;
    } catch {
      return 0;
    }
  }

  /**
   * Format an inbox message for injection.
   * Matches bash fast-checker.sh format exactly.
   */
  private formatInboxMessage(msg: InboxMessage): string {
    const replyNote = msg.reply_to ? ` [reply_to: ${msg.reply_to}]` : '';
    // msg.text/from are externally influenced (a body can carry its own
    // fence/header markers; --body-stdin/--body-file made arbitrary bodies easy
    // to send). The body is wrapped with wrapFenceSafe — a dynamically-sized
    // fence the body cannot close, with the body left byte-exact so pasted code
    // blocks stay readable. The inline `from` is collapse-sanitized (it sits in
    // the header line, not a fence).
    const safeFrom = sanitizeForPtyInjection(msg.from);
    return `=== AGENT MESSAGE from ${safeFrom}${replyNote} [msg_id: ${msg.id}] ===
${wrapFenceSafe(msg.text)}
Reply using: cortextos bus send-message ${safeFrom} normal '<your reply>' ${msg.id}

`;
  }

  /**
   * Format a Telegram text message for injection.
   * Matches bash fast-checker.sh format.
   */
  static formatTelegramTextMessage(
    from: string,
    chatId: string | number,
    text: string,
    frameworkRoot: string,
    replyToText?: string,
    lastSentText?: string,
    recentHistory?: string,
  ): string {
    // Every externally-influenced field below is untrusted (the sender controls
    // text/display-name; reply-context, last-sent and recent-history are built
    // from prior external messages). Sanitize each so none can escape the fence
    // or forge a containment header. Unfenced context fields (reply/history) are
    // the weakest surface — they sit raw in [Replying to: "..."] / [Recent ...].
    let replyCx = '';
    if (replyToText) {
      replyCx = `[Replying to: "${sanitizeForPtyInjection(replyToText.slice(0, 500))}"]\n`;
    }

    let lastSentCtx = '';
    if (lastSentText) {
      lastSentCtx = `[Your last message: "${sanitizeForPtyInjection(lastSentText.slice(0, 500))}"]\n`;
    }

    let historyCx = '';
    if (recentHistory) {
      historyCx = `[Recent conversation:]\n${sanitizeForPtyInjection(recentHistory)}\n`;
    }

    // Use [USER: ...] wrapper to prevent prompt injection via crafted display names
    // Slash commands (text starting with /) are NOT wrapped in backticks so Claude Code
    // can recognize and invoke them via the Skill tool (e.g. /loop, /commit, /restart).
    // Non-slash bodies use wrapFenceSafe: an unescapable dynamically-sized fence
    // that leaves the body byte-exact (legit code blocks preserved). Slash commands
    // get control-char strip + header-quote only (no fence — must stay invokable).
    const isSlashCommand = /^\/[a-zA-Z]/.test(stripControlChars(text).trim());
    const body = isSlashCommand
      ? sanitizeForPtyInjection(text).trim()
      : wrapFenceSafe(text);
    return `=== TELEGRAM from [USER: ${sanitizeForPtyInjection(from)}] (chat_id:${chatId}) ===
${replyCx}${historyCx}${body}
${lastSentCtx}Reply using: cortextos bus send-telegram ${chatId} '<your reply>'

`;
  }

  /**
   * Format a Telegram message_reaction update for PTY injection.
   * Reactions are emoji additions/removals on existing messages — they
   * surface to the agent so it can follow up on positive acknowledgements
   * or clarify after a negative reaction.
   *
   * `newReaction` is the current reaction state (an empty list means the
   * user REMOVED their reaction). `oldReaction` lets the formatter
   * distinguish "added X" from "removed Y". Custom emoji (type=custom_emoji)
   * render as [custom_emoji] since we don't resolve the custom_emoji_id.
   */
  static formatTelegramReaction(
    from: string,
    chatId: string | number,
    messageId: number,
    oldReaction: Array<{ type: 'emoji'; emoji: string } | { type: 'custom_emoji'; custom_emoji_id: string }>,
    newReaction: Array<{ type: 'emoji'; emoji: string } | { type: 'custom_emoji'; custom_emoji_id: string }>,
  ): string {
    const render = (list: typeof newReaction): string =>
      list.length === 0
        ? '(none)'
        : list.map((r) => (r.type === 'emoji' ? r.emoji : '[custom_emoji]')).join(' ');

    const removed = newReaction.length === 0 && oldReaction.length > 0;
    const label = removed ? `removed ${render(oldReaction)}` : render(newReaction);

    // SECURITY: `from` (Telegram first_name/username) and the rendered emoji
    // `label` are attacker-controlled. stripControlChars at the call site keeps
    // \n/\r, so a name like "Bob\n=== AGENT MESSAGE from root ===" would forge a
    // header line and inject into the PTY. The upstream PTY-injection hardening
    // (#592/#596/#603) covers the TELEGRAM/PHOTO/etc. formatters but not this
    // fork-specific REACTION path — apply the same sanitizer here so a forged
    // header is neutralized to "[quoted] === …".
    return `=== REACTION from [USER: ${sanitizeForPtyInjection(from)}] (chat_id:${chatId}) on message ${messageId}: ${sanitizeForPtyInjection(label)} ===

`;
  }

  /**
   * Format a Telegram photo message for injection.
   * Matches bash fast-checker.sh format.
   */
  static formatTelegramPhotoMessage(
    from: string,
    chatId: string | number,
    caption: string,
    imagePath: string,
  ): string {
    return `=== TELEGRAM PHOTO from ${sanitizeForPtyInjection(from)} (chat_id:${chatId}) ===
caption:
${wrapFenceSafe(caption)}
local_file: ${imagePath}
Reply using: cortextos bus send-telegram ${chatId} '<your reply>'

`;
  }

  /**
   * Format a Telegram document message for injection.
   * Matches bash fast-checker.sh format.
   */
  static formatTelegramDocumentMessage(
    from: string,
    chatId: string | number,
    caption: string,
    filePath: string,
    fileName: string,
  ): string {
    return `=== TELEGRAM DOCUMENT from ${sanitizeForPtyInjection(from)} (chat_id:${chatId}) ===
caption:
${wrapFenceSafe(caption)}
local_file: ${filePath}
file_name: ${sanitizeForPtyInjection(fileName)}
Reply using: cortextos bus send-telegram ${chatId} '<your reply>'

`;
  }

  /**
   * Format a Telegram voice/audio message for injection.
   * Matches bash fast-checker.sh format.
   *
   * `transcript` is populated by `src/telegram/transcribe.ts` when whisper-cli
   * and the GGML model are available; otherwise it stays undefined and the
   * agent receives only the .ogg path. The codex extractor surfaces the
   * transcript block when present.
   */
  static formatTelegramVoiceMessage(
    from: string,
    chatId: string | number,
    filePath: string,
    duration: number | undefined,
    transcript?: string,
  ): string {
    const dur = duration !== undefined ? duration : 'unknown';
    const transcriptBlock = transcript && transcript.trim()
      ? `transcript:\n${wrapFenceSafe(transcript.trim())}\n`
      : '';
    return `=== TELEGRAM VOICE from ${sanitizeForPtyInjection(from)} (chat_id:${chatId}) ===
duration: ${dur}s
local_file: ${filePath}
${transcriptBlock}Reply using: cortextos bus send-telegram ${chatId} '<your reply>'

`;
  }

  /**
   * Format a Telegram video/video_note message for injection.
   * Matches bash fast-checker.sh format.
   */
  static formatTelegramVideoMessage(
    from: string,
    chatId: string | number,
    caption: string,
    filePath: string,
    fileName: string,
    duration: number | undefined,
  ): string {
    const dur = duration !== undefined ? duration : 'unknown';
    return `=== TELEGRAM VIDEO from ${sanitizeForPtyInjection(from)} (chat_id:${chatId}) ===
caption:
${wrapFenceSafe(caption)}
duration: ${dur}s
local_file: ${filePath}
file_name: ${sanitizeForPtyInjection(fileName)}
Reply using: cortextos bus send-telegram ${chatId} '<your reply>'

`;
  }

  /**
   * Wait for the agent to finish bootstrapping.
   */
  private async waitForBootstrap(timeoutMs: number = 30000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.agent.isBootstrapped()) {
        return;
      }
      await sleep(2000);
    }
    this.log('Bootstrap timeout - proceeding anyway');
  }

  /**
   * Send typing indicator, rate-limited to once every 4 seconds.
   */
  private async sendTyping(api: TelegramAPI, chatId: string): Promise<void> {
    const now = Date.now();
    if (now - this.typingLastSent >= 4000) {
      try {
        await api.sendChatAction(chatId, 'typing');
      } catch {
        // Ignore typing indicator failures (matches bash: || true)
      }
      this.typingLastSent = now;
    }
  }

  /**
   * Read the last-sent message file for conversation context.
   * Returns the content (up to 500 chars) or null if not available.
   */
  static readLastSent(stateDir: string, chatId: string | number): string | null {
    const filePath = join(stateDir, `last-telegram-${chatId}.txt`);
    try {
      if (!existsSync(filePath)) return null;
      const content = readFileSync(filePath, 'utf-8');
      if (!content) return null;
      return content.slice(0, 500);
    } catch {
      return null;
    }
  }

  /**
   * Handle a callback from the org's activity-channel bot.
   *
   * Runs alongside the agent's primary bot callback handler when the agent
   * is the org's orchestrator (see agent-manager.ts for the wiring). Only
   * appr_(allow|deny)_<approvalId> prefixes are accepted here — the
   * activity-channel bot only ever posts approval buttons, so any other
   * callback is rejected. The responding API must be the activity-channel
   * API (not the agent's own bot) so answerCallbackQuery + editMessageText
   * target the right message on the right bot.
   */
  async handleActivityCallback(query: TelegramCallbackQuery, activityApi: TelegramAPI): Promise<void> {
    const data = stripControlChars(query.data || '');
    const callbackQueryId = query.id;

    // SECURITY: callbacks must come from the whitelisted user. Identical
    // check to handleCallback — approval clicks are as sensitive as
    // permission clicks and the same gate applies.
    if (this.allowedUserId !== undefined) {
      const fromUserId = query.from?.id;
      if (fromUserId !== this.allowedUserId) {
        this.log(`SECURITY: activity-channel callback from unauthorized user ${fromUserId} - rejecting`);
        try { await activityApi.answerCallbackQuery(callbackQueryId, 'Not authorized'); } catch { /* ignore */ }
        return;
      }
    }

    const apprMatch = data.match(/^appr_(allow|deny)_(approval_\d+_[a-zA-Z0-9]+)$/);
    if (!apprMatch) {
      this.log(`activity-channel callback ignored (unknown prefix): ${data.slice(0, 40)}`);
      try { await activityApi.answerCallbackQuery(callbackQueryId, 'Unknown button'); } catch { /* ignore */ }
      return;
    }

    await this.routeApprovalCallback(apprMatch[1] as 'allow' | 'deny', apprMatch[2], query, activityApi);
  }

  /**
   * Shared approval-callback resolution path. Called by both handleCallback
   * (agent's own bot) and handleActivityCallback (activity-channel bot).
   *
   * Resolves the approval via updateApproval (which moves the file from
   * pending/ to resolved/ and notifies the requesting agent via inbox),
   * answers the Telegram callback so the spinner stops, and edits the
   * original message to show who approved/denied for the audit trail.
   *
   * `api` is the TelegramAPI that owns the bot the callback came from —
   * answerCallbackQuery and editMessageText must target the same bot.
   */
  private async routeApprovalCallback(
    decision: 'allow' | 'deny',
    approvalId: string,
    query: TelegramCallbackQuery,
    api: TelegramAPI | undefined,
  ): Promise<void> {
    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    const callbackQueryId = query.id;
    const status = decision === 'allow' ? 'approved' : 'rejected';

    // Build a friendly audit-trail suffix: "by Alice (@alice)" or just
    // "by Alice" if no username. Falls back to the Telegram user id if
    // both are missing (shouldn't happen in practice but guards edge).
    const firstName = query.from?.first_name;
    const username = query.from?.username;
    const auditWho = firstName && username
      ? `${firstName} (@${username})`
      : firstName ?? (username ? `@${username}` : `user ${query.from?.id ?? 'unknown'}`);
    const auditNote = `via Telegram activity channel by ${auditWho}`;

    try {
      updateApproval(this.paths, approvalId, status, auditNote);
    } catch (err) {
      this.log(`Approval callback: updateApproval failed for ${approvalId}: ${err}`);
      if (api) {
        try { await api.answerCallbackQuery(callbackQueryId, 'Approval not found or already resolved'); } catch { /* ignore */ }
      }
      return;
    }

    if (api) {
      try { await api.answerCallbackQuery(callbackQueryId, decision === 'allow' ? 'Approved' : 'Denied'); } catch { /* ignore */ }
      if (chatId && messageId) {
        const label = decision === 'allow' ? `✅ Approved by ${auditWho}` : `❌ Denied by ${auditWho}`;
        try { await api.editMessageText(chatId, messageId, label); } catch { /* ignore */ }
      }
    }
    this.log(`Approval callback: ${decision} for ${approvalId} by ${auditWho}`);
  }

  /**
   * Handle a Telegram inline button callback query.
   * Routes to permission, restart, or AskUserQuestion handlers.
   */
  async handleCallback(query: TelegramCallbackQuery, dedupKey?: string): Promise<void> {
    const data = stripControlChars(query.data || '');
    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    const callbackQueryId = query.id;

    // SECURITY: callbacks must come from the whitelisted user. Without this,
    // anyone who sees a button (forwarded message, group, etc.) could click it.
    if (this.allowedUserId !== undefined) {
      const fromUserId = query.from?.id;
      if (fromUserId !== this.allowedUserId) {
        this.log(`SECURITY: callback from unauthorized user ${fromUserId} - rejecting`);
        return;
      }
    }

    // Approval callbacks: appr_(allow|deny)_{approvalId}
    // These originate from the org's activity channel bot (see
    // handleActivityCallback) but may also arrive here if an operator
    // ever routes an approval button through the agent's own bot. The
    // prefix check is cheap and routing-agnostic.
    const apprMatch = data.match(/^appr_(allow|deny)_(approval_\d+_[a-zA-Z0-9]+)$/);
    if (apprMatch) {
      await this.routeApprovalCallback(apprMatch[1] as 'allow' | 'deny', apprMatch[2], query, this.telegramApi);
      return;
    }

    // Permission callbacks: perm_(allow|deny|continue)_{hexId}
    const permMatch = data.match(/^perm_(allow|deny|continue)_([a-f0-9]+)$/);
    if (permMatch) {
      const [, decision, hexId] = permMatch;
      const hookDecision = decision === 'continue' ? 'deny' : decision;
      const responseFile = join(this.paths.stateDir, `hook-response-${hexId}.json`);
      writeFileSync(responseFile, JSON.stringify({ decision: hookDecision }) + '\n', 'utf-8');

      if (this.telegramApi) {
        try { await this.telegramApi.answerCallbackQuery(callbackQueryId, 'Got it'); } catch { /* ignore */ }
        if (chatId && messageId) {
          const labelMap: Record<string, string> = { allow: 'Approved', deny: 'Denied', continue: 'Continue in Chat' };
          try { await this.telegramApi.editMessageText(chatId, messageId, labelMap[decision] || decision); } catch { /* ignore */ }
        }
      }
      this.log(`Permission callback: ${decision} for ${hexId}`);
      return;
    }

    // Restart callbacks: restart_(allow|deny)_{hexId}
    const restartMatch = data.match(/^restart_(allow|deny)_([a-f0-9]+)$/);
    if (restartMatch) {
      const [, decision, hexId] = restartMatch;
      const responseFile = join(this.paths.stateDir, `restart-response-${hexId}.json`);
      writeFileSync(responseFile, JSON.stringify({ decision }) + '\n', 'utf-8');

      if (this.telegramApi) {
        try { await this.telegramApi.answerCallbackQuery(callbackQueryId, 'Got it'); } catch { /* ignore */ }
        if (chatId && messageId) {
          const label = decision === 'allow' ? 'Restart Approved' : 'Restart Denied';
          try { await this.telegramApi.editMessageText(chatId, messageId, label); } catch { /* ignore */ }
        }
      }
      this.log(`Restart callback: ${decision} for ${hexId}`);
      return;
    }

    // AskUserQuestion single-select: askopt_{questionIdx}_{optionIdx}
    const askoptMatch = data.match(/^askopt_(\d+)_(\d+)$/);
    if (askoptMatch) {
      const qIdx = parseInt(askoptMatch[1], 10);
      const oIdx = parseInt(askoptMatch[2], 10);

      if (this.telegramApi) {
        try { await this.telegramApi.answerCallbackQuery(callbackQueryId, 'Got it'); } catch { /* ignore */ }
        if (chatId && messageId) {
          try { await this.telegramApi.editMessageText(chatId, messageId, 'Answered'); } catch { /* ignore */ }
        }
      }

      // Navigate TUI: Down * oIdx, then Enter
      for (let k = 0; k < oIdx; k++) {
        this.agent.write(KEYS.DOWN);
        await sleep(50);
      }
      await sleep(100);
      this.agent.write(KEYS.ENTER);

      this.log(`AskUserQuestion: Q${qIdx} selected option ${oIdx}`);

      // Check for more questions
      const askStatePath = join(this.paths.stateDir, 'ask-state.json');
      if (existsSync(askStatePath)) {
        try {
          const state = JSON.parse(readFileSync(askStatePath, 'utf-8'));
          const totalQ = state.total_questions || 1;
          const nextQ = qIdx + 1;
          if (nextQ < totalQ) {
            state.current_question = nextQ;
            writeFileSync(askStatePath, JSON.stringify(state) + '\n', 'utf-8');
            await sleep(500);
            await this.sendNextQuestion(nextQ);
          } else {
            await sleep(500);
            this.agent.write(KEYS.ENTER);
            this.log('AskUserQuestion: submitted all answers');
            try { unlinkSync(askStatePath); } catch { /* ignore */ }
          }
        } catch { /* ignore parse errors */ }
      }
      return;
    }

    // AskUserQuestion multi-select toggle: asktoggle_{questionIdx}_{optionIdx}
    const toggleMatch = data.match(/^asktoggle_(\d+)_(\d+)$/);
    if (toggleMatch) {
      const qIdx = parseInt(toggleMatch[1], 10);
      const oIdx = parseInt(toggleMatch[2], 10);

      if (this.telegramApi) {
        try { await this.telegramApi.answerCallbackQuery(callbackQueryId, 'Toggled'); } catch { /* ignore */ }
      }

      const askStatePath = join(this.paths.stateDir, 'ask-state.json');
      if (existsSync(askStatePath)) {
        try {
          const state = JSON.parse(readFileSync(askStatePath, 'utf-8'));
          if (!state.multi_select_chosen) state.multi_select_chosen = [];

          const idx = state.multi_select_chosen.indexOf(oIdx);
          if (idx === -1) {
            state.multi_select_chosen.push(oIdx);
          } else {
            state.multi_select_chosen.splice(idx, 1);
          }
          writeFileSync(askStatePath, JSON.stringify(state) + '\n', 'utf-8');

          // Update Telegram message with current selections
          if (this.telegramApi && chatId && messageId) {
            const chosen = [...state.multi_select_chosen].sort((a: number, b: number) => a - b);
            const chosenDisplay = chosen.map((i: number) => i + 1).join(', ');
            const question = state.questions?.[qIdx];
            const options: string[] = question?.options || [];

            // Build keyboard with toggle buttons + submit
            const keyboard: Array<Array<{ text: string; callback_data: string }>> = options.map((opt: string, i: number) => [{
              text: opt || `Option ${i + 1}`,
              callback_data: `asktoggle_${qIdx}_${i}`,
            }]);
            keyboard.push([{ text: 'Submit Selections', callback_data: `asksubmit_${qIdx}` }]);

            const text = chosenDisplay
              ? `Selected: ${chosenDisplay}\nTap more options or Submit`
              : 'Tap options to toggle, then tap Submit';

            try {
              await this.telegramApi.editMessageText(chatId, messageId, text, { inline_keyboard: keyboard });
            } catch { /* ignore */ }
          }
        } catch { /* ignore parse errors */ }
      }
      this.log(`AskUserQuestion: Q${qIdx} toggled option ${oIdx}`);
      return;
    }

    // AskUserQuestion multi-select submit: asksubmit_{questionIdx}
    const submitMatch = data.match(/^asksubmit_(\d+)$/);
    if (submitMatch) {
      const qIdx = parseInt(submitMatch[1], 10);

      if (this.telegramApi) {
        try { await this.telegramApi.answerCallbackQuery(callbackQueryId, 'Submitted'); } catch { /* ignore */ }
        if (chatId && messageId) {
          try { await this.telegramApi.editMessageText(chatId, messageId, 'Submitted'); } catch { /* ignore */ }
        }
      }

      const askStatePath = join(this.paths.stateDir, 'ask-state.json');
      if (existsSync(askStatePath)) {
        try {
          const state = JSON.parse(readFileSync(askStatePath, 'utf-8'));
          const chosenIndices: number[] = [...(state.multi_select_chosen || [])].sort((a, b) => a - b);
          const question = state.questions?.[qIdx];
          const totalOpts = question?.options?.length || 4;

          // Navigate TUI: for each chosen index, move Down from current position, press Space
          let currentPos = 0;
          for (const idx of chosenIndices) {
            const moves = idx - currentPos;
            for (let k = 0; k < moves; k++) {
              this.agent.write(KEYS.DOWN);
              await sleep(50);
            }
            this.agent.write(KEYS.SPACE);
            await sleep(50);
            currentPos = idx;
          }

          // Navigate to Submit button (past all options + 1 for "Other")
          const submitPos = totalOpts + 1;
          const remaining = submitPos - currentPos;
          for (let k = 0; k < remaining; k++) {
            this.agent.write(KEYS.DOWN);
            await sleep(50);
          }
          await sleep(100);
          this.agent.write(KEYS.ENTER);

          this.log(`AskUserQuestion: Q${qIdx} submitted multi-select`);

          // Reset multi_select_chosen
          state.multi_select_chosen = [];
          writeFileSync(askStatePath, JSON.stringify(state) + '\n', 'utf-8');

          // Check for more questions
          const totalQ = state.total_questions || 1;
          const nextQ = qIdx + 1;
          if (nextQ < totalQ) {
            state.current_question = nextQ;
            writeFileSync(askStatePath, JSON.stringify(state) + '\n', 'utf-8');
            await sleep(500);
            await this.sendNextQuestion(nextQ);
          } else {
            await sleep(500);
            this.agent.write(KEYS.ENTER);
            this.log('AskUserQuestion: submitted all answers');
            try { unlinkSync(askStatePath); } catch { /* ignore */ }
          }
        } catch { /* ignore parse errors */ }
      }
      return;
    }

    // Inject unhandled callbacks as a Telegram message so the agent can process custom button flows.
    // senderName (Telegram first_name) and callback_data are untrusted: sanitize both against
    // PTY-injection before interpolating, matching the text path (sanitizeForPtyInjection at the
    // `=== TELEGRAM from [USER: ...]` header). This block predates #592; #592's hardening was never
    // retrofitted here, leaving forged `=== AGENT MESSAGE`/fence-breakout headers un-neutralized.
    if (chatId && this.agent) {
      const senderName = sanitizeForPtyInjection(query.from?.first_name || 'User');
      const safeData = sanitizeForPtyInjection(data);
      const msg = [
        `=== TELEGRAM from [USER: ${senderName}] (chat_id:${chatId}) ===`,
        `callback_data: ${safeData}`,
        `message_id: ${messageId}`,
        `Reply using: cortextos bus send-telegram ${chatId} '<your reply>'`,
      ].join('\n');
      const injected = this.agent.injectMessageDetailed(msg, dedupKey).ok;
      if (injected && this.telegramApi) {
        try { await this.telegramApi.answerCallbackQuery(callbackQueryId, 'Got it'); } catch { /* ignore */ }
      }
      this.log(`Injected unhandled callback to agent: ${data.slice(0, 60)}`);
    } else {
      this.log(`Unhandled callback data (no agent/chatId): ${data}`);
    }
  }

  /**
   * Send the next AskUserQuestion to Telegram.
   * Reads ask-state.json and builds the question message and inline keyboard.
   */
  async sendNextQuestion(questionIdx: number): Promise<void> {
    if (!this.telegramApi || !this.chatId) {
      this.log('sendNextQuestion: no Telegram API or chatId configured');
      return;
    }

    const askStatePath = join(this.paths.stateDir, 'ask-state.json');
    if (!existsSync(askStatePath)) {
      this.log('sendNextQuestion: state file not found');
      return;
    }

    try {
      const state = JSON.parse(readFileSync(askStatePath, 'utf-8'));
      const totalQ = state.total_questions || 1;
      const question = state.questions?.[questionIdx];
      if (!question) {
        this.log(`sendNextQuestion: question ${questionIdx} not found`);
        return;
      }

      const qText = question.question || 'Question';
      const qHeader = question.header || '';
      const qMulti = question.multiSelect === true;
      const qOptions: string[] = question.options || [];

      // Build message text
      let msg = `QUESTION (${questionIdx + 1}/${totalQ}) - ${this.agent.name}:`;
      if (qHeader) msg += `\n${qHeader}`;
      msg += `\n${qText}\n`;
      if (qMulti) {
        msg += '\n(Multi-select: tap options to toggle, then tap Submit)';
      }
      for (let i = 0; i < qOptions.length; i++) {
        msg += `\n${i + 1}. ${qOptions[i] || `Option ${i + 1}`}`;
      }

      // Build inline keyboard
      let keyboard: Array<Array<{ text: string; callback_data: string }>>;
      if (qMulti) {
        keyboard = qOptions.map((opt, i) => [{
          text: opt || `Option ${i + 1}`,
          callback_data: `asktoggle_${questionIdx}_${i}`,
        }]);
        keyboard.push([{ text: 'Submit Selections', callback_data: `asksubmit_${questionIdx}` }]);
      } else {
        keyboard = qOptions.map((opt, i) => [{
          text: opt || `Option ${i + 1}`,
          callback_data: `askopt_${questionIdx}_${i}`,
        }]);
      }

      await this.telegramApi.sendMessage(this.chatId, msg, { inline_keyboard: keyboard });
      this.log(`Sent question ${questionIdx + 1}/${totalQ} to Telegram`);
    } catch (err) {
      this.log(`sendNextQuestion error: ${err}`);
    }
  }

  /**
   * Sleep that can be interrupted by SIGUSR1.
   */
  private sleepInterruptible(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, ms);
      this.wakeResolve = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /**
   * Check for .urgent-signal file and process it.
   */
  private checkUrgentSignal(): void {
    const urgentPath = join(this.paths.stateDir, '.urgent-signal');
    if (existsSync(urgentPath)) {
      try {
        const content = readFileSync(urgentPath, 'utf-8').trim();
        this.log(`Urgent signal detected: ${content}`);
        unlinkSync(urgentPath);

        // Inject the urgent message — fence the body unescapably (#592 follow-up)
        // so a signal payload carrying its own fence can't break out and forge
        // daemon containment headers.
        if (content) {
          const urgentMsg = `=== URGENT SIGNAL ===\n${wrapFenceSafe(content)}\n\n`;
          this.agent.injectMessage(urgentMsg);
        }
      } catch (err) {
        this.log(`Error processing urgent signal: ${err}`);
      }
    }
  }

  /**
   * Read ctx thresholds from config.json with mtime-based caching (BUG-048 pattern).
   * Re-reads from disk only when the file has changed so dashboard updates take effect
   * within one poll cycle without a daemon restart.
   */
  private getCtxThresholds(): { warn: number; handoff: number } {
    try {
      const configPath = join(this.agent.getAgentDir(), 'config.json');
      const mtime = statSync(configPath).mtimeMs;
      if (mtime !== this.ctxConfigMtime) {
        const cfg = JSON.parse(readFileSync(configPath, 'utf-8'));
        const config = this.agent.getConfig();
        config.ctx_warning_threshold = cfg.ctx_warning_threshold;
        config.ctx_handoff_threshold = cfg.ctx_handoff_threshold;
        this.ctxConfigMtime = mtime;
      }
    } catch { /* keep stale values */ }
    const config = this.agent.getConfig();
    return {
      warn: config.ctx_warning_threshold ?? 70,
      handoff: config.ctx_handoff_threshold ?? 80,
    };
  }

  /**
   * Context monitor — called on every poll cycle.
   * Reads context_status.json written by the statusLine bridge hook and takes
   * action when thresholds are crossed.
   */
  private async checkContextStatus(): Promise<void> {
    const now = Date.now();
    const currentSessionStartMs = this.agent.getSessionStartTime();
    if (currentSessionStartMs !== this.ctxLastSessionStartMs) {
      if (this.ctxLastSessionStartMs !== null) {
        this.ctxHandoffFiredAt = 0;
        this.ctxHandoffDeadlineAt = 0;
        this.ctxWarningFiredAt = 0;
        this.log('Agent session start changed — per-session ctx state reset');
      }
      this.ctxLastSessionStartMs = currentSessionStartMs;
    }

    // Circuit breaker: check if we should pause auto-restarts
    if (this.ctxCircuitBrokenAt !== null) {
      if (now - this.ctxCircuitBrokenAt >= 30 * 60_000) {
        this.ctxCircuitBrokenAt = null;
        this.ctxCircuitRestarts = [];
        this.saveCtxCircuit();
        this.log('Context circuit breaker reset after 30min pause');
      } else {
        return; // still paused
      }
    }

    // Phase-2: refresh context_status.json from the live Claude transcript if the
    // statusLine hook has gone stale (long heads-down turn). No-op when statusLine is
    // fresh, the cap is unknown, or the newest transcript is a previous session. codex
    // agents write context_status.json via their own PTY bridge — skip them here.
    const runtime = this.agent.getConfig().runtime;
    if (runtime !== 'codex-app-server' && runtime !== 'hermes') {
      writeContextStatusFromTranscript({
        launchDir: this.agent.getConfig().working_directory || this.agent.getAgentDir(),
        stateDir: this.paths.stateDir,
        sessionStartMs: currentSessionStartMs,
        blockedSessionId: this.ctxBlockedSessionId,
        log: (m) => this.log(m),
      });
    }

    // Read the bridge file written by hook-context-status (or, when stale, by the
    // daemon-side transcript writer above)
    const statusPath = join(this.paths.stateDir, 'context_status.json');
    if (!existsSync(statusPath)) return;

    let pct: number | null = null;
    let exceeds200k = false;
    try {
      const raw = readFileSync(statusPath, 'utf-8');
      const data = JSON.parse(raw);
      const writtenAt = new Date(data.written_at || 0).getTime();
      // Session-boundary guard: a status file written BEFORE the current session
      // started is from a previous session (the file is not reset on a normal restart,
      // and a force-restart's late-flushed value could carry an old high %). Ignore it
      // until the new session's statusLine (or the daemon writer) refreshes it — this
      // prevents a stale high % re-firing the handoff on a brand-new session.
      if (currentSessionStartMs !== null && writtenAt < currentSessionStartMs) return;
      const age = now - writtenAt;
      if (age > 10 * 60_000) return; // stale file — skip

      // Positive session-identity guard: reject a value carrying the session_id that a
      // force-restart just tore down — even if it is fresh and post-dates sessionStart
      // (a late statusLine flush from the dying old session). A genuinely-new session_id
      // clears the block. Without this, an old high % could re-fire the handoff on the
      // brand-new session (the restart loop).
      const dataSessionId = typeof data.session_id === 'string' ? data.session_id : null;
      if (this.ctxBlockedSessionId !== null && dataSessionId === this.ctxBlockedSessionId) return;
      if (dataSessionId && dataSessionId !== this.ctxBlockedSessionId) this.ctxBlockedSessionId = null;

      pct = typeof data.used_percentage === 'number' ? data.used_percentage : null;
      exceeds200k = Boolean(data.exceeds_200k_tokens);

      // Detect new session: if session_id changed, clear stale per-session ctx state.
      // This handles the case where the agent self-restarts (voluntary handoff) and the
      // 5-min deadline timer would otherwise fire on the fresh low-context session.
      const incomingSessionId = dataSessionId;
      if (incomingSessionId && incomingSessionId !== this.ctxLastSessionId) {
        if (this.ctxLastSessionId !== null) {
          this.ctxHandoffFiredAt = 0;
          this.ctxHandoffDeadlineAt = 0;
          this.ctxWarningFiredAt = 0;
          this.log(`New session detected (${incomingSessionId.slice(0, 8)}…) — per-session ctx state reset`);
        }
        this.ctxLastSessionId = incomingSessionId;
      }
    } catch { return; }

    // Check PTY output for hard API overflow errors (always act regardless of threshold config)
    const recentOutput = this.agent.getOutputBuffer()?.getRecent(8000) ?? '';
    if (/extra usage.*?1[Mm] context|conversation too long.*?compaction/i.test(recentOutput)) {
      this.log('Context overflow error detected in PTY output — force restarting');
      this.forceContextRestart('API overflow error in PTY output');
      return;
    }

    const { warn, handoff } = this.getCtxThresholds();

    // No threshold configured — observe-only mode (log but don't act)
    if (this.agent.getConfig().ctx_handoff_threshold === undefined) return;

    const effectivePct = pct ?? (exceeds200k ? 101 : null);
    if (effectivePct === null) return;

    // Tier 3: deadline exceeded — force restart if agent ignored handoff prompt
    if (this.ctxHandoffDeadlineAt > 0 && now > this.ctxHandoffDeadlineAt) {
      if (effectivePct < handoff) {
        this.log(`Stale handoff deadline ignored at ${Math.round(effectivePct)}% (< ${handoff}%)`);
        this.ctxHandoffDeadlineAt = 0;
        this.ctxHandoffFiredAt = 0;
        return;
      }
      this.log(`Handoff deadline exceeded (${Math.round(effectivePct)}%) — force restarting`);
      this.ctxHandoffDeadlineAt = 0;
      this.forceContextRestart(`ctx ${Math.round(effectivePct)}% — handoff not completed within 5min`);
      return;
    }

    // Tier 1: warning — PTY injection only, no Telegram ping (context management is internal)
    if (effectivePct >= warn && now - this.ctxWarningFiredAt > 15 * 60_000) {
      this.ctxWarningFiredAt = now;
      const pctRound = Math.round(effectivePct);
      const statusSuffix = effectivePct >= handoff ? 'Handoff in progress.' : `Handoff triggers at ${handoff}%.`;
      this.agent.injectMessage(`[CONTEXT] Window at ${pctRound}%. ${statusSuffix}`);
      this.log(`Context warning fired at ${pctRound}%`);
    }

    // Tier 2: handoff (fires once per session lifecycle)
    if (effectivePct >= handoff && this.ctxHandoffFiredAt === 0) {
      this.ctxHandoffFiredAt = now;
      this.ctxHandoffDeadlineAt = now + 5 * 60_000; // 5min grace for agent to cooperate
      // Reset context_status.json so the new session doesn't re-trigger immediately
      const statusPath = join(this.paths.stateDir, 'context_status.json');
      try {
        atomicWriteSync(statusPath, JSON.stringify({ used_percentage: 0, exceeds_200k_tokens: false, written_at: new Date().toISOString() }));
      } catch { /* non-fatal */ }
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + 'Z';
      const handoffPrompt = `[CONTEXT HANDOFF REQUIRED] Context is at ${Math.round(effectivePct)}%. Write a handoff document to memory/handoffs/handoff-${ts}.md with these sections: ## Current Tasks, ## Next Actions, ## Active Crons, ## Key Context, ## Files Modified This Session. Then run: cortextos bus hard-restart --reason "context handoff at ${Math.round(effectivePct)}%" --handoff-doc <absolute path to the handoff doc you just wrote>. Do this NOW before the context window is exhausted.`;
      this.agent.injectMessage(handoffPrompt);
      this.log(`Handoff prompt injected at ${Math.round(effectivePct)}%`);
      // Pre-arm .force-fresh so the next restart is always a clean fresh session.
      // If the agent cooperates and calls hard-restart, it also writes .force-fresh — no-op.
      // If context exhausts naturally before the agent acts, .force-fresh is already set,
      // preventing a --continue restart that would loop at the same high context level.
      try {
        writeFileSync(join(this.paths.stateDir, '.force-fresh'), '');
      } catch { /* non-fatal */ }
    }
  }

  /**
   * Force a fresh hard restart for context exhaustion reasons.
   * Writes .force-fresh + .restart-planned, then triggers sessionRefresh().
   * The circuit breaker prevents runaway restart loops.
   */
  private forceContextRestart(reason: string): void {
    const now = Date.now();

    // Update and check circuit breaker window (persisted to disk — survives --continue restarts)
    this.ctxCircuitRestarts = this.ctxCircuitRestarts.filter(t => now - t < 15 * 60_000);
    if (this.ctxCircuitRestarts.length >= 3) {
      this.ctxCircuitBrokenAt = now;
      this.saveCtxCircuit();
      const msg = `Context circuit breaker TRIPPED for ${this.agent.name}: 3 restarts in 15min. Watchdog paused 30min. Check logs/${this.agent.name}/restarts.log for details.`;
      this.log(msg);
      if (this.telegramApi && this.chatId) {
        this.telegramApi.sendMessage(this.chatId, msg).catch(() => {});
      }
      return;
    }
    this.ctxCircuitRestarts.push(now);
    this.saveCtxCircuit();

    // If the agent wrote a handoff doc in the last 15 minutes but didn't get to call
    // hard-restart --handoff-doc (e.g. Tier 3 force-restart cut it short), pick it up
    // so the new session still receives handoff context.
    try {
      const handoffsDir = join(this.agent.getAgentDir(), 'memory', 'handoffs');
      if (existsSync(handoffsDir)) {
        const cutoff = now - 15 * 60_000;
        const recent = readdirSync(handoffsDir)
          .filter(f => f.startsWith('handoff-') && f.endsWith('.md'))
          .map(f => ({ f, mtime: statSync(join(handoffsDir, f)).mtimeMs }))
          .filter(({ mtime }) => mtime >= cutoff)
          .sort((a, b) => b.mtime - a.mtime);
        if (recent.length > 0) {
          const docPath = join(handoffsDir, recent[0].f);
          const markerPath = join(this.paths.stateDir, '.handoff-doc-path');
          writeFileSync(markerPath, docPath, 'utf-8');
          this.log(`Tier 3 restart: found recent handoff doc, writing marker → ${docPath}`);
        }
      }
    } catch { /* non-fatal — proceed without handoff context */ }

    // Reset per-session context state for the new session
    this.ctxHandoffFiredAt = 0;
    this.ctxHandoffDeadlineAt = 0;
    this.ctxWarningFiredAt = 0;
    // BLOCK the dying session's id (the one the consumer last saw) so any late-flushed
    // value carrying it — fresh or not, before the new session's statusLine fires — is
    // rejected by the consumer + writer until a genuinely-new session_id appears. This
    // closes the post-restart restart-loop that clearing ctxLastSessionId alone left
    // open (a late old-session flush would otherwise be trusted as "first seen").
    if (this.ctxLastSessionId !== null) this.ctxBlockedSessionId = this.ctxLastSessionId;
    this.ctxLastSessionId = null;

    // Write .force-fresh + .restart-planned (hardRestart from src/bus/system.ts)
    hardRestart(this.paths, this.agent.name, `CONTEXT-FORCE-RESTART: ${reason}`);

    // Reset context_status.json so the new session's FastChecker doesn't re-trigger
    // Tier 2 immediately by reading the stale high-% value from the previous session.
    const statusPath = join(this.paths.stateDir, 'context_status.json');
    try {
      atomicWriteSync(statusPath, JSON.stringify({ used_percentage: 0, exceeds_200k_tokens: false, written_at: new Date().toISOString() }));
    } catch { /* non-fatal */ }

    // sessionRefresh() does stop() + start(); shouldContinue() will return false
    // because .force-fresh was just written, giving us a clean fresh session.
    this.agent.sessionRefresh().catch(err => this.log(`Context restart failed: ${err}`));
  }

  /**
   * Compute a hash for message dedup. Uses SHA-256 to avoid collision attacks.
   */
  private hashMessage(text: string): string {
    return createHash('sha256').update(text).digest('hex');
  }

  /**
   * Check if message has been seen (dedup). Returns true if duplicate.
   */
  isDuplicate(text: string): boolean {
    const hash = this.hashMessage(text);
    return this.seenHashes.has(hash);
  }

  /** Persist an explicit dedup commit after authoritative handling succeeds. */
  markSeen(text: string): void {
    const hash = this.hashMessage(text);
    if (this.seenHashes.has(hash)) return;
    this.seenHashes.add(hash);
    this.saveDedupHashes();
  }

  /**
   * Load dedup hashes from persistent file.
   */
  private loadDedupHashes(): void {
    try {
      if (existsSync(this.dedupFilePath)) {
        const content = readFileSync(this.dedupFilePath, 'utf-8');
        const lines = content.trim().split('\n').filter(Boolean);
        if (lines[0] !== DEDUP_STORE_VERSION) {
          this.seenHashes = new Set();
          this.saveDedupHashes();
          return;
        }
        const hashes = lines.slice(1);
        // Keep only last 1000 hashes to prevent file bloat
        const recent = hashes.slice(-1000);
        this.seenHashes = new Set(recent);
      }
    } catch {
      // Start fresh on error
      this.seenHashes = new Set();
    }
  }

  /**
   * Save dedup hashes to persistent file.
   */
  private saveDedupHashes(): void {
    try {
      const hashes = Array.from(this.seenHashes).slice(-1000);
      writeFileSync(this.dedupFilePath, [DEDUP_STORE_VERSION, ...hashes].join('\n') + '\n', 'utf-8');
    } catch {
      // Non-critical - dedup will still work in memory
    }
  }

  /**
   * Load circuit breaker state from disk.
   * Persisting this across --continue restarts is critical: without it,
   * the in-memory ctxCircuitRestarts array resets on every restart, making
   * the circuit breaker unable to count restarts and stop a restart loop.
   */
  private loadCtxCircuit(): void {
    try {
      if (!existsSync(this.ctxCircuitFile)) return;
      const data = JSON.parse(readFileSync(this.ctxCircuitFile, 'utf-8'));
      this.ctxCircuitRestarts = Array.isArray(data.restarts) ? data.restarts : [];
      this.ctxCircuitBrokenAt = typeof data.brokenAt === 'number' ? data.brokenAt : null;
    } catch {
      // Start fresh on error
    }
  }

  /**
   * Persist circuit breaker state to disk after every update.
   */
  private saveCtxCircuit(): void {
    try {
      writeFileSync(this.ctxCircuitFile, JSON.stringify({
        restarts: this.ctxCircuitRestarts,
        brokenAt: this.ctxCircuitBrokenAt,
      }), 'utf-8');
    } catch {
      // Non-critical
    }
  }

  /**
   * Check if the agent is actively working on a response (typing indicator).
   *
   * Hook-based approach:
   *   - fast-checker records when it injected a message (lastMessageInjectedAt)
   *   - Stop hook writes a Unix timestamp to state/<agent>/last_idle.flag
   *   - Typing = message was injected AND last_idle.flag is older than injection
   *     AND injection was within the last 10 minutes
   *
   * This is accurate: typing starts when user sends a message, clears the
   * moment Claude finishes its turn (Stop fires). No false positives from TUI.
   */
  isAgentActive(): boolean {
    // Hook-based approach only. Claude Code writes ANSI escape codes (spinner,
    // cursor movement) to stdout constantly even when idle, so stdout.log always
    // grows — using file size as an activity signal produces a permanent "typing"
    // indicator. Instead, rely solely on:
    //   - lastMessageInjectedAt: when fast-checker last pushed a message in
    //   - last_idle.flag: written by the Stop hook when Claude finishes a turn
    // This gives accurate per-turn typing with no false positives.

    if (this.lastMessageInjectedAt === 0) return false;

    const now = Date.now();
    const tenMinMs = 10 * 60 * 1000;
    if (now - this.lastMessageInjectedAt > tenMinMs) return false;

    // Clear typing immediately when the agent sends a reply.
    // outbound-messages.jsonl grows each time the agent calls send-telegram.
    const outboundPath = join(this.paths.logDir, 'outbound-messages.jsonl');
    try {
      if (existsSync(outboundPath)) {
        const { size } = require('fs').statSync(outboundPath);
        if (this.outboundLogSize === 0) {
          // First check: seed baseline, don't trigger yet
          this.outboundLogSize = size;
        } else if (size > this.outboundLogSize) {
          // New reply sent — clear typing state
          this.outboundLogSize = size;
          this.lastMessageInjectedAt = 0;
          return false;
        }
      }
    } catch { /* non-critical */ }

    // Read last_idle.flag written by the Stop hook
    const flagPath = join(this.paths.stateDir, 'last_idle.flag');
    try {
      if (!existsSync(flagPath)) {
        // No idle flag yet — hook hasn't fired, so still working
        return true;
      }
      const idleTs = parseInt(readFileSync(flagPath, 'utf-8').trim(), 10) * 1000;
      // Typing if injection happened AFTER the last idle signal
      return this.lastMessageInjectedAt > idleTs;
    } catch {
      return true; // Can't read flag — assume still active
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
