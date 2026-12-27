// The Codex host payload includes bin/lib/research-correction.ts.
// Spec 59 stage 3: the correction a second judge hands in after a first verdict that calls for one, and the verdict a second
// reviewer hands in on it.
// Everything is decided under the vault's writer lock, so a publication record made by a step or by `research recover`
// while the call waited closes the round for it. A refusal changes no file.
import type { Refusal } from './research-contract.ts';
import { reviewCandidate } from './research-candidate.ts';
import { CORRECTION_ROUND, PROPOSAL_LIMITS, storeCorrection } from './research-proposal.ts';
import { correctionPreflight } from './research-preflight.ts';
import { correctionState, storedVerdict } from './research-publication.ts';
import { checkHandInTicket, resultTooLarge, runFile } from './research-run.ts';
import { PUBLICATION_FILE } from './research-state.ts';
import { isoDay } from './time.ts';
import { handInCandidateVerdict, handInUnderLock } from './research-verdict.ts';
import type { VerdictOptions } from './research-verdict.ts';

type Ticket = Extract<ReturnType<typeof checkHandInTicket>, { run: string }>;

// Where the round stands now, from the run's files.
function standing({ run, vault, runKey, record }: Ticket, options: VerdictOptions) {
  const ctx = { run, vault, runKey, record, now: isoDay(new Date(record.created)) };
  return { ctx, correction: correctionState(ctx, options.now ?? new Date())?.correction };
}

function store(ticket: string, checked: Ticket, input: unknown, options: VerdictOptions): 'accepted' | Refusal {
  const again = checkHandInTicket(ticket, options);
  if (again.reason !== undefined) return again.reason;
  if (runFile(checked.run, PUBLICATION_FILE).entry) return 'closed';
  const { ctx, correction } = standing(checked, options);
  const first = reviewCandidate(ctx);
  if (typeof first === 'string') return first;
  const verdict = storedVerdict(checked.run, first.candidate, first.hash);
  if (verdict === undefined) return 'not-ready';
  if (verdict === 'invalid') return 'changed';
  // `pending` is a correction that waits for its plan: the same one again is accepted and another is refused.
  if (correction !== 'due' && correction !== 'refused' && correction !== 'pending') return 'not-ready';
  return storeCorrection(checked, input, first, correctionPreflight(ctx, first, verdict));
}

export async function handInCorrection(ticket: string, checked: Ticket, input: unknown, options: VerdictOptions = {}): Promise<'accepted' | Refusal> {
  if (resultTooLarge(input, PROPOSAL_LIMITS.bytes, true)) return 'too-large';
  return handInUnderLock(checked, 'correction', options, () => store(ticket, checked, input, options));
}

// The second reviewer's verdict is checked and stored as the first one's is, once a second candidate is ready.
export const handInSecondVerdict = (ticket: string, checked: Ticket, input: unknown, options: VerdictOptions = {}): Promise<'accepted' | Refusal> =>
  handInCandidateVerdict(ticket, checked, input, options, { round: CORRECTION_ROUND,
    ready: () => standing(checked, options).correction === 'candidate' ? undefined : 'not-ready' });
