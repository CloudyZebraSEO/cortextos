export type GateState = 'pass' | 'fail' | 'unavailable' | 'inconclusive';

export interface GateResult {
  state: GateState;
  code: string;
  reason?: string;
}

export type TranscriptRuntime = 'claude' | 'codex';

export interface NormalizedTranscriptEvent {
  kind: 'tool_call' | 'tool_result';
  recordIndex: number;
  callId: string;
  toolName?: string;
  value: unknown;
}

export type SkillScoreObservation =
  | { skill: string; state: 'pass'; vector: Record<string, number> }
  | { skill: string; state: 'fail'; reason: string }
  | { skill: string; state: 'unavailable'; reason: string }
  | { skill: string; state: 'inconclusive'; reason: string };
