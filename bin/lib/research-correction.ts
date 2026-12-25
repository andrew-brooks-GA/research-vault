// The Codex host payload includes bin/lib/research-correction.ts.
// Spec 59 stage 3, step 2: the correction a second judge hands in after a first verdict whose selection holds no synthesis.
// Everything is decided under the vault's writer lock, so a publication record made by a step or by `research recover`
// while the call waited closes the round for it. A refusal changes no file.
import { reviewCandidate } from './research-candidate.ts';
import { PROPOSAL_LIMITS, storeCorrection } from './research-proposal.ts';
import { correctionState } from './research-publication.ts';
import { checkHandInTicket, resultTooLarge, runFile } from './research-run.ts';
import { PUBLICATION_FILE } from './research-state.ts';
import { isoDay } from './time.ts';
import { handInUnderLock } from './research-verdict.ts';
import type { VerdictOptions } from './research-verdict.ts';

type Ticket = Extract<ReturnType<typeof checkHandInTicket>, { run: string }>;

function store(ticket: string, checked: Ticket, input: unknown, options: VerdictOptions): string {
  const again = checkHandInTicket(ticket, options);
  if (again.reason !== undefined) return again.reason;
  const { run, vault, runKey, record } = checked;
  if (runFile(run, PUBLICATION_FILE).entry) return 'closed';
  const ctx = { run, vault, runKey, record, now: isoDay(new Date(record.created)) };
  const correction = correctionState(ctx, options.now ?? new Date())?.correction;
  // `pending` is a correction that waits for its plan: the same one again is accepted and another is refused.
  if (correction !== 'due' && correction !== 'refused' && correction !== 'pending') return 'not-ready';
  const first = reviewCandidate(ctx);
  return typeof first === 'string' ? first : storeCorrection(checked, input, first);
}

export async function handInCorrection(ticket: string, checked: Ticket, input: unknown, options: VerdictOptions = {}): Promise<string> {
  if (resultTooLarge(input, PROPOSAL_LIMITS.bytes, true)) return 'too-large';
  return handInUnderLock(checked, 'correction', options, () => store(ticket, checked, input, options));
}
