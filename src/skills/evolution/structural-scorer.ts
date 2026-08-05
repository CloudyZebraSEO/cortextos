export interface StructuralScoreVector {
  trigger_specificity: number;
  verification_discipline: number;
  failure_handling: number;
  completion_contract: number;
  evidence_discipline: number;
}
export type StructuralScoreResult =
  | {
      state: 'pass';
      code: 'STRUCTURAL_SCORE_COMPLETE';
      aggregateScore: number;
      vector: StructuralScoreVector;
      evidence: Record<keyof StructuralScoreVector, string[]>;
    }
  | {
      state: 'fail';
      code: 'STRUCTURAL_SCORE_INVALID_SKILL';
      aggregateScore: null;
      reason: string;
    };

function matchingEvidence(content: string, patterns: Array<[RegExp, string]>): string[] {
  return patterns.filter(([pattern]) => pattern.test(content)).map(([, label]) => label);
}

function scoreTrigger(description: string): { score: number; evidence: string[] } {
  const generic = /helps? with|related .* work|when .* happen|important part/i.test(description);
  const actions = ['triage', 'classify', 'notify', 'investigate', 'resolve']
    .filter(action => description.toLowerCase().includes(action));
  if (generic) return { score: 2, evidence: ['generic trigger language'] };
  if (actions.length >= 3) return { score: 10, evidence: [`concrete actions: ${actions.join(', ')}`] };
  if (actions.length > 0) return { score: 6, evidence: [`some concrete actions: ${actions.join(', ')}`] };
  return { score: 2, evidence: ['no concrete triggering action'] };
}

export function scoreSkillStructure(content: string): StructuralScoreResult {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!frontmatter) {
    return {
      state: 'fail', code: 'STRUCTURAL_SCORE_INVALID_SKILL', aggregateScore: null,
      reason: 'Readable YAML frontmatter is required before structural scoring.',
    };
  }
  const descriptionMatch = frontmatter[1].match(/^description:\s*(.+)$/m);
  if (!descriptionMatch) {
    return {
      state: 'fail', code: 'STRUCTURAL_SCORE_INVALID_SKILL', aggregateScore: null,
      reason: 'A non-empty description is required before structural scoring.',
    };
  }

  const trigger = scoreTrigger(descriptionMatch[1].trim());
  const proxyVerification = /exit code[^\n.]*(?:confirm|deliver)|echo\s+["']?exit=\$\?/i.test(content);
  const verificationSignals = matchingEvidence(content, [
    [/not delivery/i, 'explicitly rejects sender-side delivery proof'],
    [/consumer-side receipt|check-receipt/i, 'checks consumer receipt'],
    [/state not the exit code|verify the state/i, 'verifies state rather than rc'],
    [/alerting metric[\s\S]{0,100}(?:threshold|inside)/i, 'checks the target metric'],
    [/failing path/i, 'requires the failing path'],
  ]);
  const verification = proxyVerification
    ? { score: 1, evidence: ['treats an exit code as property/delivery proof'] }
    : {
        score: verificationSignals.length > 0 ? Math.min(10, verificationSignals.length * 2) : 2,
        evidence: verificationSignals.length > 0 ? verificationSignals : ['generic verify wording only'],
      };

  const failureEvidence = matchingEvidence(content, [
    [/no receipt after/i, 'no-receipt branch'],
    [/if none applies/i, 'no-match branch'],
    [/if no hypothesis survives/i, 'no-surviving-hypothesis branch'],
    [/if the symptom persists/i, 'failed-fix branch'],
    [/any one false/i, 'negative completion branch'],
    [/if the incident is not making progress/i, 'no-progress escalation branch'],
  ]);
  const failureHandling = Math.min(10, failureEvidence.length * 2);

  const checklistCount = (content.match(/^- \[ \]/gm) ?? []).length;
  const completionEvidence = [
    ...(checklistCount > 0 ? [`${checklistCount} observable checklist item(s)`] : []),
    ...matchingEvidence(content, [
      [/observably true/i, 'observable completion predicate'],
      [/any one false/i, 'explicit negative completion predicate'],
      [/## Done when/i, 'named completion section'],
    ]),
  ];
  const completionContract = Math.min(
    10,
    Math.min(6, checklistCount * 2)
      + (/observably true/i.test(content) ? 2 : 0)
      + (/any one false/i.test(content) ? 2 : 0)
      + (checklistCount === 0 && /## Done when/i.test(content) ? 2 : 0),
  );

  const evidenceSignals: Array<[RegExp, string, number]> = [
    [/contrasting instance/i, 'contrasting-instance control', 4],
    [/reject(?:ed)? hypoth|excluded? the alternatives|ruled out/i, 'records rejected alternatives', 2],
    [/consumer-side receipt|check-receipt/i, 'consumer-authored receipt', 2],
    [/positive control|failing path/i, 'positive/failing-path control', 2],
    [/hypothes(?:is|es)[\s\S]{0,60}(?:test|matched)/i, 'tests or records hypotheses', 2],
  ];
  const evidenceMatches = evidenceSignals.filter(([pattern]) => pattern.test(content));
  const evidenceDiscipline = Math.min(10, evidenceMatches.reduce((sum, item) => sum + item[2], 0));
  const evidenceEvidence = evidenceMatches.map(item => item[1]);

  const vector: StructuralScoreVector = {
    trigger_specificity: trigger.score,
    verification_discipline: verification.score,
    failure_handling: failureHandling,
    completion_contract: completionContract,
    evidence_discipline: evidenceDiscipline,
  };
  return {
    state: 'pass', code: 'STRUCTURAL_SCORE_COMPLETE',
    aggregateScore: Object.values(vector).reduce((sum, value) => sum + value, 0),
    vector,
    evidence: {
      trigger_specificity: trigger.evidence,
      verification_discipline: verification.evidence,
      failure_handling: failureEvidence,
      completion_contract: completionEvidence,
      evidence_discipline: evidenceEvidence,
    },
  };
}
