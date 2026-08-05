import { appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';

/**
 * Per-message agent-bus inject log.
 *
 * WHY THIS EXISTS: agent-bus messages had NO inject log of any kind. `inbound-messages.jsonl` is
 * Telegram-only, and the fast-checker's inject outcomes went to an in-process logger that reaches
 * no file. So when a message failed to arrive, there was nothing to read — every incident was
 * unfalsifiable, and two competing explanations could not be told apart.
 *
 * 🔴 `held` IS THE POINT. The daemon declines to pull the inbox mid-turn (by design — background
 * traffic must not preempt a live user turn), so a held message produces NO event at all in the
 * old scheme. That makes the MOST LIKELY explanation for a late message look identical to nothing
 * happening. A 2h08m-late delivery was observed on 2026-08-05 with zero corresponding log lines.
 *
 * An outcome log that cannot record the common case is not an instrument.
 */
export type InjectOutcome =
  /** Written to the PTY. NOT proof the agent processed it — only that the daemon wrote it. */
  | 'injected'
  /** Suppressed as a duplicate. NOTE: the daemon ACKs these, so content may never reach the agent. */
  | 'deduped'
  /** Agent process not running. Inbox messages stay unacked on disk. */
  | 'not_running'
  /** Deliberately NOT pulled: agent mid-turn. Queued, not lost. The invisible case. */
  | 'held';

export interface InjectLogEntry {
  ts: string;
  outcome: InjectOutcome;
  /** Message ids this entry covers. Empty for cron/telegram-only blocks. */
  messageIds: string[];
  /** Correlates with the injection attempt so a retry is distinguishable from a new send. */
  attemptId?: string;
  bytes?: number;
  /** For `held`: how long the oldest waiting message has been queued. The latency signal. */
  oldestQueuedMs?: number | null;
  /** For `held`: how many are waiting. */
  queuedCount?: number;
  detail?: string;
}

/**
 * Append one entry. Never throws — an instrument that can break the thing it observes is worse
 * than no instrument, and this runs inside the delivery path.
 */
export function appendInjectLog(logDir: string, entry: InjectLogEntry): void {
  try {
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, 'inbox-inject.jsonl'), JSON.stringify(entry) + '\n', 'utf-8');
  } catch {
    // Swallowed deliberately. See above.
  }
}

/** Stamp helper so callers cannot forget the timestamp. */
export function injectLogEntry(
  outcome: InjectOutcome,
  fields: Omit<InjectLogEntry, 'ts' | 'outcome'>,
  now: Date,
): InjectLogEntry {
  return { ts: now.toISOString(), outcome, ...fields };
}
