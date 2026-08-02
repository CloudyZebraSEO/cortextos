import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MessageDedup, KEYS, MESSAGE_SUBMIT, injectMessage } from '../../../src/pty/inject';

describe('MessageDedup', () => {
  it('detects duplicate content', () => {
    const dedup = new MessageDedup();
    expect(dedup.isDuplicate('hello world')).toBe(false);
    expect(dedup.isDuplicate('hello world')).toBe(true);
  });

  it('allows different content', () => {
    const dedup = new MessageDedup();
    expect(dedup.isDuplicate('message 1')).toBe(false);
    expect(dedup.isDuplicate('message 2')).toBe(false);
  });

  it('evicts old entries', () => {
    const dedup = new MessageDedup(3);
    dedup.isDuplicate('msg1');
    dedup.isDuplicate('msg2');
    dedup.isDuplicate('msg3');
    dedup.isDuplicate('msg4'); // evicts msg1
    expect(dedup.isDuplicate('msg1')).toBe(false); // no longer in cache
    expect(dedup.isDuplicate('msg4')).toBe(true); // still in cache
  });
});

describe('KEYS', () => {
  it('has correct escape sequences', () => {
    expect(KEYS.ENTER).toBe('\r');
    expect(KEYS.CTRL_C).toBe('\x03');
    expect(KEYS.DOWN).toBe('\x1b[B');
    expect(KEYS.UP).toBe('\x1b[A');
    expect(KEYS.SPACE).toBe(' ');
  });
});

describe('injectMessage - deferred submit safety', () => {
  // Regression guard for the 2026-04-22 storm. worker-process.ts:93 passed
  // an unsafe `this.pty!.write` callback; when PTY was torn down during the
  // 300ms enterDelay window the setTimeout fired null.write → uncaught
  // TypeError → daemon crash. The fix wraps the deferred write in try/catch.
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    warnSpy.mockRestore();
  });

  it('swallows throw from the deferred Enter callback without crashing', () => {
    const writes: string[] = [];
    const onWriteOutcome = vi.fn();
    // Caller's write is "safe" during the synchronous paste but starts
    // throwing by the time the deferred Enter fires — simulates PTY teardown.
    let ptyAlive = true;
    const write = (data: string) => {
      if (!ptyAlive) throw new TypeError("Cannot read properties of null (reading 'write')");
      writes.push(data);
    };

    // Synchronous calls (paste markers + content) should succeed.
    expect(() => injectMessage(write, 'hello', 300, { onWriteOutcome })).not.toThrow();
    expect(writes.length).toBeGreaterThan(0);

    // PTY dies before the 300ms Enter timeout fires.
    ptyAlive = false;

    // Advancing the clock invokes the deferred callback. Must NOT propagate.
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();

    // The warn path in inject.ts confirms the catch branch ran.
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/deferred Enter failed/);
    expect(onWriteOutcome).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'deferred_submit',
      outcome: 'failed',
    }));
  });

  it('swallows a throw from the synchronous paste burst (PTY torn down mid-inject)', () => {
    // The bracketed-paste burst itself can race a teardown when a large chunked
    // inject is still writing as the PTY dies. The throw must be swallowed, not
    // propagated, and the deferred Enter must not fire afterwards.
    const write = () => { throw new TypeError("Cannot read properties of null (reading 'write')"); };

    expect(() => injectMessage(write, 'x'.repeat(10000), 300)).not.toThrow();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/paste write failed/);

    // Because the paste burst aborted early, the deferred Enter is never scheduled.
    warnSpy.mockClear();
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('sends CRLF submit normally when the PTY stays alive', () => {
    const writes: string[] = [];
    const onWriteOutcome = vi.fn();
    const write = (data: string) => { writes.push(data); };

    injectMessage(write, 'hi', 300, { onWriteOutcome });
    const writesBeforeTimer = writes.length;
    vi.advanceTimersByTime(300);

    // Exactly one new write, the CRLF submit sequence, and no warn.
    expect(writes.length).toBe(writesBeforeTimer + 1);
    expect(writes[writes.length - 1]).toBe(MESSAGE_SUBMIT);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(onWriteOutcome).toHaveBeenCalledWith({
      stage: 'deferred_submit',
      outcome: 'written',
    });
  });

  it('reports an explicit skipped outcome when the deferred writer no-ops', () => {
    const onWriteOutcome = vi.fn();
    let accepting = true;
    const write = () => accepting;

    injectMessage(write, 'hi', 300, { onWriteOutcome });
    accepting = false;
    vi.advanceTimersByTime(300);

    expect(onWriteOutcome).toHaveBeenCalledWith({
      stage: 'deferred_submit',
      outcome: 'skipped',
    });
  });

  it('submits an idle prompt that swallowed the old lone-CR Enter', () => {
    const content = '[CRON FIRED 2026-05-30T14:58:41.045Z] heartbeat: Read HEARTBEAT.md';
    let promptBuffer = '';
    let submitted = false;

    const write = (data: string) => {
      if (data === KEYS.ENTER) {
        return;
      }
      if (data === MESSAGE_SUBMIT || data === '\n') {
        submitted = promptBuffer.includes(content);
        return;
      }
      promptBuffer += data;
    };

    injectMessage(write, content, 300);

    expect(submitted).toBe(false);
    vi.advanceTimersByTime(300);

    expect(submitted).toBe(true);
  });
});
