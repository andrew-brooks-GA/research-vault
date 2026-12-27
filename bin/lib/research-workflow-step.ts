// The Codex host payload includes bin/lib/research-workflow-step.ts.
import { nextStep } from './research-next.ts';
import { stepReading } from './research-step.ts';
import type { StepOptions } from './research-step.ts';

export async function workflowStep(ticket: string, giveUp: unknown = [], options: StepOptions = {}) {
  const reading = await stepReading(ticket, giveUp, options);
  if ('refusal' in reading) return reading;
  const { answer, slots, handIns } = reading;
  const { status, plan } = answer;
  const slotFields = slots === undefined ? {} : { slots };
  return { status, ...nextStep({ ...answer, ...slotFields }), handIns, items: plan.items,
    ...slotFields };
}
