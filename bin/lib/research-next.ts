// The Codex host payload includes bin/lib/research-next.ts.
import type { NextStep, SlotState, Stage, StepStatus } from './research-contract.ts';
import type { FinalRow, readResearchSlots } from './research-pages.ts';
import type { PlanAnswer } from './research-plan-stage.ts';
import { PROPOSAL_LIMITS } from './research-proposal.ts';
import type { PublicationAnswer } from './research-publication.ts';
import type { ReviewAnswer } from './research-review.ts';

export function slotStates(slots: ReturnType<typeof readResearchSlots>): SlotState[] {
  return slots.map(slot => {
    if (!slot) return 'open';
    if (slot.kind === 'given-up') return 'given-up';
    return slot.result?.pages.length ? 'handed-in' : 'empty';
  });
}

type NextAnswer = { next: NextStep; stage: Stage };
type NextReading = Pick<Partial<PublicationAnswer>, 'publication' | 'correction'> & {
  slots?: readonly SlotState[];
  pages: readonly { status: FinalRow['status'] | 'pending' }[];
  counts: { captured: number; reused: number; sameDocument: number };
  plan: Pick<PlanAnswer, 'status' | 'proposal'> & { items: readonly Pick<PlanAnswer['items'][number], 'code'>[] };
  review: { status: ReviewAnswer['status'] | PublicationAnswer['review']['status'] };
};

function publicationNext({ publication, correction, plan }: NextReading): NextStep | undefined {
  switch (publication?.status) {
    case 'complete':
    case 'nothing-selected': return 'done';
    case 'pending': return 'step';
    case 'needs-repair': return 'stop';
    case 'unselected':
      switch (correction) {
        case 'due': return 'correct';
        case 'refused': return plan.items.some(item => item.code === 'changed') ? 'stop' : 'correct';
        case 'candidate': return 'review-correction';
        case 'stopped': return 'stop';
        default: return 'step';
      }
    default: return undefined;
  }
}

function nextFromReading(reading: NextReading): NextAnswer {
  const { slots, pages, counts, plan, review, publication } = reading;
  if (!slots) return { next: 'stop', stage: 'plan' };
  if (slots.includes('open')) return { next: 'read', stage: 'sources' };
  const afterVerdict = publicationNext(reading);
  if (afterVerdict) return { next: afterVerdict, stage: 'review' };
  if (plan.status === 'needs-repair') return { next: 'stop', stage: 'plan' };
  if (pages.some(page => page.status === 'pending')) return { next: 'step', stage: 'sources' };
  if (counts.captured + counts.reused + counts.sameDocument === 0) return { next: 'no-pages', stage: 'sources' };
  if (plan.status === 'none') return { next: 'judge', stage: 'plan' };
  if (plan.status === 'pending') return { next: 'step', stage: 'plan' };
  if (plan.status === 'refused') {
    return { next: plan.proposal === PROPOSAL_LIMITS.slots ? 'stop' : 'judge', stage: 'plan' };
  }
  if (plan.status === 'complete') {
    if (!publication) {
      if (review.status === 'none') return { next: 'review', stage: 'review' };
      if (review.status === 'pending') return { next: 'step', stage: 'review' };
      if (review.status === 'passed' || review.status === 'failed') return { next: 'done', stage: 'review' };
    }
    if (review.status === 'pending') return { next: 'review', stage: 'review' };
  }
  return { next: 'stop', stage: 'review' };
}

export function nextStep({ status, ...reading }: NextReading & { status: StepStatus | 'unfinished' }): NextAnswer {
  const answer = nextFromReading(reading);
  return status === 'lock-busy' ? { next: 'step', stage: answer.stage } : answer;
}
