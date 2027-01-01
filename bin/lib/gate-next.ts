import { CLAIMS_UNUSABLE, GATE_ACTIONS, ROW_FORMAT, UNRECORDED_PART_REPLIES, UNUSABLE_LIMIT } from './gate-contract.ts';
import type { SupersededBasis } from './gate-contract.ts';
import { findingLine } from './gate-state.ts';
import { REPLAY_LIMIT_REASON } from './gate-work.ts';
import { renderGateLine, screenName, screenText } from './screen.ts';
import { shellQuote } from './host-install.ts';
import { supersededCause } from './stale.ts';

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
  superseded?: readonly SupersededBasis[];
  rows: readonly Readonly<Record<string, unknown>>[];
  draftReviewHash: string;
  final: boolean;
  log: string;
  review?: { reviewUnits: readonly string[]; keptUnits: number };
  partRepliesPending?: boolean;
  deferrable?: number;
  commands: { replies?: string; evidence: string; final: string; merit: { command: string; reviewHash: string; unreviewed?: readonly string[] } | null };
};
type Action = keyof typeof GATE_ACTIONS;

export const GATE_NEXT_COMMAND = 'gate next';
export const CORRECT_PART_REPLIES = 'Replace only the unusable files with corrected copies from their reviewers or repair syntax only. Use the same folder and extra evidence.';
const FINAL_HELD_REASON = 'The final round has been held. A corrected unit can still be reviewed in an ordinary round.';

export function gateInvocation(subcommand: string, file: string, options: string, vaultPath: string, extra: readonly string[]): string {
  return `research-vault gate ${subcommand} ${shellQuote(file)} ${options} --vault ${shellQuote(vaultPath)}` +
    (extra.length ? ` --extra ${shellQuote(extra.join(','))}` : '');
}

export function isPrintableCommand(command: string): boolean {
  return screenText(command, Infinity) === command;
}

export function nextAction(state: NextState) {
  const { file, units, verdict, ledger, citations, rows, draftReviewHash, final, log } = state;
  const findings = units.flatMap(unit => unit.findings.map(({ unchanged: _unchanged, ...finding }) => finding));
  const base = {
    file, units: units.map(({ findings: _findings, ...unit }) => unit), findings,
    ...(state.superseded?.length && { superseded: state.superseded }),
  };
  const merit = state.commands.merit;
  const scripts = units.some(unit => unit.needs === 'controller') ? ' --ack-scripts' : '';
  const commands = merit ? [merit.command + scripts] : [];
  const reviewHash = merit?.reviewHash ?? null;
  const deciding = units.filter(unit => unit.needs === 'decision').map(({ unit }) => unit);
  const { deferrable } = state;
  const result = (action: Action, reasons: readonly string[] = [], suggestions: readonly string[] = [],
    reviewHash: string | null = null, review?: NextState['review'], unreviewed?: readonly string[]) => {
    const printable = suggestions.filter(isPrintableCommand);
    const decisionUnits = action === 'decide' || printable.some(command => commands.includes(command)) ? deciding : [];
    const deferral = deferrable && (action === 'review' || action === 'correct')
      ? [`${deferrable} supported ${deferrable === 1 ? 'unit' : 'units'} only gained citations in the list ${deferrable === 1 ? 'it inherits' : 'they inherit'}. --defer leaves ${deferrable === 1 ? 'it' : 'them'} for a later round, which pays when more failing rounds are likely.`]
      : [];
    return {
      ...base, ...review, ...(unreviewed?.length && { unreviewed }), action, commands: printable, ...(action === 'repair-ledger' && ledger && { ledger }),
      ...(final && action !== 'none' && action !== 'repair-ledger' && { finalHeld: true }),
      ...(decisionUnits.length && { decisionUnits }),
      ...(state.partRepliesPending && { partRepliesPending: UNRECORDED_PART_REPLIES }),
      reasons: [...reasons, ...deferral, ...(printable.length === suggestions.length ? [] : ['Cannot safely print the command. Use plain paths and arguments.'])],
      reviewHash: printable.length && printable[0] === suggestions[0] ? reviewHash : null,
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

  const last = latest.at(-1);
  const replies = state.commands.replies;
  if (replies && last?.format === ROW_FORMAT && last.event === CLAIMS_UNUSABLE &&
      last.reviewHash === draftReviewHash && typeof last.parts === 'number') {
    return result('review', [screenText(last.reason), CORRECT_PART_REPLIES], [replies]);
  }

  const toReview = units.filter(unit => unit.needs === 'review');
  const reviewMerit = toReview.length > 0 && merit?.unreviewed !== undefined;
  const reviewCommands = [state.commands.evidence, ...(reviewMerit ? commands : [])];
  const review = () => result('review', [], reviewCommands, reviewMerit ? reviewHash : null, state.review, merit?.unreviewed);
  const failing = toReview.flatMap(unit => unit.findings);
  if (failing.length && failing.every(finding => finding.unchanged)) {
    return result('correct', [
      ...failing.map(finding => findingLine(finding)),
      'You may leave a disputed finding as it is and ask a fresh reviewer about it in the next round.',
    ], reviewCommands, reviewMerit ? reviewHash : null, reviewMerit ? state.review : undefined, merit?.unreviewed);
  }
  if (toReview.length || units.every(unit => unit.needs === 'nothing')) {
    return review();
  }

  // With scripts and kept units, the ordinary planner can ask the kept units again.
  if (!deciding.length && units.some(unit => unit.needs === 'nothing')) return review();

  if (deciding.length) {
    return result('decide', [
      ...findings.map(findingLine),
      `A judgement is needed. Record the decisions and finding ids in ${screenName(log)}.`,
    ], [...commands, ...(final ? [] : [state.commands.final])], reviewHash);
  }
  return result('read-scripts', [
    `Read the scripts and compare them with the draft. Record the decision in ${screenName(log)}.`,
  ], commands, reviewHash);
}

export function renderNext(next: ReturnType<typeof nextAction>): string {
  const units = next.reviewUnits ?? (next.action === 'read-scripts' ? next.units.map(({ unit }) => unit) : undefined);
  const kept = next.keptUnits;
  return [
    `next: ${next.action}`,
    ...next.reasons.map(reason => renderGateLine(
      next.action === 'ask-person' ? 'unusable reply' : next.action === 'fix-citations' ? 'citation' :
        next.action === 'none' ? 'verdict' : 'reason', reason,
    )),
    ...(next.finalHeld ? [renderGateLine('reason', FINAL_HELD_REASON)] : []),
    ...(next.superseded ?? []).map(entry => renderGateLine('reason', `${entry.units.map(screenName).join(', ')}: ${supersededCause(entry)}`)),
    ...(units?.length ? [renderGateLine('units', units.map(screenName).join(', '))] : []),
    ...(kept ? [renderGateLine('reason', `${kept} kept unit${kept === 1 ? '' : 's'} omitted.`)] : []),
    ...(next.partRepliesPending ? [renderGateLine('reason', next.partRepliesPending)] : []),
    ...(next.decisionUnits?.length ? [renderGateLine('decision needed', next.decisionUnits.map(screenName).join(', '))] : []),
    ...(next.unreviewed?.length ? [renderGateLine('unreviewed', next.unreviewed.map(screenName).join(', '))] : []),
    ...next.commands,
  ].join('\n');
}
