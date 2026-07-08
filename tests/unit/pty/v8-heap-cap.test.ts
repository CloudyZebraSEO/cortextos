import { describe, it, expect, vi } from 'vitest';
import { applyV8HeapCap, isValidV8HeapCap } from '../../../src/pty/v8-heap-cap.js';

describe('applyV8HeapCap', () => {
  it('preserves env when cap is absent', () => {
    const env = { NODE_OPTIONS: '--trace-warnings' };
    applyV8HeapCap(env, 'alice', undefined, 'claude-code');
    expect(env.NODE_OPTIONS).toBe('--trace-warnings');
  });

  it('appends a valid old-space cap', () => {
    const env = { NODE_OPTIONS: '--trace-warnings' };
    applyV8HeapCap(env, 'alice', 1024, 'claude-code');
    expect(env.NODE_OPTIONS).toBe('--trace-warnings --max-old-space-size=1024');
  });

  it('replaces existing dash or underscore old-space flags', () => {
    const env = {
      NODE_OPTIONS: '--trace-warnings --max_old_space_size=512 --max-old-space-size=768',
    };
    applyV8HeapCap(env, 'alice', 1536, 'claude-code');
    expect(env.NODE_OPTIONS).toBe('--trace-warnings --max-old-space-size=1536');
  });

  it('ignores invalid values with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = { NODE_OPTIONS: '--trace-warnings' };
    try {
      applyV8HeapCap(env, 'alice', 128, 'claude-code');
      expect(env.NODE_OPTIONS).toBe('--trace-warnings');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('ignoring invalid v8_heap_mb=128'));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('isValidV8HeapCap', () => {
  it('accepts only integer caps in the supported range', () => {
    expect(isValidV8HeapCap(256)).toBe(true);
    expect(isValidV8HeapCap(4096)).toBe(true);
    expect(isValidV8HeapCap(255)).toBe(false);
    expect(isValidV8HeapCap(4097)).toBe(false);
    expect(isValidV8HeapCap(1024.5)).toBe(false);
    expect(isValidV8HeapCap('1024')).toBe(false);
  });
});
