import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'path';

const fsMocks = {
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  appendFileSync: vi.fn(),
};

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    get existsSync() { return fsMocks.existsSync; },
    get readFileSync() { return fsMocks.readFileSync; },
    get writeFileSync() { return fsMocks.writeFileSync; },
    get unlinkSync() { return fsMocks.unlinkSync; },
    get appendFileSync() { return fsMocks.appendFileSync; },
  };
});

const atomicWriteSyncMock = vi.fn();

vi.mock('../../../src/utils/atomic.js', () => ({
  ensureDir: vi.fn(),
  atomicWriteSync: atomicWriteSyncMock,
}));

vi.mock('node-pty', () => ({
  spawn: vi.fn().mockReturnValue({
    pid: 88,
    write: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
    kill: vi.fn(),
  }),
}));

let mockPlatformValue: NodeJS.Platform = process.platform;
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  return {
    ...actual,
    platform: () => mockPlatformValue,
    homedir: actual.homedir,
  };
});

const requestMock = vi.fn();
const notifyMock = vi.fn();
const closeMock = vi.fn();
const respondErrorMock = vi.fn();
const logEventMock = vi.fn();
let messageHandler: ((message: unknown) => void) | null = null;

vi.mock('../../../src/utils/ws-unix-client.js', () => ({
  WsUnixJsonRpcClient: vi.fn().mockImplementation(function WsUnixJsonRpcClient() {
    return {
      connect: vi.fn().mockResolvedValue(undefined),
      close: closeMock,
      notify: notifyMock,
      respondError: respondErrorMock,
      onMessage: vi.fn().mockImplementation((handler: (message: unknown) => void) => {
        messageHandler = handler;
        return vi.fn();
      }),
      request: requestMock,
    };
  }),
}));

vi.mock('../../../src/bus/event.js', () => ({
  logEvent: logEventMock,
}));

const { CodexAppServerPTY } = await import('../../../src/pty/codex-app-server-pty.js');
const { WsUnixJsonRpcClient } = await import('../../../src/utils/ws-unix-client.js');

const mockEnv = {
  instanceId: 'test',
  ctxRoot: '/tmp/ctx',
  frameworkRoot: '/tmp/fw',
  agentName: 'codex-app-agent',
  agentDir: '/tmp/fw/orgs/acme/agents/codex-app-agent',
  org: 'acme',
  projectRoot: '/tmp/fw',
};

beforeEach(() => {
  fsMocks.existsSync.mockReset().mockReturnValue(false);
  fsMocks.readFileSync.mockReset();
  fsMocks.writeFileSync.mockReset();
  fsMocks.unlinkSync.mockReset();
  fsMocks.appendFileSync.mockReset();
  requestMock.mockReset();
  notifyMock.mockReset();
  closeMock.mockReset();
  respondErrorMock.mockReset();
  logEventMock.mockReset();
  atomicWriteSyncMock.mockReset();
  messageHandler = null;
  (WsUnixJsonRpcClient as unknown as { mockClear(): void }).mockClear();
});

describe('CodexAppServerPTY socket path policy (POSIX unix:// transport)', () => {
  // These assert the AF_UNIX socket-file policy, which only applies off-Windows.
  beforeEach(() => { mockPlatformValue = 'linux'; });
  afterEach(() => { mockPlatformValue = process.platform; });

  it('uses codex.sock in the agent state dir by default', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    expect((pty as unknown as { _listenKind: string })._listenKind).toBe('unix');
    expect((pty as unknown as { _socketPath: string })._socketPath).toBe(join('/tmp/ctx/state/codex-app-agent', 'codex.sock'));
    expect((pty as unknown as { _socketListenArg: string })._socketListenArg).toBe('unix://./codex.sock');
  });

  it('falls back to /tmp/cas-*.sock when the state socket path is too long', () => {
    const longEnv = {
      ...mockEnv,
      ctxRoot: `/tmp/${'x'.repeat(120)}`,
    };
    const pty = new CodexAppServerPTY(longEnv, {});
    const socketPath = (pty as unknown as { _socketPath: string })._socketPath;
    expect(socketPath).toMatch(/[\/\\]cas-[a-f0-9]{8}\.sock$/);
    expect((pty as unknown as { _socketListenArg: string })._socketListenArg).toMatch(/^unix:\/\/\.\/cas-[a-f0-9]{8}\.sock$/);
    expect((pty as unknown as { _socketCwd: string })._socketCwd).toBe('/tmp');
    expect(fsMocks.writeFileSync).toHaveBeenCalledWith(
      expect.stringContaining('codex-app-server-socket.json'),
      expect.stringContaining('"fallback": true'),
      'utf-8',
    );
  });

  it('connectRpc targets the AF_UNIX socket path on POSIX', async () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    await (pty as unknown as { connectRpc(): Promise<void> }).connectRpc();
    expect(WsUnixJsonRpcClient).toHaveBeenCalledWith(join('/tmp/ctx/state/codex-app-agent', 'codex.sock'));
  });
});

describe('CodexAppServerPTY transport policy (win32 ws:// transport)', () => {
  // AF_UNIX is non-functional in codex 0.128.0 on Windows; win32 must use a
  // loopback ws:// listener instead of a unix socket file.
  beforeEach(() => { mockPlatformValue = 'win32'; });
  afterEach(() => { mockPlatformValue = process.platform; });

  it('selects the ws transport with no on-disk socket file on win32', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    expect((pty as unknown as { _listenKind: string })._listenKind).toBe('ws');
    expect((pty as unknown as { _socketPath: string })._socketPath).toBe('');
    expect((pty as unknown as { _wsHost: string })._wsHost).toBe('127.0.0.1');
    // socket cwd still points at the agent state dir (harmless for ws).
    expect((pty as unknown as { _socketCwd: string })._socketCwd).toBe(join('/tmp/ctx/state/codex-app-agent'));
  });

  it('connectRpc targets loopback host/port over TCP on win32', async () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _wsPort: number })._wsPort = 54321;
    await (pty as unknown as { connectRpc(): Promise<void> }).connectRpc();
    expect(WsUnixJsonRpcClient).toHaveBeenCalledWith({ host: '127.0.0.1', port: 54321 });
  });

  it('removeSocket is a no-op for the ws transport (no socket file to unlink)', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { removeSocket(): void }).removeSocket();
    expect(fsMocks.unlinkSync).not.toHaveBeenCalled();
  });
});

describe('CodexAppServerPTY command mapping', () => {
  function makeReadyPty() {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _alive: boolean })._alive = true;
    (pty as unknown as { _threadId: string })._threadId = 'thread-1';
    (pty as unknown as { _rpc: { request: typeof requestMock; respondError: typeof respondErrorMock } })._rpc = {
      request: requestMock,
      respondError: respondErrorMock,
    };
    return pty;
  }

  it('maps /goal to thread/goal/get', async () => {
    requestMock.mockResolvedValue({ result: { goal: null } });
    const pty = makeReadyPty();
    pty.write('/goal');
    pty.write('\r');
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledWith('thread/goal/get', { threadId: 'thread-1' });
    expect(pty.getOutputBuffer().getRecent()).toContain('[goal] none set');
  });

  it('submits on a CRLF (\\r\\n) write, not just a lone CR — idle-injection fix, fleet-safe', async () => {
    // injectMessage now sends CRLF as the deferred submit (the claude-code
    // idle-prompt swallow fix). This runtime intercepts writes, so write() must
    // treat \r\n as a submit too — otherwise injected cron/telegram messages
    // buffer forever and the codex agent wedges. Negative-control: with the old
    // exact `data === '\r'`, \r\n falls to buffer-append and this RPC is NEVER
    // called (the test fails), proving the guard reproduces-then-resolves the
    // cross-runtime regression the same way the claude-code inject test does.
    requestMock.mockResolvedValue({ result: { goal: null } });
    const pty = makeReadyPty();
    pty.write('/goal');
    pty.write('\r\n');
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledWith('thread/goal/get', { threadId: 'thread-1' });
    expect(pty.getOutputBuffer().getRecent()).toContain('[goal] none set');
  });

  it('maps Telegram-delivered /goal with bot suffix to native goal get', async () => {
    requestMock.mockResolvedValue({ result: { goal: null } });
    const pty = makeReadyPty();
    pty.write(`=== TELEGRAM from [USER: James] (chat_id:7940429114) ===
[Recent conversation:]
[user]: prior
\`\`\`
old fenced text
\`\`\`
/goal@codex_app_server_test_bot
[Your last message: "previous"]
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`);
    pty.write('\r');
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledWith('thread/goal/get', { threadId: 'thread-1' });
    expect(requestMock).not.toHaveBeenCalledWith('turn/start', expect.anything());
    expect(pty.getOutputBuffer().getRecent()).toContain('[goal] none set');
  });

  it('maps Telegram-delivered /goal set and clear variants without starting a turn', async () => {
    requestMock
      .mockResolvedValueOnce({ result: { goal: { status: 'active' } } })
      .mockResolvedValueOnce({ result: { cleared: true } });
    const pty = makeReadyPty();

    pty.write(`=== TELEGRAM from [USER: James] (chat_id:7940429114) ===
/goal@codex_app_server_test_bot Ship native slash routing
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`);
    pty.write('\r');
    await Promise.resolve();

    pty.write(`=== TELEGRAM from [USER: James] (chat_id:7940429114) ===
/goal clear
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`);
    pty.write('\r');
    await Promise.resolve();

    expect(requestMock).toHaveBeenNthCalledWith(1, 'thread/goal/set', {
      threadId: 'thread-1',
      objective: 'Ship native slash routing',
    });
    expect(requestMock).toHaveBeenNthCalledWith(2, 'thread/goal/clear', { threadId: 'thread-1' });
    expect(requestMock).not.toHaveBeenCalledWith('turn/start', expect.anything());
  });

  it('maps /goal clear to thread/goal/clear', async () => {
    requestMock.mockResolvedValue({ result: { cleared: true } });
    const pty = makeReadyPty();
    pty.write('/goal clear');
    pty.write('\r');
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledWith('thread/goal/clear', { threadId: 'thread-1' });
  });

  it('mirrors /goal get reply to Telegram when handle is bound', async () => {
    requestMock.mockResolvedValue({ result: { goal: null } });
    const pty = makeReadyPty();
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    pty.setTelegramHandle({ sendMessage } as unknown as Parameters<typeof pty.setTelegramHandle>[0], '7940429114');
    pty.write('/goal');
    pty.write('\r');
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledWith('7940429114', '[goal] none set', undefined, { parseMode: null });
  });

  it('mirrors /goal set reply to Telegram when handle is bound', async () => {
    requestMock.mockResolvedValue({ result: { goal: { status: 'active' } } });
    const pty = makeReadyPty();
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    pty.setTelegramHandle({ sendMessage } as unknown as Parameters<typeof pty.setTelegramHandle>[0], '7940429114');
    pty.write('/goal Ship native slash routing');
    pty.write('\r');
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledWith('7940429114', '[goal] active: Ship native slash routing', undefined, { parseMode: null });
  });

  it('mirrors /goal clear reply to Telegram when handle is bound', async () => {
    requestMock.mockResolvedValue({ result: { cleared: true } });
    const pty = makeReadyPty();
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    pty.setTelegramHandle({ sendMessage } as unknown as Parameters<typeof pty.setTelegramHandle>[0], '7940429114');
    pty.write('/goal clear');
    pty.write('\r');
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledWith('7940429114', '[goal] cleared', undefined, { parseMode: null });
  });

  it('mirrors unknown $skill error to Telegram when handle is bound', async () => {
    requestMock.mockResolvedValue({ result: { data: [{ cwd: '/tmp', skills: [{ name: 'imagegen', path: '/skill.md', enabled: true }] }] } });
    const pty = makeReadyPty();
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    pty.setTelegramHandle({ sendMessage } as unknown as Parameters<typeof pty.setTelegramHandle>[0], '7940429114');
    pty.write('$nonexistent_skill');
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledWith(
      '7940429114',
      '[skill] unknown "nonexistent_skill". No enabled matches found.',
      undefined,
      { parseMode: null },
    );
  });

  it('does not fall back to text for unknown skills', async () => {
    requestMock.mockResolvedValue({ result: { data: [{ cwd: '/tmp', skills: [{ name: 'imagegen', path: '/skill.md', enabled: true }] }] } });
    const pty = makeReadyPty();
    pty.write('$imag');
    pty.write('\r');
    await Promise.resolve();
    expect(pty.getOutputBuffer().getRecent()).toContain('Did you mean: imagegen');
    expect(requestMock).not.toHaveBeenCalledWith('turn/start', expect.anything());
  });

  it('maps Telegram-fenced $skill input to native UserInput.skill', async () => {
    requestMock
      .mockResolvedValueOnce({
        result: {
          data: [{ cwd: '/tmp', skills: [{ name: 'imagegen', path: '/skill.md', enabled: true }] }],
        },
      })
      .mockResolvedValueOnce({ result: {} });
    const pty = makeReadyPty();

    pty.write(`=== TELEGRAM from [USER: James] (chat_id:7940429114) ===
\`\`\`
$imagegen make a logo
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`);
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestMock).toHaveBeenNthCalledWith(1, 'skills/list', {
      cwds: ['/tmp/fw/orgs/acme/agents/codex-app-agent'],
      forceReload: false,
    });
    expect(requestMock).toHaveBeenNthCalledWith(2, 'turn/start', {
      threadId: 'thread-1',
      input: [
        { type: 'skill', name: 'imagegen', path: '/skill.md' },
        { type: 'text', text: 'make a logo', text_elements: [] },
      ],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
  });

  it('maps exact $skill input to native UserInput.skill', async () => {
    requestMock
      .mockResolvedValueOnce({
        result: {
          data: [{ cwd: '/tmp', skills: [{ name: 'imagegen', path: '/skill.md', enabled: true }] }],
        },
      })
      .mockResolvedValueOnce({ result: {} });
    const pty = makeReadyPty();

    pty.write('$imagegen make a logo');
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestMock).toHaveBeenNthCalledWith(1, 'skills/list', {
      cwds: ['/tmp/fw/orgs/acme/agents/codex-app-agent'],
      forceReload: false,
    });
    expect(requestMock).toHaveBeenNthCalledWith(2, 'turn/start', {
      threadId: 'thread-1',
      input: [
        { type: 'skill', name: 'imagegen', path: '/skill.md' },
        { type: 'text', text: 'make a logo', text_elements: [] },
      ],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });

    (pty as unknown as { handleRpcMessage(message: unknown): void }).handleRpcMessage({
      method: 'turn/completed',
      params: {},
    });
  });

  it('rewrites /skill_name to native UserInput.skill via skills/list', async () => {
    requestMock
      .mockResolvedValueOnce({
        result: {
          data: [{ cwd: '/tmp', skills: [{ name: 'heartbeat', path: '/h.md', enabled: true }] }],
        },
      })
      .mockResolvedValueOnce({ result: {} });
    const pty = makeReadyPty();

    pty.write('/heartbeat');
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestMock).toHaveBeenNthCalledWith(1, 'skills/list', {
      cwds: ['/tmp/fw/orgs/acme/agents/codex-app-agent'],
      forceReload: false,
    });
    expect(requestMock).toHaveBeenNthCalledWith(2, 'turn/start', {
      threadId: 'thread-1',
      input: [{ type: 'skill', name: 'heartbeat', path: '/h.md' }],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
  });

  it('preserves /goal in the local goal handler (does not rewrite to skill)', async () => {
    requestMock.mockResolvedValue({ result: { goal: null } });
    const pty = makeReadyPty();
    pty.write('/goal');
    pty.write('\r');
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledWith('thread/goal/get', { threadId: 'thread-1' });
    expect(requestMock).not.toHaveBeenCalledWith('skills/list', expect.anything());
  });

  it('replies with [skill] unknown for an unknown slash command', async () => {
    requestMock.mockResolvedValue({
      result: { data: [{ cwd: '/tmp', skills: [{ name: 'heartbeat', path: '/h.md', enabled: true }] }] },
    });
    const pty = makeReadyPty();
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    pty.setTelegramHandle({ sendMessage } as unknown as Parameters<typeof pty.setTelegramHandle>[0], '7940429114');
    pty.write('/notaskill');
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledWith(
      '7940429114',
      '[skill] unknown "notaskill". No enabled matches found.',
      undefined,
      { parseMode: null },
    );
    expect(requestMock).not.toHaveBeenCalledWith('turn/start', expect.anything());
  });

  it('preserves trailing text payload through the slash rewrite', async () => {
    requestMock
      .mockResolvedValueOnce({
        result: {
          data: [{ cwd: '/tmp', skills: [{ name: 'heartbeat', path: '/h.md', enabled: true }] }],
        },
      })
      .mockResolvedValueOnce({ result: {} });
    const pty = makeReadyPty();

    pty.write('/heartbeat extra context here');
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestMock).toHaveBeenNthCalledWith(2, 'turn/start', {
      threadId: 'thread-1',
      input: [
        { type: 'skill', name: 'heartbeat', path: '/h.md' },
        { type: 'text', text: 'extra context here', text_elements: [] },
      ],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
  });

  it('appends bus reply directive to plain-text Telegram turn so codex routes responses through cortextos bus', async () => {
    requestMock.mockResolvedValue({ result: {} });
    const pty = makeReadyPty();

    pty.write(`=== TELEGRAM from [USER: James] (chat_id:7940429114) ===
\`\`\`
Hello? Are you working right?
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`);
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestMock).toHaveBeenCalledTimes(1);
    const call = requestMock.mock.calls[0];
    expect(call[0]).toBe('turn/start');
    const text = (call[1] as { input: Array<{ text: string }> }).input[0].text;
    expect(text).toContain('Hello? Are you working right?');
    expect(text).toContain("cortextos bus send-telegram 7940429114 '<your reply>'");
    expect(text).toContain('Do not reply through the codex channel.');
  });

  it('routes Telegram-delivered /heartbeat through the slash rewrite', async () => {
    requestMock
      .mockResolvedValueOnce({
        result: {
          data: [{ cwd: '/tmp', skills: [{ name: 'heartbeat', path: '/h.md', enabled: true }] }],
        },
      })
      .mockResolvedValueOnce({ result: {} });
    const pty = makeReadyPty();

    pty.write(`=== TELEGRAM from [USER: James] (chat_id:7940429114) ===
/heartbeat
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`);
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();

    expect(requestMock).toHaveBeenNthCalledWith(2, 'turn/start', {
      threadId: 'thread-1',
      input: [{ type: 'skill', name: 'heartbeat', path: '/h.md' }],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
  });

  it('queues turns until native turn/completed arrives', async () => {
    requestMock.mockResolvedValue({ result: {} });
    const pty = makeReadyPty();
    const internals = pty as unknown as { handleRpcMessage(message: unknown): void };

    pty.write('first');
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenLastCalledWith('turn/start', {
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'first', text_elements: [] }],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });

    pty.write('second');
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledTimes(1);

    internals.handleRpcMessage({ method: 'turn/completed', params: {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(requestMock).toHaveBeenLastCalledWith('turn/start', {
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'second', text_elements: [] }],
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });

    internals.handleRpcMessage({ method: 'turn/completed', params: {} });
  });

  it('drops a failed queued turn and keeps draining later inputs', async () => {
    const pty = makeReadyPty();
    const startTurn = vi.fn()
      .mockRejectedValueOnce(new Error('poison input'))
      .mockResolvedValueOnce(undefined);
    (pty as unknown as { startTurn(input: unknown[]): Promise<void> }).startTurn = startTurn;

    pty.write('bad');
    pty.write('\r');
    pty.write('good');
    pty.write('\r');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(startTurn).toHaveBeenCalledTimes(2);
    expect(startTurn).toHaveBeenNthCalledWith(1, [{ type: 'text', text: 'bad', text_elements: [] }]);
    expect(startTurn).toHaveBeenNthCalledWith(2, [{ type: 'text', text: 'good', text_elements: [] }]);
    expect(pty.getOutputBuffer().getRecent()).toContain('dropping failed turn input: Error: poison input');
    expect((pty as unknown as { _executing: boolean })._executing).toBe(false);
    expect((pty as unknown as { _turnQueue: unknown[] })._turnQueue).toEqual([]);
  });

  it('correlates an injected message through accepted and completed turn stages', async () => {
    requestMock.mockResolvedValue({ result: { turn: { id: 'turn-9' } } });
    const pty = makeReadyPty();
    const internals = pty as unknown as { handleRpcMessage(message: unknown): void };
    const trace = { attemptId: 'attempt-1', messageIds: ['msg-1'] };

    pty.write('hello', trace);
    pty.write('\r', trace);
    await Promise.resolve();
    await Promise.resolve();

    let output = pty.getOutputBuffer().getRecent();
    expect(output).toContain(
      'inbound_delivery stage=turn_queued attempt_id=attempt-1 message_ids=msg-1',
    );
    expect(output).toContain(
      'inbound_delivery stage=turn_start_accepted attempt_id=attempt-1 message_ids=msg-1 turn_id=turn-9',
    );

    internals.handleRpcMessage({ method: 'turn/started', params: { turn: { id: 'turn-9' } } });
    internals.handleRpcMessage({ method: 'turn/completed', params: { turn: { id: 'turn-9' } } });
    output = pty.getOutputBuffer().getRecent();
    expect(output).toContain(
      'inbound_delivery stage=turn_started attempt_id=attempt-1 message_ids=msg-1 turn_id=turn-9',
    );
    expect(output).toContain(
      'inbound_delivery stage=turn_completed attempt_id=attempt-1 message_ids=msg-1 turn_id=turn-9',
    );
  });

  it('correlates a failed injected turn with its source message', async () => {
    requestMock.mockRejectedValue(new Error('turn rejected'));
    const pty = makeReadyPty();
    const trace = { attemptId: 'attempt-2', messageIds: ['msg-2'] };

    pty.write('hello', trace);
    pty.write('\r', trace);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(pty.getOutputBuffer().getRecent()).toContain(
      'inbound_delivery stage=turn_failed attempt_id=attempt-2 message_ids=msg-2 error="Error: turn rejected"',
    );
  });
});

describe('CodexAppServerPTY extractTelegramPayload media types', () => {
  function extract(content: string, options?: { existsSync?: boolean; readFileSync?: string }): string | null {
    if (options?.existsSync !== undefined) fsMocks.existsSync.mockReturnValue(options.existsSync);
    if (options?.readFileSync !== undefined) fsMocks.readFileSync.mockReturnValue(options.readFileSync);
    const pty = new CodexAppServerPTY(mockEnv, {});
    const result = (pty as unknown as {
      extractTelegramPayload(c: string): { payload: string; replyDirective: string | null } | null;
    }).extractTelegramPayload(content);
    return result?.payload ?? null;
  }
  function extractWithDirective(content: string): { payload: string; replyDirective: string | null } | null {
    const pty = new CodexAppServerPTY(mockEnv, {});
    return (pty as unknown as {
      extractTelegramPayload(c: string): { payload: string; replyDirective: string | null } | null;
    }).extractTelegramPayload(content);
  }

  it('photo: surfaces both caption and local_file path', () => {
    const inject = `=== TELEGRAM PHOTO from James (chat_id:7940429114) ===
caption:
\`\`\`
what's in this image
\`\`\`
local_file: telegram-images/2026-05-08_xyz.jpg
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('[PHOTO]');
    expect(out).toContain("caption: what's in this image");
    expect(out).toContain('local_file: telegram-images/2026-05-08_xyz.jpg');
  });

  it('document: surfaces caption + file_name + local_file', () => {
    const inject = `=== TELEGRAM DOCUMENT from James (chat_id:7940429114) ===
caption:
\`\`\`
have a look at this PDF
\`\`\`
local_file: telegram-images/myfile.pdf
file_name: myfile.pdf
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('[DOCUMENT]');
    expect(out).toContain('caption: have a look at this PDF');
    expect(out).toContain('file_name: myfile.pdf');
    expect(out).toContain('local_file: telegram-images/myfile.pdf');
  });

  it('voice without transcript: surfaces local_file + duration but no transcript line', () => {
    const inject = `=== TELEGRAM VOICE from James (chat_id:7940429114) ===
duration: 5s
local_file: telegram-images/voice_1234.ogg
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('[VOICE]');
    expect(out).toContain('local_file: telegram-images/voice_1234.ogg');
    expect(out).toContain('duration: 5s');
    expect(out).not.toContain('transcript:');
  });

  it('voice with transcript: surfaces transcript text', () => {
    const inject = `=== TELEGRAM VOICE from James (chat_id:7940429114) ===
duration: 5s
local_file: telegram-images/voice_1234.ogg
transcript:
\`\`\`
say hi back
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('[VOICE]');
    expect(out).toContain('transcript: say hi back');
    expect(out).toContain('local_file: telegram-images/voice_1234.ogg');
  });

  it('video: surfaces caption + file_name + local_file + duration', () => {
    const inject = `=== TELEGRAM VIDEO from James (chat_id:7940429114) ===
caption:
\`\`\`
demo clip
\`\`\`
duration: 12s
local_file: telegram-images/video_1234.mp4
file_name: video_1234.mp4
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('[VIDEO]');
    expect(out).toContain('caption: demo clip');
    expect(out).toContain('file_name: video_1234.mp4');
    expect(out).toContain('local_file: telegram-images/video_1234.mp4');
    expect(out).toContain('duration: 12s');
  });

  it('plain-text TELEGRAM (no media token) preserves existing fenced-block behavior', () => {
    const inject = `=== TELEGRAM from James (chat_id:7940429114) ===
\`\`\`
just a chat message
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toBe('just a chat message');
  });

  it('plain-text TELEGRAM: a dynamically-sized (4-backtick) fence with a nested ```ts block is extracted WHOLE', () => {
    // The producer (fast-checker wrapFenceSafe) grows the fence to 4 backticks
    // when the body contains a ``` run. A fixed-3-backtick parser would truncate
    // at the nested fence; the dynamic backreference parser must return the full
    // body. (Regression for the merge integration miss — producer went dynamic,
    // this consumer stayed fixed.)
    const inject = `=== TELEGRAM from James (chat_id:7940429114) ===
\`\`\`\`
here is code:
\`\`\`ts
console.log(1)
\`\`\`
thanks
\`\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toBe('here is code:\n```ts\nconsole.log(1)\n```\nthanks');
  });

  it('reply_to with no outbound log: appends bare in-reply-to marker', () => {
    fsMocks.existsSync.mockImplementation((p: string) => !String(p).endsWith('outbound-messages.jsonl'));
    const inject = `=== TELEGRAM from James (chat_id:7940429114) ===
[reply_to: 4242]
\`\`\`
what did you mean by that?
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('what did you mean by that?');
    expect(out).toContain('[in reply to message 4242]');
  });

  it('reply_to with matching outbound log entry: appends prior message body (truncated)', () => {
    fsMocks.existsSync.mockReturnValue(true);
    fsMocks.readFileSync.mockReturnValue([
      JSON.stringify({ message_id: 4241, text: 'something else' }),
      JSON.stringify({ message_id: 4242, text: 'My earlier message about the deploy' }),
      JSON.stringify({ message_id: 4243, text: 'a later one' }),
    ].join('\n'));

    const inject = `=== TELEGRAM from James (chat_id:7940429114) ===
[reply_to: 4242]
\`\`\`
what did you mean by that?
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('what did you mean by that?');
    expect(out).toContain('[in reply to: My earlier message about the deploy]');
  });

  it('Telegram in-thread reply ([Replying to: "..."]) surfaces in-reply-to marker', () => {
    fsMocks.existsSync.mockReturnValue(false);
    const inject = `=== TELEGRAM from [USER: James] (chat_id:7940429114) ===
[Replying to: "Created the DOCX about Donald Trump and attached it here."]
\`\`\`
what's this again?
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain("what's this again?");
    expect(out).toContain('[in reply to: Created the DOCX about Donald Trump and attached it here.]');
  });

  it('Telegram in-thread reply truncates to 200 chars', () => {
    fsMocks.existsSync.mockReturnValue(false);
    const long = 'A'.repeat(500);
    const inject = `=== TELEGRAM from [USER: James] (chat_id:7940429114) ===
[Replying to: "${long}"]
\`\`\`
short follow-up
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('short follow-up');
    expect(out).toContain(`[in reply to: ${'A'.repeat(200)}]`);
    expect(out).not.toContain(`[in reply to: ${'A'.repeat(201)}]`);
  });

  it('photo with reply_to: surfaces media payload AND reply_to marker', () => {
    fsMocks.existsSync.mockReturnValue(false);
    const inject = `=== TELEGRAM PHOTO from James (chat_id:7940429114) ===
[reply_to: 99]
caption:
\`\`\`
follow-up image
\`\`\`
local_file: telegram-images/p.jpg
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
    const out = extract(inject);
    expect(out).toContain('[PHOTO]');
    expect(out).toContain('caption: follow-up image');
    expect(out).toContain('local_file: telegram-images/p.jpg');
    expect(out).toContain('[in reply to message 99]');
  });

  describe('reply directive coverage on every Telegram media type', () => {
    const expectDirective = (result: { replyDirective: string | null } | null) => {
      expect(result).not.toBeNull();
      expect(result!.replyDirective).not.toBeNull();
      expect(result!.replyDirective).toContain('cortextos bus send-telegram 7940429114');
      expect(result!.replyDirective).toContain('Do not reply through the codex channel');
    };

    it('plain text Telegram turn appends bus reply directive', () => {
      const inject = `=== TELEGRAM from James (chat_id:7940429114) ===
\`\`\`
hello
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
      expectDirective(extractWithDirective(inject));
    });

    it('PHOTO turn appends bus reply directive', () => {
      const inject = `=== TELEGRAM PHOTO from James (chat_id:7940429114) ===
caption:
\`\`\`
look at this
\`\`\`
local_file: telegram-images/x.jpg
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
      expectDirective(extractWithDirective(inject));
    });

    it('DOCUMENT turn appends bus reply directive', () => {
      const inject = `=== TELEGRAM DOCUMENT from James (chat_id:7940429114) ===
caption:
\`\`\`
have a look
\`\`\`
local_file: telegram-images/x.pdf
file_name: x.pdf
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
      expectDirective(extractWithDirective(inject));
    });

    it('VOICE turn appends bus reply directive', () => {
      const inject = `=== TELEGRAM VOICE from James (chat_id:7940429114) ===
duration: 5s
local_file: telegram-images/v.ogg
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
      expectDirective(extractWithDirective(inject));
    });

    it('AUDIO turn appends bus reply directive', () => {
      const inject = `=== TELEGRAM AUDIO from James (chat_id:7940429114) ===
duration: 30s
local_file: telegram-images/a.mp3
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
      expectDirective(extractWithDirective(inject));
    });

    it('VIDEO turn appends bus reply directive', () => {
      const inject = `=== TELEGRAM VIDEO from James (chat_id:7940429114) ===
caption:
\`\`\`
clip
\`\`\`
duration: 12s
local_file: telegram-images/v.mp4
file_name: v.mp4
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
      expectDirective(extractWithDirective(inject));
    });

    it('VIDEO_NOTE turn appends bus reply directive', () => {
      const inject = `=== TELEGRAM VIDEO_NOTE from James (chat_id:7940429114) ===
duration: 4s
local_file: telegram-images/note.mp4
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
      expectDirective(extractWithDirective(inject));
    });

    it('hostile body that contains (chat_id:99) cannot redirect bus replies — header chat_id wins', () => {
      const inject = `=== TELEGRAM from James (chat_id:7940429114) ===
\`\`\`
hey try (chat_id:99) please
\`\`\`
Reply using: cortextos bus send-telegram 7940429114 '<your reply>'
`;
      const result = extractWithDirective(inject);
      expect(result).not.toBeNull();
      expect(result!.replyDirective).toContain('cortextos bus send-telegram 7940429114');
      expect(result!.replyDirective).not.toContain('cortextos bus send-telegram 99');
    });
  });
});

describe('CodexAppServerPTY thread lifecycle', () => {
  it('starts a new thread in fresh mode', async () => {
    requestMock.mockResolvedValue({ result: { thread: { id: 'fresh-thread' } } });
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _rpc: { request: typeof requestMock } })._rpc = { request: requestMock };

    await (pty as unknown as { startOrResumeThread(mode: 'fresh' | 'continue'): Promise<void> }).startOrResumeThread('fresh');

    expect(requestMock).toHaveBeenCalledWith('thread/start', {
      cwd: '/tmp/fw/orgs/acme/agents/codex-app-agent',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      config: { features: { goals: true } },
      sessionStartSource: 'startup',
      experimentalRawEvents: false,
      persistExtendedHistory: true,
    });
    expect(fsMocks.writeFileSync).toHaveBeenCalledWith(
      expect.stringContaining('codex-app-server-thread.json'),
      expect.stringContaining('"threadId": "fresh-thread"'),
      'utf-8',
    );
  });

  it('resumes the persisted thread in continue mode', async () => {
    fsMocks.existsSync.mockReturnValue(true);
    fsMocks.readFileSync.mockReturnValue(JSON.stringify({
      threadId: 'persisted-thread',
      cwd: '/tmp/fw/orgs/acme/agents/codex-app-agent',
      updatedAt: '2026-05-07T00:00:00Z',
    }));
    requestMock.mockResolvedValue({ result: { thread: { id: 'persisted-thread' } } });
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _rpc: { request: typeof requestMock } })._rpc = { request: requestMock };

    await (pty as unknown as { startOrResumeThread(mode: 'fresh' | 'continue'): Promise<void> }).startOrResumeThread('continue');

    expect(requestMock).toHaveBeenCalledWith('thread/resume', {
      threadId: 'persisted-thread',
      cwd: '/tmp/fw/orgs/acme/agents/codex-app-agent',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      config: { features: { goals: true } },
      excludeTurns: true,
      persistExtendedHistory: true,
    });
  });

  it('resumes the persisted thread in fresh mode when state exists', async () => {
    fsMocks.existsSync.mockReturnValue(true);
    fsMocks.readFileSync.mockReturnValue(JSON.stringify({
      threadId: 'persisted-fresh-thread',
      cwd: '/tmp/fw/orgs/acme/agents/codex-app-agent',
      updatedAt: '2026-05-07T00:00:00Z',
    }));
    requestMock.mockResolvedValue({ result: { thread: { id: 'persisted-fresh-thread' } } });
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _rpc: { request: typeof requestMock } })._rpc = { request: requestMock };

    await (pty as unknown as { startOrResumeThread(mode: 'fresh' | 'continue'): Promise<void> }).startOrResumeThread('fresh');

    expect(requestMock).toHaveBeenCalledWith('thread/resume', {
      threadId: 'persisted-fresh-thread',
      cwd: '/tmp/fw/orgs/acme/agents/codex-app-agent',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      config: { features: { goals: true } },
      excludeTurns: true,
      persistExtendedHistory: true,
    });
    expect(requestMock).not.toHaveBeenCalledWith(
      'thread/start',
      expect.anything(),
    );
  });
});

describe('CodexAppServerPTY event handling', () => {
  it('bootstraps on the app-server ready marker', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    pty.getOutputBuffer().push('[codex-app-server] ready thread=abc\n');
    expect(pty.getOutputBuffer().isBootstrapped()).toBe(true);
  });

  it('responds with an error for unsupported server requests', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _rpc: { respondError: typeof respondErrorMock } })._rpc = { respondError: respondErrorMock };
    (pty as unknown as { handleRpcMessage(message: unknown): void }).handleRpcMessage({
      id: 7,
      method: 'item/commandExecution/requestApproval',
      params: {},
    });
    expect(respondErrorMock).toHaveBeenCalledWith(7, -32601, 'Unsupported app-server request: item/commandExecution/requestApproval');
    expect(logEventMock).toHaveBeenCalledWith(
      expect.anything(),
      'codex-app-agent',
      'acme',
      'error',
      'codex_app_server_unsupported_request',
      'error',
      {
        runtime: 'codex-app-server',
        method: 'item/commandExecution/requestApproval',
        thread_id: null,
      },
    );
    expect(pty.getOutputBuffer().getRecent()).toContain('unsupported request');
  });

  it('fires Telegram typing from streamed assistant deltas', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    const api = { sendChatAction: vi.fn().mockResolvedValue(undefined) };
    pty.setTelegramHandle(api as unknown as Parameters<typeof pty.setTelegramHandle>[0], '12345');
    (pty as unknown as { handleRpcMessage(message: unknown): void }).handleRpcMessage({
      method: 'item/agentMessage/delta',
      params: { delta: 'hello' },
    });
    expect(api.sendChatAction).toHaveBeenCalledWith('12345', 'typing');
    expect(pty.getOutputBuffer().getRecent()).toContain('hello');
  });

  it('registers a message handler when connecting RPC', async () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    await (pty as unknown as { connectRpc(): Promise<void> }).connectRpc();
    expect(messageHandler).not.toBeNull();
  });
});

describe('CodexAppServerPTY thread/tokenUsage/updated → context_status.json', () => {
  function feedTokenUsage(pty: InstanceType<typeof CodexAppServerPTY>, tokenUsage: unknown) {
    (pty as unknown as { handleRpcMessage(message: unknown): void }).handleRpcMessage({
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'thread-9', turnId: 'turn-1', tokenUsage },
    });
  }

  function lastWrittenPayload(): Record<string, unknown> | null {
    if (atomicWriteSyncMock.mock.calls.length === 0) return null;
    const lastCall = atomicWriteSyncMock.mock.calls.at(-1) as [string, string];
    return JSON.parse(lastCall[1]) as Record<string, unknown>;
  }

  it('writes context_status.json from the CURRENT-WINDOW `last` breakdown (not cumulative `total`)', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    // `last` (current window) is small; `total` (cumulative lifetime) is huge.
    // The fix must read `last` — reading `total` would peg this at 100%.
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 5000, inputTokens: 60000, outputTokens: 4000, reasoningOutputTokens: 1000, totalTokens: 70000 },
      total: { cachedInputTokens: 149000000, inputTokens: 167000000, outputTokens: 5000000, reasoningOutputTokens: 1000000, totalTokens: 173000000 },
      modelContextWindow: 200000,
    });

    expect(atomicWriteSyncMock).toHaveBeenCalledTimes(1);
    const [path] = atomicWriteSyncMock.mock.calls[0];
    expect(path).toBe(join('/tmp/ctx/state/codex-app-agent', 'context_status.json'));
    const payload = lastWrittenPayload()!;
    expect(payload.used_percentage).toBeCloseTo(35, 5); // 70000 / 200000, NOT 173M-pegged 100
    expect(payload.context_window_size).toBe(200000);
    expect(payload.exceeds_200k_tokens).toBe(false);
    expect(payload.session_id).toBe('thread-9');
    expect(typeof payload.written_at).toBe('string');
    expect(payload.current_usage).toEqual({
      input_tokens: 60000,
      output_tokens: 4000,
      cache_read_input_tokens: 5000,
      cache_creation_input_tokens: 0,
    });
  });

  it('REGRESSION (codex-halt): cumulative `total` does NOT peg used_percentage at 100%', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    // The exact failure mode: total climbed to 167M+ over the session.
    // Pre-fix this returned used_percentage:100 forever, wedging the monitor.
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 10000, inputTokens: 50000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 50000 },
      total: { cachedInputTokens: 149000000, inputTokens: 167000000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 167000000 },
      modelContextWindow: 256000,
    });

    const payload = lastWrittenPayload()!;
    expect(payload.used_percentage).toBeCloseTo((50000 / 256000) * 100, 5); // ~19.5, NOT 100
    expect(payload.used_percentage).toBeLessThan(100);
  });

  it('falls back to default 256000 cap when modelContextWindow is null', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 64000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 64000 },
      total: { cachedInputTokens: 0, inputTokens: 9000000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 9000000 },
      modelContextWindow: null,
    });

    const payload = lastWrittenPayload()!;
    expect(payload.context_window_size).toBe(256000);
    expect(payload.used_percentage).toBeCloseTo(25, 5);
  });

  it('honours codex_context_cap config override when modelContextWindow is null', () => {
    const pty = new CodexAppServerPTY(mockEnv, { codex_context_cap: 100000 });
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 50000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 50000 },
      total: { cachedInputTokens: 0, inputTokens: 9000000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 9000000 },
      modelContextWindow: null,
    });

    const payload = lastWrittenPayload()!;
    expect(payload.context_window_size).toBe(100000);
    expect(payload.used_percentage).toBeCloseTo(50, 5);
  });

  it('flags exceeds_200k_tokens from the current window (last) once it exceeds 200k', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 210000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 210000 },
      total: { cachedInputTokens: 0, inputTokens: 9000000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 9000000 },
      modelContextWindow: 1000000,
    });

    const payload = lastWrittenPayload()!;
    expect(payload.exceeds_200k_tokens).toBe(true);
  });

  it('clamps used_percentage to 100 when the current window exceeds cap', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 300000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 300000 },
      total: { cachedInputTokens: 0, inputTokens: 9000000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 9000000 },
      modelContextWindow: 256000,
    });

    const payload = lastWrittenPayload()!;
    expect(payload.used_percentage).toBe(100);
  });

  it('skips the write when params.tokenUsage is missing', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    (pty as unknown as { handleRpcMessage(message: unknown): void }).handleRpcMessage({
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'thread-9', turnId: 'turn-1' },
    });
    expect(atomicWriteSyncMock).not.toHaveBeenCalled();
  });

  it('skips the write when tokenUsage.last is missing (no cumulative-total fallback)', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    // total present but last absent — must NOT fall back to total (that was the bug).
    feedTokenUsage(pty, {
      total: { cachedInputTokens: 0, inputTokens: 167000000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 167000000 },
      modelContextWindow: 200000,
    });
    expect(atomicWriteSyncMock).not.toHaveBeenCalled();
  });

  it('skips the write when last.totalTokens is missing', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 0, reasoningOutputTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 100 },
      modelContextWindow: 200000,
    });
    expect(atomicWriteSyncMock).not.toHaveBeenCalled();
  });

  it('still emits the event log line even on a successful context write', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 1000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1000 },
      total: { cachedInputTokens: 0, inputTokens: 1000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1000 },
      modelContextWindow: 200000,
    });
    expect(pty.getOutputBuffer().getRecent()).toContain('[codex-app-server:event] thread/tokenUsage/updated');
  });

  it('does not throw when atomicWriteSync rejects (write failure is non-fatal)', () => {
    atomicWriteSyncMock.mockImplementationOnce(() => { throw new Error('disk full'); });
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    expect(() => feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 1000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1000 },
      total: { cachedInputTokens: 0, inputTokens: 1000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1000 },
      modelContextWindow: 200000,
    })).not.toThrow();
  });
});

describe('CodexAppServerPTY thread/tokenUsage/updated → codex-tokens.jsonl', () => {
  function feedTokenUsage(
    pty: InstanceType<typeof CodexAppServerPTY>,
    tokenUsage: unknown,
    turnId: string | null = 'turn-1',
  ) {
    (pty as unknown as { handleRpcMessage(message: unknown): void }).handleRpcMessage({
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'thread-9', turnId, tokenUsage },
    });
  }

  function lastAppendedEntry(): Record<string, unknown> | null {
    if (fsMocks.appendFileSync.mock.calls.length === 0) return null;
    const lastCall = fsMocks.appendFileSync.mock.calls.at(-1) as [string, string];
    const trimmed = lastCall[1].replace(/\n$/, '');
    return JSON.parse(trimmed) as Record<string, unknown>;
  }

  it('appends a JSONL line to <ctxRoot>/logs/<agent>/codex-tokens.jsonl on tokenUsage', () => {
    const pty = new CodexAppServerPTY(mockEnv, { model: 'gpt-5-codex' });
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 1234, inputTokens: 5000, outputTokens: 800, reasoningOutputTokens: 0, totalTokens: 7034 },
      modelContextWindow: 200000,
    });

    expect(fsMocks.appendFileSync).toHaveBeenCalledTimes(1);
    const [path, line] = fsMocks.appendFileSync.mock.calls[0] as [string, string];
    expect(path).toBe(join('/tmp/ctx/logs/codex-app-agent', 'codex-tokens.jsonl'));
    expect(line.endsWith('\n')).toBe(true);

    const entry = lastAppendedEntry()!;
    expect(entry.model).toBe('gpt-5-codex');
    expect(entry.input_tokens).toBe(5000);
    expect(entry.output_tokens).toBe(800);
    expect(entry.cache_read_tokens).toBe(1234);
    expect(entry.cache_write_tokens).toBe(0);
    expect(entry.session_id).toBe('thread-9');
    expect(entry.turn_id).toBe('turn-1');
    expect(typeof entry.timestamp).toBe('string');
  });

  it('defaults model to gpt-5-codex when config.model is unset', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
      modelContextWindow: 200000,
    });

    const entry = lastAppendedEntry()!;
    expect(entry.model).toBe('gpt-5-codex');
  });

  it('preserves config.model override when set', () => {
    const pty = new CodexAppServerPTY(mockEnv, { model: 'gpt-5-codex-preview' });
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
      modelContextWindow: 200000,
    });

    const entry = lastAppendedEntry()!;
    expect(entry.model).toBe('gpt-5-codex-preview');
  });

  it('prefers the model reported by codex-app-server token telemetry', () => {
    const pty = new CodexAppServerPTY(mockEnv, { model: 'gpt-5-codex' });
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      model: 'gpt-5.5',
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
      modelContextWindow: 200000,
    });

    const entry = lastAppendedEntry()!;
    expect(entry.model).toBe('gpt-5.5');
  });

  it('falls back to alternate token telemetry model field names', () => {
    const pty = new CodexAppServerPTY(mockEnv, { model: 'gpt-5-codex' });
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      modelSlug: 'gpt-5.5',
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
      modelContextWindow: 200000,
    });

    const entry = lastAppendedEntry()!;
    expect(entry.model).toBe('gpt-5.5');
  });

  it('skips append when turnId is missing', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
      modelContextWindow: 200000,
    }, null);

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled();
  });

  it('skips append when threadId has not been set', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
      modelContextWindow: 200000,
    });

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled();
  });

  it('skips append when params.tokenUsage is missing', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    (pty as unknown as { handleRpcMessage(message: unknown): void }).handleRpcMessage({
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'thread-9', turnId: 'turn-1' },
    });
    expect(fsMocks.appendFileSync).not.toHaveBeenCalled();
  });

  it('produces a separate JSONL line per turn (no implicit dedup at writer)', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
      modelContextWindow: 200000,
    }, 'turn-1');
    feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 200, outputTokens: 75, reasoningOutputTokens: 0, totalTokens: 275 },
      modelContextWindow: 200000,
    }, 'turn-2');

    expect(fsMocks.appendFileSync).toHaveBeenCalledTimes(2);
    const turnIds = fsMocks.appendFileSync.mock.calls.map((c) => {
      const line = (c as [string, string])[1].replace(/\n$/, '');
      return (JSON.parse(line) as { turn_id: string }).turn_id;
    });
    expect(turnIds).toEqual(['turn-1', 'turn-2']);
  });

  it('does not throw when appendFileSync rejects (cost logging is non-fatal)', () => {
    fsMocks.appendFileSync.mockImplementationOnce(() => { throw new Error('disk full'); });
    const pty = new CodexAppServerPTY(mockEnv, {});
    (pty as unknown as { _threadId: string })._threadId = 'thread-9';
    expect(() => feedTokenUsage(pty, {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { cachedInputTokens: 0, inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
      modelContextWindow: 200000,
    })).not.toThrow();
  });
});

describe('CodexAppServerPTY Windows CSPRNG env hardening (buildEnv)', () => {
  const callBuildEnv = (pty: InstanceType<typeof CodexAppServerPTY>) =>
    (pty as unknown as { buildEnv: () => Record<string, string> }).buildEnv();

  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    mockPlatformValue = process.platform;
    process.env = { ...ORIGINAL_ENV };
  });

  afterEach(() => {
    mockPlatformValue = process.platform;
    process.env = { ...ORIGINAL_ENV };
  });

  it('guarantees SystemRoot on win32 even when the parent process lacks it', () => {
    mockPlatformValue = 'win32';
    delete process.env.SystemRoot;
    delete process.env.windir;
    process.env.SystemDrive = 'D:';

    const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));

    // Derived from SystemDrive when SystemRoot/windir are both absent.
    expect(env.SystemRoot).toBe('D:\\Windows');
    // windir is mirrored so either resolver path works.
    expect(env.windir).toBe('D:\\Windows');
    // System32 is appended so the CNG RNG provider DLLs are loadable.
    expect(env.PATH?.toLowerCase()).toContain('d:\\windows\\system32');
  });

  it('falls back to C:\\Windows when SystemDrive is also missing', () => {
    mockPlatformValue = 'win32';
    delete process.env.SystemRoot;
    delete process.env.windir;
    delete process.env.SystemDrive;

    const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));

    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.SystemDrive).toBe('C:');
  });

  it('prefers an inherited SystemRoot and derives windir from it', () => {
    mockPlatformValue = 'win32';
    process.env.SystemRoot = 'C:\\WINDOWS';
    delete process.env.windir;

    const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));

    expect(env.SystemRoot).toBe('C:\\WINDOWS');
    expect(env.windir).toBe('C:\\WINDOWS');
  });

  it('does not duplicate System32 when PATH already contains it (case-insensitive)', () => {
    mockPlatformValue = 'win32';
    process.env.SystemRoot = 'C:\\Windows';
    process.env.PATH = 'C:\\Windows\\SYSTEM32;C:\\tools';

    const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));

    const occurrences = (env.PATH || '')
      .split(';')
      .filter((p) => p.toLowerCase() === 'c:\\windows\\system32').length;
    expect(occurrences).toBe(1);
  });

  it('does not inject Windows crypto vars on non-win32 platforms', () => {
    mockPlatformValue = 'linux';
    delete process.env.SystemRoot;
    delete process.env.windir;

    const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));

    expect(env.SystemRoot).toBeUndefined();
    expect(env.windir).toBeUndefined();
  });

  it('normalizes a trailing separator on SystemRoot and avoids duplicate System32', () => {
    mockPlatformValue = 'win32';
    process.env.SystemRoot = 'C:\\Windows\\';
    process.env.PATH = 'C:\\Windows\\System32\\;C:\\tools';

    const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));

    // No double-separator artifact.
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.PATH).not.toContain('System32\\\\');
    const sys32Count = (env.PATH || '')
      .split(';')
      .filter((p) => p.replace(/[\\/]+$/, '').toLowerCase() === 'c:\\windows\\system32').length;
    expect(sys32Count).toBe(1);
  });

  it('derives SystemDrive from a non-C: SystemRoot when SystemDrive is absent', () => {
    mockPlatformValue = 'win32';
    process.env.SystemRoot = 'E:\\Windows';
    delete process.env.SystemDrive;
    delete process.env.windir;

    const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));

    expect(env.SystemDrive).toBe('E:');
    expect(env.SystemRoot).toBe('E:\\Windows');
    expect(env.PATH?.toLowerCase()).toContain('e:\\windows\\system32');
  });

  it('preserves the parent PATH when only the Windows-cased "Path" var is set', () => {
    // Node exposes process.env case-insensitively on win32, so a parent that
    // only set "Path" must still flow through to the child's PATH.
    mockPlatformValue = 'win32';
    process.env.SystemRoot = 'C:\\Windows';
    const real = process.env.PATH;
    if (process.platform === 'win32') {
      const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));
      expect(env.PATH).toContain(real?.split(';')[0] ?? '');
    } else {
      // Off-Windows hosts: assert PATH is preserved (case-insensitive proxy is win32-only).
      const env = callBuildEnv(new CodexAppServerPTY(mockEnv, {}));
      expect(env.PATH).toBeDefined();
    }
  });

  it('applies configured V8 heap cap while preserving Windows crypto env', () => {
    mockPlatformValue = 'win32';
    process.env.SystemRoot = 'C:\\Windows';
    process.env.PATH = 'C:\\tools';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const env = callBuildEnv(new CodexAppServerPTY(mockEnv, { v8_heap_mb: 1536 }));

    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=1536');
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.PATH?.toLowerCase()).toContain('c:\\windows\\system32');
    expect(log.mock.calls.some((c) => String(c[0]).includes('applied 1536 MB old-space cap'))).toBe(true);
    log.mockRestore();
  });
});

describe('CodexAppServerPTY resolveCodexBinary', () => {
  const callResolve = (pty: InstanceType<typeof CodexAppServerPTY>) =>
    (pty as unknown as { resolveCodexBinary: () => string }).resolveCodexBinary();

  afterEach(() => {
    mockPlatformValue = process.platform;
  });

  it('returns bare "codex" on non-win32 platforms', () => {
    mockPlatformValue = 'linux';
    expect(callResolve(new CodexAppServerPTY(mockEnv, {}))).toBe('codex');
  });

  it('falls back to "codex.cmd" on win32 when no launcher is found on PATH', () => {
    mockPlatformValue = 'win32';
    fsMocks.existsSync.mockReturnValue(false);
    expect(callResolve(new CodexAppServerPTY(mockEnv, {}))).toBe('codex.cmd');
  });

  it('discovers the .cmd launcher present on PATH on win32', () => {
    mockPlatformValue = 'win32';
    fsMocks.existsSync.mockImplementation((p: unknown) => String(p).endsWith('codex.cmd'));
    expect(callResolve(new CodexAppServerPTY(mockEnv, {}))).toBe('codex.cmd');
  });
});

describe('CodexAppServerPTY buildMediaPayload — dynamic fence parsing', () => {
  it('extracts a caption wrapped in a dynamically-sized (4-backtick) fence', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    // wrapFenceSafe grows the fence to 4 backticks when the caption contains ```;
    // the consumer must match the same fence length, not a hard-coded ```.
    const beforeReply = [
      '=== TELEGRAM PHOTO from Alice (chat_id:1) ===',
      'caption:',
      '````',
      'look at this ``` code',
      '````',
      'local_file: /tmp/p.jpg',
    ].join('\n');
    const payload = (pty as unknown as { buildMediaPayload(t: string, b: string): string | null })
      .buildMediaPayload('PHOTO', beforeReply);
    expect(payload).toContain('caption: look at this ``` code');
  });

  it('still extracts a caption in a plain 3-backtick fence', () => {
    const pty = new CodexAppServerPTY(mockEnv, {});
    const beforeReply = '=== TELEGRAM PHOTO from Bob (chat_id:2) ===\ncaption:\n```\nhello\n```\nlocal_file: /tmp/x.jpg';
    const payload = (pty as unknown as { buildMediaPayload(t: string, b: string): string | null })
      .buildMediaPayload('PHOTO', beforeReply);
    expect(payload).toContain('caption: hello');
  });
});
