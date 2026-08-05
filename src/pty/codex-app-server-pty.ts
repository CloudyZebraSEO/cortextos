import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { homedir, platform } from 'os';
import { randomBytes } from 'crypto';
import { createServer } from 'net';
import { get as httpGet } from 'http';
import type { AgentConfig, CtxEnv } from '../types/index.js';
import { OutputBuffer } from './output-buffer.js';
import type { InjectionTrace } from './inject.js';
import type { TelegramAPI } from '../telegram/api.js';
import { ensureDir, atomicWriteSync } from '../utils/atomic.js';
import { resolvePaths } from '../utils/paths.js';
import { logEvent } from '../bus/event.js';
import { WsUnixJsonRpcClient, type JsonRpcResponse, type RpcTarget } from '../utils/ws-unix-client.js';
import { applyV8HeapCap } from './v8-heap-cap.js';

interface IPty {
  pid: number;
  write(data: string): void;
  onData(callback: (data: string) => void): { dispose(): void };
  onExit(callback: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  kill(signal?: string): void;
}

interface IPtySpawnOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: Record<string, string>;
  // Windows ConPTY backend toggle (node-pty IWindowsPtyForkOptions). We pin it
  // on for the Windows fork; included here so `tsc --noEmit` type-checks the
  // spawn call (the base IPtyForkOptions omits this Windows-only field).
  useConpty?: boolean;
}

type SpawnFn = (file: string, args: string[], options: IPtySpawnOptions) => IPty;

interface ThreadState {
  threadId: string;
  cwd: string;
  updatedAt: string;
}

interface SocketPointer {
  socketPath: string;
  fallback: boolean;
  reason?: string;
  updatedAt: string;
}

interface ThreadResponse {
  thread: {
    id: string;
    status?: unknown;
  };
}

interface SkillsListResponse {
  data?: Array<{
    cwd: string;
    skills: Array<{
      name: string;
      path: string;
      scope?: string;
      enabled?: boolean;
    }>;
  }>;
}

interface GoalResponse {
  goal: {
    objective?: string | null;
    status?: string | null;
  } | null;
}

interface QueuedTurn {
  input: unknown[];
  trace?: InjectionTrace;
}

interface TurnStartResponse {
  turn?: { id?: string };
}

const THREAD_PERMISSION_OVERRIDES = {
  approvalPolicy: 'never',
  sandbox: 'danger-full-access',
} as const;

const TURN_PERMISSION_OVERRIDES = {
  approvalPolicy: 'never',
  sandboxPolicy: { type: 'dangerFullAccess' },
} as const;

const SOCKET_BASENAME = 'codex.sock';
const SOCKET_PATH_WARN_BYTES = 100;
const BOOTSTRAP_PATTERN = '[codex-app-server] ready';

const SLASH_REWRITE_RE = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i;
const LOCAL_SLASH_COMMANDS = new Set(['goal']);

/**
 * Codex app-server PTY adapter for cortextOS.
 *
 * Uses a persistent `codex app-server` process and speaks JSON-RPC over the
 * app-server's WebSocket-framed Unix socket transport. The approved default
 * socket is `$CTX_ROOT/state/<agent>/codex.sock`; if that resolved path is
 * longer than the conservative 100-byte Unix socket threshold, the adapter
 * falls back to `/tmp/cas-<short-uuid>.sock` and writes a state-dir pointer.
 */
export class CodexAppServerPTY {
  private _alive = false;
  private _executing = false;
  private _writeBuffer = '';
  private _turnQueue: QueuedTurn[] = [];
  private _activeTurnTrace: InjectionTrace | null = null;
  private _turnCompletion: {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private _spawnFn: SpawnFn | null = null;
  private _appServerPty: IPty | null = null;
  private _rpc: WsUnixJsonRpcClient | null = null;
  private _onExitHandler: ((exitCode: number, signal?: number) => void) | null = null;
  private _outputBuffer: OutputBuffer;
  private _env: CtxEnv;
  private _config: AgentConfig;
  private _stateDir: string;
  private _cwd: string;
  private _socketPath: string;
  private _socketListenArg: string;
  private _socketCwd: string;
  // Transport: 'unix' on POSIX (AF_UNIX socket file), 'ws' on win32 (loopback
  // TCP WebSocket — AF_UNIX is non-functional in codex 0.128.0 on Windows).
  private _listenKind: 'unix' | 'ws';
  private _wsHost = '127.0.0.1';
  private _wsPort = 0;
  private _threadStatePath: string;
  private _socketPointerPath: string;
  private _threadId: string | null = null;
  private _telegramApi: TelegramAPI | null = null;
  private _chatId: string | null = null;
  private _typingLastSent = 0;

  constructor(env: CtxEnv, config: AgentConfig, logPath?: string) {
    this._env = env;
    this._config = config;
    this._cwd = config.working_directory || env.agentDir || process.cwd();
    this._stateDir = join(env.ctxRoot, 'state', env.agentName);
    this._threadStatePath = join(this._stateDir, 'codex-app-server-thread.json');
    this._socketPointerPath = join(this._stateDir, 'codex-app-server-socket.json');
    // win32 uses a loopback ws:// listener (port allocated per spawn attempt);
    // POSIX uses the AF_UNIX socket file. _socketPath/_socketListenArg/_socketCwd
    // stay meaningful only for the unix transport.
    if (platform() === 'win32') {
      this._listenKind = 'ws';
      this._socketPath = '';
      this._socketListenArg = '';
      this._socketCwd = this._stateDir;
    } else {
      this._listenKind = 'unix';
      const socket = this.resolveSocketPath();
      this._socketPath = socket.path;
      this._socketListenArg = socket.listenArg;
      this._socketCwd = socket.cwd;
    }
    this._outputBuffer = new OutputBuffer(1000, logPath, BOOTSTRAP_PATTERN);
  }

  async spawn(mode: 'fresh' | 'continue', prompt: string): Promise<void> {
    if (this._alive) {
      throw new Error('CodexAppServerPTY already spawned. Kill first.');
    }

    ensureDir(this._stateDir);
    this._alive = true;

    try {
      await this.startAppServerWithRetry();
      await this.connectRpc();
      await this.initializeRpc();
      await this.startOrResumeThread(mode);
      this._outputBuffer.push(`${BOOTSTRAP_PATTERN} thread=${this._threadId}\n`);
      if (prompt.trim()) {
        this.queueTurn([{ type: 'text', text: prompt, text_elements: [] }]);
      }
    } catch (err) {
      this._alive = false;
      this._outputBuffer.push(`[codex-app-server] degraded: ${err}\n`);
      this.kill();
      throw err;
    }
  }

  write(data: string, trace?: InjectionTrace): boolean {
    if (!this._alive) return false;

    // Submit on a real submit sequence. Historically this was a lone CR (\r,
    // KEYS.ENTER). injectMessage now sends CRLF (\r\n) — the fix for the
    // claude-code idle-prompt swallow (an idle prompt echoes a bracketed paste
    // but ignores a lone CR). This runtime intercepts writes, so it must treat
    // CRLF as a submit too; otherwise \r\n falls through to the buffer and the
    // injected message wedges, never reaching handleInput.
    // Match ONLY \r and \r\n — never a bare \n: a large chunked paste can end a
    // content slice on a lone \n and we must not submit mid-paste. If a transport
    // ever split \r\n into \r then \n, the \r still submits and the trim() below
    // absorbs the orphan \n on the next submit.
    if (data === '\r' || data === '\r\n') {
      const content = this._writeBuffer
        .replace(/\x1b\[200~/g, '')
        .replace(/\x1b\[201~/g, '')
        .trim();
      this._writeBuffer = '';
      if (content) {
        this.handleInput(content, trace).catch((err) => {
          this._outputBuffer.push(
            `[codex-app-server] input failed${this.formatTrace(trace)}: ${err}\n`,
          );
        });
      }
    } else {
      this._writeBuffer += data;
    }
    return true;
  }

  kill(): void {
    this._alive = false;
    for (const queued of this._turnQueue) {
      if (queued.trace) {
        this._outputBuffer.push(
          `[codex-app-server] inbound_delivery stage=turn_dropped${this.formatTrace(queued.trace)} reason=adapter_stopped\n`,
        );
      }
    }
    this._turnQueue = [];
    this.rejectTurnCompletion(new Error('Codex app-server stopped'));
    if (this._rpc) {
      this._rpc.close();
      this._rpc = null;
    }
    if (this._appServerPty) {
      try {
        this._appServerPty.kill();
      } catch {
        // Ignore shutdown errors.
      }
      this._appServerPty = null;
    }
    this.removeSocket();
    this._onExitHandler?.(0, undefined);
    this._onExitHandler = null;
  }

  isAlive(): boolean {
    return this._alive;
  }

  getPid(): number | null {
    return this._appServerPty?.pid ?? null;
  }

  onExit(handler: (exitCode: number, signal?: number) => void): void {
    this._onExitHandler = handler;
  }

  getOutputBuffer(): OutputBuffer {
    return this._outputBuffer;
  }

  setTelegramHandle(api: TelegramAPI, chatId: string): void {
    this._telegramApi = api;
    this._chatId = chatId;
  }

  private async handleInput(content: string, trace?: InjectionTrace): Promise<void> {
    const extracted = this.extractTelegramPayload(content);
    const input = extracted?.payload ?? content;
    const goalCommand = this.parseGoalCommand(input);
    if (goalCommand?.type === 'get') {
      await this.getGoal();
      return;
    }
    if (goalCommand?.type === 'clear') {
      await this.clearGoal();
      return;
    }
    if (goalCommand?.type === 'set') {
      await this.setGoal(goalCommand.objective);
      return;
    }
    if (input.startsWith('$')) {
      await this.handleSkillInput(input);
      return;
    }
    const slashMatch = input.match(SLASH_REWRITE_RE);
    if (slashMatch && !LOCAL_SLASH_COMMANDS.has(slashMatch[1].toLowerCase())) {
      const [, name, trailing] = slashMatch;
      const trimmed = trailing?.trim();
      const rewritten = trimmed ? `$${name} ${trimmed}` : `$${name}`;
      await this.handleSkillInput(rewritten);
      return;
    }
    const turnText = extracted?.replyDirective
      ? `${input}\n\n${extracted.replyDirective}`
      : input;
    this.queueTurn([{ type: 'text', text: turnText, text_elements: [] }], trace);
  }

  private extractTelegramPayload(
    content: string,
  ): { payload: string; replyDirective: string | null } | null {
    if (!content.startsWith('=== TELEGRAM')) return null;

    const headerMatch = content.match(/^=== TELEGRAM(?:\s+(PHOTO|DOCUMENT|VOICE|AUDIO|VIDEO|VIDEO_NOTE))?\s+from/);
    const mediaType = headerMatch?.[1] ?? null;

    const chatIdMatch = content.match(/^=== TELEGRAM[^\n]*\(chat_id:(-?\d+)\)/);
    const chatId = chatIdMatch?.[1] ?? null;

    const beforeReply = content
      .split('\n[Your last message:', 1)[0]
      .split('\nReply using:', 1)[0];

    const replyToContext = this.extractReplyToContext(beforeReply);
    const replyDirective = chatId
      ? `Reply via: cortextos bus send-telegram ${chatId} '<your reply>' — this is the only path that surfaces in Telegram and on the dashboard. Do not reply through the codex channel.`
      : null;
    const wrap = (payload: string | null): { payload: string; replyDirective: string | null } | null => {
      if (!payload) return null;
      const withReplyTo = replyToContext ? `${payload}\n\n${replyToContext}` : payload;
      return { payload: withReplyTo, replyDirective };
    };

    if (mediaType) {
      const mediaPayload = this.buildMediaPayload(mediaType, beforeReply);
      if (mediaPayload) return wrap(mediaPayload);
    }

    const lines = beforeReply
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (line.startsWith('=== TELEGRAM')) continue;
      if (line.startsWith('[Recent conversation:]')) continue;
      if (line.startsWith('[reply_to:')) continue;
      if (line.startsWith('[Replying to:')) continue;
      if (line.startsWith('/') || line.startsWith('$')) return wrap(line);
      break;
    }

    // Dynamically-sized fence (3+ backticks): the producer wraps plain Telegram
    // text with wrapFenceSafe, which GROWS the fence to outlast any backtick run
    // in the body (e.g. a nested ```ts block forces a 4-backtick wrapper). The
    // close must therefore be the SAME length as the open (backreference \1), or
    // a fixed-``` parser truncates the body at the first nested fence. Mirrors
    // buildMediaPayload's parser. Group 1 = fence, group 2 = body.
    const fencedBlocks = [...beforeReply.matchAll(/(`{3,})(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n\1/g)];
    if (fencedBlocks.length > 0) {
      return wrap(fencedBlocks[fencedBlocks.length - 1]?.[2]?.trim() || null);
    }

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (line.startsWith('=== TELEGRAM')) continue;
      if (line.startsWith('[Recent conversation:]')) continue;
      if (line.startsWith('[reply_to:')) continue;
      if (line.startsWith('[Replying to:')) continue;
      return wrap(line);
    }

    return null;
  }

  private buildMediaPayload(mediaType: string, beforeReply: string): string | null {
    // Match a dynamically-sized fence (3+ backticks): wrapFenceSafe grows the
    // fence to outlast any backtick run in the body, so the close must be the
    // same length as the open (backreference \1). Group 2 is the body.
    const captionMatch = beforeReply.match(/caption:\s*\n(`{3,})(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n\1/);
    const caption = captionMatch?.[2]?.trim() ?? '';

    const transcriptMatch = beforeReply.match(/transcript:\s*\n(`{3,})(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n\1/);
    const transcript = transcriptMatch?.[2]?.trim() ?? '';

    const localFileMatch = beforeReply.match(/^local_file:\s*(.+)$/m);
    const localFile = localFileMatch?.[1]?.trim() ?? '';

    const fileNameMatch = beforeReply.match(/^file_name:\s*(.+)$/m);
    const fileName = fileNameMatch?.[1]?.trim() ?? '';

    const durationMatch = beforeReply.match(/^duration:\s*(.+)$/m);
    const duration = durationMatch?.[1]?.trim() ?? '';

    const lines: string[] = [`[${mediaType}]`];
    if (caption) lines.push(`caption: ${caption}`);
    if (transcript) lines.push(`transcript: ${transcript}`);
    if (fileName) lines.push(`file_name: ${fileName}`);
    if (localFile) lines.push(`local_file: ${localFile}`);
    if (duration) lines.push(`duration: ${duration}`);

    return lines.length > 1 ? lines.join('\n') : null;
  }

  private extractReplyToContext(beforeReply: string): string | null {
    const telegramReplyMatch = beforeReply.match(/\[Replying to:\s*"([\s\S]*?)"\]/);
    if (telegramReplyMatch) {
      const text = telegramReplyMatch[1].slice(0, 200);
      if (text) return `[in reply to: ${text}]`;
    }

    const replyToMatch = beforeReply.match(/\[reply_to:\s*(\d+)\]/);
    if (!replyToMatch) return null;
    const messageId = replyToMatch[1];

    try {
      const outboundLog = join(this._stateDir, 'outbound-messages.jsonl');
      if (!existsSync(outboundLog)) return `[in reply to message ${messageId}]`;
      const fileLines = readFileSync(outboundLog, 'utf-8').split('\n').filter((l) => l.trim());
      for (let i = fileLines.length - 1; i >= 0; i -= 1) {
        try {
          const entry = JSON.parse(fileLines[i]) as { message_id?: number | string; text?: string };
          if (entry.message_id !== undefined && String(entry.message_id) === messageId) {
            const text = (entry.text || '').slice(0, 200);
            return text ? `[in reply to: ${text}]` : `[in reply to message ${messageId}]`;
          }
        } catch {
          // skip malformed lines
        }
      }
      return `[in reply to message ${messageId}]`;
    } catch {
      return `[in reply to message ${messageId}]`;
    }
  }

  private parseGoalCommand(content: string): { type: 'get' | 'clear' } | { type: 'set'; objective: string } | null {
    const match = content.trim().match(/^\/goal(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
    if (!match) return null;

    const objective = match[1]?.trim();
    if (!objective) return { type: 'get' };
    if (objective.toLowerCase() === 'clear') return { type: 'clear' };
    return { type: 'set', objective };
  }

  private async startAppServerWithRetry(): Promise<void> {
    const delays = [1000, 4000, 16000];
    let lastErr: unknown;

    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      try {
        this.removeSocket();
        // ws: allocate a fresh loopback port per attempt so a retry never
        // collides with a half-dead listener from the previous attempt.
        if (this._listenKind === 'ws') {
          this._wsPort = await allocateFreePort(this._wsHost);
        }
        await this.startAppServer();
        return;
      } catch (err) {
        lastErr = err;
        this.cleanupSpawnAttempt();
        this._outputBuffer.push(`[codex-app-server] spawn attempt ${attempt + 1} failed: ${err}\n`);
        if (attempt < delays.length - 1) {
          await sleep(delays[attempt]);
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private startAppServer(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this._spawnFn) {
        const nodePty = require('node-pty');
        this._spawnFn = nodePty.spawn;
      }

      const spawnFn = this._spawnFn!;
      const listenArg = this._listenKind === 'ws'
        ? `ws://${this._wsHost}:${this._wsPort}`
        : this._socketListenArg;
      const pty = spawnFn(this.resolveCodexBinary(), [
        'app-server',
        '--enable', 'goals',
        '--listen', listenArg,
      ], {
        name: 'xterm-256color',
        cols: 200,
        rows: 50,
        cwd: this._socketCwd,
        env: this.buildEnv(),
        useConpty: true,
      });

      this._appServerPty = pty;
      pty.onData((data) => {
        this._outputBuffer.push(data);
        if (data.includes('Error:')) {
          reject(new Error(data.trim()));
        }
      });
      pty.onExit(({ exitCode, signal }) => {
        if (this._appServerPty !== pty) return;
        this._appServerPty = null;
        this._alive = false;
        this.rejectTurnCompletion(new Error('Codex app-server exited'));
        this._onExitHandler?.(exitCode, signal);
      });

      this.waitForSocket().then(resolve, reject);
    });
  }

  private async waitForSocket(timeoutMs = 15000): Promise<void> {
    const start = Date.now();
    // ws (win32): the app-server exposes /readyz once the WebSocket listener is
    // accepting — a true readiness signal (port-open can precede readiness).
    if (this._listenKind === 'ws') {
      let lastErr = '';
      while (Date.now() - start < timeoutMs) {
        try {
          await httpReadyz(this._wsHost, this._wsPort);
          return;
        } catch (err) {
          lastErr = (err as Error).message;
        }
        await sleep(150);
      }
      throw new Error(`Timed out waiting for app-server readyz at ${this._wsHost}:${this._wsPort} (${lastErr})`);
    }
    // unix (POSIX): wait for the AF_UNIX socket file to appear.
    while (Date.now() - start < timeoutMs) {
      if (existsSync(this._socketPath)) return;
      await sleep(100);
    }
    throw new Error(`Timed out waiting for app-server socket: ${this._socketPath}`);
  }

  private async connectRpc(): Promise<void> {
    const target: RpcTarget = this._listenKind === 'ws'
      ? { host: this._wsHost, port: this._wsPort }
      : this._socketPath;
    this._rpc = new WsUnixJsonRpcClient(target);
    this._rpc.onMessage((message) => this.handleRpcMessage(message));
    await this._rpc.connect();
  }

  private async initializeRpc(): Promise<void> {
    await this.request('initialize', {
      clientInfo: {
        name: 'cortextos',
        title: 'cortextOS',
        version: this.getPackageVersion(),
      },
      capabilities: { experimentalApi: true },
    });
    this._rpc?.notify('initialized');
  }

  private async startOrResumeThread(mode: 'fresh' | 'continue'): Promise<void> {
    const persisted = this.readThreadState();
    if (persisted) {
      try {
        const resumed = await this.request<ThreadResponse>('thread/resume', {
          threadId: persisted.threadId,
          cwd: this._cwd,
          ...THREAD_PERMISSION_OVERRIDES,
          config: { features: { goals: true } },
          excludeTurns: true,
          persistExtendedHistory: true,
        });
        this.setThreadId(resumed.result?.thread.id || persisted.threadId);
        return;
      } catch (err) {
        this._outputBuffer.push(`[codex-app-server] persisted resume failed: ${err}\n`);
      }
    }

    if (mode === 'continue') {
      const latest = await this.findLatestThreadForCwd();
      if (latest) {
        const resumed = await this.request<ThreadResponse>('thread/resume', {
          threadId: latest,
          cwd: this._cwd,
          ...THREAD_PERMISSION_OVERRIDES,
          config: { features: { goals: true } },
          excludeTurns: true,
          persistExtendedHistory: true,
        });
        this.setThreadId(resumed.result?.thread.id || latest);
        return;
      }
    }

    const started = await this.request<ThreadResponse>('thread/start', {
      cwd: this._cwd,
      ...THREAD_PERMISSION_OVERRIDES,
      config: { features: { goals: true } },
      sessionStartSource: 'startup',
      experimentalRawEvents: false,
      persistExtendedHistory: true,
    });
    this.setThreadId(started.result!.thread.id);
  }

  private async findLatestThreadForCwd(): Promise<string | null> {
    const response = await this.request<{ data: Array<{ id: string; cwd?: string }> }>('thread/list', {
      cwd: this._cwd,
      limit: 1,
      sortKey: 'updated_at',
      sortDirection: 'desc',
      archived: false,
    });
    return response.result?.data?.[0]?.id || null;
  }

  private queueTurn(input: unknown[], trace?: InjectionTrace): void {
    this._turnQueue.push({ input, trace });
    if (trace) {
      this._outputBuffer.push(
        `[codex-app-server] inbound_delivery stage=turn_queued${this.formatTrace(trace)}\n`,
      );
    }
    this.kickDrainQueue();
  }

  private kickDrainQueue(): void {
    if (this._executing || !this._alive || this._turnQueue.length === 0) return;
    this.drainQueue().catch((err) => {
      this._outputBuffer.push(`[codex-app-server] turn queue failed: ${err}\n`);
      this._executing = false;
      if (this._alive && this._turnQueue.length > 0) {
        this.kickDrainQueue();
      }
    });
  }

  private async drainQueue(): Promise<void> {
    if (this._executing) return;
    this._executing = true;
    try {
      while (this._alive && this._turnQueue.length > 0) {
        const queued = this._turnQueue.shift()!;
        this._activeTurnTrace = queued.trace ?? null;
        try {
          if (queued.trace) {
            await this.startTurn(queued.input, queued.trace);
          } else {
            await this.startTurn(queued.input);
          }
        } catch (err) {
          this._outputBuffer.push(
            `[codex-app-server] inbound_delivery stage=turn_failed${this.formatTrace(queued.trace)} error=${JSON.stringify(String(err))}\n`,
          );
          this._outputBuffer.push(`[codex-app-server] dropping failed turn input: ${err}\n`);
        } finally {
          this._activeTurnTrace = null;
        }
      }
    } finally {
      this._executing = false;
      if (this._alive && this._turnQueue.length > 0) {
        this.kickDrainQueue();
      }
    }
  }

  private async startTurn(input: unknown[], trace?: InjectionTrace): Promise<void> {
    if (!this._threadId) throw new Error('No Codex app-server thread is active');
    const completion = this.createTurnCompletion();
    const response = await this.request<TurnStartResponse>('turn/start', {
      threadId: this._threadId,
      input,
      ...TURN_PERMISSION_OVERRIDES,
    });
    if (trace) {
      const turnId = response.result?.turn?.id ?? 'unknown';
      this._outputBuffer.push(
        `[codex-app-server] inbound_delivery stage=turn_start_accepted${this.formatTrace(trace)} turn_id=${turnId}\n`,
      );
    }
    await completion;
  }

  private formatTrace(trace?: InjectionTrace): string {
    if (!trace) return '';
    return ` attempt_id=${trace.attemptId} message_ids=${trace.messageIds.join(',') || '-'}`;
  }

  /**
   * Local-command reply: writes to the agent log AND mirrors back to Telegram.
   * Local commands (`/goal`, `$skill` errors) are handled inside the adapter
   * without an LLM turn, so the user only sees a response if we send it.
   */
  private replyLocal(text: string): void {
    this._outputBuffer.push(text + '\n');
    if (this._telegramApi && this._chatId) {
      this._telegramApi.sendMessage(this._chatId, text, undefined, { parseMode: null }).catch(() => {});
    }
  }

  private async setGoal(objective: string): Promise<void> {
    if (!this._threadId) throw new Error('No Codex app-server thread is active');
    const response = await this.request<GoalResponse>('thread/goal/set', {
      threadId: this._threadId,
      objective,
    });
    this.replyLocal(`[goal] ${response.result?.goal?.status || 'active'}: ${objective}`);
  }

  private async getGoal(): Promise<void> {
    if (!this._threadId) throw new Error('No Codex app-server thread is active');
    const response = await this.request<GoalResponse>('thread/goal/get', { threadId: this._threadId });
    const goal = response.result?.goal;
    this.replyLocal(goal?.objective
      ? `[goal] ${goal.status || 'active'}: ${goal.objective}`
      : '[goal] none set');
  }

  private async clearGoal(): Promise<void> {
    if (!this._threadId) throw new Error('No Codex app-server thread is active');
    await this.request('thread/goal/clear', { threadId: this._threadId });
    this.replyLocal('[goal] cleared');
  }

  private async handleSkillInput(content: string): Promise<void> {
    const match = content.match(/^\$([A-Za-z0-9:_-]+)(?:\s+([\s\S]*))?$/);
    if (!match) {
      this.replyLocal('[skill] expected $skill_name [text]');
      return;
    }

    const [, skillName, trailingText] = match;
    const skills = await this.request<SkillsListResponse>('skills/list', {
      cwds: [this._cwd],
      forceReload: false,
    });
    const allSkills = (skills.result?.data || []).flatMap((entry) => entry.skills || []);
    const exact = allSkills.find((skill) => skill.enabled !== false && skill.name === skillName);
    if (!exact) {
      const matches = allSkills
        .filter((skill) => skill.enabled !== false && skill.name.includes(skillName))
        .slice(0, 5)
        .map((skill) => skill.name);
      this.replyLocal(matches.length > 0
        ? `[skill] unknown "${skillName}". Did you mean: ${matches.join(', ')}?`
        : `[skill] unknown "${skillName}". No enabled matches found.`);
      return;
    }

    const input: unknown[] = [{ type: 'skill', name: exact.name, path: exact.path }];
    if (trailingText?.trim()) {
      input.push({ type: 'text', text: trailingText.trim(), text_elements: [] });
    }
    this.queueTurn(input);
  }

  private handleRpcMessage(message: unknown): void {
    if (!isRecord(message)) return;

    if ('method' in message && 'id' in message) {
      const method = String(message.method);
      const id = message.id as number | string;
      this._outputBuffer.push(`[codex-app-server] unsupported request: ${method}\n`);
      this.emitUnsupportedRequestEvent(method);
      this._rpc?.respondError(id, -32601, `Unsupported app-server request: ${method}`);
      return;
    }

    if (!('method' in message)) return;
    const method = String(message.method);
    const params = isRecord(message.params) ? message.params : {};

    switch (method) {
      case 'thread/started':
        this._outputBuffer.push('[codex-app-server] thread started\n');
        break;
      case 'thread/status/changed':
        this._outputBuffer.push(`[codex-app-server] status ${JSON.stringify(params.status)}\n`);
        if (isRecord(params.status) && params.status.type === 'idle') {
          this.writeIdleFlag();
        } else {
          this.maybeFireTyping();
        }
        break;
      case 'turn/started':
        this.maybeFireTyping();
        if (this._activeTurnTrace) {
          const turn = isRecord(params.turn) ? params.turn : null;
          const turnId = turn && typeof turn.id === 'string'
            ? turn.id
            : typeof params.turnId === 'string'
              ? params.turnId
              : 'unknown';
          this._outputBuffer.push(
            `[codex-app-server] inbound_delivery stage=turn_started${this.formatTrace(this._activeTurnTrace)} turn_id=${turnId}\n`,
          );
        }
        this._outputBuffer.push('[codex-app-server] turn started\n');
        break;
      case 'turn/completed':
        this.writeIdleFlag();
        if (this._activeTurnTrace) {
          const turn = isRecord(params.turn) ? params.turn : null;
          const turnId = turn && typeof turn.id === 'string'
            ? turn.id
            : typeof params.turnId === 'string'
              ? params.turnId
              : 'unknown';
          this._outputBuffer.push(
            `[codex-app-server] inbound_delivery stage=turn_completed${this.formatTrace(this._activeTurnTrace)} turn_id=${turnId}\n`,
          );
        }
        this._outputBuffer.push('[codex-app-server] turn completed\n');
        this.resolveTurnCompletion();
        break;
      case 'item/agentMessage/delta':
        if (typeof params.delta === 'string') {
          this._outputBuffer.push(params.delta);
        }
        this.maybeFireTyping();
        break;
      case 'item/completed':
        if (isRecord(params.item) && params.item.type === 'agentMessage' && typeof params.item.text === 'string') {
          this._outputBuffer.push('\n');
        }
        break;
      case 'turn/plan/updated':
      case 'item/plan/delta':
        this._outputBuffer.push(`[plan] ${JSON.stringify(params)}\n`);
        this.maybeFireTyping();
        break;
      case 'thread/goal/updated':
        if (isRecord(params.goal)) {
          this._outputBuffer.push(`[goal] ${params.goal.status || 'active'}: ${params.goal.objective || ''}\n`);
        }
        break;
      case 'thread/goal/cleared':
        this._outputBuffer.push('[goal] cleared\n');
        break;
      case 'error':
        this._outputBuffer.push(`[codex-app-server] error: ${JSON.stringify(params)}\n`);
        this.rejectTurnCompletion(new Error(JSON.stringify(params)));
        break;
      case 'thread/tokenUsage/updated':
        this.writeContextStatus(params);
        this.appendCodexTokenLog(params);
        this._outputBuffer.push(`[codex-app-server:event] ${method}\n`);
        break;
      case 'warning':
      case 'mcpServer/startupStatus/updated':
      case 'account/rateLimits/updated':
      case 'skills/changed':
      case 'item/started':
        this._outputBuffer.push(`[codex-app-server:event] ${method}\n`);
        break;
      default:
        this._outputBuffer.push(`[codex-app-server:event] ${method}\n`);
    }
  }

  private request<T>(method: string, params: unknown): Promise<JsonRpcResponse<T>> {
    if (!this._rpc) throw new Error('Codex app-server RPC is not connected');
    return this._rpc.request<T>(method, params);
  }

  private createTurnCompletion(timeoutMs = 30 * 60 * 1000): Promise<void> {
    if (this._turnCompletion) {
      this.rejectTurnCompletion(new Error('Superseded by a new turn'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._turnCompletion = null;
        reject(new Error('Timed out waiting for turn/completed'));
      }, timeoutMs);
      this._turnCompletion = { resolve, reject, timer };
    });
  }

  private resolveTurnCompletion(): void {
    if (!this._turnCompletion) return;
    const pending = this._turnCompletion;
    this._turnCompletion = null;
    clearTimeout(pending.timer);
    pending.resolve();
  }

  private rejectTurnCompletion(err: Error): void {
    if (!this._turnCompletion) return;
    const pending = this._turnCompletion;
    this._turnCompletion = null;
    clearTimeout(pending.timer);
    pending.reject(err);
  }

  private emitUnsupportedRequestEvent(method: string): void {
    try {
      const paths = resolvePaths(this._env.agentName, this._env.instanceId, this._env.org);
      logEvent(
        paths,
        this._env.agentName,
        this._env.org,
        'error',
        'codex_app_server_unsupported_request',
        'error',
        {
          runtime: 'codex-app-server',
          method,
          thread_id: this._threadId,
        },
      );
    } catch {
      // OutputBuffer warning above is the user-visible fallback.
    }
  }

  private setThreadId(threadId: string): void {
    this._threadId = threadId;
    const state: ThreadState = {
      threadId,
      cwd: this._cwd,
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(this._threadStatePath, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  }

  /**
   * Translate a `thread/tokenUsage/updated` notification from codex-app-server
   * into the context_status.json shape consumed by the FastChecker context
   * monitor. Writes atomically; failures are non-fatal (observability only).
   *
   * Mapping (per codex schema ThreadTokenUsageUpdatedNotification → ThreadTokenUsage):
   *   - used_percentage = last.totalTokens / cap * 100  (clamped to [0, 100])
   *   - context_window_size = modelContextWindow ?? config.codex_context_cap ?? 256000
   *   - exceeds_200k_tokens = last.totalTokens > 200000
   *   - current_usage.{input,output,cache_read} from last.{input,output,cachedInput}Tokens
   *   - session_id = current threadId
   *
   * CRITICAL (codex-halt-rootcause.md, Fix A): use `tokenUsage.last` — the
   * most-recent turn's breakdown, which reflects the CURRENT context-window
   * occupancy — NOT `tokenUsage.total`, which is CUMULATIVE lifetime tokens
   * (climbs to 167M+ across a session) and pegged used_percentage at 100%
   * forever, wedging codex's context monitor and blocking auto-handoff.
   * The cumulative `total` still feeds appendCodexTokenLog() for cost reporting.
   */
  private writeContextStatus(params: Record<string, unknown>): void {
    const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : null;
    if (!tokenUsage) return;
    // Current-window usage lives in `last`; fall back to nothing (skip the
    // write) rather than reintroducing the cumulative-`total` 100%-peg bug.
    const last = isRecord(tokenUsage.last) ? tokenUsage.last : null;
    if (!last) return;
    const totalTokens = typeof last.totalTokens === 'number' ? last.totalTokens : null;
    if (totalTokens === null) return;

    const modelContextWindow = typeof tokenUsage.modelContextWindow === 'number'
      ? tokenUsage.modelContextWindow
      : null;
    const cap = modelContextWindow ?? this._config.codex_context_cap ?? 256000;
    const usedPct = cap > 0 ? Math.min(100, (totalTokens / cap) * 100) : null;

    const inputTokens = typeof last.inputTokens === 'number' ? last.inputTokens : 0;
    const outputTokens = typeof last.outputTokens === 'number' ? last.outputTokens : 0;
    const cachedInputTokens = typeof last.cachedInputTokens === 'number' ? last.cachedInputTokens : 0;

    const payload = JSON.stringify({
      used_percentage: usedPct,
      context_window_size: cap,
      exceeds_200k_tokens: totalTokens > 200000,
      current_usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: cachedInputTokens,
        cache_creation_input_tokens: 0,
      },
      session_id: this._threadId,
      written_at: new Date().toISOString(),
    });

    try {
      atomicWriteSync(join(this._stateDir, 'context_status.json'), payload);
    } catch {
      // Non-fatal: FastChecker will skip stale/missing files gracefully.
    }
  }

  /**
   * Append a per-turn token usage record to <ctxRoot>/logs/<agent>/codex-tokens.jsonl
   * so the dashboard cost-parser can scan it alongside ~/.claude/projects/*.jsonl.
   * One JSONL line per `thread/tokenUsage/updated` notification; dedup by
   * (session_id, turn_id) is the parser's responsibility.
   */
  private appendCodexTokenLog(params: Record<string, unknown>): void {
    const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : null;
    if (!tokenUsage) return;
    const total = isRecord(tokenUsage.total) ? tokenUsage.total : null;
    if (!total) return;

    const turnId = typeof params.turnId === 'string' ? params.turnId : null;
    if (!turnId || !this._threadId) return;

    const reportedModel = ['model', 'modelName', 'modelSlug']
      .map((key) => tokenUsage[key])
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0);

    const entry = {
      timestamp: new Date().toISOString(),
      model: reportedModel?.trim() || this._config.model || 'gpt-5-codex',
      input_tokens: typeof total.inputTokens === 'number' ? total.inputTokens : 0,
      output_tokens: typeof total.outputTokens === 'number' ? total.outputTokens : 0,
      cache_read_tokens: typeof total.cachedInputTokens === 'number' ? total.cachedInputTokens : 0,
      cache_write_tokens: 0,
      session_id: this._threadId,
      turn_id: turnId,
    };

    try {
      const logDir = join(this._env.ctxRoot, 'logs', this._env.agentName);
      ensureDir(logDir);
      appendFileSync(join(logDir, 'codex-tokens.jsonl'), `${JSON.stringify(entry)}\n`);
    } catch {
      // Non-fatal: cost reporting is observability only.
    }
  }

  private readThreadState(): ThreadState | null {
    if (!existsSync(this._threadStatePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this._threadStatePath, 'utf-8')) as ThreadState;
      return parsed.cwd === this._cwd && parsed.threadId ? parsed : null;
    } catch {
      return null;
    }
  }

  private resolveSocketPath(): { path: string; listenArg: string; cwd: string } {
    const defaultPath = join(this._stateDir, SOCKET_BASENAME);
    if (Buffer.byteLength(defaultPath) < SOCKET_PATH_WARN_BYTES) {
      return { path: defaultPath, listenArg: `unix://./${SOCKET_BASENAME}`, cwd: this._stateDir };
    }

    const fallbackBasename = `cas-${randomBytes(4).toString('hex')}.sock`;
    const fallback = join('/tmp', fallbackBasename);
    const pointer: SocketPointer = {
      socketPath: fallback,
      fallback: true,
      reason: 'state socket path exceeded 100 bytes',
      updatedAt: new Date().toISOString(),
    };
    try {
      ensureDir(this._stateDir);
      writeFileSync(this._socketPointerPath, `${JSON.stringify(pointer, null, 2)}\n`, 'utf-8');
    } catch {
      // Non-fatal; spawn will still use fallback path.
    }
    return { path: fallback, listenArg: `unix://./${fallbackBasename}`, cwd: '/tmp' };
  }

  private removeSocket(): void {
    // ws transport has no on-disk socket file to clean up.
    if (this._listenKind !== 'unix') return;
    try {
      if (existsSync(this._socketPath)) unlinkSync(this._socketPath);
    } catch {
      // Ignore stale socket cleanup failures.
    }
  }

  private cleanupSpawnAttempt(): void {
    const pty = this._appServerPty;
    this._appServerPty = null;
    if (pty) {
      try {
        pty.kill();
      } catch {
        // Ignore failed attempt cleanup errors.
      }
    }
    this.removeSocket();
  }

  private writeIdleFlag(): void {
    try {
      writeFileSync(join(this._stateDir, 'last_idle.flag'), Math.floor(Date.now() / 1000).toString(), 'utf-8');
    } catch {
      // Non-fatal.
    }
  }

  private maybeFireTyping(): void {
    if (!this._telegramApi || !this._chatId) return;
    const now = Date.now();
    if (now - this._typingLastSent < 4000) return;
    this._typingLastSent = now;
    this._telegramApi.sendChatAction(this._chatId, 'typing').catch(() => { /* non-fatal */ });
  }

  /**
   * Resolve the codex CLI launcher name for the current platform.
   *
   * On Windows, npm global installs ship `codex` (POSIX shim), `codex.cmd`,
   * and `codex.ps1` — there is no `codex.exe`. node-pty/ConPTY's CreateProcess
   * cannot launch the extensionless shim and fails with "Cannot create process,
   * error code: 2" (ERROR_FILE_NOT_FOUND). Probe PATH for the `.cmd` wrapper
   * (or a future `.exe`) and return its bare name so node-pty resolves it.
   */
  private resolveCodexBinary(): string {
    if (platform() !== 'win32') return 'codex';
    const pathDirs = (process.env.PATH || '').split(';').filter(Boolean);
    for (const ext of ['.exe', '.cmd']) {
      for (const dir of pathDirs) {
        if (existsSync(join(dir, `codex${ext}`))) {
          return `codex${ext}`;
        }
      }
    }
    return 'codex.cmd';
  }

  private buildEnv(): Record<string, string> {
    const env: Record<string, string> = {};

    const keepVars = [
      'PATH', 'HOME', 'USER', 'SHELL', 'TERM', 'LANG', 'LC_ALL',
      'TMPDIR', 'TEMP', 'TMP', 'NODE_PATH', 'COMSPEC', 'PATHEXT', 'USERPROFILE',
      // Windows essentials. Stripping SystemRoot/windir makes the bundled Node
      // in codex.cmd crash at startup with `Assertion failed: ncrypto::CSPRNG`
      // (OpenSSL RNG cannot seed without the Windows crypto DLLs SystemRoot
      // resolves) — the app-server socket then never opens and we crash-loop.
      'SystemDrive', 'SystemRoot', 'windir',
      'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ALLUSERSPROFILE',
      'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
      'HOMEDRIVE', 'HOMEPATH', 'PUBLIC',
    ];
    for (const key of keepVars) {
      if (process.env[key]) env[key] = process.env[key]!;
    }

    // Windows: ensure UTF-8 locale so emoji/Unicode survive the PTY round-trip.
    if (platform() === 'win32') {
      if (!env['LANG']) env['LANG'] = 'en_US.UTF-8';
      if (!env['LC_ALL']) env['LC_ALL'] = 'en_US.UTF-8';
      if (!process.env['PYTHONIOENCODING']) env['PYTHONIOENCODING'] = 'utf-8';
      this.ensureWindowsCryptoEnv(env);
    }

    env['CTX_INSTANCE_ID'] = this._env.instanceId;
    env['CTX_ROOT'] = this._env.ctxRoot;
    env['CTX_FRAMEWORK_ROOT'] = this._env.frameworkRoot;
    env['CTX_AGENT_NAME'] = this._env.agentName;
    env['CTX_ORG'] = this._env.org;
    env['CTX_AGENT_DIR'] = this._env.agentDir;
    env['CTX_PROJECT_ROOT'] = this._env.projectRoot;

    if (this._env.org && this._env.projectRoot) {
      this.loadEnvFile(join(this._env.projectRoot, 'orgs', this._env.org, 'secrets.env'), env);
    }
    this.loadEnvFile(join(this._env.agentDir, '.env'), env);

    if (env['CHAT_ID']) env['CTX_TELEGRAM_CHAT_ID'] = env['CHAT_ID'];
    if (this._config.timezone) {
      env['CTX_TIMEZONE'] = this._config.timezone;
      env['TZ'] = this._config.timezone;
    }

    applyV8HeapCap(env, this._env.agentName, this._config.v8_heap_mb, 'codex-app-server');

    return env;
  }

  /**
   * Guarantee the Windows env vars that bundled Node needs to seed its CSPRNG.
   *
   * The codex.cmd launcher runs a bundled Node whose OpenSSL RNG seeds at
   * process-init via the Windows CNG `BCryptGenRandom` API. CNG resolves its
   * RNG provider DLL (bcryptprimitives.dll) under `%SystemRoot%\System32`. If
   * the spawned child's environment block omits `SystemRoot`, CNG cannot
   * initialize, `RAND_bytes` fails, and Node aborts at startup with
   * `Assertion failed: ncrypto::CSPRNG(nullptr, 0)` (exit 134) — the app-server
   * socket never opens and we crash-loop.
   *
   * The plain keepVars pass-through is fragile: it only forwards SystemRoot if
   * our OWN process inherited it. If this daemon is ever launched with a
   * stripped environment, the child still crashes. So derive a guaranteed
   * value (SystemRoot -> windir -> SystemDrive\Windows -> C:\Windows), mirror
   * it to `windir`, and make sure `%SystemRoot%\System32` is on PATH so the CNG
   * DLLs are loadable regardless of how PATH was assembled.
   */
  private ensureWindowsCryptoEnv(env: Record<string, string>): void {
    // Resolve a raw root, preferring already-kept vars, then our own process,
    // then derive from the drive. Normalize away trailing separators so we
    // never emit a malformed `C:\Windows\\System32`.
    const rawRoot =
      env['SystemRoot'] ||
      env['windir'] ||
      process.env['SystemRoot'] ||
      process.env['windir'] ||
      '';
    let systemRoot = rawRoot.replace(/[\\/]+$/, '');

    // Derive the drive from SystemRoot when possible so a non-C: Windows
    // install stays self-consistent; only fall back to inherited/ C:.
    const driveFromRoot = /^([A-Za-z]:)/.exec(systemRoot)?.[1];
    const systemDrive =
      driveFromRoot || env['SystemDrive'] || process.env['SystemDrive'] || 'C:';
    if (!systemRoot) systemRoot = `${systemDrive}\\Windows`;

    // Force a single canonical root across both resolver names — a stale or
    // mismatched inherited windir would otherwise point CNG at the wrong place.
    env['SystemRoot'] = systemRoot;
    env['windir'] = systemRoot;
    env['SystemDrive'] = systemDrive;

    const system32 = `${systemRoot}\\System32`;
    const pathParts = (env['PATH'] || '').split(';').filter(Boolean);
    const hasSystem32 = pathParts.some(
      (p) => p.replace(/[\\/]+$/, '').toLowerCase() === system32.toLowerCase(),
    );
    if (!hasSystem32) {
      env['PATH'] = pathParts.length ? `${env['PATH']};${system32}` : system32;
    }
  }

  private loadEnvFile(path: string, env: Record<string, string>): void {
    if (!existsSync(path)) return;
    try {
      for (const line of readFileSync(path, 'utf-8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          env[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim();
        }
      }
    } catch {
      // Ignore env file read errors.
    }
  }

  private getPackageVersion(): string {
    try {
      const pkg = require('../../package.json') as { version?: string };
      return pkg.version || '0.0.0';
    } catch {
      return '0.0.0';
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Allocate a free loopback TCP port by binding to port 0 and reading back the
 * OS-assigned port. There is a small TOCTOU window between close and the
 * app-server re-binding it, but the ephemeral range makes a collision unlikely
 * and a clash surfaces as a spawn-attempt failure that the retry loop handles.
 */
function allocateFreePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('failed to allocate free port'))));
    });
  });
}

/**
 * Resolve when codex app-server's HTTP readiness endpoint returns 2xx. Used as
 * the ws:// readiness gate — port-open can precede the WebSocket listener being
 * ready to accept, so /readyz is the authoritative signal.
 */
function httpReadyz(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host, port, path: '/readyz', timeout: 2000 }, (res) => {
      const status = res.statusCode ?? 0;
      res.resume(); // drain
      if (status >= 200 && status < 300) resolve();
      else reject(new Error(`readyz status ${status}`));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('readyz timeout')));
  });
}
