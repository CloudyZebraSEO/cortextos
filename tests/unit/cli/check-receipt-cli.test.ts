import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';

const ROOT = join(__dirname, '..', '..', '..');
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const entry = join(ROOT, 'src', 'cli', 'index.ts');
const homes: string[] = [];

function runCli(home: string, agent: string, args: string[]) {
  return spawnSync(process.execPath, [tsxCli, entry, 'bus', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CTX_INSTANCE_ID: 'receipt-test',
      CTX_AGENT_NAME: agent,
      CTX_ORG: '',
      CTX_FRAMEWORK_ROOT: '',
      CTX_PROJECT_ROOT: '',
      CTX_AGENT_DIR: '',
    },
  });
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe('check-receipt real CLI boundary', () => {
  it('finds the signed structured reply and leaves the sender inbox untouched', () => {
    const home = mkdtempSync(join(tmpdir(), 'receipt-cli-home-'));
    homes.push(home);
    const root = join(home, '.cortextos', 'receipt-test');
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(join(root, 'config', 'bus-signing-key'), 'cli-test-signing-key');
    const tokenResult = runCli(home, 'sender', ['receipt-token']);
    expect(tokenResult.status, tokenResult.stderr).toBe(0);
    const token = tokenResult.stdout.trim();
    expect(token).toMatch(/^[a-f0-9]{32}$/);

    const sent = runCli(home, 'sender', [
      'send-message', 'receiver', 'normal', `receipt_token=${token}`,
    ]);
    expect(sent.status, sent.stderr).toBe(0);
    const originalId = sent.stdout.trim().split(/\r?\n/).at(-1)!;

    const replied = runCli(home, 'receiver', [
      'receipt-reply', 'sender', originalId, '--token', token,
    ]);
    expect(replied.status, replied.stderr).toBe(0);
    expect(JSON.parse(replied.stdout)).toMatchObject({
      state: 'pass', code: 'CONSUMER_RECEIPT_SENT',
      originalMessageId: originalId, consumer: 'receiver', producer: 'sender',
    });

    const senderInbox = join(root, 'inbox', 'sender');
    const before = readdirSync(senderInbox);
    expect(before).toHaveLength(1);
    const checked = runCli(home, 'sender', [
      'check-receipt', 'receiver', originalId, '--token', token,
    ]);
    expect(checked.status, checked.stderr).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({
      state: 'pass', code: 'CONSUMER_RECEIPT_FOUND',
      originalMessageId: originalId, consumer: 'receiver', location: 'inbox',
    });
    expect(readdirSync(senderInbox)).toEqual(before);
    expect(existsSync(join(root, 'inflight', 'sender'))).toBe(false);
  });

  it('fails before scanning when the operator omits the challenge token', () => {
    const home = mkdtempSync(join(tmpdir(), 'receipt-cli-home-'));
    homes.push(home);
    const checked = runCli(home, 'sender', [
      'check-receipt', 'receiver', 'message-without-token',
    ]);
    expect(checked.status).toBe(1);
    expect(checked.stderr).toContain("required option '--token <token>' not specified");
    expect(existsSync(join(home, '.cortextos', 'receipt-test', 'inflight', 'sender'))).toBe(false);
  });
});
