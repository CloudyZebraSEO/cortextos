import { readdirSync, readFileSync, renameSync, statSync, existsSync } from 'fs';
import { join } from 'path';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { InboxMessage, Priority, BusPaths } from '../types/index.js';
import { PRIORITY_MAP } from '../types/index.js';
import { atomicWriteSync, ensureDir } from '../utils/atomic.js';
import { acquireLock, releaseLock } from '../utils/lock.js';
import { randomString } from '../utils/random.js';
import { validateAgentName, validatePriority } from '../utils/validate.js';
import { postActivity } from './system.js';

// Client-side cap on the best-effort activity-channel firehose post (ms). Bounds
// how long a slow/down channel can delay an agent-to-agent send (each runs as its
// own CLI process that stays alive until the detached post settles).
const FIREHOSE_POST_TIMEOUT_MS = 2500;

// ---------------------------------------------------------------------------
// Security (H10): HMAC-SHA256 message signing
// ---------------------------------------------------------------------------

/**
 * Load the shared bus signing key from config.
 * Returns null if the key file doesn't exist (legacy installs without signing).
 */
function loadSigningKey(ctxRoot: string): string | null {
  const keyPath = join(ctxRoot, 'config', 'bus-signing-key');
  if (!existsSync(keyPath)) return null;
  try {
    return readFileSync(keyPath, 'utf-8').trim();
  } catch {
    return null;
  }
}

function hmacSign(key: string, payload: string): string {
  return createHmac('sha256', key).update(payload).digest('hex');
}

function hmacVerify(key: string, payload: string, sig: string): boolean {
  const expected = hmacSign(key, payload);
  try {
    return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'));
  } catch {
    return false;
  }
}

function signPayload(msgId: string, from: string, to: string, text: string): string {
  return `${msgId}:${from}:${to}:${text}`;
}

/**
 * Send a message to another agent's inbox.
 * Creates a JSON file with format: {pnum}-{epochMs}-from-{sender}-{rand5}.json
 * Identical to bash send-message.sh output.
 */
export function sendMessage(
  paths: BusPaths,
  from: string,
  to: string,
  priority: Priority,
  text: string,
  replyTo?: string,
): string {
  validateAgentName(from);
  validateAgentName(to);
  validatePriority(priority);

  const pnum = PRIORITY_MAP[priority];
  const epochMs = Date.now();
  const rand = randomString(5);
  const msgId = `${epochMs}-${from}-${rand}`;
  const filename = `${pnum}-${epochMs}-from-${from}-${rand}.json`;

  // Security (H10): Sign message with HMAC-SHA256.
  const signingKey = loadSigningKey(paths.ctxRoot);
  const message: InboxMessage = {
    id: msgId,
    from,
    to,
    priority,
    timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, '.000Z'),
    text,
    reply_to: replyTo || null,
    ...(signingKey ? { sig: hmacSign(signingKey, signPayload(msgId, from, to, text)) } : {}),
  };

  // Write to target agent's inbox
  const inboxDir = join(paths.ctxRoot, 'inbox', to);
  ensureDir(inboxDir);
  atomicWriteSync(join(inboxDir, filename), JSON.stringify(message));

  // Firehose: mirror every agent-to-agent message to the org activity channel
  // in real time (Steve-requested). FULLY best-effort + non-blocking:
  //   - postActivity no-ops fast (returns false, no network) when the org has no
  //     activity-channel.env, so this adds zero cost where the firehose is unconfigured.
  //   - Detached (not awaited) so it never delays the msgId return.
  //   - BOUNDED at FIREHOSE_POST_TIMEOUT_MS: each agent-to-agent send runs as its
  //     own short-lived CLI process, so a detached fetch keeps that process alive
  //     until it settles (event-loop drain). The short client timeout caps how
  //     long a slow/DOWN channel can delay the sender — without it, a down channel
  //     would add the full ~15s Telegram timeout to EVERY message on the critical
  //     path. Healthy channel completes in well under the cap.
  //   - postActivity already swallows its own errors; the try/catch + .catch here
  //     are belt-and-suspenders so a channel/Telegram failure can NEVER break or
  //     throw out of message delivery (the inbox write above already succeeded).
  //   - No loop risk: postActivity posts to Telegram directly, never via sendMessage.
  // org/frameworkRoot come from the agent process env (set for every bus subprocess);
  // if absent we simply skip the mirror.
  try {
    const org = process.env.CTX_ORG;
    const root = process.env.CTX_FRAMEWORK_ROOT;
    if (org && root) {
      // Normalize to a SINGLE LINE before posting (codex MEDIUM): the raw message
      // body can contain newlines / Telegram markdown markers, which would forge
      // extra lines or unintended formatting in the activity channel and weaken it
      // as an audit stream. Collapse all whitespace runs to single spaces, then cap.
      const oneLine = text.replace(/\s+/g, ' ').trim();
      const snippet = oneLine.length > 200 ? `${oneLine.slice(0, 200)}…` : oneLine;
      const line = `[msg] ${from} → ${to} (${priority}): ${snippet}`;
      void postActivity(join(root, 'orgs', org), paths.ctxRoot, org, line, undefined, FIREHOSE_POST_TIMEOUT_MS).catch(() => {});
    }
  } catch {
    /* firehose is best-effort — never let it break messaging */
  }

  return msgId;
}

export type ConsumerReceiptLocation = 'inbox' | 'inflight' | 'processed';

export type ConsumerReceiptCheck =
  | {
    state: 'pass';
    code: 'CONSUMER_RECEIPT_FOUND';
    originalMessageId: string;
    receiptMessageId: string;
    consumer: string;
    location: ConsumerReceiptLocation;
    receivedAt: string;
    limitation: string;
  }
  | {
    state: 'inconclusive';
    code: 'CONSUMER_RECEIPT_MISSING';
    originalMessageId: string;
    consumer: string;
    reason: string;
  }
  | {
    state: 'fail';
    code:
      | 'CONSUMER_RECEIPT_TOKEN_MISMATCH'
      | 'CONSUMER_RECEIPT_CONSUMER_MISMATCH'
      | 'CONSUMER_RECEIPT_MESSAGE_MISMATCH';
    originalMessageId: string;
    consumer: string;
    actualConsumer?: string;
    receiptMessageId: string;
    reason: string;
  }
  | {
    state: 'unavailable';
    code:
      | 'CONSUMER_RECEIPT_SIGNING_KEY_UNAVAILABLE'
      | 'CONSUMER_RECEIPT_SIGNATURE_INVALID'
      | 'CONSUMER_RECEIPT_SCAN_UNAVAILABLE';
    originalMessageId: string;
    consumer: string;
    receiptMessageId?: string;
    reason: string;
  };

interface ConsumerReceiptBody {
  type: 'cortextos.consumer-receipt.v1';
  message_id: string;
  token: string;
}

interface LocatedMessage {
  message: InboxMessage;
  location: ConsumerReceiptLocation;
}

export function createConsumerReceiptToken(): string {
  return randomBytes(16).toString('hex');
}

export function formatConsumerReceipt(originalMessageId: string, token: string): string {
  if (!originalMessageId.trim()) throw new Error('Original message id is required.');
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new Error('Receipt token must be 32-128 URL-safe unpredictable characters.');
  }
  return JSON.stringify({
    type: 'cortextos.consumer-receipt.v1',
    message_id: originalMessageId,
    token,
  } satisfies ConsumerReceiptBody);
}

function readReceiptBody(text: string): ConsumerReceiptBody | null {
  try {
    const body = JSON.parse(text) as Partial<ConsumerReceiptBody>;
    if (
      body.type !== 'cortextos.consumer-receipt.v1'
      || typeof body.message_id !== 'string'
      || typeof body.token !== 'string'
    ) return null;
    return body as ConsumerReceiptBody;
  } catch {
    return null;
  }
}

function equalToken(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function readReceiptMessages(paths: BusPaths): {
  messages: LocatedMessage[];
  raced: boolean;
  error?: string;
} {
  const locations: Array<[ConsumerReceiptLocation, string]> = [
    ['inbox', paths.inbox],
    ['inflight', paths.inflight],
    ['processed', paths.processed],
  ];
  const messages: LocatedMessage[] = [];
  let raced = false;
  for (const [location, dir] of locations) {
    let files: string[];
    try {
      files = readdirSync(dir).filter(file => file.endsWith('.json') && !file.startsWith('.'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      return { messages, raced, error: `${location}: ${error instanceof Error ? error.message : String(error)}` };
    }
    for (const file of files) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as InboxMessage;
        if (
          typeof parsed.id !== 'string'
          || typeof parsed.from !== 'string'
          || typeof parsed.to !== 'string'
          || typeof parsed.text !== 'string'
        ) {
          return { messages, raced, error: `${location}/${file}: invalid message shape` };
        }
        messages.push({ message: parsed, location });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          raced = true;
          continue;
        }
        return { messages, raced, error: `${location}/${file}: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
  }
  return { messages, raced };
}

/**
 * Find a consumer-authored receipt without consuming or acknowledging any bus file.
 *
 * The signed JSON body repeats the original message id because the legacy bus HMAC
 * does not cover `reply_to`. The unpredictable token must be placed in the original
 * challenge before sending. Under the honest-fleet operating model this records a
 * reply attributed to the named consumer, but the signing key is fleet-shared: it
 * is not cryptographic nonrepudiation against an agent deliberately spoofing `from`.
 */
export function checkConsumerReceipt(
  paths: BusPaths,
  currentAgent: string,
  expectedConsumer: string,
  originalMessageId: string,
  token: string,
): ConsumerReceiptCheck {
  validateAgentName(currentAgent);
  validateAgentName(expectedConsumer);
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    return {
      state: 'unavailable', code: 'CONSUMER_RECEIPT_SCAN_UNAVAILABLE',
      originalMessageId, consumer: expectedConsumer,
      reason: 'Receipt token must be 32-128 URL-safe unpredictable characters.',
    };
  }
  const signingKey = loadSigningKey(paths.ctxRoot);
  if (!signingKey) {
    return {
      state: 'unavailable', code: 'CONSUMER_RECEIPT_SIGNING_KEY_UNAVAILABLE',
      originalMessageId, consumer: expectedConsumer,
      reason: 'A bus signing key is required to attribute the receipt to a consumer.',
    };
  }

  let scan = readReceiptMessages(paths);
  if (scan.raced && !scan.error) scan = readReceiptMessages(paths);
  if (scan.error || scan.raced) {
    return {
      state: 'unavailable', code: 'CONSUMER_RECEIPT_SCAN_UNAVAILABLE',
      originalMessageId, consumer: expectedConsumer,
      reason: scan.error ?? 'Receipt files moved during both non-consuming scan attempts.',
    };
  }

  const candidates = scan.messages.flatMap(located => {
    const body = readReceiptBody(located.message.text);
    if (!body) return [];
    if (located.message.reply_to !== originalMessageId && body.message_id !== originalMessageId) return [];
    return [{ ...located, body }];
  });

  const authenticated: typeof candidates = [];
  let invalidSignature: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) {
    const { message, body, location } = candidate;
    if (!message.sig || !hmacVerify(signingKey, signPayload(message.id, message.from, message.to, message.text), message.sig)) {
      invalidSignature ??= candidate;
      continue;
    }
    authenticated.push(candidate);
    if (
      message.from === expectedConsumer
      && message.to === currentAgent
      && message.reply_to === originalMessageId
      && body.message_id === originalMessageId
      && equalToken(body.token, token)
    ) {
      return {
        state: 'pass', code: 'CONSUMER_RECEIPT_FOUND',
        originalMessageId, receiptMessageId: message.id, consumer: expectedConsumer,
        location, receivedAt: message.timestamp,
        limitation: 'The bus signing key is fleet-shared; consumer identity is operational attribution, not cryptographic nonrepudiation.',
      };
    }
  }

  if (invalidSignature) {
    return {
      state: 'unavailable', code: 'CONSUMER_RECEIPT_SIGNATURE_INVALID',
      originalMessageId, consumer: expectedConsumer,
      receiptMessageId: invalidSignature.message.id,
      reason: 'A matching receipt-shaped reply failed bus signature verification.',
    };
  }

  const wrongToken = authenticated.find(candidate =>
    candidate.message.from === expectedConsumer
    && candidate.message.to === currentAgent
    && candidate.message.reply_to === originalMessageId
    && candidate.body.message_id === originalMessageId
    && !equalToken(candidate.body.token, token));
  if (wrongToken) {
    return {
      state: 'fail', code: 'CONSUMER_RECEIPT_TOKEN_MISMATCH',
      originalMessageId, consumer: expectedConsumer, receiptMessageId: wrongToken.message.id,
      reason: 'The expected consumer replied to this message with a different receipt token.',
    };
  }

  const wrongConsumer = authenticated.find(candidate =>
    candidate.message.from !== expectedConsumer
    && candidate.message.to === currentAgent
    && candidate.message.reply_to === originalMessageId
    && candidate.body.message_id === originalMessageId
    && equalToken(candidate.body.token, token));
  if (wrongConsumer) {
    return {
      state: 'fail', code: 'CONSUMER_RECEIPT_CONSUMER_MISMATCH',
      originalMessageId, consumer: expectedConsumer, actualConsumer: wrongConsumer.message.from,
      receiptMessageId: wrongConsumer.message.id,
      reason: 'The challenged token was returned by a different consumer.',
    };
  }

  const wrongMessage = authenticated.find(candidate =>
    candidate.message.from === expectedConsumer
    && candidate.message.to === currentAgent
    && candidate.message.reply_to === originalMessageId
    && candidate.body.message_id !== originalMessageId
    && equalToken(candidate.body.token, token));
  if (wrongMessage) {
    return {
      state: 'fail', code: 'CONSUMER_RECEIPT_MESSAGE_MISMATCH',
      originalMessageId, consumer: expectedConsumer, receiptMessageId: wrongMessage.message.id,
      reason: 'The signed receipt body names a different original message.',
    };
  }

  return {
    state: 'inconclusive', code: 'CONSUMER_RECEIPT_MISSING',
    originalMessageId, consumer: expectedConsumer,
    reason: 'No signed consumer reply matches the message id and receipt token.',
  };
}

/**
 * Check inbox for pending messages.
 * Reads inbox directory, moves messages to inflight, returns sorted array.
 * Recovers stale inflight messages (>5 minutes old).
 * Identical to bash check-inbox.sh behavior.
 */
/** What is waiting in the inbox, without touching it. */
export interface InboxPeek {
  count: number;
  /**
   * Message ids as they appear in `msg.id` — the SAME identity `checkInbox` reports and the
   * inject log records for `injected`. Read from file CONTENT, never derived from the filename.
   *
   * 🔴 The filename is `{priority}-{epochMs}-from-{sender}-{rand}.json`, so its stem
   * (`2-1785954154532-from-sender-e0ft3`) is NOT the message id (`1785954154532-sender-e0ft3`).
   * An earlier version returned the stem under this field name. Nothing threw: `held` entries
   * would simply never have correlated with `injected` entries, and the one cross-outcome
   * question worth asking — "was this message held before it arrived?" — would have returned
   * no matches while looking like a clean negative.
   *
   * Ordered oldest-first by filename sort (priority, then timestamp).
   */
  ids: string[];
  /** Age of the oldest waiting message in ms, or null when the inbox is empty. */
  oldestAgeMs: number | null;
  /**
   * Files counted in `count` whose id could not be read (absent, unparseable, or no `id`).
   * Surfaced rather than swallowed so `ids.length < count` is explained by a number instead of
   * being a silent discrepancy a caller has to notice on its own.
   */
  unreadable: number;
}

/**
 * NON-CONSUMING inbox read. Reports what is waiting; changes nothing.
 *
 * 🔴 `checkInbox` is NOT a peek — it renames every message it returns from `inbox/` into
 * `inflight/`, which removes it from the queue the daemon injects from. Anything that only wants to
 * OBSERVE the inbox must use this instead, or the act of looking destroys what it is looking at.
 *
 * Two callers need exactly this:
 *  - the daemon, to record a HELD outcome when it declines to inject mid-turn (otherwise the most
 *    likely explanation for a late message logs as "nothing happened");
 *  - any agent-side status check, which previously had no non-destructive option.
 *
 * Deliberately takes no lock and never recovers stale inflight: an observer must not mutate.
 */
export function peekInbox(paths: BusPaths): InboxPeek {
  const { inbox } = paths;
  const empty: InboxPeek = { count: 0, ids: [], oldestAgeMs: null, unreadable: 0 };
  if (!existsSync(inbox)) return empty;

  let files: string[];
  try {
    files = readdirSync(inbox)
      .filter(f => f.endsWith('.json') && !f.startsWith('.'))
      .sort();
  } catch {
    return empty;
  }
  if (files.length === 0) return empty;

  const now = Date.now();
  let oldest: number | null = null;
  let unreadable = 0;
  const ids: string[] = [];
  for (const file of files) {
    const srcPath = join(inbox, file);
    // Read the id from CONTENT. The filename embeds priority and a `from-` segment, so its stem
    // is not the message id — and every consumer of this field correlates against `msg.id`.
    try {
      const parsed = JSON.parse(readFileSync(srcPath, 'utf-8')) as Partial<InboxMessage>;
      if (typeof parsed?.id === 'string' && parsed.id.length > 0) ids.push(parsed.id);
      else unreadable += 1;
    } catch {
      // Unreadable or malformed: it still occupies the queue, so it still counts toward depth.
      // Reading is the only mutation-free way to get the id; failing to read is not a reason to
      // under-report how much is waiting.
      unreadable += 1;
    }
    try {
      // Filesystem mtimes can resolve fractionally ahead of the wall-clock
      // sample taken above. Queue age is an elapsed duration and cannot be
      // negative, so clamp that clock-resolution artifact at zero.
      const age = Math.max(0, now - statSync(srcPath).mtimeMs);
      if (oldest === null || age > oldest) oldest = age;
    } catch {
      // A file that vanished between readdir and stat is not an error — it was just delivered.
    }
  }
  return { count: files.length, ids, oldestAgeMs: oldest, unreadable };
}

export function checkInbox(paths: BusPaths): InboxMessage[] {
  const { inbox, inflight } = paths;
  ensureDir(inbox);
  ensureDir(inflight);

  // Acquire lock
  if (!acquireLock(inbox)) {
    return [];
  }

  try {
    // Recover stale inflight messages (>5 min old)
    recoverStaleInflight(inflight, inbox, 300);

    // Read and sort messages by filename (priority then timestamp)
    const files = readdirSync(inbox)
      .filter(f => f.endsWith('.json') && !f.startsWith('.'))
      .sort();

    if (files.length === 0) {
      return [];
    }

    // Security (H10): Load signing key for HMAC verification.
    const signingKey = loadSigningKey(paths.ctxRoot);

    const messages: InboxMessage[] = [];
    for (const file of files) {
      const srcPath = join(inbox, file);
      try {
        const content = readFileSync(srcPath, 'utf-8');
        const msg: InboxMessage = JSON.parse(content);

        // Security (H10): Verify HMAC signature if key is available and message has sig.
        if (signingKey && msg.sig) {
          const valid = hmacVerify(signingKey, signPayload(msg.id, msg.from, msg.to, msg.text), msg.sig);
          if (!valid) {
            console.error(`[bus/message] SECURITY: Message ${msg.id} from '${msg.from}' failed HMAC verification — rejecting`);
            const errDir = join(inbox, '.errors');
            ensureDir(errDir);
            try { renameSync(srcPath, join(errDir, file)); } catch { /* ignore */ }
            continue;
          }
        } else if (signingKey && !msg.sig) {
          // Signing key exists but message has no sig — legacy message, log warning
          console.warn(`[bus/message] WARNING: Unsigned message ${msg.id} from '${msg.from}' — accepted (legacy)`);
        }

        // Move to inflight
        const destPath = join(inflight, file);
        renameSync(srcPath, destPath);
        messages.push(msg);
      } catch {
        // Move corrupt files to .errors/
        const errDir = join(inbox, '.errors');
        ensureDir(errDir);
        try {
          renameSync(srcPath, join(errDir, file));
        } catch {
          // Ignore if move fails
        }
      }
    }

    return messages;
  } finally {
    releaseLock(inbox);
  }
}

/**
 * Acknowledge a message by moving it from inflight to processed.
 * Identical to bash ack-inbox.sh behavior.
 */
export function ackInbox(paths: BusPaths, messageId: string): void {
  const { inflight, processed } = paths;
  ensureDir(processed);

  // Find the file in inflight that contains this message ID
  let files: string[];
  try {
    files = readdirSync(inflight).filter(f => f.endsWith('.json'));
  } catch {
    return;
  }

  for (const file of files) {
    const filePath = join(inflight, file);
    try {
      const content = readFileSync(filePath, 'utf-8');
      const msg = JSON.parse(content);
      if (msg.id === messageId) {
        renameSync(filePath, join(processed, file));
        return;
      }
    } catch {
      // Skip corrupt files
    }
  }
}

/**
 * Recover stale inflight messages (older than thresholdSeconds) back to inbox.
 */
function recoverStaleInflight(
  inflightDir: string,
  inboxDir: string,
  thresholdSeconds: number,
): void {
  const now = Math.floor(Date.now() / 1000);
  let files: string[];
  try {
    files = readdirSync(inflightDir).filter(f => f.endsWith('.json'));
  } catch {
    return;
  }

  for (const file of files) {
    const filePath = join(inflightDir, file);
    try {
      const stat = statSync(filePath);
      const mtime = Math.floor(stat.mtimeMs / 1000);
      if (now - mtime > thresholdSeconds) {
        renameSync(filePath, join(inboxDir, file));
      }
    } catch {
      // Ignore stat/move errors
    }
  }
}

// ---------------------------------------------------------------------------
// Inbox / lock health monitor (Fix C — observability)
//
// A wedged inbox (e.g. a stale lock that `checkInbox` can't acquire) goes
// SILENT — messages pile up and the agent looks idle. This is the day-1
// visibility that would have surfaced the 2026-06-01 codex inbox deadlock
// instead of it festering for 3 days. Read-only; safe to run every heartbeat.
// ---------------------------------------------------------------------------

export type InboxLockState = 'none' | 'pid_alive' | 'pid_dead' | 'pid_corrupt' | 'pid_missing';

export interface InboxHealthRow {
  agent: string;
  depth: number;              // count of deliverable *.json in the inbox
  lock: InboxLockState;       // state of the .lock file
  lockAgeMs: number | null;   // age of the .lock file, or null if none
  legacyLockDir: boolean;     // leftover pre-migration .lock.d directory
  warnings: string[];         // human-readable health warnings (empty = healthy)
}

export interface InboxHealthOpts {
  /** Limit to one agent; omit to scan every agent under inbox/. */
  agent?: string;
  /** WARN above this inbox depth (default 20). */
  depthWarn?: number;
  /** WARN when a LIVE-held lock is older than this (default 10min). */
  lockAgeWarnMs?: number;
}

/**
 * Per-agent inbox depth + lock state. WARN on: deep inbox (consumer not
 * draining), a stale lock (dead/corrupt/pid-less — wedges checkInbox), a live
 * lock held implausibly long, or a leftover .lock.d from before the migration.
 */
export function checkInboxHealth(ctxRoot: string, opts: InboxHealthOpts = {}): InboxHealthRow[] {
  const depthWarn = opts.depthWarn ?? 20;
  const lockAgeWarnMs = opts.lockAgeWarnMs ?? 10 * 60_000;
  const inboxRoot = join(ctxRoot, 'inbox');

  let agents: string[];
  if (opts.agent) {
    agents = [opts.agent];
  } else {
    try {
      agents = readdirSync(inboxRoot).filter(a => {
        try { return statSync(join(inboxRoot, a)).isDirectory(); } catch { return false; }
      });
    } catch {
      agents = [];
    }
  }

  const rows: InboxHealthRow[] = [];
  for (const agent of agents) {
    const dir = join(inboxRoot, agent);

    let depth = 0;
    try {
      depth = readdirSync(dir).filter(f => f.endsWith('.json') && !f.startsWith('.')).length;
    } catch { /* inbox dir gone — depth 0 */ }

    let lock: InboxLockState = 'none';
    let lockAgeMs: number | null = null;
    const lockFile = join(dir, '.lock');
    try {
      lockAgeMs = Date.now() - statSync(lockFile).mtimeMs;
      const raw = readFileSync(lockFile, 'utf-8').trim();
      if (raw === '') {
        lock = 'pid_missing';
      } else {
        const pid = parseInt(raw, 10);
        if (Number.isNaN(pid)) {
          lock = 'pid_corrupt';
        } else {
          try { process.kill(pid, 0); lock = 'pid_alive'; }
          catch { lock = 'pid_dead'; }
        }
      }
    } catch { /* no .lock file */ }

    const legacyLockDir = existsSync(join(dir, '.lock.d'));

    const warnings: string[] = [];
    if (depth > depthWarn) warnings.push(`inbox depth ${depth} > ${depthWarn} (consumer not draining?)`);
    if (lock === 'pid_dead' || lock === 'pid_corrupt' || lock === 'pid_missing') {
      warnings.push(`stale lock (${lock}) — wedges checkInbox`);
    }
    if (lock === 'pid_alive' && lockAgeMs !== null && lockAgeMs > lockAgeWarnMs) {
      warnings.push(`lock held ${Math.round(lockAgeMs / 60_000)}min > ${Math.round(lockAgeWarnMs / 60_000)}min`);
    }
    if (legacyLockDir) warnings.push('legacy .lock.d present (pre-migration leftover — safe to remove)');

    rows.push({ agent, depth, lock, lockAgeMs, legacyLockDir, warnings });
  }
  return rows;
}
