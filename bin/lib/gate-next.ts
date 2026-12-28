import { CLAIMS_UNUSABLE, GATE_ACTIONS, ROW_FORMAT, UNUSABLE_LIMIT } from './gate-contract.ts';
import { REPLAY_LIMIT_REASON } from './gate-work.ts';
import { renderGateLine, screenName, screenText } from './screen.ts';

type Finding = { id: string; unit: string; verdict: string; claim: string; fix: string };
type Pending = {
  unit: string;
  needs: 'nothing' | 'controller' | 'decision' | 'review';
  failedRounds: number;
  findings: readonly (Finding & { unchanged: boolean })[];
};
type Damage = { path: string; lines: readonly number[]; replayLimited?: boolean };
type NextState = {
  file: string;
  units: readonly Pending[];
  verdict: string | null;
  ledger?: Damage;
  citations: readonly string[];
  rows: readonly Readonly<Record<string, unknown>>[];
  draftReviewHash: string;
  final: boolean;
  log: string;
  commands: { evidence: string; final: string; merit: { command: string; reviewHash: string } | null };
};
type Action = keyof typeof GATE_ACTIONS;

export const GATE_NEXT_COMMAND = 'gate next';

export function nextAction(state: NextState) {
  const { file, units, verdict, ledger, citations, rows, draftReviewHash, final, log } = state;
  const findings = units.flatMap(unit => unit.findings.map(({ unchanged: _unchanged, ...finding }) => finding));
  const base = {
    file, units: units.map(({ findings: _findings, ...unit }) => unit), findings,
  };
  const result = (action: Action, reasons: readonly string[] = [], commands: readonly string[] = [], reviewHash: string | null = null) => {
    const printable = commands.filter(command => screenText(command, Infinity) === command);
    return {
      ...base, action, commands: printable, ...(action === 'repair-ledger' && ledger && { ledger }),
      reasons: printable.length === commands.length ? reasons : [...reasons, 'Cannot safely print the command. Use plain paths and arguments.'],
      reviewHash: printable.length && printable[0] === commands[0] ? reviewHash : null,
    };
  };
  if (ledger?.replayLimited) return result('repair-ledger', [
    `${screenName(ledger.path)}: ${REPLAY_LIMIT_REASON}. Ask the ledger owner to inspect and reduce the history for this file before reviewing again.`,
    'If one round alone exceeds the budget, split the draft or reduce its citations. If replay still stops, ask the ledger owner to remove that round, which also removes its findings and can bring back an earlier approval. Review the draft again whatever gate status says.',
  ]);
  if (ledger) return result('repair-ledger', [`${screenName(ledger.path)}: inspect ledger lines ${ledger.lines.join(', ')}`]);
  if (verdict) return result('none', [verdict]);
  if (citations.length) return result('fix-citations', citations);

  const latest = rows.slice(-UNUSABLE_LIMIT);
  if (latest.length === UNUSABLE_LIMIT && latest.every(row =>
    row.format === ROW_FORMAT && row.event === CLAIMS_UNUSABLE && row.reviewHash === draftReviewHash)) {
    return result('ask-person', latest.map(row => screenText(row.reason)));
  }

  const toReview = units.filter(unit => unit.needs === 'review');
  const failing = toReview.flatMap(unit => unit.findings);
  if (failing.length && failing.every(finding => finding.unchanged)) {
    return result('correct', [
      ...failing.map(finding => findingLine(finding)),
      'You may leave a disputed finding as it is and ask a fresh reviewer about it in the next round.',
    ], [state.commands.evidence]);
  }
  if (toReview.length || units.every(unit => unit.needs === 'nothing')) {
    return result('review', [], [state.commands.evidence]);
  }

  const deciding = units.some(unit => unit.needs === 'decision');
  // With scripts and kept units, the ordinary planner can ask the kept units again.
  if (!deciding && units.some(unit => unit.needs === 'nothing')) return result('review', [], [state.commands.evidence]);

  const merit = state.commands.merit;
  const scripts = units.some(unit => unit.needs === 'controller') ? ' --ack-scripts' : '';
  const commands = merit ? [merit.command + scripts] : [];
  const reviewHash = merit?.reviewHash ?? null;
  if (deciding) {
    return result('decide', [
      ...findings.map(findingLine),
      `A judgement is needed. Record the decisions and finding ids in ${screenName(log)}.`,
    ], [...commands, ...(final ? [] : [state.commands.final])], reviewHash);
  }
  return result('read-scripts', [
    `Read the scripts and compare them with the draft. Record the decision in ${screenName(log)}.`,
  ], commands, reviewHash);
}

function findingLine({ id, unit, claim, fix }: Finding): string {
  return `${id} ${screenName(unit)}: ${claim} ${fix}`.trimEnd();
}

export function renderNext(next: ReturnType<typeof nextAction>): string {
  return [
    `next: ${next.action}`,
    ...next.reasons.map(reason => renderGateLine(
      next.action === 'ask-person' ? 'unusable reply' : next.action === 'fix-citations' ? 'citation' :
        next.action === 'none' ? 'verdict' : 'reason', reason,
    )),
    ...(['review', 'read-scripts'].includes(next.action) && next.units.length
      ? [renderGateLine('units', next.units.map(({ unit }) => screenName(unit)).join(', '))] : []),
    ...next.commands,
  ].join('\n');
}
