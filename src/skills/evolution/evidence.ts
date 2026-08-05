import { normalizeTranscript } from './transcript.js';
import type { GateResult, NormalizedTranscriptEvent, TranscriptRuntime } from './types.js';

export interface ExtractSkillEvidenceOptions {
  runtime: TranscriptRuntime;
  records: unknown[];
  targetPath: string;
  targetHash: string;
}

export type SkillEvidenceResult =
  | (GateResult & { state: 'fail'; code: 'NO_SKILL_EVIDENCE'; events: [] })
  | (GateResult & {
      state: 'pass'; code: 'SKILL_EVIDENCE_FOUND'; callId: string;
      startRecord: number; endRecord: number; events: NormalizedTranscriptEvent[];
    });

function serialized(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

export function extractSkillEvidence(options: ExtractSkillEvidenceOptions): SkillEvidenceResult {
  const events = normalizeTranscript(options.runtime, options.records);
  const call = events.find(event => {
    if (event.kind !== 'tool_call') return false;
    const input = serialized(event.value);
    return input.includes(options.targetPath) && input.includes(options.targetHash);
  });
  if (!call) {
    return {
      state: 'fail', code: 'NO_SKILL_EVIDENCE',
      reason: 'No exact target path/hash invocation was observed.', events: [],
    };
  }

  const result = events.find(event =>
    event.kind === 'tool_result' && event.callId === call.callId && event.recordIndex >= call.recordIndex,
  );
  if (!result) {
    return {
      state: 'fail', code: 'NO_SKILL_EVIDENCE',
      reason: 'The exact invocation has no matching tool result.', events: [],
    };
  }

  return {
    state: 'pass', code: 'SKILL_EVIDENCE_FOUND', callId: call.callId,
    startRecord: call.recordIndex, endRecord: result.recordIndex, events: [call, result],
  };
}

