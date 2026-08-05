import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  sendMessage, checkInbox, ackInbox, checkConsumerReceipt, formatConsumerReceipt,
} from '../../../src/bus/message';
import { resolvePaths } from '../../../src/utils/paths';
import type { BusPaths } from '../../../src/types';

describe('Message Bus', () => {
  let testDir: string;
  let senderPaths: BusPaths;
  let receiverPaths: BusPaths;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cortextos-bus-test-'));
    mkdirSync(join(testDir, 'config'), { recursive: true });
    writeFileSync(join(testDir, 'config', 'bus-signing-key'), 'test-bus-signing-key');
    // Override ctxRoot to use temp directory
    senderPaths = {
      ctxRoot: testDir,
      inbox: join(testDir, 'inbox', 'sender'),
      inflight: join(testDir, 'inflight', 'sender'),
      processed: join(testDir, 'processed', 'sender'),
      logDir: join(testDir, 'logs', 'sender'),
      stateDir: join(testDir, 'state', 'sender'),
      taskDir: join(testDir, 'tasks'),
      approvalDir: join(testDir, 'approvals'),
      analyticsDir: join(testDir, 'analytics'),
      heartbeatDir: join(testDir, 'heartbeats'),
    };
    receiverPaths = {
      ...senderPaths,
      inbox: join(testDir, 'inbox', 'receiver'),
      inflight: join(testDir, 'inflight', 'receiver'),
      processed: join(testDir, 'processed', 'receiver'),
      logDir: join(testDir, 'logs', 'receiver'),
      stateDir: join(testDir, 'state', 'receiver'),
    };
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('sendMessage', () => {
    it('creates a JSON file in receiver inbox', () => {
      const msgId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'Hello');
      expect(msgId).toBeTruthy();

      const receiverInbox = join(testDir, 'inbox', 'receiver');
      const files = readdirSync(receiverInbox).filter(f => f.endsWith('.json'));
      expect(files.length).toBe(1);

      // Verify filename format: {pnum}-{epochMs}-from-{sender}-{rand5}.json
      expect(files[0]).toMatch(/^2-\d+-from-sender-[a-z0-9]{5}\.json$/);
    });

    it('produces JSON matching bash format', () => {
      sendMessage(senderPaths, 'paul', 'boris', 'high', 'Build the page');

      const receiverInbox = join(testDir, 'inbox', 'boris');
      const files = readdirSync(receiverInbox).filter(f => f.endsWith('.json'));
      const content = JSON.parse(readFileSync(join(receiverInbox, files[0]), 'utf-8'));

      // Verify all fields match bash send-message.sh format
      expect(content).toHaveProperty('id');
      expect(content).toHaveProperty('from', 'paul');
      expect(content).toHaveProperty('to', 'boris');
      expect(content).toHaveProperty('priority', 'high');
      expect(content).toHaveProperty('timestamp');
      expect(content).toHaveProperty('text', 'Build the page');
      expect(content).toHaveProperty('reply_to', null);

      // Verify filename has priority 1 (high)
      expect(files[0]).toMatch(/^1-/);
    });

    it('encodes priority correctly in filename', () => {
      sendMessage(senderPaths, 'a', 'b', 'urgent', 'test');
      sendMessage(senderPaths, 'a', 'b', 'high', 'test');
      sendMessage(senderPaths, 'a', 'b', 'normal', 'test');
      sendMessage(senderPaths, 'a', 'b', 'low', 'test');

      const inbox = join(testDir, 'inbox', 'b');
      const files = readdirSync(inbox).filter(f => f.endsWith('.json')).sort();

      expect(files[0]).toMatch(/^0-/); // urgent
      expect(files[1]).toMatch(/^1-/); // high
      expect(files[2]).toMatch(/^2-/); // normal
      expect(files[3]).toMatch(/^3-/); // low
    });

    it('rejects invalid agent names', () => {
      expect(() =>
        sendMessage(senderPaths, '../bad', 'good', 'normal', 'test')
      ).toThrow();
    });
  });

  describe('checkInbox', () => {
    it('returns empty array for empty inbox', () => {
      const messages = checkInbox(receiverPaths);
      expect(messages).toEqual([]);
    });

    it('returns messages sorted by priority', () => {
      sendMessage(senderPaths, 'sender', 'receiver', 'low', 'low priority');
      sendMessage(senderPaths, 'sender', 'receiver', 'urgent', 'urgent');
      sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'normal');

      const messages = checkInbox(receiverPaths);
      expect(messages.length).toBe(3);
      expect(messages[0].priority).toBe('urgent');
      expect(messages[1].priority).toBe('normal');
      expect(messages[2].priority).toBe('low');
    });

    it('moves messages to inflight', () => {
      sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'test');
      checkInbox(receiverPaths);

      const inboxFiles = readdirSync(receiverPaths.inbox).filter(f => f.endsWith('.json'));
      const inflightFiles = readdirSync(receiverPaths.inflight).filter(f => f.endsWith('.json'));

      expect(inboxFiles.length).toBe(0);
      expect(inflightFiles.length).toBe(1);
    });
  });

  describe('ackInbox', () => {
    it('moves message from inflight to processed', () => {
      const msgId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', 'test');
      checkInbox(receiverPaths); // moves to inflight

      ackInbox(receiverPaths, msgId);

      const inflightFiles = readdirSync(receiverPaths.inflight).filter(f => f.endsWith('.json'));
      const processedFiles = readdirSync(receiverPaths.processed).filter(f => f.endsWith('.json'));

      expect(inflightFiles.length).toBe(0);
      expect(processedFiles.length).toBe(1);
    });
  });

  describe('checkConsumerReceipt', () => {
    const token = '0123456789abcdef0123456789abcdef';

    function receiptText(messageId: string, receiptToken: string): string {
      return formatConsumerReceipt(messageId, receiptToken);
    }

    it('finds a signed consumer reply without consuming it across every queue state', () => {
      const originalId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', `receipt_token=${token}`);
      const receiptId = sendMessage(
        receiverPaths, 'receiver', 'sender', 'normal', receiptText(originalId, token), originalId,
      );

      const fromInbox = checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token);
      expect(fromInbox).toMatchObject({
        state: 'pass', code: 'CONSUMER_RECEIPT_FOUND', receiptMessageId: receiptId, location: 'inbox',
      });
      expect(readdirSync(senderPaths.inbox)).toHaveLength(1);

      checkInbox(senderPaths);
      const fromInflight = checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token);
      expect(fromInflight).toMatchObject({ state: 'pass', location: 'inflight' });

      ackInbox(senderPaths, receiptId);
      const fromProcessed = checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token);
      expect(fromProcessed).toMatchObject({ state: 'pass', location: 'processed' });
    });

    it('reports an absent receipt as inconclusive instead of failure or success', () => {
      const originalId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', `receipt_token=${token}`);
      expect(checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token)).toMatchObject({
        state: 'inconclusive', code: 'CONSUMER_RECEIPT_MISSING',
      });
    });

    it('rejects a signed reply from the expected consumer with the wrong token', () => {
      const originalId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', `receipt_token=${token}`);
      sendMessage(
        receiverPaths, 'receiver', 'sender', 'normal',
        receiptText(originalId, 'fedcba9876543210fedcba9876543210'), originalId,
      );
      expect(checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token)).toMatchObject({
        state: 'fail', code: 'CONSUMER_RECEIPT_TOKEN_MISMATCH',
      });
    });

    it('rejects a challenged token returned by the wrong consumer', () => {
      const originalId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', `receipt_token=${token}`);
      sendMessage(
        { ...receiverPaths, inbox: join(testDir, 'inbox', 'sender') },
        'intruder', 'sender', 'normal', receiptText(originalId, token), originalId,
      );
      expect(checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token)).toMatchObject({
        state: 'fail', code: 'CONSUMER_RECEIPT_CONSUMER_MISMATCH', actualConsumer: 'intruder',
      });
    });

    it('prefers a correct receipt when stale mismatched replies coexist', () => {
      const originalId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', `receipt_token=${token}`);
      sendMessage(
        receiverPaths, 'receiver', 'sender', 'normal',
        receiptText(originalId, 'fedcba9876543210fedcba9876543210'), originalId,
      );
      sendMessage(
        receiverPaths, 'receiver', 'sender', 'normal', receiptText(originalId, token), originalId,
      );
      expect(checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token)).toMatchObject({
        state: 'pass', code: 'CONSUMER_RECEIPT_FOUND',
      });
    });

    it('reports a matching reply with a bad signature as unavailable', () => {
      const originalId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', `receipt_token=${token}`);
      sendMessage(
        receiverPaths, 'receiver', 'sender', 'normal', receiptText(originalId, token), originalId,
      );
      const receiptFile = join(senderPaths.inbox, readdirSync(senderPaths.inbox)[0]);
      const receipt = JSON.parse(readFileSync(receiptFile, 'utf8')) as { sig: string };
      receipt.sig = '0'.repeat(64);
      writeFileSync(receiptFile, JSON.stringify(receipt));

      expect(checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token)).toMatchObject({
        state: 'unavailable', code: 'CONSUMER_RECEIPT_SIGNATURE_INVALID',
      });
    });

    it('prefers a correct signed receipt over a forged receipt-shaped file', () => {
      const originalId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', `receipt_token=${token}`);
      sendMessage(
        receiverPaths, 'receiver', 'sender', 'normal', receiptText(originalId, token), originalId,
      );
      const validFile = join(senderPaths.inbox, readdirSync(senderPaths.inbox)[0]);
      const forged = JSON.parse(readFileSync(validFile, 'utf8')) as { id: string; sig: string };
      forged.id = `${forged.id}-forged`;
      forged.sig = '0'.repeat(64);
      writeFileSync(join(senderPaths.inbox, '0-forged.json'), JSON.stringify(forged));

      expect(checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token)).toMatchObject({
        state: 'pass', code: 'CONSUMER_RECEIPT_FOUND',
      });
    });

    it('cannot attribute consumer authorship without the signing key', () => {
      const originalId = sendMessage(senderPaths, 'sender', 'receiver', 'normal', `receipt_token=${token}`);
      rmSync(join(testDir, 'config', 'bus-signing-key'));
      expect(checkConsumerReceipt(senderPaths, 'sender', 'receiver', originalId, token)).toMatchObject({
        state: 'unavailable', code: 'CONSUMER_RECEIPT_SIGNING_KEY_UNAVAILABLE',
      });
    });
  });
});
