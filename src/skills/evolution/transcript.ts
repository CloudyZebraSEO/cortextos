import type { NormalizedTranscriptEvent, TranscriptRuntime } from './types.js';
import { createReadStream } from 'fs';

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function contentItems(record: Record<string, unknown>): unknown[] {
  const message = asObject(record.message);
  return Array.isArray(message?.content) ? message.content : [];
}

export function normalizeTranscript(
  runtime: TranscriptRuntime,
  records: unknown[],
): NormalizedTranscriptEvent[] {
  const events: NormalizedTranscriptEvent[] = [];

  records.forEach((rawRecord, recordIndex) => {
    const record = asObject(rawRecord);
    if (!record) return;

    if (runtime === 'claude') {
      for (const rawItem of contentItems(record)) {
        const item = asObject(rawItem);
        if (!item) continue;
        if (record.type === 'assistant' && item.type === 'tool_use' && typeof item.id === 'string') {
          events.push({
            kind: 'tool_call', recordIndex, callId: item.id,
            toolName: typeof item.name === 'string' ? item.name : undefined,
            value: item.input,
          });
        }
        if (record.type === 'user' && item.type === 'tool_result' && typeof item.tool_use_id === 'string') {
          events.push({
            kind: 'tool_result', recordIndex, callId: item.tool_use_id, value: item.content,
          });
        }
      }
      return;
    }

    if (record.type !== 'response_item') return;
    const payload = asObject(record.payload);
    if (!payload || typeof payload.call_id !== 'string') return;
    if (payload.type === 'custom_tool_call') {
      events.push({
        kind: 'tool_call', recordIndex, callId: payload.call_id,
        toolName: typeof payload.name === 'string' ? payload.name : undefined,
        value: payload.input,
      });
    } else if (payload.type === 'custom_tool_call_output') {
      events.push({
        kind: 'tool_result', recordIndex, callId: payload.call_id, value: payload.output,
      });
    }
  });

  return events;
}

export interface CollectJsonlRecordsOptions {
  transcriptPath: string;
  startOffset: number;
}

export interface TranscriptParseError {
  line: number;
  raw: string;
  reason: string;
}

export interface CollectJsonlRecordsResult {
  state: 'pass' | 'unavailable' | 'inconclusive';
  code: 'TRANSCRIPT_READ' | 'TRANSCRIPT_UNAVAILABLE' | 'TRANSCRIPT_PARSE_ERRORS';
  reason?: string;
  records: unknown[];
  parseErrors: TranscriptParseError[];
  nextOffset: number;
}

export async function collectJsonlRecords(
  options: CollectJsonlRecordsOptions,
): Promise<CollectJsonlRecordsResult> {
  if (!Number.isSafeInteger(options.startOffset) || options.startOffset < 0) {
    return {
      state: 'unavailable', code: 'TRANSCRIPT_UNAVAILABLE',
      reason: `Invalid transcript offset: ${options.startOffset}`,
      records: [], parseErrors: [], nextOffset: options.startOffset,
    };
  }

  const records: unknown[] = [];
  const parseErrors: TranscriptParseError[] = [];
  let pending = Buffer.alloc(0);
  let consumedBytes = 0;
  let line = 0;
  try {
    const stream = createReadStream(options.transcriptPath, { start: options.startOffset });
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      pending = Buffer.concat([pending, chunk]);
      let newline: number;
      while ((newline = pending.indexOf(0x0a)) >= 0) {
        const lineBuffer = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        consumedBytes += newline + 1;
        line += 1;
        const raw = lineBuffer.toString('utf8').replace(/\r$/, '');
        if (raw.trim().length === 0) continue;
        try {
          records.push(JSON.parse(raw));
        } catch (error) {
          parseErrors.push({
            line, raw,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  } catch (error) {
    return {
      state: 'unavailable', code: 'TRANSCRIPT_UNAVAILABLE',
      reason: error instanceof Error ? error.message : String(error),
      records: [], parseErrors: [], nextOffset: options.startOffset,
    };
  }

  const nextOffset = options.startOffset + consumedBytes;
  if (parseErrors.length > 0) {
    return {
      state: 'inconclusive', code: 'TRANSCRIPT_PARSE_ERRORS',
      reason: `${parseErrors.length} complete JSONL record(s) could not be parsed.`,
      records, parseErrors, nextOffset,
    };
  }
  return { state: 'pass', code: 'TRANSCRIPT_READ', records, parseErrors, nextOffset };
}
